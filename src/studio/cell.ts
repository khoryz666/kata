import { ID, partOnly, type Color, type ObjectKind, type SceneDescription, type SceneLocation, type Selector } from "../shared/plan.ts";
import { ARMS, isArmModel, type ArmModel } from "./arms.ts";
import { REACH, axesFromQuat, currentArm, loadArm, quatFromYawAngle, type Quat } from "./kinematics.ts";
import { SCANNER_LIMITS, type ScannerSettings } from "./safety.ts";
export { PAYLOAD_KG } from "./kinematics.ts";

// Palletising and machine-tending cell 1. Units are metres in the robot base
// frame (y up); the base sits on a pedestal, so floor-level things have negative y.

/** A kind of part: its size (w along x, h up, d along z, metres) and mass. */
export interface PartDef {
  w: number;
  h: number;
  d: number;
  kg: number;
  /** How it is drawn; collisions always use the box around it. */
  shape?: "box" | "cylinder";
  /** Colour as #rrggbb. */
  tint?: string;
}

export const BUILTIN_KINDS: Record<string, PartDef> = {
  box: { w: 0.26, h: 0.18, d: 0.2, kg: 4.5 },
  crate: { w: 0.26, h: 0.18, d: 0.2, kg: 14 },
  billet: { w: 0.09, h: 0.14, d: 0.09, kg: 1.2, shape: "cylinder" },
};
/** Every part kind of the cell in use: the built-ins plus the cell's own. Refilled in place by loadCell(). */
export const KINDS: Record<ObjectKind, PartDef> = { ...BUILTIN_KINDS };
export const BOX = BUILTIN_KINDS.box;
export const PEDESTAL_HEIGHT = 0.6;
export const FLOOR_Y = -PEDESTAL_HEIGHT;

export interface LocationDef extends SceneLocation {
  surface: number;
  slotXZ: [number, number][];
  io?: ConveyorIO;
  machine?: MachineIO;
  supply?: SourceDef;
}

/** How the robot starts a machine and hears that it has finished: a digital output and input. */
export interface MachineIO {
  start: number;
  done: number;
}
export const MACHINE_IO: MachineIO = { start: 1, done: 1 };

/** Parts keep arriving at a station: one appears whenever a pick by selector finds it empty. */
export interface SourceDef {
  kind: ObjectKind;
  /** Colours in the order they arrive, repeating. */
  mix?: Color[];
  /** Every nth part arrives damaged. */
  damagedEvery?: number;
}

/** A named digital signal on the controller's standard I/O. */
export interface SignalDef {
  name: string;
  dir: "in" | "out";
  pin: number;
  /** An input from a camera or sensor: on when the part at the pick position is like this. */
  means?: Selector;
}

/** A named point for the tool, metres in the robot base frame (y up). */
export interface WaypointDef {
  name: string;
  at: [number, number, number];
}

/**
 * A conveyor the robot controls: a digital output runs the belt, and a sensor sees a
 * box at the pick position (slot 0). "bridge" means the bridge stands in for the sensor
 * (URSim has none): the program raises output register 64 and waits for input register 64.
 */
export interface ConveyorIO {
  belt: number;
  sensor: number | "bridge";
}

/** The belt runs from the pick end (x0) to an infeed hood (x1); boxes travel towards -x.
 * The hood is well outside the arm's reach, so it is scenery, not a fixture to plan around. */
export const CONVEYOR = { x0: -0.95, x1: 2.45, z: -0.72, width: 0.46, hood: 0.4 };

const conveyorSlots: [number, number][] = [-0.7, -0.42, -0.14, 0.14, 0.42, 0.7].map((x) => [x, CONVEYOR.z]);

export const BIN = { center: [0, 0.8] as [number, number], size: [0.66, 0.34], wallTop: -0.12 };
export const PALLET_SIZE = [0.62, 0.5] as const;
export const PARTS_TABLE = { center: [0.8, -0.2] as [number, number], size: [0.44, 0.44] };
// 0.46 m deep, so its front guard stays clear of the forearm reaching to pallet B's far corner.
export const CNC = { center: [-0.86, -0.23] as [number, number], size: [0.56, 0.46], wallTop: 0.2 };

// A cell is a list of stations around the robot plus what starts on them. -------

export type StationKind = SceneLocation["kind"];

export interface StationDef {
  /** Lower-case id the planner uses, e.g. "pallet_a". */
  id: string;
  kind: StationKind;
  label: string;
  /** Footprint centre (x, z) and size (x, z) in metres, in the robot base frame (y up). */
  center: [number, number];
  size: [number, number];
  /** Height of the surface objects rest on, relative to the robot base (floor is -pedestal). */
  surface: number;
  /** Slot centres (x, z). Without them, slots form a grid of `grid` [columns, rows] over the footprint. */
  slots?: [number, number][];
  grid?: [number, number];
  maxLayers: number;
  accepts: ObjectKind[];
  /** Bins and machines: top of the walls or guarding. */
  wallTop?: number;
  /** Conveyors only: how the robot runs the belt and sees the next box. */
  io?: ConveyorIO;
  /** Machines only: cycle start output and cycle done input (output 1 and input 1 when not given). */
  machine?: MachineIO;
  /** Parts keep arriving here. */
  source?: SourceDef;
}

/**
 * How the cell keeps people away from the moving arm (ISO 10218-2): fixed guards with
 * interlocked doors, a safety scanner doing speed-and-separation monitoring, or a
 * collaborative cell where people work beside the arm (ISO/TS 15066). It's the
 * integrator's statement, which Kata can't see; Kata applies its speed limit.
 */
export type Safeguarding = "fenced" | "scanner" | "collaborative";

export const SAFEGUARDING: Record<Safeguarding, { label: string; maxSpeed: number; help: string }> = {
  fenced: {
    label: "Fenced: guards and interlocked doors",
    maxSpeed: 1000,
    help: "Nobody can reach the arm while it runs; opening a door stops it.",
  },
  scanner: {
    label: "Safety scanner: slows and stops as people approach",
    maxSpeed: 1000,
    help: "A scanner wired to the controller's safety inputs switches it to reduced speed, then stops it.",
  },
  collaborative: {
    label: "Collaborative: people work beside the arm",
    maxSpeed: 250,
    help: "Contact is possible, so programs are capped at 250 mm/s and the force limits of the risk assessment apply (ISO/TS 15066).",
  },
};

