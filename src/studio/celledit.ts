import { ID, type CellEdit, type Color, type Selector } from "../shared/plan.ts";
import { ARMS, isArmModel, type ArmModel, type ArmSpec } from "./arms.ts";
import {
  BUILTIN_KINDS,
  FLOOR_Y,
  WALL_ABOVE,
  stationFixtures,
  stationSlots,
  validateCell,
  type CellDefinition,
  type ObjectState,
  type PartDef,
  type SignalDef,
  type StationDef,
  type StationKind,
  type WaypointDef,
} from "./cell.ts";
import { armBoxes, currentArm, loadArm, orientedOverlaps, solveIK, type Joints } from "./kinematics.ts";

// Applies the planner's cell edits (plan.ts `CellEdit`) to a cell definition and lays new
// stations out around the arm, so the planner only has to say "a pallet on the left".

export interface EditResult {
  /** The new cell; the input `def` unchanged if nothing could be applied. */
  cell: CellDefinition;
  /** One short plain-English line per edit that took effect. */
  applied: string[];
  /** One short plain-English line per edit that didn't, saying why. */
  refused: string[];
}

type Edit<K extends CellEdit["edit"]> = Extract<CellEdit, { edit: K }>;
/** `cell` replaces the working cell (new_cell); `note` is something that was left out. */
type Outcome = { done: string; cell?: CellDefinition; note?: string } | { fail: string };

const ok = (done: string): Outcome => ({ done });
const no = (fail: string): Outcome => ({ fail });

const DEFAULT_ARM: ArmModel = "UR10e";
/** Edits that change what the demo flag's hand-built scenery would have to show. */
const CHANGES_SCENERY = new Set<CellEdit["edit"]>(["set_arm", "define_part", "add_station", "move_station", "resize_station", "remove_station"]);

const COLOUR_HEX: Record<string, string> = {
  red: "#d32f2f", blue: "#1976d2", yellow: "#fbc02d", green: "#388e3c", orange: "#f57c00", white: "#f5f5f5",
  black: "#212121", grey: "#9e9e9e", gray: "#9e9e9e", silver: "#c0c0c0", brown: "#795548", purple: "#7b1fa2",
};

