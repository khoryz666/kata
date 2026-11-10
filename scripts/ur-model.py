"""Builds public/models/<arm>.glb from Universal Robots' own description files.

    python scripts/ur-model.py <Universal_Robots_ROS2_Description checkout> <arm> [<arm> ...]

For each arm (ur5e, ur16e, ...) it reads config/<arm>/visual_parameters.yaml, turns the seven
Collada link meshes it names into one GLB with a node per link (base, shoulder, upperarm, forearm,
wrist1, wrist2, wrist3), and prints the two things src/studio/arms.ts needs: the `visual` offsets
and each moving link's bounds in its own joint frame (`links`).

Needs numpy and node (for scripts/simplify-glb.mjs), and Pillow for arms whose meshes carry a texture (it is shrunk to 1024 px).
"""

import io
import json
import math
import os
import re
import struct
import subprocess
import sys
import xml.etree.ElementTree as ET

import numpy as np

NS = "{http://www.collada.org/2005/11/COLLADASchema}"
LINKS = {"base": "base", "shoulder": "shoulder", "upper_arm": "upperarm", "forearm": "forearm", "wrist_1": "wrist1", "wrist_2": "wrist2", "wrist_3": "wrist3"}
TEXTURE_PX = 1024
HERE = os.path.dirname(os.path.abspath(__file__))


def visual_parameters(path):
    """{link: {"mesh": path, "xyz": [...], "rpy": [...]}} from a visual_parameters.yaml."""
    out, link, section = {}, None, None
    for raw in open(path, encoding="utf-8"):
        line = raw.split("#")[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        key, _, value = line.strip().partition(":")
        value = value.strip()
        if indent == 2:
            link = LINKS.get(key)
            if link:
                out[link] = {"offset": {}}
        elif indent == 4:
            section = key
        elif link and section == "visual" and key == "path":
            out[link]["mesh"] = value
        elif link and section == "mesh_offset" and indent == 6:
            degrees = value.startswith("!degrees")
            number = float(value.replace("!degrees", "").strip())
            out[link]["offset"][key] = math.radians(number) if degrees else number
    for v in out.values():
        o = v.pop("offset")
        v["xyz"] = [o["x"], o["y"], o["z"]]
        v["rpy"] = [o["roll"], o["pitch"], o["yaw"]]
    return out


def floats(text):
    return np.array(text.split(), dtype=np.float64)


def read_dae(path):
    """Triangles of a Collada file in the frame a URDF places it in: [(material, positions, normals, uvs)]."""
    root = ET.parse(path).getroot()
    find = lambda el, tag: el.find(NS + tag)
    by_id = {el.get("id"): el for el in root.iter() if el.get("id")}

    images = {}
    for image in root.iter(NS + "image"):
        images[image.get("id")] = find(image, "init_from").text.strip()

    def material(mat_id):
        """A link colour as "#rrggbb", or the texture file name."""
        effect = by_id[find(by_id[mat_id], "instance_effect").get("url")[1:]]
        diffuse = next(effect.iter(NS + "diffuse"))
        if find(diffuse, "texture") is not None:
            surface = next(effect.iter(NS + "surface"))
            return images[find(surface, "init_from").text.strip()]
        rgb = floats(find(diffuse, "color").text)[:3]
        return "#" + "".join("%02x" % round(c * 255) for c in rgb)

    def source(src_id, width):
        return floats(find(by_id[src_id], "float_array").text).reshape(-1, width)

    def geometry(geo, world, bound):
        mesh = find(geo, "mesh")
        vertices = {v.get("id"): find(v, "input").get("source")[1:] for v in mesh.iter(NS + "vertices")}
        normal_matrix = np.linalg.inv(world[:3, :3]).T
        flipped = np.linalg.det(world[:3, :3]) < 0
        for prim in list(mesh.iter(NS + "triangles")) + list(mesh.iter(NS + "polylist")):
            inputs = {i.get("semantic"): (int(i.get("offset")), i.get("source")[1:]) for i in prim.iter(NS + "input") if i.get("set") in (None, "0")}
            stride = max(int(i.get("offset")) for i in prim.iter(NS + "input")) + 1
            p = np.array(find(prim, "p").text.split(), dtype=np.int64).reshape(-1, stride)
            if prim.tag == NS + "polylist":
                # Fans: every polygon in these files is convex.
                counts = np.array(find(prim, "vcount").text.split(), dtype=np.int64)
                starts = np.concatenate([[0], np.cumsum(counts)[:-1]])
                corners = []
                for k in range(1, int(counts.max()) - 1):
                    has = counts > k + 1
                    corners.append(np.stack([starts[has], starts[has] + k, starts[has] + k + 1], axis=1))
                p = p[np.concatenate(corners).reshape(-1)]
            if flipped:
                p = p.reshape(-1, 3, stride)[:, ::-1].reshape(-1, stride)
            pos = source(vertices[inputs["VERTEX"][1]], 3)[p[:, inputs["VERTEX"][0]]]
            pos = pos @ world[:3, :3].T + world[:3, 3]
            nrm = source(inputs["NORMAL"][1], 3)[p[:, inputs["NORMAL"][0]]] @ normal_matrix.T
            nrm /= np.maximum(np.linalg.norm(nrm, axis=1, keepdims=True), 1e-12)
            uv = None
            if "TEXCOORD" in inputs:
                uv = source(inputs["TEXCOORD"][1], 2)[p[:, inputs["TEXCOORD"][0]]].copy()
                uv[:, 1] = 1 - uv[:, 1]
            yield material(bound[prim.get("material")]), pos, nrm, uv

    out = []

    def walk(node, parent):
        world = parent
        for m in node.findall(NS + "matrix"):
            world = world @ floats(m.text).reshape(4, 4)
        for inst in node.findall(NS + "instance_geometry"):
            bound = {m.get("symbol"): m.get("target")[1:] for m in inst.iter(NS + "instance_material")}
            out.extend(geometry(by_id[inst.get("url")[1:]], world, bound))
        for child in node.findall(NS + "node"):
            walk(child, world)

    for node in next(root.iter(NS + "visual_scene")).findall(NS + "node"):
        walk(node, np.eye(4))
    notice = [root.findtext(f".//{NS}copyright"), root.findtext(f".//{NS}comments")]
    return out, " ".join(n.strip() for n in notice if n)


def smoothed(pos, crease_degrees=35.0):
    """
    Normals for a faceted mesh: at each corner, the area-weighted mean of the faces around that
    point that lie within the crease angle of the corner's own face. Curved shells come out smooth
    and machined edges stay sharp.
    """
    tri = pos.reshape(-1, 3, 3)
    face = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
    unit = face / np.maximum(np.linalg.norm(face, axis=1, keepdims=True), 1e-20)
    corner_face = np.repeat(np.arange(len(tri)), 3)
    _, vertex = np.unique(np.round(pos / 2e-5).astype(np.int64), axis=0, return_inverse=True)
    vertex = vertex.reshape(-1)
    order = np.argsort(vertex, kind="stable")
    sorted_vertex = vertex[order]
    start = np.concatenate([[0], np.flatnonzero(np.diff(sorted_vertex)) + 1])
    size = np.diff(np.concatenate([start, [len(order)]]))
    first = np.repeat(start, size)
    valence = np.repeat(size, size)
    rank = np.arange(len(order)) - first
    limit = math.cos(math.radians(crease_degrees))
    total = np.zeros((len(order), 3))
    for k in range(int(size.max())):
        has = valence > k
        mine = corner_face[order[has]]
        other = corner_face[order[first[has] + (rank[has] + k) % valence[has]]]
        near = np.einsum("ij,ij->i", unit[mine], unit[other]) >= limit
        total[np.flatnonzero(has)[near]] += face[other[near]]
    normals = np.empty_like(total)
    normals[order] = total
    return normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-20)