export const SAFEGUARDING_KINDS = Object.keys(SAFEGUARDING) as Safeguarding[];

/** A cell's safeguarding; cells saved before it existed are treated as fenced. */
export function safeguardingOf(def: CellDefinition): Safeguarding {
  return def.safeguarding ?? "fenced";
}

export interface CellDefinition {
  v: 1;
  name: string;
  /** The arm this cell is laid out for (UR10e when not given). */
  arm?: ArmModel;
  /** How people are kept safe from the arm (fenced when not given). */
  safeguarding?: Safeguarding;
  /** Scanner cells: the figures its ISO 13855 zones are sized from (safety.ts); missing ones use stated assumptions. */
  scanner?: Partial<ScannerSettings>;
  /** The end effector fitted (the arm's usual one when not given). */
  gripper?: "vacuum" | "fingers";
  /** Part kinds of this cell's own, beside box, crate and billet. */
  parts?: Record<string, PartDef>;
  signals?: SignalDef[];
  waypoints?: WaypointDef[];
  /** One or two sentences the planner reads about the layout. */
  description: string;
  stations: StationDef[];
  objects: ObjectState[];
  /** The Studio's demo cell, drawn with its full scenery. */
  demo?: boolean;
}

/** Slot centres for a station: its own list, or an even grid over its footprint. */
export function stationSlots(st: StationDef): [number, number][] {
  if (st.slots?.length) return st.slots;
  const [cols, rows] = st.grid ?? [1, 1];
  const out: [number, number][] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      out.push([
        st.center[0] - st.size[0] / 2 + (c + 0.5) * (st.size[0] / cols),
        st.center[1] - st.size[1] / 2 + (r + 0.5) * (st.size[1] / rows),
      ]);
    }
  }
  return out;
}

/** Default wall heights above the surface for bins and machine guarding. */
export const WALL_ABOVE = { bin: 0.41, machine: 0.3 } as const;

export function stationWallTop(st: StationDef): number {
  return st.wallTop ?? st.surface + (st.kind === "bin" ? WALL_ABOVE.bin : WALL_ABOVE.machine);
}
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
  /** Turned about the vertical from the station's own orientation, radians. */
  yaw?: number;
  /**
   * Any other way up (on its side, upside down): its whole orientation as a quaternion, heading
   * included, and then yaw is unused. Always one of its own faces down (see snapRest).
   */
  turn?: Quat;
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

const DEMO_DESCRIPTION =
  "Cell 1: a conveyor of boxes behind the robot, pallet A to its right, pallet B to its left, a reject bin in front, " +
  "a CNC machine back-left and a parts table of aluminium billets back-right. A camera at the conveyor flags damaged boxes.";

/** The Studio's demo cell: palletising and machine tending. */
export const DEFAULT_CELL: CellDefinition = {
  v: 1,
  name: "Cell 1",
  description: DEMO_DESCRIPTION,
  demo: true,
  // The Studio models its scanner zones: reduced speed, then a protective stop.
  safeguarding: "scanner",
  // What the camera at the pick position tells the controller about each box.
  signals: [
    { name: "box_damaged", dir: "in", pin: 2, means: { condition: "damaged" } },
    { name: "box_red", dir: "in", pin: 3, means: { color: "red" } },
    { name: "box_yellow", dir: "in", pin: 4, means: { color: "yellow" } },
    { name: "box_blue", dir: "in", pin: 5, means: { color: "blue" } },
    { name: "box_green", dir: "in", pin: 6, means: { color: "green" } },
  ],
  stations: [
    {
      id: "conveyor", kind: "conveyor", label: "Conveyor",
      center: [(CONVEYOR.x0 + CONVEYOR.x1) / 2, CONVEYOR.z], size: [CONVEYOR.x1 - CONVEYOR.x0, CONVEYOR.width],
      surface: 0.15, slots: conveyorSlots, maxLayers: 1, accepts: ["box", "crate"],
      // Production: boxes keep coming out of the infeed hood, one in nine of them damaged.
      source: { kind: "box", mix: ["red", "blue", "yellow", "red", "green", "blue"], damagedEvery: 9 },
    },
    {
      id: "pallet_a", kind: "pallet", label: "Pallet A",
      center: [0.72, 0.36], size: [PALLET_SIZE[0], PALLET_SIZE[1]], surface: -0.45, maxLayers: 4, accepts: ["box", "crate"],
      // 250 mm apart across the gripper, so its open fingers clear the next stack.
      slots: [[0.58, 0.25], [0.86, 0.25], [0.58, 0.5], [0.86, 0.5]],
    },
    {
      id: "pallet_b", kind: "pallet", label: "Pallet B",
      center: [-0.72, 0.36], size: [PALLET_SIZE[0], PALLET_SIZE[1]], surface: -0.45, maxLayers: 4, accepts: ["box", "crate"],
      slots: [[-0.58, 0.25], [-0.86, 0.25], [-0.58, 0.5], [-0.86, 0.5]],
    },
    {
      id: "reject_bin", kind: "bin", label: "Reject bin",
      center: BIN.center, size: [BIN.size[0], BIN.size[1]], surface: -0.53, wallTop: BIN.wallTop, maxLayers: 2, accepts: ["box", "billet"],
      slots: [[-0.15, 0.8], [0.15, 0.8]],
    },
    {
      id: "parts_table", kind: "table", label: "Parts table",
      center: PARTS_TABLE.center, size: [PARTS_TABLE.size[0], PARTS_TABLE.size[1]], surface: -0.15, maxLayers: 1, accepts: ["billet"],
      slots: [[0.67, -0.3], [0.8, -0.3], [0.93, -0.3], [0.67, -0.1], [0.8, -0.1], [0.93, -0.1]],
    },
    {
      id: "cnc", kind: "machine", label: "CNC machine",
      center: CNC.center, size: [CNC.size[0], CNC.size[1]], surface: -0.1, wallTop: CNC.wallTop, maxLayers: 1, accepts: ["billet"],
      slots: [CNC.center],
    },
  ],
  objects: INITIAL,
};

