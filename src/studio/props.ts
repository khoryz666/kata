// Shop-floor equipment for the twin, built in code so every piece fits the size a cell gives
// its station: a belt conveyor on aluminium profile, a Euro pallet, a welded fixture table,
// and the CNC's cabinet details. Materials share small generated textures (brushed metal,
// mottled paint) so surfaces read as real finishes instead of flat colour.

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

/** Machine paint: light grey body and anthracite trim, the usual two-tone of machine tools. */
export const PAINT_LIGHT = 0xc6c8c4;
export const PAINT_DARK = 0x3b4046;

let brushed: THREE.CanvasTexture | null = null;
let mottled: THREE.CanvasTexture | null = null;

/** Fine streaks along one axis, as a roughness map: brushed steel and aluminium. */
function brushedMap(): THREE.CanvasTexture {
  if (brushed) return brushed;
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  g.fillStyle = "#c8c8c8";
  g.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 900; i++) {
    const y = Math.random() * 256;
    const v = 170 + Math.floor(Math.random() * 85);
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.fillRect(0, y, 256, 0.6 + Math.random() * 1.2);
  }
  brushed = new THREE.CanvasTexture(c);
  brushed.wrapS = brushed.wrapT = THREE.RepeatWrapping;
  brushed.repeat.set(2, 2);
  return brushed;
}

/** Soft blotches, as a roughness map: powder-coat that isn't perfectly even. */
function mottledMap(): THREE.CanvasTexture {
  if (mottled) return mottled;
  const c = document.createElement("canvas");
  c.width = c.height = 128;
  const g = c.getContext("2d")!;
  g.fillStyle = "#d8d8d8";
  g.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 160; i++) {
    const v = 190 + Math.floor(Math.random() * 65);
    g.fillStyle = `rgba(${v},${v},${v},0.35)`;
    g.beginPath();
    g.arc(Math.random() * 128, Math.random() * 128, 4 + Math.random() * 14, 0, Math.PI * 2);
    g.fill();
  }
  mottled = new THREE.CanvasTexture(c);
  mottled.wrapS = mottled.wrapT = THREE.RepeatWrapping;
  return mottled;
}

export interface Kit {
  paint: THREE.MeshStandardMaterial;
  dark: THREE.MeshStandardMaterial;
  steel: THREE.MeshStandardMaterial;
  alu: THREE.MeshStandardMaterial;
  rubber: THREE.MeshStandardMaterial;
  black: THREE.MeshStandardMaterial;
}

/** A fresh set of finishes (cells dispose their materials when rebuilt; textures are shared). */
export function kit(): Kit {
  return {
    paint: new THREE.MeshStandardMaterial({ color: PAINT_LIGHT, roughness: 0.55, metalness: 0.15, roughnessMap: mottledMap() }),
    dark: new THREE.MeshStandardMaterial({ color: PAINT_DARK, roughness: 0.6, metalness: 0.2, roughnessMap: mottledMap() }),
    steel: new THREE.MeshStandardMaterial({ color: 0xb4b9bf, roughness: 0.4, metalness: 0.9, roughnessMap: brushedMap() }),
    alu: new THREE.MeshStandardMaterial({ color: 0xc9ced3, roughness: 0.45, metalness: 0.85, roughnessMap: brushedMap() }),
    rubber: new THREE.MeshStandardMaterial({ color: 0x1c1e21, roughness: 0.92 }),
    black: new THREE.MeshStandardMaterial({ color: 0x15171a, roughness: 0.7 }),
  };
}

/** A box with rounded edges, so it catches a highlight like folded or extruded metal. */
export function rbox(w: number, h: number, d: number, radius: number, m: THREE.Material): THREE.Mesh {
  const r = Math.max(0.0005, Math.min(radius, w / 2 - 0.0001, h / 2 - 0.0001, d / 2 - 0.0001));
  return new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 2, r), m);
}

function box(w: number, h: number, d: number, m: THREE.Material): THREE.Mesh {
  return new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
}

function put<T extends THREE.Object3D>(group: THREE.Group, o: T, x: number, y: number, z: number): T {
  o.position.set(x, y, z);
  o.traverse((m) => {
    m.castShadow = true;
    m.receiveShadow = true;
  });
  group.add(o);
  return o;
}