const mm = (m: number) => Math.round(m * 1000);
const roundMm = (v: number) => Math.round(v * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const titleCase = (id: string) => id.split("_").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const armOf = (cell: CellDefinition): ArmSpec => ARMS[cell.arm ?? DEFAULT_ARM];
const knownKinds = (cell: CellDefinition): string[] => [...Object.keys(BUILTIN_KINDS), ...Object.keys(cell.parts ?? {})];
const partOf = (cell: CellDefinition, kind: string): PartDef => cell.parts?.[kind] ?? BUILTIN_KINDS[kind];

// Where things are, in words -------------------------------------------------

const SECTORS = ["right", "front-right", "front", "front-left", "left", "back-left", "back", "back-right"];

/** Where a point is, in words: "right", "back-left", "front"… from its (x, z). */
export function bearingWords(x: number, z: number): string {
  if (Math.hypot(x, z) < 0.05) return "centre";
  const deg = (Math.atan2(z, x) * 180) / Math.PI;
  return SECTORS[Math.round(((deg + 360) % 360) / 45) % 8];
}

/** A bearing in degrees (right 0, front 90, left 180, back 270) from plain words in English, Malay or Chinese; null when there is none. */
function parseBearing(text: string): number | null {
  const t = text.toLowerCase();
  let x = 0;
  let z = 0;
  if (/right|kanan|右/.test(t)) x += 1;
  if (/left|kiri|左/.test(t)) x -= 1;
  if (/front|depan|前/.test(t)) z += 1;
  if (/back|behind|belakang|后|後/.test(t)) z -= 1;
  if (!x && !z) return null;
  // Adding the unit vectors averages the words the right way round ("back-right" is 315°, not 135°).
  return ((Math.atan2(z, x) * 180) / Math.PI + 360) % 360;
}

/** One or two sentences (max 400 chars) describing the cell for the planner: its arm and where each station is. */
export function describeCell(def: CellDefinition): string {
  const where = def.stations.map((st) => `${st.label} (${bearingWords(st.center[0], st.center[1])})`);
  let text = `${def.name}: a ${def.arm ?? DEFAULT_ARM} with ${where.length ? where.join(", ") : "no stations yet"}.`;
  const parts = Object.entries(def.parts ?? {});
  if (parts.length) text += ` Parts: ${parts.map(([kind, p]) => `${kind} ${mm(p.w)}×${mm(p.h)}×${mm(p.d)} mm ${p.kg} kg`).join(", ")}.`;
  return text.slice(0, 400);
}

// Layout ---------------------------------------------------------------------

interface Defaults {
  size: [number, number];
  surface: number;
  grid: [number, number];
  layers: number;
}

/** Written for a UR10e (reach 1.3 m). */
const DEFAULTS: Record<StationKind, Defaults> = {
  conveyor: { size: [1.4, 0.46], surface: 0.15, grid: [4, 1], layers: 1 },
  pallet: { size: [0.62, 0.5], surface: -0.45, grid: [2, 2], layers: 4 },
  bin: { size: [0.5, 0.34], surface: -0.53, grid: [2, 1], layers: 2 },
  table: { size: [0.44, 0.44], surface: -0.15, grid: [3, 2], layers: 1 },
  machine: { size: [0.56, 0.46], surface: -0.1, grid: [1, 1], layers: 1 },
};

/** Defaults scaled to the arm's reach; a small arm also sits the bench things higher. */
function defaultsFor(kind: StationKind, arm: ArmSpec): Defaults {
  const d = DEFAULTS[kind];
  if (arm.reach >= 1.2) return d;
  const k = arm.reach / 1.3;
  const bench = arm.reach < 0.9;
  const surface = !bench ? d.surface : kind === "table" || kind === "machine" ? -0.25 : kind === "bin" ? -0.36 : d.surface;
  return { ...d, size: [Math.max(0.2, d.size[0] * k), Math.max(0.2, d.size[1] * k)], surface };
}

/** "boxes", "billets", "1 crate". */
const plural = (kind: string, n: number): string => (n === 1 ? kind : /(s|x|ch|sh)$/.test(kind) ? `${kind}es` : `${kind}s`);

type Rect = [number, number, number, number];
const rectOf = (c: [number, number], s: [number, number], grow = 0): Rect => [c[0] - s[0] / 2 - grow, c[1] - s[1] / 2 - grow, c[0] + s[0] / 2 + grow, c[1] + s[1] / 2 + grow];
const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Clear of the pedestal and of every other station, with a margin round it. */
function isClear(cell: CellDefinition, st: StationDef, arm: ArmSpec, ignore?: string): boolean {
  const mine = rectOf(st.center, st.size, 0.04);
  const half = (arm.pedestal + 0.1) / 2;
  if (overlaps(mine, [-half, -half, half, half])) return false;
  return cell.stations.every((o) => o.id === ignore || !overlaps(mine, rectOf(o.center, o.size)));
}

/** Above a part before the arm comes down on it or after it lifts off (motion.ts CLEARANCE). */
const HOVER = 0.08;
/** Room left between the arm's links and anything else when a station is placed, m. */
const SPARE = 0.03;
type V3 = [number, number, number];

/**
 * How the arm stands to work a station: at each slot, down on a part on the surface, lifted
 * clear above a full stack, and every 25 mm between. Null if any of those is out of reach or
 * under the base. `kind` is the part to be handled; without it, a box if the station takes
 * boxes, else the tallest part it takes. The arm in use (kinematics.ts) must be the cell's.
 */
function workPoses(cell: CellDefinition, st: StationDef, arm: ArmSpec, kind?: string): Joints[] | null {
  const h = kind ? partOf(cell, kind).h : st.accepts.includes("box") ? BUILTIN_KINDS.box.h : Math.max(...st.accepts.map((k) => partOf(cell, k).h));
  // Up clear of the stack, and of the station's own walls with a part in hand.
  const walls = st.kind === "bin" || st.kind === "machine" ? (st.wallTop ?? st.surface + WALL_ABOVE[st.kind]) : st.surface;
  const up = Math.max(st.surface + (st.maxLayers + 1) * h, walls + h) + HOVER;
  const out: Joints[] = [];
  for (const [x, z] of stationSlots(st)) {
    const r = Math.hypot(x, z);
    if (r < arm.minRadius + 0.05 || r > arm.reach - 0.03) return null;
    const low = st.surface + h;
    const steps = Math.max(1, Math.ceil((up - low) / 0.025));
    for (let i = 0; i <= steps; i++) {
      const q = solveIK({ x, y: low + ((up - low) * i) / steps, z, yaw: 0 });
      if (!q) return null;
      out.push(q);
    }
  }
  return out;
}

/**
 * The station as the arm can really use it: stacked only as high as it can reach, and with
 * neither the arm working it running into a neighbour, nor a neighbour's work running into it.
 * `reach` says whether reach was the trouble when the answer is null.
 */
function settle(cell: CellDefinition, st: StationDef, arm: ArmSpec, kind?: string, keepLayers = false): { st: StationDef | null; reach: boolean } {
  let fitted: StationDef | null = null;
  let mine: Joints[] | null = null;
  for (let layers = st.maxLayers; layers >= 1 && !mine; layers--) {
    fitted = layers === st.maxLayers ? st : { ...st, maxLayers: layers };
    mine = workPoses(cell, fitted, arm, kind);
    if (keepLayers) break;
  }
  if (!mine || !fitted) return { st: null, reach: false };
  const others = cell.stations.filter((o) => o.id !== st.id);
  // With room to spare by default: the nearest spot that fits is by its nature one that only just does.
  const touches = (poses: Joints[], fixtures: { min: V3; max: V3 }[], spare = SPARE) =>
    poses.some((q) => armBoxes(q).some((l) => fixtures.some((f) => orientedOverlaps(l, f.min.map((v) => v - spare) as V3, f.max.map((v) => v + spare) as V3))));
  // Its own frame and the arm's pedestal count too: a long belt close in is one the upper arm lies across.
  const half = arm.pedestal / 2;
  const pedestal = { min: [-half, FLOOR_Y, -half] as [number, number, number], max: [half, 0, half] as [number, number, number] };
  const own = stationFixtures(fitted);
  // Inside its own walls the arm works as closely as the simulator allows.
  if (touches(mine, [...others.flatMap(stationFixtures), pedestal]) || touches(mine, own, -0.004)) return { st: null, reach: true };
  for (const o of others) {
    const theirs = workPoses(cell, { ...o, maxLayers: 1 }, arm);
    if (theirs && touches(theirs, own)) return { st: null, reach: true };
  }
  return { st: fitted, reach: true };
}

/**
 * The wanted spot first, then spots ever further from it: turned either way, as far as right
 * round the arm, and moved in or out, nearest first, so a crowded cell still gets the station as
 * close as it can be to where it was asked for.
 */
function spotsFor(deg: number, d: number, reach: number): [number, number][] {
  const out: { at: [number, number]; cost: number }[] = [];
  for (let k = -17; k <= 18; k++) {
    for (let j = -8; j <= 12; j++) {
      const r = d + 0.05 * j;
      if (r < 0.2 || r > reach) continue;
      out.push({ at: [deg + 10 * k, r], cost: Math.abs(k) + Math.abs(j) * 0.8 });
    }
  }
  return out.sort((a, b) => a.cost - b.cost).map((o) => o.at);
}

/** How a station may be fitted in when it doesn't go as first drawn: turned a quarter, or made smaller. */
interface Fit {
  turn?: boolean;
  shrink?: number;
  /** Lower, m: a belt at a UR10e's working height is over a smaller arm's head. */
  drop?: number;
}
const FITS: Fit[] = [
  {}, { turn: true }, { drop: 0.15 }, { drop: 0.3 },
  { shrink: 0.8 }, { shrink: 0.8, turn: true }, { shrink: 0.8, drop: 0.2 },
  { shrink: 0.65 }, { shrink: 0.65, turn: true }, { shrink: 0.65, drop: 0.3 },
];

/**
 * The first spot where `make` gives a station that is in reach and clear of everything else.
 * Close to where it was asked for comes first, in every way the station can be fitted; only
 * then does it wander round the arm.
 */
function findSpot(
  cell: CellDefinition, deg: number, d: number, make: (x: number, z: number, fit: Fit) => StationDef, ignore?: string, fits: Fit[] = [{}],
): { st: StationDef } | { why: string } {
  const arm = armOf(cell);
  let reachable = false;
  const spots = spotsFor(deg, d, arm.reach);
  const near = spots.filter(([a]) => Math.abs(a - deg) <= 20);
  for (const candidates of [near, spots]) {
    for (const fit of fits) {
      for (const [a, r] of candidates) {
        const rad = (a * Math.PI) / 180;
        const made = make(roundMm(r * Math.cos(rad)), roundMm(r * Math.sin(rad)), fit);
        if (!isClear(cell, made, arm, ignore)) {
          reachable ||= workPoses(cell, { ...made, maxLayers: 1 }, arm) !== null;
          continue;
        }
        // A station being moved keeps its layers: there may be things stacked on it.
        const settled = settle(cell, made, arm, undefined, ignore !== undefined);
        reachable ||= settled.reach;
        if (settled.st) return { st: settled.st };
      }
    }
  }
  return { why: reachable ? "there's no room for it there" : `out of the ${cell.arm ?? DEFAULT_ARM}'s reach` };
}

/** What a new station of this kind accepts: what was asked for, else the usual for its kind. */
function acceptsFor(cell: CellDefinition, e: Edit<"add_station">): string[] {
  const known = knownKinds(cell);
  const asked = (e.accepts ?? []).filter((k) => known.includes(k));
  const own = Object.keys(cell.parts ?? {});
  // Tables and machines start out for small parts (a table changes over when something else is
  // put on it, see suit()); everything else takes whatever the cell has.
  const usual = e.kind === "table" || e.kind === "machine" ? ["billet", ...own] : known;
  const accepts = asked.length ? asked : usual;
  return e.source !== undefined && !accepts.includes(e.source) ? [...accepts, e.source] : accepts;
}

function addStation(cell: CellDefinition, e: Edit<"add_station">): Outcome {
  if (!ID.test(e.id)) return no(`"${e.id}" isn't a usable station id (lower-case letters, digits and _)`);
  if (cell.stations.some((s) => s.id === e.id)) return no(`There is already a station called ${e.id}`);
  if (cell.stations.length >= 24) return no("A cell can have at most 24 stations");
  if (e.source !== undefined && !knownKinds(cell).includes(e.source)) return no(`${e.id}: the source part "${e.source}" isn't defined`);
  const arm = armOf(cell);
  const accepts = acceptsFor(cell, e);
  const defaults = defaultsFor(e.kind, arm);
  const label = e.label?.trim() || titleCase(e.id);
  const surface = e.height_mm !== undefined ? clamp(FLOOR_Y + e.height_mm / 1000, FLOOR_Y, 1.2) : defaults.surface;
  const layers = clamp(Math.floor(e.layers ?? defaults.layers), 1, 12);
  // The widest accepted part must fit each grid cell with clearance.
  const pitchX = Math.max(...accepts.map((k) => partOf(cell, k).w)) + 0.03;
  const pitchZ = Math.max(...accepts.map((k) => partOf(cell, k).d)) + 0.05;

  const make = (x: number, z: number, fit: Fit = {}): StationDef => {
    let size: [number, number] = e.size_mm ? [e.size_mm[0] / 1000, e.size_mm[1] / 1000] : defaults.size;
    let grid = defaults.grid;
    if (!e.size_mm) {
      // A pallet is worth having at two parts each way, whatever the arm.
      if (e.kind === "pallet" && !fit.shrink) size = [Math.max(size[0], 2 * pitchX), Math.max(size[1], 2 * pitchZ)];
      if (fit.shrink) size = [size[0] * fit.shrink, size[1] * fit.shrink];
      // The long side goes across the arm's view, so every slot is about as far away: a belt in
      // front runs along x, one off to the side along z.
      const side = Math.abs(x) > Math.abs(z);
      if ((side ? size[0] > size[1] : size[1] > size[0]) !== !!fit.turn) {
        size = [size[1], size[0]];
        grid = [grid[1], grid[0]];
      }
    }
    let cols = clamp(Math.floor(e.cols ?? grid[0]), 1, 12);
    let rows = clamp(Math.floor(e.rows ?? grid[1]), 1, 12);
    if (e.cols === undefined) cols = Math.max(1, Math.min(cols, Math.floor(size[0] / pitchX + 1e-6)));
    else size = [Math.max(size[0], cols * pitchX), size[1]];
    if (e.rows === undefined) rows = Math.max(1, Math.min(rows, Math.floor(size[1] / pitchZ + 1e-6)));
    else size = [size[0], Math.max(size[1], rows * pitchZ)];
    const top = fit.drop && e.height_mm === undefined ? Math.max(FLOOR_Y, roundMm(surface - fit.drop)) : surface;
    // A bin's sides and a machine's guarding are sized for a UR10e too: lower for a smaller arm.
    const walls = (e.kind === "bin" || e.kind === "machine") && arm.reach < 1.2 ? { wallTop: roundMm(top + WALL_ABOVE[e.kind] * (arm.reach / 1.3)) } : {};
    return {
      id: e.id, kind: e.kind, label, center: [x, z],
      size: [Math.min(4, Math.ceil(size[0] * 1000 - 1e-6) / 1000), Math.min(4, Math.ceil(size[1] * 1000 - 1e-6) / 1000)],
      surface: top, ...walls,
      grid: [cols, rows], maxLayers: layers, accepts,
      ...(e.source !== undefined ? { source: { kind: e.source } } : {}),
    };
  };

  const d = e.distance_mm !== undefined ? e.distance_mm / 1000 : 0.58 * arm.reach;
  let deg = 0;
  if (e.where !== undefined) {
    const wanted = parseBearing(e.where);
    if (wanted === null) return no(`${label}: I couldn't tell where "${e.where}" is`);
    deg = wanted;
  } else {
    // Nowhere in particular: the free side, farthest from everything already there.
    let best = -1;
    for (let a = 0; a < 360; a += 45) {
      const x = d * Math.cos((a * Math.PI) / 180);
      const z = d * Math.sin((a * Math.PI) / 180);
      const away = Math.min(Infinity, ...cell.stations.map((s) => Math.hypot(s.center[0] - x, s.center[1] - z)));
      if (away > best) {
        best = away;
        deg = a;
      }
    }
  }
  const found = findSpot(cell, deg, d, make, undefined, e.size_mm ? [{}] : FITS);
  if ("why" in found) return no(`${label}: ${found.why}`);
  cell.stations.push(found.st);
  const [x, z] = found.st.center;
  const landed = bearingWords(x, z);
  // Say so when it could not go on the side asked for.
  const asked = e.where !== undefined ? bearingWords(Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)) : landed;
  return ok(`Added ${label} (${e.kind}), ${landed}, ${roundMm(Math.hypot(x, z))} m from the robot${asked !== landed ? `; there was no room for it on the ${asked}` : ""}`);
}