/**
 * A UR3e machine-tending bench. The arm sits on a riser 25 cm above the bench so it can
 * carry a billet over everything within its 0.5 m reach; boxes are too heavy for it.
 */
export const BENCH_CELL: CellDefinition = {
  v: 1,
  name: "Bench cell (UR3e)",
  arm: "UR3e",
  safeguarding: "collaborative",
  description:
    "Bench cell: a UR3e on a riser. A tray of raw aluminium billets back-right, a tray for finished parts front-right, " +
    "a small CNC machine back-left and a reject bin front-left.",
  stations: [
    {
      // "parts_table", like cell 1's, so the offline planner tends the CNC here too.
      id: "parts_table", kind: "table", label: "Parts tray",
      // Nests 140 mm apart across the gripper (z), so the open fingers clear the next billet.
      center: [0.27, -0.13], size: [0.2, 0.26], surface: -0.25, maxLayers: 1, accepts: ["billet"],
      slots: [[0.22, -0.2], [0.32, -0.2], [0.22, -0.06], [0.32, -0.06]],
    },
    {
      id: "done_tray", kind: "table", label: "Finished tray",
      center: [0.27, 0.15], size: [0.2, 0.26], surface: -0.25, maxLayers: 1, accepts: ["billet"],
      slots: [[0.22, 0.08], [0.32, 0.08], [0.22, 0.22], [0.32, 0.22]],
    },
    {
      id: "cnc", kind: "machine", label: "CNC machine",
      // Deep enough inside the guard for the open fingers.
      center: [-0.3, -0.08], size: [0.2, 0.22], surface: -0.25, wallTop: -0.13, maxLayers: 1, accepts: ["billet"],
      slots: [[-0.3, -0.08]],
    },
    {
      id: "reject_bin", kind: "bin", label: "Reject bin",
      center: [-0.24, 0.2], size: [0.26, 0.22], surface: -0.36, wallTop: -0.24, maxLayers: 1, accepts: ["billet"],
      slots: [[-0.3, 0.2], [-0.18, 0.2]],
    },
  ],
  objects: [
    { id: "billet_1", kind: "billet", location: "parts_table", slot: 0, layer: 0 },
    { id: "billet_2", kind: "billet", location: "parts_table", slot: 1, layer: 0 },
    { id: "billet_3", kind: "billet", location: "parts_table", slot: 2, layer: 0 },
    { id: "billet_4", kind: "billet", location: "parts_table", slot: 3, layer: 0 },
  ],
};

// The current cell. These containers are filled in place by loadCell(), so modules
// that imported them always see the cell in use.
export const LOCATIONS: LocationDef[] = [];
export const LOCATION_BY_ID = new Map<string, LocationDef>();
export const FIXTURES: Aabb[] = [];
let current: CellDefinition = DEFAULT_CELL;

export function currentCell(): CellDefinition {
  return current;
}

/** Makes this cell the one every planner, simulator and scene function uses. */
export function loadCell(def: CellDefinition): void {
  current = def;
  loadArm(def.arm ?? "UR10e", def.gripper);
  for (const k of Object.keys(KINDS)) delete KINDS[k];
  Object.assign(KINDS, BUILTIN_KINDS, def.parts ?? {});
  LOCATIONS.length = 0;
  LOCATION_BY_ID.clear();
  for (const st of def.stations) {
    const slotXZ = stationSlots(st);
    const loc: LocationDef = {
      id: st.id,
      kind: st.kind,
      label: st.label,
      surface: st.surface,
      slots: slotXZ.length,
      max_layers: st.maxLayers,
      accepts: st.accepts,
      slotXZ,
      ...(st.io ? { io: st.io } : {}),
      ...(st.kind === "machine" ? { machine: st.machine ?? MACHINE_IO } : {}),
      ...(st.source ? { supply: st.source, source: st.source.kind } : {}),
    };
    LOCATIONS.push(loc);
    LOCATION_BY_ID.set(loc.id, loc);
  }
  FIXTURES.length = 0;
  const mount = currentArm().pedestal;
  FIXTURES.push(
    ...def.stations.flatMap((st) => stationFixtures(st).map((a) => ({ ...a, name: st.label }))),
    { ...slab(0, 0, mount, mount, FLOOR_Y, 0), name: "the pedestal" },
  );
}

export interface Aabb {
  min: [number, number, number];
  max: [number, number, number];
  /** Stands beside the arm's path (a machine's column and spindle head): it blocks moves but doesn't set the carry height. */
  beside?: boolean;
  /** What it is, for saying what the arm ran into: a station's label or an object's id. */
  name?: string;
}

/** How far a slot is from the robot's base axis, m. */
function reachOut(location: string, slot: number): number {
  const [x, z] = LOCATION_BY_ID.get(location)!.slotXZ[slot];
  return Math.hypot(x, z);
}

export class CellState {
  readonly objects: Map<string, ObjectState>;
  /** The program's counters, and (names starting with _) how many parts each source has supplied. */
  readonly counters: Map<string, number>;

  constructor(objects: ObjectState[], counters?: Map<string, number>) {
    this.objects = new Map(objects.map((o) => [o.id, { ...o }]));
    this.counters = new Map(counters);
  }

  /** What starts in the current cell. */
  static initial(): CellState {
    return new CellState(current.objects);
  }

  clone(): CellState {
    return new CellState([...this.objects.values()], this.counters);
  }

  /** The next part arrives at a station that has a source. Null when there's no source or no room. */
  supply(location: string): ObjectState | null {
    const loc = LOCATION_BY_ID.get(location);
    const src = loc?.supply;
    if (!loc || !src) return null;
    const here = [...this.objects.values()].filter((o) => o.location === location);
    // A belt queues parts from the pick end; anything else takes its lowest free slot.
    const at = loc.kind === "conveyor" ? (here.length < loc.slots ? { slot: here.length, layer: 0 } : null) : this.chooseSlot(location);
    if (!at) return null;
    const n = this.counters.get(`_${location}`) ?? 0;
    this.counters.set(`_${location}`, n + 1);
    let i = n + 1;
    while (this.objects.has(`${location}_n${i}`)) i++;
    const part: ObjectState = {
      id: `${location}_n${i}`,
      kind: src.kind,
      location,
      ...at,
      ...(src.mix?.length ? { color: src.mix[n % src.mix.length] } : src.kind === "box" ? { color: "red" as Color } : {}),
      ...(src.damagedEvery && (n + 1) % src.damagedEvery === 0 ? { damaged: true } : {}),
    };
    this.objects.set(part.id, part);
    return part;
  }