/** An adjustable levelling foot: a pad and its threaded stem. */
function foot(group: THREE.Group, k: Kit, x: number, floorY: number, z: number): void {
  put(group, new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.032, 0.014, 20), k.black), x, floorY + 0.007, z);
  put(group, new THREE.Mesh(new THREE.CylinderGeometry(0.008, 0.008, 0.03, 10), k.steel), x, floorY + 0.029, z);
}

// Conveyor ---------------------------------------------------------------------

export interface ConveyorSpec {
  x0: number;
  x1: number;
  /** Centre line and outer width across the frame, m. */
  cz: number;
  width: number;
  /** Top of the belt, and the floor, in the robot base frame. */
  top: number;
  floorY: number;
  belt: THREE.Material;
  /** Which side the drive hangs off (+1 or -1 in z): away from the robot. */
  driveSide: 1 | -1;
}

/**
 * A belt conveyor on aluminium profile: side frames, the belt over end drums with its
 * return run underneath, guide rails on brackets, legs with levelling feet and bracing,
 * a geared drive motor at the discharge end and an emergency stop on the frame.
 */
export function conveyor(s: ConveyorSpec): THREE.Group {
  const k = kit();
  const g = new THREE.Group();
  const { x0, x1, cz, width, top, floorY } = s;
  const len = x1 - x0;
  const mid = (x0 + x1) / 2;
  const inner = width - 0.07;

  // Side frames: extruded aluminium profile
  for (const side of [-1, 1]) put(g, rbox(len, 0.07, 0.035, 0.006, k.alu), mid, top - 0.045, cz + side * (width / 2 - 0.0175));
  // Belt, end drums, and the return run underneath
  put(g, box(len - 0.03, 0.012, inner, s.belt), mid, top - 0.006, cz);
  for (const x of [x0 + 0.035, x1 - 0.035]) {
    const drum = put(g, new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, inner + 0.01, 28), k.steel), x, top - 0.035, cz);
    drum.rotation.x = Math.PI / 2;
  }
  put(g, box(len - 0.1, 0.005, inner - 0.01, k.rubber), mid, top - 0.078, cz);

  // Guide rails on brackets, a little above the belt
  for (const side of [-1, 1]) {
    const z = cz + side * (width / 2 - 0.005);
    put(g, rbox(len + 0.02, 0.035, 0.012, 0.004, k.steel), mid, top + 0.012, z);
    for (let x = x0 + 0.1; x < x1 - 0.05; x += 0.45) put(g, box(0.02, 0.03, 0.018, k.steel), x, top - 0.012, z + side * 0.012);
  }

  // Legs in pairs, about every 0.9 m, braced across and along
  const legTop = top - 0.08;
  const legH = Math.max(0.05, legTop - (floorY + 0.044));
  const pairs = Math.max(2, Math.ceil(len / 0.9) + 1);
  const legXs = Array.from({ length: pairs }, (_, i) => x0 + 0.08 + ((len - 0.16) * i) / (pairs - 1));
  const braceY = floorY + Math.min(0.16, legH * 0.4);
  for (const x of legXs) {
    for (const side of [-1, 1]) {
      const z = cz + side * (width / 2 - 0.03);
      put(g, rbox(0.04, legH, 0.04, 0.004, k.alu), x, floorY + 0.044 + legH / 2, z);
      foot(g, k, x, floorY, z);
    }
    put(g, rbox(0.03, 0.03, width - 0.08, 0.003, k.alu), x, braceY, cz);
  }
  for (const side of [-1, 1]) put(g, rbox(len - 0.16, 0.03, 0.03, 0.003, k.alu), mid, braceY, cz + side * (width / 2 - 0.03));

  // Drive: gearbox on the frame side, motor behind it, at the discharge end
  const dz = cz + s.driveSide * (width / 2 + 0.055);
  const dx = x0 + 0.06;
  put(g, rbox(0.12, 0.12, 0.08, 0.01, k.dark), dx, top - 0.06, dz);
  const motor = put(g, new THREE.Mesh(new THREE.CylinderGeometry(0.052, 0.052, 0.17, 28), k.paint), dx, top - 0.06, dz + s.driveSide * 0.12);
  motor.rotation.x = Math.PI / 2;
  const cap = put(g, new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.02, 24), k.dark), dx, top - 0.06, dz + s.driveSide * 0.215);
  cap.rotation.x = Math.PI / 2;
  put(g, rbox(0.06, 0.05, 0.05, 0.006, k.dark), dx, top + 0.0, dz + s.driveSide * 0.12);

  // Emergency stop on the frame: a real one is yellow with a red mushroom button
  const ez = cz + s.driveSide * (width / 2 + 0.03);
  const ex = x0 + 0.32;
  put(g, rbox(0.07, 0.07, 0.05, 0.006, new THREE.MeshStandardMaterial({ color: 0xe2b13c, roughness: 0.5 })), ex, top - 0.045, ez);
  const mushroom = put(
    g,
    new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.018, 0.02, 24), new THREE.MeshStandardMaterial({ color: 0xc62a24, roughness: 0.4 })),
    ex,
    top - 0.045,
    ez + s.driveSide * 0.032,
  );
  mushroom.rotation.x = Math.PI / 2;
  return g;
}