function moveStation(cell: CellDefinition, e: Edit<"move_station">): Outcome {
  const st = cell.stations.find((s) => s.id === e.id);
  if (!st) return no(`There is no station called ${e.id}`);
  const [ox, oz] = st.center;
  const moved = (x: number, z: number): StationDef => ({
    ...st,
    center: [x, z],
    ...(st.slots ? { slots: st.slots.map(([sx, sz]): [number, number] => [roundMm(sx + x - ox), roundMm(sz + z - oz)]) } : {}),
  });
  let next: StationDef;
  if (e.where !== undefined || e.distance_mm !== undefined) {
    let deg = (Math.atan2(oz, ox) * 180) / Math.PI;
    if (e.where !== undefined) {
      const wanted = parseBearing(e.where);
      if (wanted === null) return no(`${st.label}: I couldn't tell where "${e.where}" is`);
      deg = wanted;
    }
    const d = e.distance_mm !== undefined ? e.distance_mm / 1000 : 0.58 * armOf(cell).reach;
    const found = findSpot(cell, deg, d, moved, st.id);
    if ("why" in found) return no(`${st.label}: ${found.why}`);
    next = found.st;
  } else if (e.dx_mm !== undefined || e.dz_mm !== undefined) {
    next = moved(roundMm(ox + (e.dx_mm ?? 0) / 1000), roundMm(oz + (e.dz_mm ?? 0) / 1000));
    if (!isClear(cell, next, armOf(cell), st.id)) return no(`${st.label}: that would overlap another station or the robot's pedestal`);
  } else return no(`${st.label}: say where to move it or by how much`);
  cell.stations[cell.stations.indexOf(st)] = next;
  return ok(`Moved ${st.label} to the ${bearingWords(next.center[0], next.center[1])}`);
}