  /** A station is exchanged: a full pallet for an empty one, or a tray for a freshly loaded one (its starting parts). */
  swap(location: string): void {
    for (const o of [...this.objects.values()]) if (o.location === location) this.objects.delete(o.id);
    for (const o of current.objects) {
      if (o.location !== location) continue;
      let id = o.id;
      for (let i = 2; this.objects.has(id); i++) id = `${o.id}_${i}`;
      this.objects.set(id, { ...o, id });
    }
  }

  /**
   * The cell's state without the objects' names: two states with the same signature look the
   * same to a program, which is how a loop is known to have come back round.
   */
  signature(withCounters = false): string {
    const parts = [...this.objects.values()].map((o) =>
      [o.kind, o.color ?? "", o.location, o.slot, o.layer, o.fragile ? "f" : "", o.damaged ? "d" : "", o.finished ? "m" : "", Math.round((o.yaw ?? 0) * 100),
        o.location === "floor" && o.pose ? o.pose.map((v) => v.toFixed(2)).join(",") : "", o.turn ? o.turn.map((v) => v.toFixed(2)).join(",") : ""].join("|"),
    );
    const counters = [...this.counters.entries()].flatMap(([name, v]) => {
      if (!name.startsWith("_")) return withCounters ? [`${name}=${v}`] : [];
      const src = LOCATION_BY_ID.get(name.slice(1))?.supply;
      const cycle = Math.max(1, src?.mix?.length ?? 1) * Math.max(1, src?.damagedEvery ?? 1);
      return [`${name}=${v % cycle}`];
    });
    return [...parts.sort(), ...counters.sort()].join(";");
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
      // Lowest stack first; between equal stacks, the one farthest from the robot, so the arm
      // never reaches down past a taller stack nearer to it (pallets are built back to front).
      if (best === null || height(s) < height(best) || (height(s) === height(best) && reachOut(location, s) > reachOut(location, best))) best = s;
    }
    return best === null ? null : { slot: best, layer: height(best) };
  }

  move(id: string, location: string, slot: number, layer: number, yaw = 0, turn?: Quat): void {
    const o = this.objects.get(id);
    if (!o) return;
    Object.assign(o, { location, slot, layer });
    if (yaw && !turn) o.yaw = yaw;
    else delete o.yaw;
    if (turn) o.turn = turn;
    else delete o.turn;
    delete o.pose;
  }

  /** Leave an object lying on the floor. */
  drop(id: string, pose: [number, number, number, number, number, number, number]): void {
    const o = this.objects.get(id);
    if (o) {
      Object.assign(o, { location: "floor", slot: -1, layer: 0, pose });
      delete o.turn;
    }
  }

  finish(id: string): void {
    const o = this.objects.get(id);
    if (o) o.finished = true;
  }

  /** Centre of an object of this kind resting at (location, slot, layer). */
  static centreAt(location: string, slot: number, layer: number, kind: ObjectKind = "box"): [number, number, number] {
    const loc = LOCATION_BY_ID.get(location)!;
    const [x, z] = loc.slotXZ[slot];
    const h = (KINDS[kind] ?? BOX).h;
    return [x, loc.surface + layer * h + h / 2, z];
  }

  centre(id: string): [number, number, number] {
    const o = this.objects.get(id)!;
    if (o.location === "floor" && o.pose) return [o.pose[0], o.pose[1], o.pose[2]];
    return this.centreOn(o.location, o.slot, o.layer, o.kind, extentsOf(o)[1]);
  }

  /**
   * Centre of a part of this kind standing `up` tall at (location, slot, layer), on whatever is
   * under it there. A stack of one kind, all upright, is layer × height, as it always was.
   */
  centreOn(location: string, slot: number, layer: number, kind: ObjectKind, up = (KINDS[kind] ?? BOX).h): [number, number, number] {
    const below = this.stack(location, slot).filter((b) => b.layer < layer);
    const h = (KINDS[kind] ?? BOX).h;
    if (up === h && below.every((b) => b.kind === kind && !b.turn)) return CellState.centreAt(location, slot, layer, kind);
    const loc = LOCATION_BY_ID.get(location)!;
    const [x, z] = loc.slotXZ[slot];
    return [x, loc.surface + below.reduce((sum, b) => sum + extentsOf(b)[1], 0) + up / 2, z];
  }

  aabb(id: string): Aabb {
    const o = this.objects.get(id)!;
    if (o.turn) {
      const c = this.centre(id);
      const [ex, ey, ez] = extentsOf(o);
      return { min: [c[0] - ex / 2, c[1] - ey / 2, c[2] - ez / 2], max: [c[0] + ex / 2, c[1] + ey / 2, c[2] + ez / 2], name: id };
    }
    return { ...aabbAt(this.centre(id), o.kind, o.yaw ?? 0), name: id };
  }

  /** Static geometry plus every object except the ones listed. */
  obstacles(except: string[] = []): Aabb[] {
    const out: Aabb[] = [...FIXTURES];
    for (const id of this.objects.keys()) if (!except.includes(id)) out.push(this.aabb(id));
    return out;
  }

  highestTop(except: string[] = []): number {
    return Math.max(FLOOR_Y, ...this.obstacles(except).filter((a) => !a.beside).map((a) => a.max[1]));
  }

  describe(): SceneDescription {
    return {
      cell: current.description,
      robot: {
        name: `Universal Robots ${currentArm().model}, 6-axis collaborative arm`,
        reach_mm: Math.round(REACH * 1000),
        payload_kg: currentArm().payload,
        gripper: currentArm().gripper.kind === "vacuum" ? "vacuum plate (lifts by the top face)" : `two fingers, opening ${Math.round(currentArm().gripper.open * 1000)} mm`,
      },
      parts: Object.fromEntries(Object.entries(KINDS).map(([k, p]) => [k, { size_mm: [mm(p.w), mm(p.h), mm(p.d)] as [number, number, number], weight_kg: p.kg }])),
      ...(current.signals?.length ? { signals: current.signals.map(({ name, dir, means }) => ({ name, dir, ...(means ? { means } : {}) })) } : {}),
      ...(current.waypoints?.length ? { waypoints: current.waypoints.map((w) => w.name) } : {}),
      safeguarding: safeguardingOf(current),
      ...([...this.counters.keys()].some((k) => !k.startsWith("_"))
        ? { counters: Object.fromEntries([...this.counters].filter(([k]) => !k.startsWith("_"))) }
        : {}),
      locations: LOCATIONS.map(({ id, kind, label, slots, max_layers, accepts }) => ({
        id,
        kind,
        label,
        slots,
        max_layers,
        accepts,
        fill: Array.from({ length: slots }, (_, s) => this.stack(id, s).length),
        ...(LOCATION_BY_ID.get(id)?.io ? { fed: true } : {}),
        ...(LOCATION_BY_ID.get(id)?.supply ? { source: LOCATION_BY_ID.get(id)!.supply!.kind } : {}),
      })),
      objects: [...this.objects.values()].map((o) => {
        const k = KINDS[o.kind] ?? BOX;
        return {
          id: o.id,
          kind: o.kind,
          ...(o.color ? { color: o.color } : {}),
          size_mm: [mm(k.w), mm(k.h), mm(k.d)],
          weight_kg: k.kg,
          at: o.location === "floor" && o.pose ? restingIn(o.pose) : o.location,
          slot: o.slot,
          layer: o.layer,
          ...(o.fragile ? { fragile: true } : {}),
          ...(o.turn ? { lying: lyingOf(o.turn) } : {}),
          ...(o.kind === "box" ? { condition: o.damaged ? ("damaged" as const) : ("ok" as const) } : {}),
          ...(o.kind !== "box" && o.kind !== "crate" ? { state: o.finished ? ("finished" as const) : ("raw" as const) } : {}),
          ...(o.location === "floor" && o.pose ? { within_reach: isGrabbable(o.pose) } : {}),
        };
      }),
    };
  }
}

