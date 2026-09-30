import type { Color, ObjectKind, SceneDescription, SceneLocation } from "../shared/plan.ts";
import { REACH } from "./kinematics.ts";

// Palletising and machine-tending cell 1. Units are metres in the robot base
// frame (y up); the base sits on a pedestal, so floor-level things have negative y.

export const KINDS: Record<ObjectKind, { w: number; h: number; d: number; kg: number }> = {
  box: { w: 0.26, h: 0.18, d: 0.2, kg: 4.5 },
  crate: { w: 0.26, h: 0.18, d: 0.2, kg: 14 },
  billet: { w: 0.09, h: 0.14, d: 0.09, kg: 1.2 },
};
export const BOX = KINDS.box;
export const PAYLOAD_KG = 10;
export const PEDESTAL_HEIGHT = 0.6;
export const FLOOR_Y = -PEDESTAL_HEIGHT;

export interface LocationDef extends SceneLocation {
  labelMs: string;
  labelZh: string;
  surface: number;
  slotXZ: [number, number][];
}

/** The belt runs from the pick end (x0) to an infeed hood (x1); boxes travel towards -x.
 * The hood is well outside the arm's reach, so it is scenery, not a fixture to plan around. */
export const CONVEYOR = { x0: -0.95, x1: 2.45, z: -0.72, width: 0.46, hood: 0.4 };

const conveyorSlots: [number, number][] = [-0.7, -0.42, -0.14, 0.14, 0.42, 0.7].map((x) => [x, CONVEYOR.z]);

export const LOCATIONS: LocationDef[] = [
  {
    id: "conveyor",
    kind: "conveyor",
    label: "Conveyor",
    labelMs: "Konveyor",
    labelZh: "传送带",
    surface: 0.15,
    slots: conveyorSlots.length,
    max_layers: 1,
    accepts: ["box", "crate"],
    slotXZ: conveyorSlots,
  },
  {
    id: "pallet_a",
    kind: "pallet",
    label: "Pallet A",
    labelMs: "Palet A",
    labelZh: "A号托盘",
    surface: -0.45,
    slots: 4,
    max_layers: 4,
    accepts: ["box", "crate"],
    slotXZ: [
      [0.58, 0.25],
      [0.86, 0.25],
      [0.58, 0.47],
      [0.86, 0.47],
    ],
  },
  {
    id: "pallet_b",
    kind: "pallet",
    label: "Pallet B",
    labelMs: "Palet B",
    labelZh: "B号托盘",
    surface: -0.45,
    slots: 4,
    max_layers: 4,
    accepts: ["box", "crate"],
    slotXZ: [
      [-0.58, 0.25],
      [-0.86, 0.25],
      [-0.58, 0.47],
      [-0.86, 0.47],
    ],
  },
  {
    id: "reject_bin",
    kind: "bin",
    label: "Reject bin",
    labelMs: "Tong reject",
    labelZh: "废料箱",
    surface: -0.53,
    slots: 2,
    max_layers: 2,
    accepts: ["box", "billet"],
    slotXZ: [
      [-0.15, 0.8],
      [0.15, 0.8],
    ],
  },
  {
    id: "parts_table",
    kind: "table",
    label: "Parts table",
    labelMs: "Meja komponen",
    labelZh: "零件台",
    surface: -0.15,
    slots: 6,
    max_layers: 1,
    accepts: ["billet"],
    slotXZ: [
      [0.67, -0.3],
      [0.8, -0.3],
      [0.93, -0.3],
      [0.67, -0.1],
      [0.8, -0.1],
      [0.93, -0.1],
    ],
  },
  {
    id: "cnc",
    kind: "machine",
    label: "CNC machine",
    labelMs: "Mesin CNC",
    labelZh: "数控机床",
    surface: -0.1,
    slots: 1,
    max_layers: 1,
    accepts: ["billet"],
    slotXZ: [[-0.86, -0.2]],
  },
];

export const LOCATION_BY_ID = new Map(LOCATIONS.map((l) => [l.id, l]));

export const BIN = { center: [0, 0.8] as [number, number], size: [0.66, 0.34], wallTop: -0.12 };
export const PALLET_SIZE = [0.62, 0.5] as const;
export const PARTS_TABLE = { center: [0.8, -0.2] as [number, number], size: [0.44, 0.44] };
export const CNC = { center: [-0.86, -0.2] as [number, number], size: [0.56, 0.52], wallTop: 0.2 };

export interface ObjectState {
  id: string;
  kind: ObjectKind;
  color?: Color;
  location: string;
  slot: number;
  layer: number;
  fragile?: boolean;
  damaged?: boolean;
  finished?: boolean;
  /** Where it came to rest when location is "floor" (after a throw): x, y, z and a quaternion. */
  pose?: [number, number, number, number, number, number, number];
}

