// Thins the triangle meshes of a GLB written by ur-model.py, keeping every surface within
// `error` metres of where it was:  node scripts/simplify-glb.mjs <in.glb> <out.glb> [error]
import { readFileSync, writeFileSync } from "node:fs";
import { MeshoptSimplifier } from "meshoptimizer";

const [input, output, error = "0.0003"] = process.argv.slice(2);
const file = readFileSync(input);
const jsonLength = file.readUInt32LE(12);
const gltf = JSON.parse(file.subarray(20, 20 + jsonLength).toString("utf8"));
const bin = file.subarray(20 + jsonLength + 8);

const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3 };
function read(index) {
  const acc = gltf.accessors[index];
  const view = gltf.bufferViews[acc.bufferView];
  const bytes = bin.subarray(view.byteOffset, view.byteOffset + view.byteLength);
  const copy = new Uint8Array(bytes).buffer;
  return acc.componentType === 5125 ? new Uint32Array(copy) : new Float32Array(copy);
}

const chunks = [];
let length = 0;
const views = [];
function view(bytes, target) {
  const pad = (4 - (length % 4)) % 4;
  if (pad) chunks.push(new Uint8Array(pad));
  length += pad;
  views.push({ buffer: 0, byteOffset: length, byteLength: bytes.byteLength, ...(target ? { target } : {}) });
  chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  length += bytes.byteLength;
  return views.length - 1;
}

const accessors = [];
function accessor(array, type, target) {
  const width = WIDTH[type];
  const acc = { bufferView: view(array, target), componentType: array instanceof Uint16Array ? 5123 : array instanceof Uint32Array ? 5125 : 5126, count: array.length / width, type };
  if (type === "VEC3") {
    acc.min = [Infinity, Infinity, Infinity];
    acc.max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < array.length; i++) {
      acc.min[i % 3] = Math.min(acc.min[i % 3], array[i]);
      acc.max[i % 3] = Math.max(acc.max[i % 3], array[i]);
    }
  }
  accessors.push(acc);
  return accessors.length - 1;
}

await MeshoptSimplifier.ready;
let before = 0;
let after = 0;
for (const mesh of gltf.meshes) {
  for (const prim of mesh.primitives) {
    const positions = read(prim.attributes.POSITION);
    const normals = read(prim.attributes.NORMAL);
    const uvs = prim.attributes.TEXCOORD_0 === undefined ? null : read(prim.attributes.TEXCOORD_0);
    const indices = read(prim.indices);
    const count = positions.length / 3;
    // Normals (and texture coordinates) steer the thinning, so edges and printed marks stay put.
    const stride = uvs ? 5 : 3;
    const attributes = new Float32Array(count * stride);
    for (let i = 0; i < count; i++) {
      attributes.set(normals.subarray(i * 3, i * 3 + 3), i * stride);
      if (uvs) attributes.set(uvs.subarray(i * 2, i * 2 + 2), i * stride + 3);
    }
    const weights = uvs ? [0.5, 0.5, 0.5, 2, 2] : [0.5, 0.5, 0.5];
    const [thinned] = MeshoptSimplifier.simplifyWithAttributes(indices, positions, 3, attributes, stride, weights, null, 0, Number(error), ["ErrorAbsolute"]);
    const [remap, kept] = MeshoptSimplifier.compactMesh(thinned);
    const pick = (source, width) => {
      const out = new Float32Array(kept * width);
      for (let i = 0; i < count; i++) if (remap[i] !== 0xffffffff) out.set(source.subarray(i * width, i * width + width), remap[i] * width);
      return out;
    };
    before += indices.length / 3;
    after += thinned.length / 3;
    prim.attributes.POSITION = accessor(pick(positions, 3), "VEC3", 34962);
    prim.attributes.NORMAL = accessor(pick(normals, 3), "VEC3", 34962);
    if (uvs) prim.attributes.TEXCOORD_0 = accessor(pick(uvs, 2), "VEC2", 34962);
    prim.indices = accessor(kept <= 0xffff ? Uint16Array.from(thinned) : thinned, "SCALAR", 34963);
  }
}
for (const image of gltf.images ?? []) {
  const old = gltf.bufferViews[image.bufferView];
  image.bufferView = view(new Uint8Array(bin.subarray(old.byteOffset, old.byteOffset + old.byteLength)));
}
gltf.accessors = accessors;
gltf.bufferViews = views;
gltf.buffers = [{ byteLength: length + ((4 - (length % 4)) % 4) }];

let text = Buffer.from(JSON.stringify(gltf), "utf8");
text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, " ")]);
const body = Buffer.concat([...chunks, new Uint8Array((4 - (length % 4)) % 4)]);
const header = Buffer.alloc(12);
header.write("glTF");
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + text.length + 8 + body.length, 8);
const chunk = (size, tag) => {
  const b = Buffer.alloc(8);
  b.writeUInt32LE(size, 0);
  b.write(tag, 4, "latin1");
  return b;
};
writeFileSync(output, Buffer.concat([header, chunk(text.length, "JSON"), text, chunk(body.length, "BIN\0"), body]));
console.log(`${output}: ${before} -> ${after} triangles, ${Math.round((text.length + body.length) / 1024)} KB`);