const mm = (m: number) => Math.round(m * 1000);

/** A part's orientation as a quaternion: its turn, or its heading about the vertical. */
export function partQuat(o: Pick<ObjectState, "yaw" | "turn">): Quat {
  return o.turn ?? quatFromYawAngle(o.yaw ?? 0);
}

/** How far a part of this kind turned this way reaches along x, y (up) and z: the box around it. */
export function extentsFor(kind: ObjectKind, q: Quat): [number, number, number] {
  const { w, h, d } = KINDS[kind] ?? BOX;
  const [ax, ay, az] = axesFromQuat(q);
  return [0, 1, 2].map((i) => Math.abs(ax[i]) * w + Math.abs(ay[i]) * h + Math.abs(az[i]) * d) as [number, number, number];
}

export function extentsOf(o: Pick<ObjectState, "kind" | "yaw" | "turn">): [number, number, number] {
  if (!o.turn) {
    const b = aabbAt([0, 0, 0], o.kind, o.yaw ?? 0);
    return [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
  }
  return extentsFor(o.kind, o.turn);
}

/** Which way up a turned part lies, in words for the planner. */
function lyingOf(turn: Quat): "upside down" | "on its side" {
  return axesFromQuat(turn)[1][1] < -0.5 ? "upside down" : "on its side";
}

/** The box around a part of this kind centred here; turned about the vertical, it is the box around the turned part. */
export function aabbAt([x, y, z]: [number, number, number], kind: ObjectKind = "box", yaw = 0): Aabb {
  const { w, h, d } = KINDS[kind] ?? BOX;
  const [c, s] = [Math.abs(Math.cos(yaw)), Math.abs(Math.sin(yaw))];
  const hx = (c * w + s * d) / 2;
  const hz = (s * w + c * d) / 2;
  return {
    min: [x - hx, y - h / 2, z - hz],
    max: [x + hx, y + h / 2, z + hz],
  };
}

function slab(cx: number, cz: number, sx: number, sz: number, y0: number, y1: number): Aabb {
  return { min: [cx - sx / 2, y0, cz - sz / 2], max: [cx + sx / 2, y1, cz + sz / 2] };
}

const WALL = 0.03;

/** Where a machine sits: centre, footprint, bed height and the top of its guarding. */
export interface MachineSite {
  cx: number;
  cz: number;
  w: number;
  d: number;
  bed: number;
  wallTop: number;
}

export function machineSite(st: StationDef): MachineSite {
  return { cx: st.center[0], cz: st.center[1], w: st.size[0], d: st.size[1], bed: st.surface, wallTop: stationWallTop(st) };
}

/**
 * The machine's column, spindle head, parked spindle and status light as world boxes.
 * The scene draws them from these same boxes. Takes a machine station or its site.
 */
export function machineParts(at: StationDef | MachineSite): { column: Aabb; head: Aabb; spindle: Aabb; light: Aabb } {
  const { cx, cz, w, d, bed, wallTop } = "center" in at ? machineSite(at) : at;
  // Column, head and spindle are drawn for a 0.56 m machine and scale with smaller ones.
  const k = Math.min(1, w / 0.56);
  const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number): Aabb => ({
    min: [x - hx, y - hy, z - hz],
    max: [x + hx, y + hy, z + hz],
  });
  // Parked high at the column, like a machining centre's head with the table out for loading: its front
  // stays over the back wall (spindle just inside the guard) and at least 70 mm behind the vise, so the
  // gripper drops straight in and loads swinging past the machine clear it.
  const headX = Math.min(cx - 0.07, cx - w / 2 + 0.05) - 0.12 * k;
  const headY = bed + 0.8 * k;
  // The status light sits on the front corner post, sized to the machine.
  const s = Math.max(k, 0.5);
  const postX = cx + w / 2 - 0.012;
  const postZ = cz - d / 2 + 0.012;
  const lightBase = wallTop + 0.012;
  return {
    column: { ...box(cx - w / 2 - 0.07 * k, bed + (0.475 - 0.1) * k, cz, 0.07 * k, 0.475 * k, (d * 0.7) / 2), beside: true },
    head: { ...box(headX, headY, cz, 0.12 * k, 0.04 * k, 0.05 * k), beside: true },
    spindle: { ...box(headX + 0.08 * k, headY - 0.13 * k, cz, 0.03 * k, 0.09 * k, 0.03 * k), beside: true },
    light: {
      min: [postX - 0.022 * s, lightBase, postZ - 0.022 * s],
      max: [postX + 0.022 * s, lightBase + 0.08 * s, postZ + 0.022 * s],
    },
  };
}