function resizeStation(cell: CellDefinition, e: Edit<"resize_station">): Outcome {
  const st = cell.stations.find((s) => s.id === e.id);
  if (!st) return no(`There is no station called ${e.id}`);
  if (!e.size_mm && e.height_mm === undefined && e.cols === undefined && e.rows === undefined && e.layers === undefined) return no(`${st.label}: nothing to change`);
  if (e.size_mm) st.size = [e.size_mm[0] / 1000, e.size_mm[1] / 1000];
  if (e.height_mm !== undefined) {
    const surface = clamp(FLOOR_Y + e.height_mm / 1000, FLOOR_Y, 1.2);
    // Walls keep their height above the surface.
    if (st.wallTop !== undefined) st.wallTop = Math.min(1.5, roundMm(st.wallTop + surface - st.surface));
    st.surface = surface;
  }
  if (e.layers !== undefined) st.maxLayers = clamp(Math.floor(e.layers), 1, 12);
  if (e.size_mm || e.cols !== undefined || e.rows !== undefined) {
    const was = st.grid ?? DEFAULTS[st.kind].grid;
    st.grid = [clamp(Math.floor(e.cols ?? was[0]), 1, 12), clamp(Math.floor(e.rows ?? was[1]), 1, 12)];
    delete st.slots;
  }
  const slots = stationSlots(st).length;
  const before = cell.objects.length;
  cell.objects = cell.objects.filter((o) => o.location !== st.id || (o.slot < slots && o.layer < st.maxLayers));
  const lost = before - cell.objects.length;
  const [w, d] = st.size;
  return ok(`Resized ${st.label} to ${mm(w)} × ${mm(d)} mm, ${slots} slot${slots === 1 ? "" : "s"}, ${st.maxLayers} layer${st.maxLayers === 1 ? "" : "s"}${lost ? `; removed ${lost} object${lost === 1 ? "" : "s"} that no longer fit` : ""}`);
}