def rpy_matrix(rpy):
    r, p, y = rpy
    rx = np.array([[1, 0, 0], [0, math.cos(r), -math.sin(r)], [0, math.sin(r), math.cos(r)]])
    ry = np.array([[math.cos(p), 0, math.sin(p)], [0, 1, 0], [-math.sin(p), 0, math.cos(p)]])
    rz = np.array([[math.cos(y), -math.sin(y), 0], [math.sin(y), math.cos(y), 0], [0, 0, 1]])
    return rz @ ry @ rx


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


class Glb:
    def __init__(self):
        self.bin = bytearray()
        self.json = {"asset": {"version": "2.0", "generator": "kata scripts/ur-model.py"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"children": []}], "meshes": [], "materials": [], "accessors": [], "bufferViews": []}
        self.materials = {}

    def view(self, data, target=None):
        while len(self.bin) % 4:
            self.bin.append(0)
        view = {"buffer": 0, "byteOffset": len(self.bin), "byteLength": len(data)}
        if target:
            view["target"] = target
        self.bin.extend(data)
        self.json["bufferViews"].append(view)
        return len(self.json["bufferViews"]) - 1

    def accessor(self, array, kind, target):
        array = np.ascontiguousarray(array)
        acc = {"bufferView": self.view(array.tobytes(), target), "componentType": 5125 if array.dtype == np.uint32 else 5126, "count": len(array), "type": kind}
        if kind == "VEC3":
            acc["min"], acc["max"] = array.min(axis=0).tolist(), array.max(axis=0).tolist()
        self.json["accessors"].append(acc)
        return len(self.json["accessors"]) - 1

    def material(self, key, folder):
        if key in self.materials:
            return self.materials[key]
        pbr = {"metallicFactor": 0.2, "roughnessFactor": 0.45}
        if key.startswith("#"):
            pbr["baseColorFactor"] = [srgb_to_linear(int(key[i : i + 2], 16) / 255) for i in (1, 3, 5)] + [1]
        else:
            from PIL import Image

            image = Image.open(os.path.join(folder, key)).convert("RGB")
            image.thumbnail((TEXTURE_PX, TEXTURE_PX), Image.LANCZOS)
            data = io.BytesIO()
            image.save(data, "JPEG", quality=88)
            self.json.setdefault("images", []).append({"bufferView": self.view(data.getvalue()), "mimeType": "image/jpeg"})
            self.json.setdefault("samplers", [{"magFilter": 9729, "minFilter": 9987, "wrapS": 10497, "wrapT": 10497}])
            self.json.setdefault("textures", []).append({"sampler": 0, "source": len(self.json["images"]) - 1})
            pbr["baseColorTexture"] = {"index": len(self.json["textures"]) - 1}
        self.json["materials"].append({"pbrMetallicRoughness": pbr})
        self.materials[key] = len(self.json["materials"]) - 1
        return self.materials[key]

    def link(self, name, parts, folder):
        """One node for the link, with a child mesh for each colour or texture on it."""
        children = []
        for key in dict.fromkeys(p[0] for p in parts):
            same = [p for p in parts if p[0] == key]
            columns = [np.concatenate([p[1] for p in same]), np.concatenate([p[2] for p in same])]
            if same[0][3] is not None:
                columns.append(np.concatenate([p[3] for p in same]))
            packed = np.concatenate(columns, axis=1).astype(np.float32)
            unique, index = np.unique(packed, axis=0, return_inverse=True)
            if len(unique) > 0.8 * len(packed):
                # Exported faceted, a vertex per triangle corner: give it smooth normals to share.
                packed[:, 3:6] = smoothed(columns[0])
                unique, index = np.unique(np.round(packed / 2e-5).astype(np.int64), axis=0, return_index=True, return_inverse=True)[1:]
                unique = packed[unique]
            attributes = {"POSITION": self.accessor(unique[:, 0:3], "VEC3", 34962), "NORMAL": self.accessor(unique[:, 3:6], "VEC3", 34962)}
            if unique.shape[1] > 6:
                attributes["TEXCOORD_0"] = self.accessor(unique[:, 6:8], "VEC2", 34962)
            prim = {"mode": 4, "attributes": attributes, "indices": self.accessor(index.reshape(-1).astype(np.uint32), "SCALAR", 34963), "material": self.material(key, folder)}
            self.json["meshes"].append({"primitives": [prim]})
            label = key[1:] if key.startswith("#") else "textured"
            self.json["nodes"].append({"name": f"{name}_{label}", "mesh": len(self.json["meshes"]) - 1})
            children.append(len(self.json["nodes"]) - 1)
        self.json["nodes"].append({"name": name, "children": children})
        self.json["nodes"][0]["children"].append(len(self.json["nodes"]) - 1)

    def write(self, path):
        while len(self.bin) % 4:
            self.bin.append(0)
        self.json["buffers"] = [{"byteLength": len(self.bin)}]
        text = json.dumps(self.json, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        text += b" " * (-len(text) % 4)
        with open(path, "wb") as f:
            f.write(struct.pack("<4sII", b"glTF", 2, 12 + 8 + len(text) + 8 + len(self.bin)))
            f.write(struct.pack("<I4s", len(text), b"JSON") + text)
            f.write(struct.pack("<I4s", len(self.bin), b"BIN\0") + bytes(self.bin))


def build(repo, arm, out_dir):
    params = visual_parameters(os.path.join(repo, "config", arm, "visual_parameters.yaml"))
    glb, notices, bounds = Glb(), [], {}
    for link in LINKS.values():
        path = os.path.join(repo, params[link]["mesh"])
        parts, notice = read_dae(path)
        if notice and notice not in notices:
            notices.append(notice)
        glb.link(link, parts, os.path.dirname(path))
        # The link's bounds where the URDF puts it, for the collision envelopes.
        points = np.concatenate([p[1] for p in parts]) @ rpy_matrix(params[link]["rpy"]).T + params[link]["xyz"]
        bounds[link] = [points.min(axis=0), points.max(axis=0)]
    if notices:
        glb.json["asset"]["copyright"] = "© " + "; ".join(notices)
    out = os.path.join(out_dir, arm + ".glb")
    glb.write(out)
    # The CAD exports are far denser than a browser needs; thin them to within 0.3 mm.
    subprocess.run(["node", os.path.join(HERE, "simplify-glb.mjs"), out, out, "0.0003"], check=True, cwd=os.path.join(HERE, ".."))

    number = lambda v: re.sub(r"\.?0+$", "", "%.4f" % v) if abs(v) > 5e-5 else "0"
    print(f"{arm}: {out} ({os.path.getsize(out) // 1024} KB)")
    print("  visual:")
    for link in LINKS.values():
        print(f"    {link}: [[{', '.join(number(v) for v in params[link]['xyz'])}], [{', '.join(number(v) for v in params[link]['rpy'])}]],")
    print("  links:")
    for link in list(LINKS.values())[2:]:
        lo, hi = bounds[link]
        # Outwards to the millimetre, so the envelope always contains the mesh.
        lo, hi = np.floor(lo * 1000) / 1000, np.ceil(hi * 1000) / 1000
        print(f"    {link}: [[{', '.join(number(v) for v in lo)}], [{', '.join(number(v) for v in hi)}]],")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    models = os.path.join(HERE, "..", "public", "models")
    for name in sys.argv[2:]:
        build(sys.argv[1], name, os.environ.get("KATA_MODELS_OUT", models))