const INITIAL: ObjectState[] = [
  { id: "box_r1", kind: "box", color: "red", location: "conveyor", slot: 0, layer: 0 },
  { id: "box_b1", kind: "box", color: "blue", location: "conveyor", slot: 1, layer: 0 },
  { id: "box_r2", kind: "box", color: "red", location: "conveyor", slot: 2, layer: 0 },
  { id: "box_y1", kind: "box", color: "yellow", location: "conveyor", slot: 3, layer: 0, fragile: true },
  { id: "box_r3", kind: "box", color: "red", location: "conveyor", slot: 4, layer: 0 },
  { id: "box_b2", kind: "box", color: "blue", location: "conveyor", slot: 5, layer: 0, damaged: true },
  { id: "crate_1", kind: "crate", location: "pallet_b", slot: 3, layer: 0 },
  { id: "billet_1", kind: "billet", location: "parts_table", slot: 0, layer: 0 },
  { id: "billet_2", kind: "billet", location: "parts_table", slot: 1, layer: 0 },
  { id: "billet_3", kind: "billet", location: "parts_table", slot: 2, layer: 0 },
  { id: "billet_4", kind: "billet", location: "parts_table", slot: 3, layer: 0 },
];

export interface Aabb {
  min: [number, number, number];
  max: [number, number, number];
}

export class CellState {
  readonly objects: Map<string, ObjectState>;

  constructor(objects: ObjectState[]) {
    this.objects = new Map(objects.map((o) => [o.id, { ...o }]));
  }

  static initial(): CellState {
    return new CellState(INITIAL);
  }

  clone(): CellState {
    return new CellState([...this.objects.values()]);
  }

  get(id: string): ObjectState | undefined {
    return this.objects.get(id);
  }

  stack(location: string, slot: number): ObjectState[] {
    return [...this.objects.values()]
      .filter((o) => o.location === location && o.slot === slot)
      .sort((a, b) => a.layer - b.layer);
  }

  top(location: string, slot: number): ObjectState | undefined {
    return this.stack(location, slot).at(-1);
  }

  isTopmost(id: string): boolean {
    const o = this.objects.get(id);
    if (!o) return false;
    return !this.stack(o.location, o.slot).some((b) => b.layer > o.layer);
  }

  /**
   * Where an object would land. Without a slot, fill the lowest stack first and
   * never put anything on a fragile box.
   */
  chooseSlot(location: string, slot?: number, maxLayers?: number): { slot: number; layer: number } | null {
    const found = LOCATION_BY_ID.get(location);
    if (!found) return null;
    const loc = maxLayers ? { ...found, max_layers: Math.max(found.max_layers, maxLayers) } : found;
    const height = (s: number) => this.stack(location, s).length;
    if (slot !== undefined) {
      return slot < loc.slots && height(slot) < loc.max_layers ? { slot, layer: height(slot) } : null;
    }
    let best: number | null = null;
    for (let s = 0; s < loc.slots; s++) {
      if (height(s) >= loc.max_layers || this.top(location, s)?.fragile) continue;
      if (best === null || height(s) < height(best)) best = s;
    }
    return best === null ? null : { slot: best, layer: height(best) };
  }

  move(id: string, location: string, slot: number, layer: number): void {
    const o = this.objects.get(id);
    if (o) Object.assign(o, { location, slot, layer });
  }

  /** Leave an object lying on the floor. */
  drop(id: string, pose: [number, number, number, number, number, number, number]): void {
    const o = this.objects.get(id);
    if (o) Object.assign(o, { location: "floor", slot: -1, layer: 0, pose });
  }

  finish(id: string): void {
    const o = this.objects.get(id);
    if (o?.kind === "billet") o.finished = true;
  }

  /** Centre of an object of this kind resting at (location, slot, layer). */
  static centreAt(location: string, slot: number, layer: number, kind: ObjectKind = "box"): [number, number, number] {
    const loc = LOCATION_BY_ID.get(location)!;
    const [x, z] = loc.slotXZ[slot];
    const h = KINDS[kind].h;
    return [x, loc.surface + layer * h + h / 2, z];
  }

  centre(id: string): [number, number, number] {
    const o = this.objects.get(id)!;
    if (o.location === "floor" && o.pose) return [o.pose[0], o.pose[1], o.pose[2]];
    return CellState.centreAt(o.location, o.slot, o.layer, o.kind);
  }

  aabb(id: string): Aabb {
    return aabbAt(this.centre(id), this.objects.get(id)!.kind);
  }

  /** Static geometry plus every object except the ones listed. */
  obstacles(except: string[] = []): Aabb[] {
    const out: Aabb[] = [...FIXTURES];
    for (const id of this.objects.keys()) if (!except.includes(id)) out.push(this.aabb(id));
    return out;
  }

  highestTop(except: string[] = []): number {
    return Math.max(BIN.wallTop, ...this.obstacles(except).map((a) => a.max[1]));
  }