// Objects ----------------------------------------------------------------------

/** Layers in a slot must start at 0 and have no gaps, and lower layers come first in the list. */
function tidy(cell: CellDefinition): void {
  const height = new Map<string, number>();
  const byLayer = [...cell.objects].sort((a, b) => a.layer - b.layer);
  for (const o of byLayer) {
    const key = `${o.location}/${o.slot}`;
    o.layer = height.get(key) ?? 0;
    height.set(key, o.layer + 1);
  }
  cell.objects = byLayer;
}

function matches(o: ObjectState, s: Selector): boolean {
  return (
    (s.kind === undefined || o.kind === s.kind) &&
    (s.color === undefined || o.color === s.color) &&
    (s.at === undefined || o.location === s.at) &&
    (s.fragile === undefined || !!o.fragile === s.fragile) &&
    (s.condition === undefined || !!o.damaged === (s.condition === "damaged")) &&
    (s.state === undefined || !!o.finished === (s.state === "finished"))
  );
}

const MAX_OBJECTS = 200;

/**
 * Makes an empty station suit what is about to be put on it: laid out for that part, and grown
 * (where the arm can still reach every slot and nothing is in the way) to hold the number asked for.
 */
function suit(cell: CellDefinition, st: StationDef, kind: string, count: number): void {
  if (st.kind === "machine" || st.slots?.length || cell.objects.some((o) => o.location === st.id)) return;
  const accepted = st.accepts.includes(kind);
  const arm = armOf(cell);
  // Room for them all already, and the arm can work this part there as it stands.
  if (accepted && stationSlots(st).length * st.maxLayers >= count && settle(cell, st, arm, kind, true).st) return;
  const part = partOf(cell, kind);
  const pitchX = part.w + 0.03;
  const pitchZ = part.d + 0.05;
  // Whatever else it took still goes, if it fits the new spacing.
  const accepts = [kind, ...st.accepts.filter((k) => k !== kind && partOf(cell, k).w + 0.03 <= pitchX + 1e-9 && partOf(cell, k).d + 0.05 <= pitchZ + 1e-9)];
  let best: StationDef | null = null;
  const r0 = Math.hypot(st.center[0], st.center[1]) || 1;
  // As tall a stack as the arm can work with this part, on the smallest footprint that holds them all.
  for (let layers = st.maxLayers; layers >= 1 && !best; layers--) {
    const need = Math.ceil(count / layers);
    let bestArea = Infinity;
    for (let cols = 1; cols <= 12; cols++) {
      const rows = Math.ceil(need / cols);
      if (rows > 12) continue;
      const size: [number, number] = [Math.max(st.size[0], roundMm(cols * pitchX)), Math.max(st.size[1], roundMm(rows * pitchZ))];
      if (size[0] * size[1] >= bestArea) continue;
      // Where it stands, or slid a little in or out along its bearing.
      for (const slide of [0, -0.04, 0.04, -0.08, 0.08, -0.12, 0.12, -0.16]) {
        const center: [number, number] = [roundMm(st.center[0] * (1 + slide / r0)), roundMm(st.center[1] * (1 + slide / r0))];
        // Every slot its footprint has room for, so parts lie side by side before they stack.
        const grid: [number, number] = [Math.max(cols, Math.min(12, Math.floor(size[0] / pitchX + 1e-6))), Math.max(rows, Math.min(12, Math.floor(size[1] / pitchZ + 1e-6)))];
        const grown: StationDef = { ...st, center, size, grid, accepts, maxLayers: layers };
        if (!isClear(cell, grown, arm, st.id) || !settle(cell, grown, arm, kind, true).st) continue;
        best = grown;
        bestArea = size[0] * size[1];
        break;
      }
    }
  }
  if (!best) {
    // No room to grow: as many as fit on it as it stands, as high as the arm can stack them.
    const cols = Math.min(12, Math.floor(st.size[0] / pitchX + 1e-6));
    const rows = Math.min(12, Math.floor(st.size[1] / pitchZ + 1e-6));
    if (cols < 1 || rows < 1) return;
    best = settle(cell, { ...st, grid: accepted ? st.grid : [cols, rows], accepts: accepted ? st.accepts : accepts }, arm, kind).st;
    if (!best) return;
  }
  cell.stations[cell.stations.indexOf(st)] = best;
}