/** Collision boxes for one station: its body up to the surface, plus walls for bins and machines. */
export function stationFixtures(st: StationDef): Aabb[] {
  const [cx, cz] = st.center;
  const [w, d] = st.size;
  const body = slab(cx, cz, w, d, FLOOR_Y, st.surface);
  if (st.kind !== "bin" && st.kind !== "machine") return [body];
  // Bin walls stand on the floor; machine guarding stands on the bed.
  const y0 = st.kind === "bin" ? FLOOR_Y : st.surface;
  const top = stationWallTop(st);
  const boxes = [
    body,
    slab(cx, cz - d / 2, w, WALL, y0, top),
    slab(cx, cz + d / 2, w, WALL, y0, top),
    slab(cx - w / 2, cz, WALL, d, y0, top),
    slab(cx + w / 2, cz, WALL, d, y0, top),
  ];
  if (st.kind === "machine") {
    const parts = machineParts(st);
    boxes.push(parts.column, parts.head, parts.spindle, parts.light);
  }
  return boxes;
}

loadCell(DEFAULT_CELL);

/** A loose object can be picked if it's upright (within about 15°) and in reach. */
export function isGrabbable(pose: number[]): boolean {
  const [x, , z, qx, , qz] = pose;
  const up = 1 - 2 * (qx * qx + qz * qz);
  // Square to the gripper too (boxes are symmetric under a half turn).
  const [, , , , qy, , qw] = pose;
  const yaw = 2 * Math.atan2(qy, qw);
  const r = Math.hypot(x, z);
  return up > 0.96 && Math.cos(2 * yaw) > 0.9 && r < REACH - 0.15 && r > currentArm().minRadius + 0.05;
}

/** Name the place a loose object ended up in, if it landed in one. */
export function restingIn(pose: number[]): string {
  const [x, , z] = pose;
  const inside = (cx: number, cz: number, w: number, d: number) => Math.abs(x - cx) < w / 2 && Math.abs(z - cz) < d / 2;
  const hit = current.stations.find((st) => (st.kind === "bin" || st.kind === "pallet") && inside(st.center[0], st.center[1], st.size[0], st.size[1]));
  return hit?.id ?? "floor";
}

// Validation: the editor shows these errors, and the server refuses to plan with a
// cell that has any (cells are stored by browsers, so treat them as untrusted).

const KIND_NAMES = ["conveyor", "pallet", "bin", "table", "machine"] as const;
const TINT = /^#[0-9a-f]{6}$/i;
const COLOURS = ["red", "blue", "yellow", "green"];
const finite = (n: unknown, lo: number, hi: number): n is number => typeof n === "number" && Number.isFinite(n) && n >= lo && n <= hi;
const pair = (v: unknown, lo: number, hi: number): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => finite(n, lo, hi));
const triple = (v: unknown, lo: number, hi: number): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => finite(n, lo, hi));

