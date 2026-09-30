import type { Color, SceneDescription, SceneLocation } from "../shared/plan.ts";
import { REACH } from "./kinematics.ts";

// Palletising cell 1. Units are metres in the robot base frame (y up); the
// base sits on a pedestal, so floor-level things have negative y.

export const BOX = { w: 0.26, h: 0.18, d: 0.2 } as const;
export const PEDESTAL_HEIGHT = 0.6;
export const FLOOR_Y = -PEDESTAL_HEIGHT;

export interface LocationDef extends SceneLocation {
  labelMs: string;
  labelZh: string;
  surface: number;
  slotXZ: [number, number][];
}

const conveyorSlots: [number, number][] = [-0.7, -0.42, -0.14, 0.14, 0.42, 0.7].map((x) => [x, -0.72]);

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
    slotXZ: [
      [-0.15, 0.8],
      [0.15, 0.8],
    ],
  },
];

export const LOCATION_BY_ID = new Map(LOCATIONS.map((l) => [l.id, l]));

export const BIN = { center: [0, 0.8] as [number, number], size: [0.66, 0.34], wallTop: -0.12 };
export const PALLET_SIZE = [0.62, 0.5] as const;

export interface BoxState {
  id: string;
  color: Color;
  location: string;
  slot: number;
  layer: number;
}

const INITIAL: [string, Color][] = [
  ["box_r1", "red"],
  ["box_b1", "blue"],
  ["box_r2", "red"],
  ["box_y1", "yellow"],
  ["box_r3", "red"],
  ["box_b2", "blue"],
];

export interface Aabb {
  min: [number, number, number];
  max: [number, number, number];
}

export class CellState {
  readonly boxes: Map<string, BoxState>;

  constructor(boxes: BoxState[]) {
    this.boxes = new Map(boxes.map((b) => [b.id, { ...b }]));
  }

  static initial(): CellState {
    return new CellState(
      INITIAL.map(([id, color], slot) => ({ id, color, location: "conveyor", slot, layer: 0 })),
    );
  }

  clone(): CellState {
    return new CellState([...this.boxes.values()]);
  }

  stack(location: string, slot: number): BoxState[] {
    return [...this.boxes.values()]
      .filter((b) => b.location === location && b.slot === slot)
      .sort((a, b) => a.layer - b.layer);
  }

  isTopmost(id: string): boolean {
    const box = this.boxes.get(id);
    if (!box) return false;
    return !this.stack(box.location, box.slot).some((b) => b.layer > box.layer);
  }

  /** Where a box would land. Without a slot, fill the lowest stack first. */
  chooseSlot(location: string, slot?: number): { slot: number; layer: number } | null {
    const loc = LOCATION_BY_ID.get(location);
    if (!loc) return null;
    const height = (s: number) => this.stack(location, s).length;
    if (slot !== undefined) {
      return slot < loc.slots && height(slot) < loc.max_layers ? { slot, layer: height(slot) } : null;
    }
    let best: number | null = null;
    for (let s = 0; s < loc.slots; s++) {
      if (height(s) < loc.max_layers && (best === null || height(s) < height(best))) best = s;
    }
    return best === null ? null : { slot: best, layer: height(best) };
  }

  move(id: string, location: string, slot: number, layer: number): void {
    const box = this.boxes.get(id);
    if (box) Object.assign(box, { location, slot, layer });
  }

  /** Centre of a box resting at (location, slot, layer). */
  static centreAt(location: string, slot: number, layer: number): [number, number, number] {
    const loc = LOCATION_BY_ID.get(location)!;
    const [x, z] = loc.slotXZ[slot];
    return [x, loc.surface + layer * BOX.h + BOX.h / 2, z];
  }

  centre(id: string): [number, number, number] {
    const b = this.boxes.get(id)!;
    return CellState.centreAt(b.location, b.slot, b.layer);
  }

  boxAabb(id: string): Aabb {
    return boxAabbAt(this.centre(id));
  }

  /** Static geometry plus every box except the ones listed. */
  obstacles(except: string[] = []): Aabb[] {
    const out: Aabb[] = [...FIXTURES];
    for (const id of this.boxes.keys()) if (!except.includes(id)) out.push(this.boxAabb(id));
    return out;
  }

  highestTop(except: string[] = []): number {
    return Math.max(BIN.wallTop, ...this.obstacles(except).map((a) => a.max[1]));
  }

  describe(): SceneDescription {
    return {
      cell: "Palletising cell 1: a conveyor of boxes behind the robot, pallet A to its right, pallet B to its left, a reject bin in front.",
      robot: { name: "6-axis collaborative arm", reach_mm: Math.round(REACH * 1000), payload_kg: 10 },
      locations: LOCATIONS.map(({ id, kind, label, slots, max_layers }) => ({
        id,
        kind,
        label,
        slots,
        max_layers,
        fill: Array.from({ length: slots }, (_, s) => this.stack(id, s).length),
      })),
      objects: [...this.boxes.values()].map((b) => ({
        id: b.id,
        kind: "box",
        color: b.color,
        size_mm: [BOX.w * 1000, BOX.h * 1000, BOX.d * 1000],
        at: b.location,
        slot: b.slot,
        layer: b.layer,
      })),
    };
  }
}

export function boxAabbAt([x, y, z]: [number, number, number]): Aabb {
  return {
    min: [x - BOX.w / 2, y - BOX.h / 2, z - BOX.d / 2],
    max: [x + BOX.w / 2, y + BOX.h / 2, z + BOX.d / 2],
  };
}

function slab(cx: number, cz: number, sx: number, sz: number, y0: number, y1: number): Aabb {
  return { min: [cx - sx / 2, y0, cz - sz / 2], max: [cx + sx / 2, y1, cz + sz / 2] };
}

const [binX, binZ] = BIN.center;
const WALL = 0.03;

export const FIXTURES: Aabb[] = [
  slab(0, -0.72, 1.9, 0.46, FLOOR_Y, 0.15), // conveyor
  slab(0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1], FLOOR_Y, -0.45), // pallet A
  slab(-0.72, 0.36, PALLET_SIZE[0], PALLET_SIZE[1], FLOOR_Y, -0.45), // pallet B
  slab(binX, binZ, BIN.size[0], BIN.size[1], FLOOR_Y, -0.53), // bin floor
  slab(binX, binZ - BIN.size[1] / 2, BIN.size[0], WALL, FLOOR_Y, BIN.wallTop),
  slab(binX, binZ + BIN.size[1] / 2, BIN.size[0], WALL, FLOOR_Y, BIN.wallTop),
  slab(binX - BIN.size[0] / 2, binZ, WALL, BIN.size[1], FLOOR_Y, BIN.wallTop),
  slab(binX + BIN.size[0] / 2, binZ, WALL, BIN.size[1], FLOOR_Y, BIN.wallTop),
  slab(0, 0, 0.36, 0.36, FLOOR_Y, 0), // pedestal
];