function addObjects(cell: CellDefinition, e: Edit<"add_objects">): Outcome {
  if (!knownKinds(cell).includes(e.kind)) return no(`Unknown part "${e.kind}"`);
  const before = cell.stations.find((s) => s.id === e.at);
  if (!before) return no(`There is no station called ${e.at}`);
  const count = Math.floor(e.count);
  if (!(count >= 1)) return no(`${before.label}: how many ${plural(e.kind, 2)}?`);
  suit(cell, before, e.kind, count);
  const st = cell.stations.find((s) => s.id === e.at)!;
  if (!st.accepts.includes(e.kind)) return no(`${st.label} doesn't take ${plural(e.kind, 2)}`);

  const slots = stationSlots(st).length;
  const stacks: ObjectState[][] = Array.from({ length: slots }, () => []);
  for (const o of cell.objects) if (o.location === st.id && o.slot < slots) stacks[o.slot].push(o);
  const used = new Set(cell.objects.map((o) => o.id));
  let n = 1;
  const want = Math.min(count, Math.max(0, MAX_OBJECTS - cell.objects.length));
  let added = 0;
  // Layer 0 across the slots in order, then layer 1, never on top of a fragile one.
  for (let layer = 0; layer < st.maxLayers && added < want; layer++) {
    for (let s = 0; s < slots && added < want; s++) {
      if (stacks[s].length !== layer || (layer > 0 && stacks[s][layer - 1].fragile)) continue;
      while (used.has(`${e.kind}_${n}`)) n++;
      const colour: Color | undefined = e.color ?? (e.kind === "box" ? "red" : undefined);
      const o: ObjectState = {
        id: `${e.kind}_${n}`, kind: e.kind, location: st.id, slot: s, layer,
        ...(colour ? { color: colour } : {}),
        ...(e.fragile ? { fragile: true } : {}),
        ...(e.damaged ? { damaged: true } : {}),
      };
      used.add(o.id);
      stacks[s].push(o);
      cell.objects.push(o);
      added++;
    }
  }
  if (!added) return no(`No room on ${st.label} for ${plural(e.kind, 2)}`);
  return ok(added < count ? `Added ${added} of ${count} ${plural(e.kind, count)} to ${st.label}; only ${added} fit` : `Added ${added} ${plural(e.kind, added)} to ${st.label}`);
}