export function validateCell(raw: unknown): { cell: CellDefinition | null; errors: string[] } {
  const errors: string[] = [];
  const def = (raw ?? {}) as Partial<CellDefinition>;
  if (typeof def.name !== "string" || !def.name.trim() || def.name.length > 80) errors.push("Give the cell a name (up to 80 characters).");
  if (typeof def.description !== "string" || def.description.length > 400) errors.push("The description must be at most 400 characters.");
  if (def.arm !== undefined && !isArmModel(def.arm)) errors.push(`Choose the arm: ${Object.keys(ARMS).join(", ")}.`);
  if (def.gripper !== undefined && def.gripper !== "vacuum" && def.gripper !== "fingers") errors.push("Choose the gripper: vacuum or fingers.");
  const parts: Record<string, PartDef> = {};
  if (def.parts !== undefined) {
    const entries = def.parts && typeof def.parts === "object" ? Object.entries(def.parts) : [];
    if (entries.length > 24) errors.push("At most 24 part kinds of the cell's own.");
    for (const [kind, p] of entries) {
      if (!ID.test(kind) || kind in BUILTIN_KINDS) errors.push(`Part "${kind}": the name must be lower-case letters, digits or _, and not box, crate or billet.`);
      else if (!p || !finite(p.w, 0.005, 1.2) || !finite(p.h, 0.005, 1.2) || !finite(p.d, 0.005, 1.2)) errors.push(`Part "${kind}": each side must be 5 mm to 1.2 m.`);
      else if (!finite(p.kg, 0.01, 100)) errors.push(`Part "${kind}": the weight must be 0.01 to 100 kg.`);
      else if (p.tint !== undefined && !(typeof p.tint === "string" && TINT.test(p.tint))) errors.push(`Part "${kind}": the colour must look like #a1b2c3.`);
      else parts[kind] = { w: p.w, h: p.h, d: p.d, kg: p.kg, ...(p.shape === "cylinder" ? { shape: "cylinder" as const } : {}), ...(p.tint ? { tint: p.tint } : {}) };
    }
  }
  const OBJECT_KINDS = [...Object.keys(BUILTIN_KINDS), ...Object.keys(parts)];
  const signals: SignalDef[] = [];
  if (def.signals !== undefined) {
    const list = Array.isArray(def.signals) ? def.signals : [];
    if (list.length > 16) errors.push("At most 16 named signals.");
    for (const g of list) {
      if (!g || typeof g.name !== "string" || !ID.test(g.name) || signals.some((x) => x.name === g.name)) errors.push(`Signal ${g?.name ?? "?"}: needs a unique lower-case name.`);
      else if (g.dir !== "in" && g.dir !== "out") errors.push(`Signal ${g.name}: choose input or output.`);
      else if (!Number.isInteger(g.pin) || g.pin < 0 || g.pin > 7) errors.push(`Signal ${g.name}: the pin must be 0 to 7.`);
      else if (g.dir === "out" && g.pin === 0) errors.push(`Signal ${g.name}: output 0 is the gripper.`);
      else {
        const means = g.dir === "in" && g.means && typeof g.means === "object" ? partOnly(g.means) : null;
        signals.push({ name: g.name, dir: g.dir, pin: g.pin, ...(means ? { means } : {}) });
      }
    }
  }
  const waypoints: WaypointDef[] = [];
  if (def.waypoints !== undefined) {
    const list = Array.isArray(def.waypoints) ? def.waypoints : [];
    if (list.length > 24) errors.push("At most 24 waypoints.");
    for (const w of list) {
      if (!w || typeof w.name !== "string" || !ID.test(w.name) || waypoints.some((x) => x.name === w.name)) errors.push(`Waypoint ${w?.name ?? "?"}: needs a unique lower-case name.`);
      else if (!triple(w.at, -3, 3)) errors.push(`Waypoint ${w.name}: must be within 3 m of the robot.`);
      else waypoints.push({ name: w.name, at: w.at });
    }
  }
  if (def.safeguarding !== undefined && !SAFEGUARDING_KINDS.includes(def.safeguarding)) errors.push("Choose how the cell is safeguarded: fenced, scanner or collaborative.");
  if (def.scanner !== undefined) {
    if (!def.scanner || typeof def.scanner !== "object") errors.push("The scanner settings are malformed.");
    else
      for (const [key, [lo, hi]] of Object.entries(SCANNER_LIMITS)) {
        const v = (def.scanner as Record<string, unknown>)[key];
        if (v !== undefined && !finite(v, lo, hi)) errors.push(`Scanner: ${key} must be between ${lo} and ${hi}.`);
      }
  }
  const stations = Array.isArray(def.stations) ? def.stations : [];
  // An empty cell is a fair place to start building one from.
  if (stations.length > 24) errors.push("A cell can have at most 24 stations.");
  const slotsOf = new Map<string, { slots: number; layers: number; accepts: ObjectKind[] }>();
  stations.forEach((st, i) => {
    const name = `Station ${i + 1}${typeof st?.label === "string" && st.label ? ` (${st.label})` : ""}`;
    if (!st || typeof st !== "object") return errors.push(`${name} is empty.`);
    if (typeof st.id !== "string" || !ID.test(st.id)) errors.push(`${name}: the id must be lower-case letters, digits or _ and start with a letter.`);
    else if (slotsOf.has(st.id)) errors.push(`${name}: the id "${st.id}" is used twice.`);
    if (!KIND_NAMES.includes(st.kind)) errors.push(`${name}: unknown kind.`);
    if (typeof st.label !== "string" || !st.label.trim() || st.label.length > 40) errors.push(`${name}: give it a label (up to 40 characters).`);
    if (!pair(st.center, -3, 3)) errors.push(`${name}: the position must be within 3 m of the robot.`);
    if (!pair(st.size, 0.1, 4)) errors.push(`${name}: each side must be 0.1 to 4 m.`);
    if (!finite(st.surface, FLOOR_Y, 1.2)) errors.push(`${name}: the surface height must be between the floor (${FLOOR_Y} m) and 1.2 m.`);
    if (st.wallTop !== undefined && !finite(st.wallTop, st.surface, 1.5)) errors.push(`${name}: walls must be above the surface.`);
    if (st.slots !== undefined && (!Array.isArray(st.slots) || !st.slots.length || st.slots.length > 144 || !st.slots.every((s) => pair(s, -3, 3)))) {
      errors.push(`${name}: 1 to 144 slots, each within 3 m.`);
    }
    if (st.slots === undefined && (!Array.isArray(st.grid) || !st.grid.every((n) => Number.isInteger(n) && n >= 1 && n <= 12))) {
      errors.push(`${name}: the slot grid must be 1 to 12 by 1 to 12.`);
    }
    if (!Number.isInteger(st.maxLayers) || st.maxLayers < 1 || st.maxLayers > 12) errors.push(`${name}: 1 to 12 layers.`);
    if (!Array.isArray(st.accepts) || !st.accepts.length || !st.accepts.every((k) => OBJECT_KINDS.includes(k))) errors.push(`${name}: choose what it accepts.`);
    if (st.io !== undefined) {
      // Output 0 is the gripper and 1 starts the CNC; input 1 is the CNC's "done".
      if (st.kind !== "conveyor") errors.push(`${name}: only conveyors have a belt output and sensor.`);
      else if (!Number.isInteger(st.io.belt) || st.io.belt < 2 || st.io.belt > 7) errors.push(`${name}: the belt output must be digital output 2 to 7.`);
      else if (st.io.sensor !== "bridge" && (!Number.isInteger(st.io.sensor) || st.io.sensor < 0 || st.io.sensor > 7 || st.io.sensor === 1)) {
        errors.push(`${name}: the sensor must be digital input 0 or 2 to 7, or simulated by the bridge.`);
      }
    }
    if (st.machine !== undefined) {
      if (st.kind !== "machine") errors.push(`${name}: only machines have cycle start and done signals.`);
      else if (!st.machine || !Number.isInteger(st.machine.start) || st.machine.start < 1 || st.machine.start > 7 || !Number.isInteger(st.machine.done) || st.machine.done < 0 || st.machine.done > 7) {
        errors.push(`${name}: cycle start must be digital output 1 to 7 and cycle done digital input 0 to 7.`);
      }
    }
    if (st.source !== undefined) {
      if (!st.source || !OBJECT_KINDS.includes(st.source.kind)) errors.push(`${name}: its source must supply a known part kind.`);
      else if (Array.isArray(st.accepts) && !st.accepts.includes(st.source.kind)) errors.push(`${name}: it doesn't accept the ${st.source.kind} its source supplies.`);
      else if (st.source.mix !== undefined && (!Array.isArray(st.source.mix) || st.source.mix.length > 12 || !st.source.mix.every((c) => COLOURS.includes(c)))) errors.push(`${name}: unknown colour in its source.`);
      else if (st.source.damagedEvery !== undefined && (!Number.isInteger(st.source.damagedEvery) || st.source.damagedEvery < 2 || st.source.damagedEvery > 1000)) errors.push(`${name}: "damaged every" must be 2 to 1000.`);
    }
    if (typeof st.id === "string" && ID.test(st.id) && !slotsOf.has(st.id) && errors.length === 0) {
      slotsOf.set(st.id, { slots: stationSlots(st).length, layers: st.maxLayers, accepts: st.accepts });
    } else if (typeof st.id === "string") slotsOf.set(st.id, { slots: 0, layers: 0, accepts: [] });
  });

  const objects = Array.isArray(def.objects) ? def.objects : [];
  if (objects.length > 200) errors.push("At most 200 starting objects.");
  const ids = new Set<string>();
  const filled = new Map<string, number>();
  for (const o of objects) {
    if (!o || typeof o.id !== "string" || !ID.test(o.id) || ids.has(o.id)) {
      errors.push(`Object ${o?.id ?? "?"}: needs a unique lower-case id.`);
      continue;
    }
    ids.add(o.id);
    const at = slotsOf.get(o.location);
    if (!OBJECT_KINDS.includes(o.kind)) errors.push(`Object ${o.id}: unknown kind.`);
    else if (o.color !== undefined && !COLOURS.includes(o.color)) errors.push(`Object ${o.id}: unknown colour.`);
    else if (!at) errors.push(`Object ${o.id}: station "${o.location}" doesn't exist.`);
    else if (!at.accepts.includes(o.kind)) errors.push(`Object ${o.id}: ${o.location} doesn't accept a ${o.kind}.`);
    else if (!Number.isInteger(o.slot) || o.slot < 0 || o.slot >= at.slots) errors.push(`Object ${o.id}: slot out of range.`);
    else {
      const key = `${o.location}/${o.slot}`;
      const layer = filled.get(key) ?? 0;
      if (o.layer !== layer) errors.push(`Object ${o.id}: layers in a slot must start at 0 and have no gaps.`);
      else if (layer >= at.layers) errors.push(`Object ${o.id}: that slot is already full.`);
      filled.set(key, layer + 1);
    }
  }
  if (errors.length) return { cell: null, errors };
  const cell: CellDefinition = {
    v: 1,
    name: def.name!.trim(),
    description: def.description!.trim(),
    ...(def.arm ? { arm: def.arm } : {}),
    ...(def.gripper ? { gripper: def.gripper } : {}),
    ...(def.safeguarding ? { safeguarding: def.safeguarding } : {}),
    ...(def.scanner ? { scanner: def.scanner } : {}),
    ...(Object.keys(parts).length ? { parts } : {}),
    ...(signals.length ? { signals } : {}),
    ...(waypoints.length ? { waypoints } : {}),
    stations: stations.map((st) => ({
      id: st.id, kind: st.kind, label: st.label.trim(), center: st.center, size: st.size, surface: st.surface,
      ...(st.slots ? { slots: st.slots } : { grid: st.grid }),
      ...(st.wallTop !== undefined ? { wallTop: st.wallTop } : {}),
      maxLayers: st.maxLayers, accepts: st.accepts,
      ...(st.io ? { io: { belt: st.io.belt, sensor: st.io.sensor } } : {}),
      ...(st.machine ? { machine: { start: st.machine.start, done: st.machine.done } } : {}),
      ...(st.source ? { source: { kind: st.source.kind, ...(st.source.mix?.length ? { mix: st.source.mix } : {}), ...(st.source.damagedEvery ? { damagedEvery: st.source.damagedEvery } : {}) } } : {}),
    })),
    objects: objects.map((o) => ({
      id: o.id, kind: o.kind, location: o.location, slot: o.slot, layer: o.layer,
      ...(o.color ? { color: o.color } : {}),
      ...(o.fragile ? { fragile: true } : {}),
      ...(o.damaged ? { damaged: true } : {}),
      ...(finite(o.yaw, -Math.PI, Math.PI) && o.yaw !== 0 ? { yaw: o.yaw } : {}),
    })),
  };
  return { cell, errors: [] };
}