// Pallet -------------------------------------------------------------------------

let planks: { map: THREE.Texture; normal: THREE.Texture } | null = null;

/** The four plank strips from the CC0 pallet texture (public/models/LICENSES.txt). */
function plankMaterials(): THREE.MeshStandardMaterial[] {
  if (!planks) {
    const loader = new THREE.TextureLoader();
    const map = loader.load("/models/pallet-planks.jpg");
    map.colorSpace = THREE.SRGBColorSpace;
    const normal = loader.load("/models/pallet-planks-nrm.jpg");
    planks = { map, normal };
  }
  return [0, 1, 2, 3].map((i) => {
    const map = planks!.map.clone();
    const normal = planks!.normal.clone();
    for (const t of [map, normal]) {
      t.repeat.set(1, 0.25);
      t.offset.set(0, i * 0.25);
      t.needsUpdate = true;
    }
    const m = new THREE.MeshStandardMaterial({ map, normalMap: normal, normalScale: new THREE.Vector2(0.6, 0.6), roughness: 0.85 });
    m.userData.ownMap = true;
    return m;
  });
}

/**
 * A Euro pallet (EPAL: five top boards, three cross boards, nine blocks, three bottom
 * boards), fitted to the station's footprint and to its surface height. Lengths run along x.
 */
export function euroPallet(cx: number, cz: number, w: number, d: number, top: number, floorY: number): THREE.Group {
  const g = new THREE.Group();
  const mats = plankMaterials();
  const blockMat = mats[1].clone();
  blockMat.color.set(0xc7ab88);
  const rise = Math.max(0.05, top - floorY);
  const s = rise / 0.144;
  const fx = w / 1.2;
  const fz = d / 0.8;
  const tb = 0.022 * s, blk = 0.078 * s, cb = 0.022 * s, bb = 0.022 * s;
  let n = 0;
  const board = (len: number, wid: number, h: number, x: number, y: number, z: number, acrossZ: boolean) => {
    const m = put(g, box(len, h, wid, mats[n++ % 4]), x, y, z);
    if (acrossZ) m.rotation.y = Math.PI / 2;
  };
  // Positions in EPAL millimetres (1200 along x, 800 along z), centred and scaled.
  const X = (mm: number) => cx + (mm - 600) / 1000 * fx;
  const Z = (mm: number) => cz + (mm - 400) / 1000 * fz;

  // Bottom boards along x
  for (const [zc, wd] of [[50, 100], [400, 145], [750, 100]]) board(w, (wd / 1000) * fz, bb, cx, floorY + bb / 2, Z(zc), false);
  // Nine blocks
  for (const xc of [72.5, 600, 1127.5]) {
    for (const [zc, wd] of [[50, 100], [400, 145], [750, 100]]) {
      put(g, box((145 / 1000) * fx, blk, (wd / 1000) * fz, blockMat), X(xc), floorY + bb + blk / 2, Z(zc));
    }
  }
  // Cross boards across z, over the blocks
  for (const xc of [72.5, 600, 1127.5]) board(d, (145 / 1000) * fx, cb, X(xc), floorY + bb + blk + cb / 2, cz, true);
  // Top deck: five boards along x
  for (const [zc, wd] of [[72.5, 145], [256.25, 100], [400, 145], [543.75, 100], [727.5, 145]]) {
    board(w, (wd / 1000) * fz, tb, cx, top - tb / 2, Z(zc), false);
  }
  return g;
}