function removeObjects(cell: CellDefinition, e: Edit<"remove_objects">): Outcome {
  const before = cell.objects.length;
  cell.objects = cell.objects.filter((o) => !matches(o, e.select));
  const gone = before - cell.objects.length;
  if (!gone) return no("Nothing in the cell matches that");
  tidy(cell);
  return ok(`Removed ${gone} object${gone === 1 ? "" : "s"}`);
}

// Parts, signals, waypoints ----------------------------------------------------

function defineParts(cell: CellDefinition, e: Edit<"define_part">): Outcome {
  if (e.kind in BUILTIN_KINDS) return no(`${e.kind} is built in and can't be redefined`);
  if (!ID.test(e.kind)) return no(`"${e.kind}" isn't a usable part name (lower-case letters, digits and _)`);
  if (!e.size_mm.every((v) => v >= 5 && v <= 1200)) return no(`${e.kind}: each side must be 5 mm to 1.2 m`);
  if (!(e.weight_kg >= 0.01 && e.weight_kg <= 100)) return no(`${e.kind}: the weight must be 0.01 to 100 kg`);
  if (!(e.kind in (cell.parts ?? {})) && Object.keys(cell.parts ?? {}).length >= 24) return no("A cell can have at most 24 parts of its own");
  const named = e.color?.trim().toLowerCase();
  const tint = named && /^#[0-9a-f]{6}$/.test(named) ? named : named ? COLOUR_HEX[named] : undefined;
  const [w, h, d] = e.size_mm;
  cell.parts = {
    ...cell.parts,
    [e.kind]: { w: w / 1000, h: h / 1000, d: d / 1000, kg: e.weight_kg, ...(e.shape ? { shape: e.shape } : {}), ...(tint ? { tint } : {}) },
  };
  // Stations already there take the new part where it fits their slots; a machine is set up for its own.
  for (const st of cell.stations) {
    if (st.kind === "machine" || st.accepts.includes(e.kind)) continue;
    const [cols, rows] = st.grid ?? [1, 1];
    if (!st.slots?.length && w / 1000 + 0.03 <= st.size[0] / cols + 1e-9 && d / 1000 + 0.05 <= st.size[1] / rows + 1e-9) st.accepts = [...st.accepts, e.kind];
  }
  return ok(`Defined ${e.kind}: ${w} × ${h} × ${d} mm, ${e.weight_kg} kg`);
}

function addSignal(cell: CellDefinition, e: Edit<"add_signal">): Outcome {
  const signals = cell.signals ?? [];
  if (!ID.test(e.name)) return no(`"${e.name}" isn't a usable signal name (lower-case letters, digits and _)`);
  if (signals.some((g) => g.name === e.name)) return no(`There is already a signal called ${e.name}`);
  if (signals.length >= 16) return no("A cell can have at most 16 named signals");
  let pin = e.pin;
  if (pin !== undefined) {
    if (!Number.isInteger(pin) || pin < 0 || pin > 7) return no(`${e.name}: the pin must be 0 to 7`);
    if (e.dir === "out" && pin === 0) return no(`${e.name}: output 0 is the gripper`);
  } else {
    // Outputs 0 and 1 and inputs 0 and 1 are the gripper, the CNC's start and its "done".
    const taken = new Set(signals.filter((g) => g.dir === e.dir).map((g) => g.pin));
    for (const st of cell.stations) {
      if (e.dir === "out") {
        if (st.io) taken.add(st.io.belt);
        if (st.machine) taken.add(st.machine.start);
      } else {
        if (typeof st.io?.sensor === "number") taken.add(st.io.sensor);
        if (st.machine) taken.add(st.machine.done);
      }
    }
    pin = [2, 3, 4, 5, 6, 7].find((p) => !taken.has(p));
    if (pin === undefined) return no(`${e.name}: no free ${e.dir === "out" ? "output" : "input"} pin left`);
  }
  const signal: SignalDef = { name: e.name, dir: e.dir, pin, ...(e.means && e.dir === "in" ? { means: e.means } : {}) };
  cell.signals = [...signals, signal];
  return ok(`Added the ${e.dir === "out" ? "output" : "input"} signal ${e.name} on pin ${pin}`);
}