// Conveyors: slot 0 is the pick position; the belt carries boxes towards it (-x).

/** The belt advances until the boxes on it close up towards slot 0. Returns who moved where. */
export function compactConveyor(state: CellState, stationId: string): { id: string; fromSlot: number; toSlot: number }[] {
  const queue = [...state.objects.values()].filter((o) => o.location === stationId).sort((a, b) => a.slot - b.slot);
  const moves: { id: string; fromSlot: number; toSlot: number }[] = [];
  queue.forEach((o, i) => {
    if (o.slot !== i) moves.push({ id: o.id, fromSlot: o.slot, toSlot: i });
    o.slot = i;
    o.layer = 0;
  });
  return moves;
}

/**
 * Someone puts boxes on the infeed end and the belt brings everything forward.
 * Returns each box that moved, the x it rode in from, and how much belt passes
 * before it sets off, ready for CellScene.arrive().
 */
export function feedConveyor(
  state: CellState,
  stationId: string,
  count: number,
  colour: Color | "mixed",
): { id: string; fromX: number; lead: number }[] {
  const loc = LOCATION_BY_ID.get(stationId);
  const st = current.stations.find((s) => s.id === stationId);
  if (!loc || !st || loc.kind !== "conveyor") return [];
  const rides = compactConveyor(state, stationId).map((m) => ({ id: m.id, fromX: loc.slotXZ[m.fromSlot][0], lead: 0 }));
  const queued = [...state.objects.values()].filter((o) => o.location === stationId).length;
  const infeedX = st.center[0] + st.size[0] / 2 - 0.2;
  const colours: Color[] = ["red", "blue", "yellow", "green"];
  // What this belt carries: its source's part, else boxes if it takes them, else the first part it takes.
  const kind = st.source?.kind ?? (st.accepts.includes("box") ? "box" : st.accepts[0]);
  if (!kind) return [];
  let n = 0;
  for (let slot = queued; slot < loc.slots && n < count; slot++, n++) {
    let i = 1;
    while (state.objects.has(`${stationId}_f${i}`)) i++;
    const id = `${stationId}_f${i}`;
    state.objects.set(id, {
      id,
      kind,
      ...(kind === "box" ? { color: colour === "mixed" ? colours[(i + slot) % colours.length] : colour } : {}),
      location: stationId,
      slot,
      layer: 0,
    });
    rides.push({ id, fromX: infeedX, lead: n * 0.3 });
  }
  return rides;
}