// Table --------------------------------------------------------------------------

/**
 * A welded steel fixture table: a drilled top plate on an anthracite frame, square-tube
 * legs with levelling feet, and a lower frame.
 */
export function fixtureTable(cx: number, cz: number, w: number, d: number, top: number, floorY: number): THREE.Group {
  const k = kit();
  const g = new THREE.Group();
  const plate = 0.02;
  put(g, rbox(w, plate, d, 0.003, k.steel), cx, top - plate / 2, cz);
  // Hole grid at 50 mm pitch, kept off the edges
  const pitch = 0.05;
  const nx = Math.max(1, Math.floor((w - 0.06) / pitch) + 1);
  const nz = Math.max(1, Math.floor((d - 0.06) / pitch) + 1);
  const holes = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.005, 0.005, 0.002, 12), k.black, nx * nz);
  const m = new THREE.Matrix4();
  let i = 0;
  for (let a = 0; a < nx; a++) {
    for (let b = 0; b < nz; b++) {
      m.makeTranslation(cx - ((nx - 1) * pitch) / 2 + a * pitch, top + 0.0002, cz - ((nz - 1) * pitch) / 2 + b * pitch);
      holes.setMatrixAt(i++, m);
    }
  }
  holes.receiveShadow = true;
  g.add(holes);
  // Apron under the plate
  const apronY = top - plate - 0.02;
  for (const side of [-1, 1]) {
    put(g, rbox(w - 0.02, 0.04, 0.03, 0.003, k.dark), cx, apronY, cz + side * (d / 2 - 0.025));
    put(g, rbox(0.03, 0.04, d - 0.02, 0.003, k.dark), cx + side * (w / 2 - 0.025), apronY, cz);
  }
  // Legs, feet and the lower frame
  const legH = Math.max(0.05, apronY - 0.02 - (floorY + 0.044));
  const lowY = floorY + Math.min(0.14, legH * 0.35);
  for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const x = cx + lx * (w / 2 - 0.03);
    const z = cz + lz * (d / 2 - 0.03);
    put(g, rbox(0.04, legH, 0.04, 0.004, k.dark), x, floorY + 0.044 + legH / 2, z);
    foot(g, k, x, floorY, z);
  }
  for (const side of [-1, 1]) {
    put(g, rbox(w - 0.1, 0.03, 0.03, 0.003, k.dark), cx, lowY, cz + side * (d / 2 - 0.03));
    put(g, rbox(0.03, 0.03, d - 0.1, 0.003, k.dark), cx + side * (w / 2 - 0.03), lowY, cz);
  }
  return g;
}

// Box labels ---------------------------------------------------------------------

const labels = new Map<string, THREE.CanvasTexture>();

/** A printed shipping label: white stock, a colour band with the colour's name, a barcode. */
export function boxLabel(name: string, colour: number): THREE.CanvasTexture {
  const key = `${name}:${colour}`;
  const cached = labels.get(key);
  if (cached) return cached;
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 176;
  const g = c.getContext("2d")!;
  g.fillStyle = "#f4f2ec";
  g.fillRect(0, 0, 256, 176);
  g.fillStyle = `#${new THREE.Color(colour).getHexString()}`;
  g.fillRect(0, 0, 256, 58);
  g.fillStyle = "#ffffff";
  g.font = "600 34px 'IBM Plex Sans', system-ui, sans-serif";
  g.textBaseline = "middle";
  g.fillText(name.toUpperCase(), 14, 31);
  g.fillStyle = "#16181b";
  // Barcode: deterministic bars from the name, so each colour's label looks the same
  let seed = 0;
  for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  let x = 14;
  while (x < 242) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const bar = 1 + (seed % 4);
    g.fillRect(x, 76, bar, 62);
    x += bar + 1 + ((seed >> 8) % 3);
  }
  g.font = "400 15px 'IBM Plex Mono', ui-monospace, monospace";
  g.fillText(`KP-${(seed % 90000) + 10000}`, 14, 156);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  labels.set(key, t);
  return t;
}