function addWaypoint(cell: CellDefinition, e: Edit<"add_waypoint">): Outcome {
  const waypoints = cell.waypoints ?? [];
  if (!ID.test(e.name)) return no(`"${e.name}" isn't a usable waypoint name (lower-case letters, digits and _)`);
  if (!e.xyz_mm.every((v) => Number.isFinite(v) && Math.abs(v) <= 3000)) return no(`${e.name}: the point must be within 3 m of the robot`);
  if (waypoints.length >= 24 && !waypoints.some((w) => w.name === e.name)) return no("A cell can have at most 24 waypoints");
  const waypoint: WaypointDef = { name: e.name, at: [e.xyz_mm[0] / 1000, e.xyz_mm[1] / 1000, e.xyz_mm[2] / 1000] };
  cell.waypoints = [...waypoints.filter((w) => w.name !== e.name), waypoint];
  return ok(`Set the waypoint ${e.name}`);
}

// Applying -------------------------------------------------------------------------

function newCell(e: Edit<"new_cell">): Outcome {
  const valid = e.arm === undefined || isArmModel(e.arm);
  const arm: ArmModel = e.arm !== undefined && isArmModel(e.arm) ? e.arm : DEFAULT_ARM;
  const cell: CellDefinition = { v: 1, name: e.name ?? "New cell", arm, description: "", stations: [], objects: [], ...(e.gripper ? { gripper: e.gripper } : {}) };
  return {
    done: `Started a new cell, "${cell.name}", with a ${arm}`,
    cell,
    ...(valid ? {} : { note: `There is no arm called ${e.arm}; used the ${DEFAULT_ARM} (choose from ${Object.keys(ARMS).join(", ")})` }),
  };
}

function applyOne(cell: CellDefinition, e: CellEdit): Outcome {
  // Reach is worked out with the cell's own arm and gripper.
  loadArm(cell.arm ?? DEFAULT_ARM, cell.gripper);
  switch (e.edit) {
    case "new_cell":
      return newCell(e);
    case "rename":
      cell.name = e.name.trim().slice(0, 80);
      return ok(`Renamed the cell to "${cell.name}"`);
    case "set_arm":
      if (!isArmModel(e.arm)) return no(`There is no arm called ${e.arm}; choose from ${Object.keys(ARMS).join(", ")}`);
      cell.arm = e.arm;
      return ok(`Changed the arm to a ${e.arm}`);
    case "set_gripper":
      cell.gripper = e.gripper;
      return ok(`Fitted the ${e.gripper} gripper`);
    case "define_part":
      return defineParts(cell, e);
    case "add_station":
      return addStation(cell, e);
    case "move_station":
      return moveStation(cell, e);
    case "resize_station":
      return resizeStation(cell, e);
    case "remove_station": {
      const st = cell.stations.find((s) => s.id === e.id);
      if (!st) return no(`There is no station called ${e.id}`);
      const before = cell.objects.length;
      cell.stations = cell.stations.filter((s) => s !== st);
      cell.objects = cell.objects.filter((o) => o.location !== st.id);
      const lost = before - cell.objects.length;
      return ok(`Removed ${st.label}${lost ? ` and its ${lost} object${lost === 1 ? "" : "s"}` : ""}`);
    }
    case "add_objects":
      return addObjects(cell, e);
    case "remove_objects":
      return removeObjects(cell, e);
    case "add_signal":
      return addSignal(cell, e);
    case "add_waypoint":
      return addWaypoint(cell, e);
  }
}

/** `live` is what is in the cell right now; it replaces def.objects as the starting point. */
export function applyCellEdits(def: CellDefinition, edits: CellEdit[], live?: ObjectState[]): EditResult {
  const was = currentArm();
  try {
    return applyAll(def, edits, live);
  } finally {
    // Whatever arm the edits tried, the one in use is still the loaded cell's.
    loadArm(was.model, was.gripper.kind);
  }
}

function applyAll(def: CellDefinition, edits: CellEdit[], live?: ObjectState[]): EditResult {
  let cell = structuredClone(def);
  if (live) {
    // Anything lying on the floor after a throw isn't a starting position.
    cell.objects = structuredClone(live).filter((o) => o.location !== "floor");
    for (const o of cell.objects) delete o.pose;
  }
  tidy(cell);
  const applied: string[] = [];
  const refused: string[] = [];
  for (const e of edits) {
    const r = applyOne(cell, e);
    if ("fail" in r) {
      refused.push(r.fail);
      continue;
    }
    if (r.cell) cell = r.cell;
    if (r.note) refused.push(r.note);
    applied.push(r.done);
    // The demo flag draws hand-built scenery that no longer matches.
    if (CHANGES_SCENERY.has(e.edit)) delete cell.demo;
  }
  if (!applied.length) return { cell: def, applied, refused };

  tidy(cell);
  cell.description = describeCell(cell);
  const checked = validateCell(cell);
  if (!checked.cell) return { cell: def, applied: [], refused: [...refused, ...checked.errors] };
  // validateCell rebuilds the cell and leaves the demo flag out.
  return { cell: { ...checked.cell, ...(cell.demo ? { demo: true } : {}) }, applied, refused };
}