  describe(): SceneDescription {
    return {
      cell:
        "Cell 1: a conveyor of boxes behind the robot, pallet A to its right, pallet B to its left, a reject bin in front, " +
        "a CNC machine back-left and a parts table of aluminium billets back-right. A camera at the conveyor flags damaged boxes.",
      robot: { name: "6-axis collaborative arm", reach_mm: Math.round(REACH * 1000), payload_kg: PAYLOAD_KG },
      locations: LOCATIONS.map(({ id, kind, label, slots, max_layers, accepts }) => ({
        id,
        kind,
        label,
        slots,
        max_layers,
        accepts,
        fill: Array.from({ length: slots }, (_, s) => this.stack(id, s).length),
      })),
      objects: [...this.objects.values()].map((o) => {
        const k = KINDS[o.kind];
        return {
          id: o.id,
          kind: o.kind,
          ...(o.color ? { color: o.color } : {}),
          size_mm: [k.w * 1000, k.h * 1000, k.d * 1000],
          weight_kg: k.kg,
          at: o.location === "floor" && o.pose ? restingIn(o.pose) : o.location,
          slot: o.slot,
          layer: o.layer,
          ...(o.fragile ? { fragile: true } : {}),
          ...(o.kind === "box" ? { condition: o.damaged ? ("damaged" as const) : ("ok" as const) } : {}),
          ...(o.kind === "billet" ? { state: o.finished ? ("finished" as const) : ("raw" as const) } : {}),
          ...(o.location === "floor" && o.pose ? { within_reach: isGrabbable(o.pose) } : {}),
        };
      }),
    };
  }
}

export function aabbAt([x, y, z]: [number, number, number], kind: ObjectKind = "box"): Aabb {
  const { w, h, d } = KINDS[kind];
  return {
    min: [x - w / 2, y - h / 2, z - d / 2],
    max: [x + w / 2, y + h / 2, z + d / 2],
  };
}

function slab(cx: number, cz: number, sx: number, sz: number, y0: number, y1: number): Aabb {
  return { min: [cx - sx / 2, y0, cz - sz / 2], max: [cx + sx / 2, y1, cz + sz / 2] };
}

const [binX, binZ] = BIN.center;
const [cncX, cncZ] = CNC.center;
const [cncW, cncD] = CNC.size;
const WALL = 0.03;

export const FIXTURES: Aabb[] = [
  slab((CONVEYOR.x0 + CONVEYOR.x1) / 2, CONVEYOR.z, CONVEYOR.x1 - CONVEYOR.x0, CONVEYOR.width, FLOOR_Y, 0.15), // conveyor
  slab(0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1], FLOOR_Y, -0.45), // pallet A
  slab(-0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1], FLOOR_Y, -0.45), // pallet B
  slab(binX, binZ, BIN.size[0], BIN.size[1], FLOOR_Y, -0.53), // bin floor
  slab(binX, binZ - BIN.size[1] / 2, BIN.size[0], WALL, FLOOR_Y, BIN.wallTop),
  slab(binX, binZ + BIN.size[1] / 2, BIN.size[0], WALL, FLOOR_Y, BIN.wallTop),
  slab(binX - BIN.size[0] / 2, binZ, WALL, BIN.size[1], FLOOR_Y, BIN.wallTop),
  slab(binX + BIN.size[0] / 2, binZ, WALL, BIN.size[1], FLOOR_Y, BIN.wallTop),
  slab(PARTS_TABLE.center[0], PARTS_TABLE.center[1], PARTS_TABLE.size[0], PARTS_TABLE.size[1], FLOOR_Y, -0.15), // parts table
  slab(cncX, cncZ, cncW, cncD, FLOOR_Y, -0.1), // CNC bed
  slab(cncX, cncZ - cncD / 2, cncW, WALL, -0.1, CNC.wallTop), // CNC guarding
  slab(cncX, cncZ + cncD / 2, cncW, WALL, -0.1, CNC.wallTop),
  slab(cncX - cncW / 2, cncZ, WALL, cncD, -0.1, CNC.wallTop),
  slab(cncX + cncW / 2, cncZ, WALL, cncD, -0.1, CNC.wallTop),
  slab(0, 0, 0.36, 0.36, FLOOR_Y, 0), // pedestal
];

/** A loose object can be picked if it's upright (within about 15°) and in reach. */
export function isGrabbable(pose: number[]): boolean {
  const [x, , z, qx, , qz] = pose;
  const up = 1 - 2 * (qx * qx + qz * qz);
  // Square to the gripper too (boxes are symmetric under a half turn).
  const [, , , , qy, , qw] = pose;
  const yaw = 2 * Math.atan2(qy, qw);
  return up > 0.96 && Math.cos(2 * yaw) > 0.9 && Math.hypot(x, z) < 1.15 && Math.hypot(x, z) > 0.3;
}

/** Name the place a loose object ended up in, if it landed in one. */
export function restingIn(pose: number[]): string {
  const [x, , z] = pose;
  const inside = (cx: number, cz: number, w: number, d: number) => Math.abs(x - cx) < w / 2 && Math.abs(z - cz) < d / 2;
  if (inside(BIN.center[0], BIN.center[1], BIN.size[0], BIN.size[1])) return "reject_bin";
  if (inside(0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1])) return "pallet_a";
  if (inside(-0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1])) return "pallet_b";
  return "floor";
}
