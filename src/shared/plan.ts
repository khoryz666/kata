// The contract between the Studio and the planner API.
// The planner decides *what* happens, in what order and under which conditions;
// the Studio owns all geometry and checks every motion in simulation.

export type Color = "red" | "blue" | "yellow" | "green";
/** "box", "crate" and "billet" are built in; a cell can define more (cell.ts `parts`). */
export type ObjectKind = string;
export type StationKind = "conveyor" | "pallet" | "bin" | "table" | "machine";

export interface SceneObject {
  id: string;
  kind: ObjectKind;
  /** Boxes only. */
  color?: Color;
  size_mm: [number, number, number];
  weight_kg: number;
  at: string;
  /** Stack position at that location; layer 0 sits on the surface. */
  slot?: number;
  layer?: number;
  /** Handle gently and never stack anything on top. */
  fragile?: boolean;
  /** Set by the vision check at the infeed. */
  condition?: "ok" | "damaged";
  /** Billets only: raw stock or machined in the CNC. */
  state?: "raw" | "finished";
  /** Objects lying on the floor after a throw: can the arm still reach it? */
  within_reach?: boolean;
  /** Not upright where it is: flipped over, or lying on one of its sides. */
  lying?: "upside down" | "on its side";
}

export interface SceneLocation {
  id: string;
  kind: StationKind;
  label: string;
  slots: number;
  max_layers: number;
  /** Object kinds that fit here. */
  accepts: ObjectKind[];
  /** Objects currently stacked in each slot. */
  fill?: number[];
  /** A conveyor with a belt the robot runs and a box sensor: only the box in slot 0 can be picked; the belt brings the next. */
  fed?: boolean;
  /** Parts keep arriving here: a pick by selector never runs dry. */
  source?: ObjectKind;
}

export interface SceneDescription {
  cell: string;
  robot: { name: string; reach_mm: number; payload_kg: number; gripper?: string };
  locations: SceneLocation[];
  objects: SceneObject[];
  /** Every part kind this cell knows, with its size and weight. */
  parts?: Record<string, { size_mm: [number, number, number]; weight_kg: number }>;
  /** Named digital signals the program may read or drive. */
  signals?: { name: string; dir: "in" | "out"; means?: Selector }[];
  /** Named positions the arm can be sent to. */
  waypoints?: string[];
  counters?: Record<string, number>;
  /** How people are kept safe from the arm: only a collaborative cell has people beside it while it runs. */
  safeguarding?: "fenced" | "scanner" | "collaborative";
}

// Program language ----------------------------------------------------------

/** Chooses an object when the step runs, from the cell as it is at that moment. */
export interface Selector {
  kind?: ObjectKind;
  color?: Color;
  /** Station id. */
  at?: string;
  fragile?: boolean;
  condition?: "ok" | "damaged";
  state?: "raw" | "finished";
  /** Which match to take: the front of a belt / lowest slot (default), the highest in a stack, or by distance from the robot. */
  order?: "front" | "top" | "nearest" | "farthest";
}

export type Cmp = "<" | "<=" | "==" | "!=" | ">=" | ">";
export const CMPS: Cmp[] = ["<", "<=", "==", "!=", ">=", ">"];

/**
 * "input" is read from the controller when the program runs. Everything else is known to
 * the simulator and decided there.
 */
export interface Condition {
  /** contact: whether the last move made until contact touched something (read on the controller). */
  type: "input" | "count" | "full" | "empty" | "counter" | "held" | "contact";
  /** input: the signal, and the value that makes the condition true (default true). */
  signal?: string;
  is?: boolean;
  /** count: how many objects match; held: does the held object match. */
  select?: Selector;
  /** full / empty: the station. */
  station?: string;
  /** counter: its name. */
  name?: string;
  cmp?: Cmp;
  value?: number;
  not?: boolean;
}

/** path: through the points given; spiral: outwards from the middle. */
export type TraceShape = "line" | "rectangle" | "circle" | "zigzag" | "spiral" | "path";

/**
 * What a rotate turns about, through the fingertip: the vertical (the tool's heading), the
 * tool's own axis (a twist), or a level axis that tips the tool towards the front or back
 * (pitch) or towards the left or right (roll).
 */
export type TurnAxis = "vertical" | "tool" | "pitch" | "roll";
export const TURN_AXES: TurnAxis[] = ["vertical", "tool", "pitch", "roll"];
/** Which way the tool points: its approach, out of the fingertips. */
export type Facing = "down" | "up" | "front" | "back" | "left" | "right";
export const FACINGS: Facing[] = ["down", "up", "front", "back", "left", "right"];
export type Side = "front" | "back" | "left" | "right";
export const SIDES: Side[] = ["front", "back", "left", "right"];
/**
 * Which way the gripper comes at a part: from above (the usual), from the side nearest the robot,
 * or from one side of the cell (front: coming from the front, moving towards the back).
 */
export type Approach = "top" | "side" | "front" | "back" | "left" | "right";
export const APPROACHES: Approach[] = ["top", "side", "front", "back", "left", "right"];
/** Which way up flip leaves a part. */
export type FlipTo = "upside_down" | "on_side" | "upright";
export const FLIP_TO: FlipTo[] = ["upside_down", "on_side", "upright"];
export type JointName = "base" | "shoulder" | "elbow" | "wrist1" | "wrist2" | "wrist3";
export const JOINT_NAMES: JointName[] = ["base", "shoulder", "elbow", "wrist1", "wrist2", "wrist3"];

/** How a move or arc ends up oriented. Omitted on an absolute move: tool down, fingers square; on a relative one: as it was. */
export interface Orientation {
  /** Which way the tool points. */
  face?: Facing;
  /** Then tipped this far from that, towards `tilt_toward`. */
  tilt_deg?: number;
  tilt_toward?: Side;
  /** Then turned about the tool's own axis (about the vertical when it points down). */
  yaw_deg?: number;
}
export const TRACE_SHAPES: TraceShape[] = ["line", "rectangle", "circle", "zigzag", "spiral", "path"];
/** Contact forces and torques a plan may ask for; the arm's own sensor range caps them lower. */
export const FORCE_N = { min: 2, max: 150 } as const;
export const TORQUE_NM = { min: 0.2, max: 20 } as const;

export type Step =
  | { op: "home" }
  /** One object by id, or the one a selector finds when the step runs. */
  | { op: "pick"; object?: string; select?: Selector; approach?: Approach }
  /** yaw_deg turns the part about the vertical before it is set down. */
  | { op: "place"; location: string; slot?: number; yaw_deg?: number }
  | { op: "wait"; seconds: number }
  /** Runs one cycle of a machine (the cell's first machine when no station is given). */
  | { op: "machine"; seconds: number; station?: string }
  /**
   * Sends the tool over a station slot, to a named waypoint, or to a point (mm: x right, y up from
   * the robot's base, z towards the front); or, with by_mm, this far from where it is (in the base
   * frame, or along the tool's own axes). speed_mm_s for this move only; blend_mm rounds the corner
   * into the next move instead of stopping there.
   */
  /** until_contact_n: a straight crawl that stops at the first contact over this force. */
  | ({ op: "move"; to?: string; slot?: number; xyz_mm?: [number, number, number]; by_mm?: [number, number, number]; frame?: "base" | "tool"; above_mm?: number; linear?: boolean; speed_mm_s?: number; blend_mm?: number; until_contact_n?: number } & Orientation)
  /** Turns the tool (and anything in it) where it stands: by an angle, or to a heading (vertical only). */
  | { op: "rotate"; about?: TurnAxis; by_deg?: number; to_deg?: number }
  /** Turns one joint by an angle or to an angle, or all six to these angles (degrees). */
  | { op: "joint"; joint?: JointName; by_deg?: number; to_deg?: number; joints_deg?: [number, number, number, number, number, number] }
  /** Closes the gripper on whatever is in it, or opens it and lets go where it is. */
  | { op: "grip" }
  | { op: "release" }
  /** Turns a part where it lies: picks it, turns it and sets it back down in the same spot. */
  | { op: "turn_part"; object?: string; select?: Selector; by_deg: number }
  /** Turns a part over where it lies (by setting it down on a side and taking it again): upside down, onto its side, or back upright. */
  | { op: "flip"; object?: string; select?: Selector; to?: FlipTo }
  /** Remembers where the tool is now, orientation and all, as a waypoint for later moves. */
  | { op: "save_waypoint"; name: string }
  /** A circular move through one point to another (station, waypoint or point in mm), keeping the tool's orientation. */
  | { op: "arc"; via?: string; via_mm?: [number, number, number]; to?: string; to_mm?: [number, number, number]; speed_mm_s?: number }
  | { op: "set_speed"; mm_s: number }
  | { op: "set_output"; signal: string; value: boolean }
  | { op: "pulse_output"; signal: string; seconds: number }
  | { op: "wait_input"; signal: string; value: boolean; timeout_s?: number }
  | { op: "message"; text: string; popup?: boolean }
  | { op: "counter"; name: string; set?: number; add?: number }
  | { op: "repeat"; times?: number; until?: Condition; forever?: boolean; body: Step[] }
  | { op: "if"; condition: Condition; then: Step[]; else?: Step[] }
  /** Moves matching parts from one station to another, filling it layer by layer; interlock turns every other layer a quarter turn. */
  | { op: "palletize"; from: string; to: string; select?: Selector; count?: number; layers?: number; interlock?: boolean }
  /** Follows a path just above a station's surface (glue, sealant, inspection), optionally with an output on. */
  /**
   * points_mm: for a path, [x, z] from the station's middle. turns: for a spiral. tilt_deg: the tool
   * leans back from the way it is going. press_n: pressed onto the surface with this force, following it.
   */
  | { op: "trace"; station: string; shape: TraceShape; size_mm?: [number, number]; height_mm?: number; speed_mm_s?: number; signal?: string; passes?: number; points_mm?: [number, number][]; turns?: number; tilt_deg?: number; press_n?: number }
  /** Slide a part along its station to another slot (or by [right, front] mm, to the slot there), the closed gripper pushing it. */
  | { op: "push"; object?: string; select?: Selector; to_slot?: number; by_mm?: [number, number]; force_n?: number }
  /** Press the held part into a fixture at a station: the last depth_mm under force control, searching in a spiral if it sticks. */
  | { op: "insert"; location: string; slot?: number; depth_mm: number; force_n: number; spiral_mm: number }
  /**
   * in: screw the held part down onto a station spot. out: unscrew a part from where it is and hold it.
   * Wrist 3 turns under a torque limit, letting go and taking a new grip when it runs out of turn.
   */
  | { op: "screw"; direction: "in" | "out"; location?: string; slot?: number; object?: string; select?: Selector; turns: number; torque_nm: number; pitch_mm: number }
  /** Hold the part out to a person (at a waypoint or point, or in front), and let go when they pull it. Collaborative cells only. */
  | { op: "hand_over"; to?: string; xyz_mm?: [number, number, number]; pull_n: number; timeout_s: number }
  /** The operator guides the arm by hand for this long. Always the last step: the arm stays where it is left. Collaborative cells only. */
  | { op: "freedrive"; seconds: number }
  /** A full pallet is exchanged for an empty one, or a tray reloaded: waits for the signal, or for the operator. */
  | { op: "swap"; station: string; signal?: string }
  // Playground only: simulated, never exported to a real arm.
  | { op: "throw"; location?: string; style: ThrowStyle }
  | { op: "toss"; height: number };

export type ThrowStyle = "baseball" | "lob" | "launch";
export const THROW_STYLES: ThrowStyle[] = ["baseball", "lob", "launch"];

// Cell edits: the planner changes the cell itself -----------------------------

export type CellEdit =
  | { edit: "new_cell"; name?: string; arm?: string; gripper?: "vacuum" | "fingers" }
  | { edit: "rename"; name: string }
  | { edit: "set_arm"; arm: string }
  | { edit: "set_gripper"; gripper: "vacuum" | "fingers" }
  | {
      edit: "add_station";
      id: string;
      kind: StationKind;
      label?: string;
      /** Plain words: "left", "back-right", "front"… Right is +x, front is +z. */
      where?: string;
      distance_mm?: number;
      /** Footprint (x, z) and the height of the surface above the floor. */
      size_mm?: [number, number];
      height_mm?: number;
      cols?: number;
      rows?: number;
      layers?: number;
      accepts?: ObjectKind[];
      /** Parts of this kind keep arriving here. */
      source?: ObjectKind;
    }
  | { edit: "move_station"; id: string; where?: string; distance_mm?: number; dx_mm?: number; dz_mm?: number }
  | { edit: "resize_station"; id: string; size_mm?: [number, number]; height_mm?: number; cols?: number; rows?: number; layers?: number }
  | { edit: "remove_station"; id: string }
  | { edit: "define_part"; kind: string; size_mm: [number, number, number]; weight_kg: number; shape?: "box" | "cylinder"; color?: string }
  | { edit: "add_objects"; kind: ObjectKind; at: string; count: number; color?: Color; fragile?: boolean; damaged?: boolean }
  | { edit: "remove_objects"; select: Selector }
  /** means: for an input from a camera or sensor, what kind of part it reports ("this part is damaged", "this part is red"). */
  | { edit: "add_signal"; name: string; dir: "in" | "out"; pin?: number; means?: Selector }
  | { edit: "add_waypoint"; name: string; xyz_mm: [number, number, number] };

export const EDIT_KINDS = [
  "new_cell", "rename", "set_arm", "set_gripper", "add_station", "move_station", "resize_station", "remove_station",
  "define_part", "add_objects", "remove_objects", "add_signal", "add_waypoint",
] as const;

export interface Plan {
  reply: string;
  question: string | null;
  steps: Step[];
  max_speed_mm_s: number;
  /** "local" when built here rather than by the AI planner: undo, going home, recorded test plans. */
  source: "ai" | "local";
  /** Simulation-only stunts: throws, juggling, towers above max_layers. Never exportable. */
  playground?: boolean;
  /** Changes to the cell itself, applied before the steps run. */
  cell_edits?: CellEdit[];
  /** Steps the planner asked for that could not be kept, and why. */
  refused?: string[];
}

export interface PlanRequest {
  instruction: string;
  scene: SceneDescription;
  history?: { role: "user" | "assistant"; text: string }[];
  /** The program now on screen, so a follow-up can change it. */
  program?: Step[];
  /** What the simulator found wrong with the planner's last answer, for another try. */
  issues?: string[];
}

/** Plans run at the cell's top speed unless they ask for slower; the cell's safeguarding caps it (collaborative: 250). */
export const SPEED_LIMITS = { min: 50, max: 1000, default: 1000 } as const;
export const MACHINE_SECONDS = { min: 1, max: 20, default: 4 } as const;
/** How deep repeat / if may nest, and how many steps a plan may hold in all. */
export const MAX_DEPTH = 5;
export const MAX_STEPS = 400;
export const ID = /^[a-z][a-z0-9_]{0,31}$/;

const OPS = [
  "home", "pick", "place", "wait", "machine", "move", "set_speed", "set_output", "pulse_output", "wait_input", "message",
  "counter", "repeat", "if", "palletize", "trace", "swap", "throw", "toss",
  "rotate", "joint", "grip", "release", "turn_part", "save_waypoint", "arc", "flip",
  "push", "insert", "screw", "hand_over", "freedrive",
] as const;

const SELECTOR_SCHEMA = {
  type: "object",
  description: "Chooses an object when the step runs. Give only the fields that matter.",
  properties: {
    kind: { type: "string" },
    color: { type: "string", enum: ["red", "blue", "yellow", "green"] },
    at: { type: "string", description: "Station id." },
    fragile: { type: "boolean" },
    condition: { type: "string", enum: ["ok", "damaged"] },
    state: { type: "string", enum: ["raw", "finished"] },
    order: { type: "string", enum: ["front", "top", "nearest", "farthest"] },
  },
};

const CONDITION_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["input", "count", "full", "empty", "counter", "held", "contact"] },
    signal: { type: "string", description: "For input." },
    is: { type: "boolean", description: "For input: the value that makes it true." },
    select: SELECTOR_SCHEMA,
    station: { type: "string", description: "For full and empty." },
    name: { type: "string", description: "For counter." },
    cmp: { type: "string", enum: CMPS },
    value: { type: "number" },
    not: { type: "boolean" },
  },
  required: ["type"],
};

/** Steps nest (repeat, if), so the schema is written out to MAX_DEPTH rather than referring to itself. */
function stepSchema(depth: number): Record<string, unknown> {
  const nested = depth > 1 ? { type: "array", items: stepSchema(depth - 1) } : undefined;
  return {
    type: "object",
    properties: {
      op: { type: "string", enum: depth > 1 ? OPS : OPS.filter((o) => o !== "repeat" && o !== "if") },
      object: { type: "string", description: "Object id, for pick, turn_part and flip." },
      approach: { type: "string", enum: APPROACHES, description: "For pick: top (default), side (from the side nearest the robot), or front/back/left/right." },
      select: SELECTOR_SCHEMA,
      location: { type: "string", description: "Station id, for place, insert, screw in and throw." },
      slot: { type: "integer", minimum: 0, description: "Slot index for place or move. Objects placed in the same slot stack." },
      yaw_deg: { type: "number", description: "For place: turn the part about the vertical. For move: turn the tool about its own axis." },
      by_mm: { type: "array", items: { type: "number" }, description: "For move: [right, up, front] mm from where the tool is (or along the tool's x, y and approach with frame tool)." },
      frame: { type: "string", enum: ["base", "tool"], description: "For move with by_mm." },
      face: { type: "string", enum: FACINGS, description: "For move: which way the tool points." },
      tilt_deg: { type: "number", description: "For move: tip the tool this far from where it faces." },
      tilt_toward: { type: "string", enum: SIDES, description: "For move with tilt_deg." },
      blend_mm: { type: "number", description: "For move: round the corner into the next move by up to this much instead of stopping." },
      about: { type: "string", enum: TURN_AXES, description: "For rotate: vertical (default), tool (twist about its own axis), pitch (tip towards front/back), roll (tip towards left/right)." },
      by_deg: { type: "number", description: "For rotate, joint and turn_part: how far to turn. Positive is anticlockwise seen from above, pitch tips towards the front, roll towards the right." },
      to_deg: { type: "number", description: "For rotate about the vertical: the heading to end at. For joint: the angle to end at." },
      joint: { type: "string", enum: JOINT_NAMES, description: "For joint." },
      to_side: { type: "string", enum: FLIP_TO, description: "For flip: upside_down (default), on_side, or upright." },
      joints_deg: { type: "array", items: { type: "number" }, description: "For joint: all six angles, base to wrist 3." },
      via: { type: "string", description: "For arc: a station or waypoint to pass through." },
      via_mm: { type: "array", items: { type: "number" }, description: "For arc: a point [x, y, z] in mm to pass through." },
      to_mm: { type: "array", items: { type: "number" }, description: "For arc: the point [x, y, z] in mm to end at." },
      seconds: { type: "number", description: "For wait, machine, pulse_output and freedrive." },
      station: { type: "string", description: "Station id, for machine, trace and swap." },
      to: { type: "string", description: "For move and arc: a station id or waypoint name. For palletize: the destination station." },
      from: { type: "string", description: "For palletize: the source station." },
      xyz_mm: { type: "array", items: { type: "number" }, description: "For move: a point [x, y, z] in mm." },
      above_mm: { type: "number", description: "For move to a station: height above whatever is there." },
      linear: { type: "boolean", description: "For move: go in a straight line." },
      mm_s: { type: "number", description: "For set_speed." },
      signal: { type: "string", description: "Signal name, for set_output, pulse_output, wait_input, trace and swap." },
      value: { type: "boolean", description: "For set_output and wait_input." },
      timeout_s: { type: "number", description: "For wait_input and hand_over." },
      text: { type: "string", description: "For message." },
      popup: { type: "boolean", description: "For message: show it on the pendant and wait for the operator." },
      name: { type: "string", description: "Counter name, or the waypoint name for save_waypoint." },
      set: { type: "number" },
      add: { type: "number" },
      times: { type: "integer", minimum: 1, description: "For repeat." },
      forever: { type: "boolean", description: "For repeat." },
      until: CONDITION_SCHEMA,
      condition: CONDITION_SCHEMA,
      ...(nested ? { body: nested, then: nested, else: nested } : {}),
      count: { type: "integer", minimum: 1, description: "For palletize." },
      layers: { type: "integer", minimum: 1, description: "For palletize." },
      interlock: { type: "boolean", description: "For palletize." },
      shape: { type: "string", enum: TRACE_SHAPES },
      points_mm: { type: "array", items: { type: "array", items: { type: "number" } }, description: "For trace with shape path: [x, z] points in mm from the station's middle." },
      turns: { type: "number", description: "For trace with shape spiral, and for screw: how many turns." },
      press_n: { type: "number", description: "For trace: press onto the surface with this force, following it." },
      until_contact_n: { type: "number", description: "For move: crawl in a straight line and stop at the first contact over this force (N)." },
      to_slot: { type: "integer", minimum: 0, description: "For push: the slot of the same station to push the part to." },
      force_n: { type: "number", description: "For push (most it may take) and insert (how hard to press), N." },
      depth_mm: { type: "number", description: "For insert: how far the part goes in." },
      spiral_mm: { type: "number", description: "For insert: how far to search sideways if it sticks (0 for none)." },
      direction: { type: "string", enum: ["in", "out"], description: "For screw." },
      torque_nm: { type: "number", description: "For screw: tight at this torque (in), stuck past it (out)." },
      pitch_mm: { type: "number", description: "For screw: the thread's pitch." },
      pull_n: { type: "number", description: "For hand_over: let go when pulled this hard." },
      size_mm: { type: "array", items: { type: "number" }, description: "For trace: [x, z] extent of the path." },
      height_mm: { type: "number", description: "For trace: height above the surface." },
      speed_mm_s: { type: "number", description: "For trace, move and arc." },
      passes: { type: "integer", minimum: 1 },
      style: { type: "string", enum: THROW_STYLES, description: "For throw." },
      height: { type: "number", description: "Toss height in metres, for toss." },
    },
    required: ["op"],
  };
}

const EDIT_SCHEMA = {
  type: "object",
  properties: {
    edit: { type: "string", enum: EDIT_KINDS },
    id: { type: "string", description: "Station id: lower-case letters, digits and _." },
    kind: { type: "string", description: "Station kind for add_station (conveyor, pallet, bin, table, machine); part kind for define_part and add_objects." },
    name: { type: "string" },
    label: { type: "string" },
    arm: { type: "string" },
    gripper: { type: "string", enum: ["vacuum", "fingers"] },
    where: { type: "string", description: "left, right, front, back, front-left, back-right…" },
    distance_mm: { type: "number" },
    dx_mm: { type: "number" },
    dz_mm: { type: "number" },
    size_mm: { type: "array", items: { type: "number" } },
    height_mm: { type: "number" },
    cols: { type: "integer" },
    rows: { type: "integer" },
    layers: { type: "integer" },
    accepts: { type: "array", items: { type: "string" } },
    source: { type: "string" },
    weight_kg: { type: "number" },
    shape: { type: "string", enum: ["box", "cylinder"] },
    color: { type: "string" },
    at: { type: "string" },
    count: { type: "integer" },
    fragile: { type: "boolean" },
    damaged: { type: "boolean" },
    select: SELECTOR_SCHEMA,
    dir: { type: "string", enum: ["in", "out"] },
    pin: { type: "integer" },
    means: SELECTOR_SCHEMA,
    xyz_mm: { type: "array", items: { type: "number" } },
  },
  required: ["edit"],
};

// JSON Schema handed to the model as its response format.
export const PLAN_JSON_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string", description: "One or two short sentences to the operator." },
    question: {
      type: ["string", "null"],
      description: "A clarifying question when the instruction is ambiguous, unsafe or impossible; otherwise null.",
    },
    cell_edits: { type: "array", items: EDIT_SCHEMA, description: "Changes to the cell itself, applied before the steps." },
    steps: { type: "array", items: stepSchema(MAX_DEPTH) },
    max_speed_mm_s: { type: "integer", minimum: SPEED_LIMITS.min, maximum: SPEED_LIMITS.max },
    playground: { type: "boolean", description: "True for simulation-only stunts (throw, toss, towers above max_layers)." },
  },
  required: ["reply", "question", "steps", "max_speed_mm_s"],
} as const;

// Validation ----------------------------------------------------------------

type Raw = Record<string, unknown>;
const num = (v: unknown): number => (typeof v === "number" || typeof v === "string" ? Number(v) : NaN);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const triple = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(num(n)));
const pairOf = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => Number.isFinite(num(n)));

interface Known {
  objects: Set<string>;
  locations: Map<string, { slots: number }>;
  signals: Set<string>;
  waypoints: Set<string>;
  refused: string[];
  left: number;
  /** A freedrive came: nothing may follow it. */
  ended?: boolean;
}

/** The largest corner a move may round off into the next one, mm. */
export const MAX_BLEND_MM = 100;

const approachOf = (step: Raw): { approach?: Approach } =>
  APPROACHES.includes(step.approach as Approach) && step.approach !== "top" ? { approach: step.approach as Approach } : {};

function cleanOrientation(step: Raw): Orientation {
  const out: Orientation = {};
  if (FACINGS.includes(step.face as Facing)) out.face = step.face as Facing;
  const tilt = num(step.tilt_deg);
  if (Number.isFinite(tilt) && Math.abs(tilt) > 0.05) {
    out.tilt_deg = clamp(tilt, -180, 180);
    out.tilt_toward = SIDES.includes(step.tilt_toward as Side) ? (step.tilt_toward as Side) : "front";
  }
  const yaw = num(step.yaw_deg);
  if (Number.isFinite(yaw) && Math.abs(yaw) > 0.05) out.yaw_deg = clamp(yaw, -360, 360);
  return out;
}

function cleanSelector(raw: unknown): Selector | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Raw;
  const out: Selector = {};
  if (typeof r.kind === "string" && r.kind) out.kind = r.kind;
  if (r.color === "red" || r.color === "blue" || r.color === "yellow" || r.color === "green") out.color = r.color;
  if (typeof r.at === "string" && r.at) out.at = r.at;
  if (typeof r.fragile === "boolean") out.fragile = r.fragile;
  if (r.condition === "ok" || r.condition === "damaged") out.condition = r.condition;
  if (r.state === "raw" || r.state === "finished") out.state = r.state;
  if (r.order === "front" || r.order === "top" || r.order === "nearest" || r.order === "farthest") out.order = r.order;
  return out;
}

/** What a selector says about the part itself, without where it is or which one to take. Null if it says nothing. */
export function partOnly(sel: Selector | null | undefined): Selector | null {
  if (!sel) return null;
  const { at: _at, order: _order, ...part } = sel;
  return Object.keys(part).length ? part : null;
}

function cleanCondition(raw: unknown, known: Known): Condition | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Raw;
  const not = r.not === true ? { not: true } : {};
  const cmp = CMPS.includes(r.cmp as Cmp) ? (r.cmp as Cmp) : ">=";
  const value = Number.isFinite(num(r.value)) ? num(r.value) : 1;
  if (r.type === "input" && typeof r.signal === "string" && known.signals.has(r.signal)) return { type: "input", signal: r.signal, is: r.is !== false, ...not };
  if (r.type === "count") return { type: "count", select: cleanSelector(r.select) ?? {}, cmp, value, ...not };
  if ((r.type === "full" || r.type === "empty") && typeof r.station === "string" && known.locations.has(r.station)) return { type: r.type, station: r.station, ...not };
  if (r.type === "counter" && typeof r.name === "string" && ID.test(r.name)) return { type: "counter", name: r.name, cmp, value, ...not };
  if (r.type === "held") return { type: "held", select: cleanSelector(r.select) ?? {}, ...not };
  if (r.type === "contact") return { type: "contact", ...not };
  return null;
}

/**
 * Cleans a list of steps. `holding` is whether the gripper is full on the way in (null when a
 * branch makes that unknowable; the simulator then decides); returns it on the way out.
 */
function cleanSteps(list: unknown, known: Known, holding: boolean | null, depth: number): { steps: Step[]; holding: boolean | null } {
  const steps: Step[] = [];
  const refuse = (why: string) => {
    if (known.refused.length < 12) known.refused.push(why);
  };
  for (const s of Array.isArray(list) ? list : []) {
    if (known.left <= 0) break;
    const step = (s ?? {}) as Raw;
    const before = steps.length;
    if (known.ended) {
      if (step.op !== "home") refuse(`${String(step.op)}: nothing can come after freedrive; the arm stays where it is left`);
      continue;
    }
    const op = step.op === "cycle" ? "machine" : step.op;
    const station = typeof step.station === "string" && known.locations.has(step.station) ? step.station : null;
    const signal = typeof step.signal === "string" && known.signals.has(step.signal) ? step.signal : null;

    if (op === "home") {
      steps.push({ op: "home" });
    } else if (op === "pick") {
      const select = cleanSelector(step.select);
      if (holding === true) refuse("pick: the gripper is already holding something");
      else if (typeof step.object === "string" && known.objects.has(step.object)) {
        steps.push({ op: "pick", object: step.object, ...approachOf(step) });
        holding = true;
      } else if (select && (!select.at || known.locations.has(select.at))) {
        steps.push({ op: "pick", select, ...approachOf(step) });
        holding = true;
      } else refuse(`pick: nothing called ${String(step.object ?? "that")} in the cell`);
    } else if (op === "place") {
      const loc = typeof step.location === "string" ? known.locations.get(step.location) : undefined;
      if (!loc) refuse(`place: no station called ${String(step.location)}`);
      else if (holding === false) refuse("place: the gripper is empty");
      else {
        const slot = num(step.slot);
        const yaw = num(step.yaw_deg);
        const place: Step = { op: "place", location: step.location as string };
        if (Number.isInteger(slot) && slot >= 0 && slot < loc.slots) place.slot = slot;
        if (Number.isFinite(yaw) && Math.abs(yaw) > 0.5) place.yaw_deg = clamp(yaw, -180, 180);
        steps.push(place);
        holding = false;
      }
    } else if (op === "wait") {
      const seconds = num(step.seconds);
      if (Number.isFinite(seconds) && seconds > 0) steps.push({ op: "wait", seconds: Math.min(seconds, 30) });
    } else if (op === "throw") {
      if (holding !== false) {
        const style = THROW_STYLES.includes(step.style as ThrowStyle) ? (step.style as ThrowStyle) : "baseball";
        const t: Step = { op: "throw", style };
        if (typeof step.location === "string" && known.locations.has(step.location)) t.location = step.location;
        steps.push(t);
        holding = false;
      }
    } else if (op === "toss") {
      if (holding !== false) {
        const h = num(step.height);
        steps.push({ op: "toss", height: Number.isFinite(h) ? clamp(h, 0.4, 2.5) : 1 });
      }
    } else if (op === "machine") {
      if (holding !== true) {
        const seconds = num(step.seconds);
        steps.push({
          op: "machine",
          seconds: Number.isFinite(seconds) ? clamp(seconds, MACHINE_SECONDS.min, MACHINE_SECONDS.max) : MACHINE_SECONDS.default,
          ...(station ? { station } : {}),
        });
      }
    } else if (op === "move") {
      const to = typeof step.to === "string" && (known.locations.has(step.to) || known.waypoints.has(step.to)) ? step.to : null;
      const move: Extract<Step, { op: "move" }> = { op: "move" };
      const turn = cleanOrientation(step);
      if (to) {
        move.to = to;
        const slot = num(step.slot);
        const loc = known.locations.get(to);
        if (loc && Number.isInteger(slot) && slot >= 0 && slot < loc.slots) move.slot = slot;
        const above = num(step.above_mm);
        if (Number.isFinite(above)) move.above_mm = clamp(above, 0, 1500);
      } else if (triple(step.xyz_mm)) move.xyz_mm = step.xyz_mm.map((v) => clamp(num(v), -3000, 3000)) as [number, number, number];
      else if (triple(step.by_mm)) {
        move.by_mm = step.by_mm.map((v) => clamp(num(v), -2000, 2000)) as [number, number, number];
        if (step.frame === "tool") move.frame = "tool";
      } else if (Object.keys(turn).length && typeof step.to !== "string") move.by_mm = [0, 0, 0]; // only a new orientation: turn where it stands
      if (step.linear === true) move.linear = true;
      Object.assign(move, turn);
      const speed = num(step.speed_mm_s);
      if (Number.isFinite(speed)) move.speed_mm_s = Math.round(clamp(speed, SPEED_LIMITS.min, SPEED_LIMITS.max));
      const blend = num(step.blend_mm);
      const contact = num(step.until_contact_n);
      if (Number.isFinite(contact) && contact > 0) {
        // A crawl that ends where it touches: always straight, never blended into the next move.
        move.until_contact_n = Math.round(clamp(contact, FORCE_N.min, FORCE_N.max));
        move.linear = true;
      } else if (Number.isFinite(blend) && blend > 0) move.blend_mm = clamp(blend, 1, MAX_BLEND_MM);
      if (move.to || move.xyz_mm || move.by_mm) steps.push(move);
      else refuse(`move: no station or waypoint called ${String(step.to)}`);
    } else if (op === "rotate") {
      const about = TURN_AXES.includes(step.about as TurnAxis) ? (step.about as TurnAxis) : "vertical";
      const by = num(step.by_deg);
      const to = num(step.to_deg);
      if (Number.isFinite(by) && Math.abs(by) > 0.05) steps.push({ op: "rotate", ...(about !== "vertical" ? { about } : {}), by_deg: clamp(by, -720, 720) });
      else if (Number.isFinite(to) && about === "vertical") steps.push({ op: "rotate", to_deg: clamp(to, -360, 360) });
      else refuse("rotate: say how far to turn (by_deg), or to which heading (to_deg)");
    } else if (op === "joint") {
      const all = Array.isArray(step.joints_deg) && step.joints_deg.length === 6 && step.joints_deg.every((v) => Number.isFinite(num(v)));
      const joint = JOINT_NAMES.includes(step.joint as JointName) ? (step.joint as JointName) : null;
      const by = num(step.by_deg);
      const to = num(step.to_deg);
      if (all) steps.push({ op: "joint", joints_deg: (step.joints_deg as unknown[]).map((v) => clamp(num(v), -360, 360)) as [number, number, number, number, number, number] });
      else if (joint && Number.isFinite(by)) steps.push({ op: "joint", joint, by_deg: clamp(by, -720, 720) });
      else if (joint && Number.isFinite(to)) steps.push({ op: "joint", joint, to_deg: clamp(to, -360, 360) });
      else refuse("joint: name a joint and how far to turn it, or give all six angles");
    } else if (op === "grip") {
      if (holding === true) refuse("grip: the gripper is already holding something");
      else {
        steps.push({ op: "grip" });
        // Whether anything is between the jaws is found out in simulation.
        holding = null;
      }
    } else if (op === "release") {
      steps.push({ op: "release" });
      holding = false;
    } else if (op === "turn_part") {
      const by = num(step.by_deg);
      const select = cleanSelector(step.select);
      const turn = Number.isFinite(by) ? clamp(by, -180, 180) : NaN;
      if (holding === true) refuse("turn_part: put down what the gripper holds first");
      else if (!Number.isFinite(turn) || Math.abs(turn) < 0.5) refuse("turn_part: say how far to turn it");
      else if (typeof step.object === "string" && known.objects.has(step.object)) steps.push({ op: "turn_part", object: step.object, by_deg: turn });
      else if (select && (!select.at || known.locations.has(select.at))) steps.push({ op: "turn_part", select, by_deg: turn });
      else refuse(`turn_part: nothing called ${String(step.object ?? "that")} in the cell`);
    } else if (op === "flip") {
      const select = cleanSelector(step.select);
      const raw = step.to_side ?? step.to;
      const to = FLIP_TO.includes(raw as FlipTo) ? (raw as FlipTo) : "upside_down";
      const where = to === "upside_down" ? {} : { to };
      if (holding === true) refuse("flip: put down what the gripper holds first");
      else if (typeof step.object === "string" && known.objects.has(step.object)) steps.push({ op: "flip", object: step.object, ...where });
      else if (select && (!select.at || known.locations.has(select.at))) steps.push({ op: "flip", select, ...where });
      else refuse(`flip: nothing called ${String(step.object ?? "that")} in the cell`);
    } else if (op === "save_waypoint") {
      if (typeof step.name === "string" && ID.test(step.name)) {
        steps.push({ op: "save_waypoint", name: step.name });
        known.waypoints.add(step.name);
      } else refuse("save_waypoint: the name must be lower-case letters, digits or _");
    } else if (op === "arc") {
      const place = (name: unknown, mm: unknown): { id?: string; mm?: [number, number, number] } | null =>
        typeof name === "string" && (known.locations.has(name) || known.waypoints.has(name)) ? { id: name }
        : triple(mm) ? { mm: mm.map((v) => clamp(num(v), -3000, 3000)) as [number, number, number] }
        : null;
      const via = place(step.via, step.via_mm);
      const end = place(step.to, step.to_mm);
      const speed = num(step.speed_mm_s);
      if (!via || !end) refuse("arc: needs a point to pass through and a point to end at");
      else {
        steps.push({
          op: "arc",
          ...(via.id ? { via: via.id } : { via_mm: via.mm }),
          ...(end.id ? { to: end.id } : { to_mm: end.mm }),
          ...(Number.isFinite(speed) ? { speed_mm_s: Math.round(clamp(speed, SPEED_LIMITS.min, SPEED_LIMITS.max)) } : {}),
        });
      }
    } else if (op === "set_speed") {
      const v = num(step.mm_s);
      if (Number.isFinite(v)) steps.push({ op: "set_speed", mm_s: Math.round(clamp(v, SPEED_LIMITS.min, SPEED_LIMITS.max)) });
    } else if (op === "set_output" || op === "pulse_output" || op === "wait_input") {
      if (!signal) refuse(`${op}: no signal called ${String(step.signal)}`);
      else if (op === "set_output") steps.push({ op, signal, value: step.value !== false });
      else if (op === "pulse_output") steps.push({ op, signal, seconds: clamp(Number.isFinite(num(step.seconds)) ? num(step.seconds) : 0.2, 0.05, 30) });
      else {
        const timeout = num(step.timeout_s);
        steps.push({ op, signal, value: step.value !== false, ...(Number.isFinite(timeout) && timeout > 0 ? { timeout_s: Math.min(timeout, 3600) } : {}) });
      }
    } else if (op === "message") {
      if (typeof step.text === "string" && step.text.trim()) {
        steps.push({ op: "message", text: step.text.trim().replace(/["\\\r\n]/g, " ").slice(0, 120), ...(step.popup === true ? { popup: true } : {}) });
      }
    } else if (op === "counter") {
      if (typeof step.name === "string" && ID.test(step.name)) {
        const set = num(step.set);
        const add = num(step.add);
        if (Number.isFinite(set)) steps.push({ op: "counter", name: step.name, set: Math.round(set) });
        else steps.push({ op: "counter", name: step.name, add: Number.isFinite(add) ? Math.round(add) : 1 });
      } else refuse("counter: the name must be lower-case letters, digits or _");
    } else if (op === "repeat") {
      if (depth >= MAX_DEPTH) refuse("repeat: nested too deeply");
      else {
        const body = cleanSteps(step.body, known, holding, depth + 1);
        const times = num(step.times);
        const until = cleanCondition(step.until, known);
        if (!body.steps.length) refuse("repeat: nothing to repeat");
        else if (until?.type === "contact") refuse("repeat: a loop can't wait for contact; use a move until contact, then an if");
        else if (body.holding !== null && holding !== null && body.holding !== holding) refuse("repeat: the loop must end with the gripper as it started");
        else if (step.forever === true) steps.push({ op: "repeat", forever: true, body: body.steps });
        else if (until) steps.push({ op: "repeat", until, body: body.steps });
        else steps.push({ op: "repeat", times: Number.isInteger(times) ? clamp(times, 1, 500) : 1, body: body.steps });
      }
    } else if (op === "if") {
      const condition = cleanCondition(step.condition, known);
      if (depth >= MAX_DEPTH) refuse("if: nested too deeply");
      else if (!condition) refuse("if: the condition isn't one I can check");
      else {
        // "If the held part is…" is only ever true with something in the gripper.
        const held = condition.type === "held" && !condition.not;
        const then = cleanSteps(step.then, known, held ? true : holding, depth + 1);
        const otherwise = cleanSteps(step.else, known, holding, depth + 1);
        if (then.steps.length || otherwise.steps.length) {
          steps.push({ op: "if", condition, then: then.steps, ...(otherwise.steps.length ? { else: otherwise.steps } : {}) });
          // Which branch runs is decided in simulation, so the gripper is only known if both agree.
          const after = otherwise.steps.length ? otherwise.holding : holding;
          holding = then.holding === after ? after : null;
        }
      }
    } else if (op === "palletize") {
      const from = typeof step.from === "string" && known.locations.has(step.from) ? step.from : null;
      const to = typeof step.to === "string" && known.locations.has(step.to) ? step.to : null;
      if (holding === true) refuse("palletize: the gripper must be empty");
      else if (!from || !to || from === to) refuse("palletize: needs a source and a destination station");
      else {
        const count = num(step.count);
        const layers = num(step.layers);
        const select = cleanSelector(step.select);
        steps.push({
          op: "palletize", from, to,
          ...(select && Object.keys(select).length ? { select } : {}),
          ...(Number.isInteger(count) && count > 0 ? { count: Math.min(count, 500) } : {}),
          ...(Number.isInteger(layers) && layers > 0 ? { layers: Math.min(layers, 12) } : {}),
          ...(step.interlock === true ? { interlock: true } : {}),
        });
      }
    } else if (op === "trace") {
      if (!station) refuse(`trace: no station called ${String(step.station)}`);
      else {
        const height = num(step.height_mm);
        const speed = num(step.speed_mm_s);
        const passes = num(step.passes);
        const points = Array.isArray(step.points_mm) ? step.points_mm.filter(pairOf).slice(0, 60).map((p) => p.map((v) => clamp(num(v), -3000, 3000)) as [number, number]) : [];
        const shape = TRACE_SHAPES.includes(step.shape as TraceShape) ? (step.shape as TraceShape) : points.length >= 2 ? "path" : "rectangle";
        const turns = num(step.turns);
        const tilt = num(step.tilt_deg);
        const press = num(step.press_n);
        if (shape === "path" && points.length < 2) {
          refuse("trace: a path needs at least two points_mm");
          continue;
        }
        steps.push({
          op: "trace", station, shape,
          ...(shape === "path" ? { points_mm: points } : {}),
          ...(shape === "spiral" ? { turns: Number.isFinite(turns) ? clamp(turns, 1, 12) : 3 } : {}),
          ...(Number.isFinite(tilt) && Math.abs(tilt) >= 1 ? { tilt_deg: clamp(Math.abs(tilt), 1, 45) } : {}),
          ...(Number.isFinite(press) && press > 0 ? { press_n: Math.round(clamp(press, FORCE_N.min, FORCE_N.max)) } : {}),
          ...(pairOf(step.size_mm) ? { size_mm: step.size_mm.map((v) => clamp(num(v), 10, 3000)) as [number, number] } : {}),
          ...(Number.isFinite(height) ? { height_mm: clamp(height, 0, 500) } : {}),
          ...(Number.isFinite(speed) ? { speed_mm_s: clamp(speed, 5, SPEED_LIMITS.max) } : {}),
          ...(signal ? { signal } : {}),
          ...(Number.isInteger(passes) && passes > 1 ? { passes: Math.min(passes, 20) } : {}),
        });
      }
    } else if (op === "push") {
      const select = cleanSelector(step.select);
      const to = num(step.to_slot);
      const by = Array.isArray(step.by_mm) && (step.by_mm.length === 2 || step.by_mm.length === 3) && step.by_mm.every((v) => Number.isFinite(num(v)))
        ? ((step.by_mm.length === 3 ? [num(step.by_mm[0]), num(step.by_mm[2])] : step.by_mm.map(num)).map((v) => clamp(v, -2000, 2000)) as [number, number])
        : null;
      const force = num(step.force_n);
      const what = typeof step.object === "string" && known.objects.has(step.object) ? { object: step.object } : select && (!select.at || known.locations.has(select.at)) ? { select } : null;
      if (holding === true) refuse("push: put down what the gripper holds first");
      else if (!what) refuse(`push: nothing called ${String(step.object ?? "that")} in the cell`);
      else if (!(Number.isInteger(to) && to >= 0) && !by) refuse("push: say where to push it (to_slot, or by_mm)");
      else {
        steps.push({
          op: "push", ...what,
          ...(Number.isInteger(to) && to >= 0 ? { to_slot: to } : { by_mm: by! }),
          ...(Number.isFinite(force) && force > 0 ? { force_n: Math.round(clamp(force, FORCE_N.min, FORCE_N.max)) } : {}),
        });
      }
    } else if (op === "insert") {
      const loc = typeof step.location === "string" ? known.locations.get(step.location) : undefined;
      const slot = num(step.slot);
      const depthMm = num(step.depth_mm);
      const force = num(step.force_n);
      const spiral = num(step.spiral_mm);
      if (!loc) refuse(`insert: no station called ${String(step.location)}`);
      else if (holding === false) refuse("insert: the gripper is empty");
      else {
        steps.push({
          op: "insert", location: step.location as string,
          ...(Number.isInteger(slot) && slot >= 0 && slot < loc.slots ? { slot } : {}),
          depth_mm: Number.isFinite(depthMm) ? clamp(depthMm, 1, 100) : 15,
          force_n: Number.isFinite(force) ? Math.round(clamp(force, FORCE_N.min, FORCE_N.max)) : 20,
          spiral_mm: Number.isFinite(spiral) ? clamp(spiral, 0, 10) : 2,
        });
        holding = false;
      }
    } else if (op === "screw") {
      const select = cleanSelector(step.select);
      const loc = typeof step.location === "string" ? known.locations.get(step.location) : undefined;
      const part = typeof step.object === "string" && known.objects.has(step.object) ? { object: step.object } : select && (!select.at || known.locations.has(select.at)) ? { select } : null;
      const direction: "in" | "out" = step.direction === "out" || (step.direction !== "in" && !loc && part) ? "out" : "in";
      const turns = num(step.turns);
      const torque = num(step.torque_nm);
      const pitch = num(step.pitch_mm);
      const how = {
        turns: Number.isFinite(turns) ? clamp(turns, 0.25, 20) : 3,
        torque_nm: Number.isFinite(torque) ? clamp(torque, TORQUE_NM.min, TORQUE_NM.max) : 2,
        pitch_mm: Number.isFinite(pitch) ? clamp(pitch, 0.2, 5) : 1.5,
      };
      if (direction === "in") {
        const slot = num(step.slot);
        if (!loc) refuse(`screw: no station called ${String(step.location)} to screw it into`);
        else if (holding === false) refuse("screw: the gripper is empty; pick the part up first");
        else {
          steps.push({ op: "screw", direction, location: step.location as string, ...(Number.isInteger(slot) && slot >= 0 && slot < loc.slots ? { slot } : {}), ...how });
          holding = false;
        }
      } else if (holding === true) refuse("screw: put down what the gripper holds before unscrewing something");
      else if (!part) refuse(`screw: nothing called ${String(step.object ?? "that")} to unscrew`);
      else {
        steps.push({ op: "screw", direction, ...part, ...how });
        holding = true;
      }
    } else if (op === "hand_over") {
      const to = typeof step.to === "string" && known.waypoints.has(step.to) ? step.to : null;
      const pull = num(step.pull_n);
      const timeout = num(step.timeout_s);
      if (holding === false) refuse("hand_over: the gripper is empty");
      else {
        steps.push({
          op: "hand_over",
          ...(to ? { to } : triple(step.xyz_mm) ? { xyz_mm: step.xyz_mm.map((v) => clamp(num(v), -3000, 3000)) as [number, number, number] } : {}),
          pull_n: Number.isFinite(pull) ? Math.round(clamp(pull, 3, 50)) : 10,
          timeout_s: Number.isFinite(timeout) ? clamp(timeout, 5, 600) : 60,
        });
        holding = false;
      }
    } else if (op === "freedrive") {
      const seconds = num(step.seconds);
      if (depth > 1) refuse("freedrive: only as the last step of a plan, never inside a loop or condition");
      else {
        steps.push({ op: "freedrive", seconds: Number.isFinite(seconds) ? clamp(seconds, 5, 300) : 30 });
        known.ended = true;
      }
    } else if (op === "swap") {
      if (!station) refuse(`swap: no station called ${String(step.station)}`);
      else if (holding !== true) steps.push({ op: "swap", station, ...(signal ? { signal } : {}) });
    } else if (typeof op === "string") refuse(`${op}: not something I know how to do`);
    known.left -= steps.length - before;
  }
  return { steps, holding };
}

function cleanEdits(raw: unknown): CellEdit[] {
  const out: CellEdit[] = [];
  for (const e of Array.isArray(raw) ? raw.slice(0, 40) : []) {
    const r = (e ?? {}) as Raw;
    const id = typeof r.id === "string" && ID.test(r.id) ? r.id : null;
    const str = (v: unknown, max = 60) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    const int = (v: unknown, lo: number, hi: number) => (Number.isInteger(num(v)) ? clamp(num(v), lo, hi) : undefined);
    const mm = (v: unknown, lo: number, hi: number) => (Number.isFinite(num(v)) ? clamp(num(v), lo, hi) : undefined);
    const size = pairOf(r.size_mm) ? (r.size_mm.map((v) => clamp(num(v), 100, 4000)) as [number, number]) : undefined;
    const gripper = r.gripper === "vacuum" || r.gripper === "fingers" ? r.gripper : undefined;
    const drop = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
    const grid = { cols: int(r.cols, 1, 12), rows: int(r.rows, 1, 12), layers: int(r.layers, 1, 12) };
    const kind = str(r.kind, 32);

    if (r.edit === "new_cell") out.push(drop({ edit: "new_cell" as const, name: str(r.name, 80), arm: str(r.arm, 12), gripper }));
    else if (r.edit === "rename" && str(r.name)) out.push({ edit: "rename", name: str(r.name, 80)! });
    else if (r.edit === "set_arm" && str(r.arm)) out.push({ edit: "set_arm", arm: str(r.arm, 12)! });
    else if (r.edit === "set_gripper" && gripper) out.push({ edit: "set_gripper", gripper });
    else if (r.edit === "add_station" && id && (kind === "conveyor" || kind === "pallet" || kind === "bin" || kind === "table" || kind === "machine")) {
      out.push(drop({
        edit: "add_station" as const, id, kind, label: str(r.label, 40), where: str(r.where, 40), distance_mm: mm(r.distance_mm, 100, 3000),
        size_mm: size, height_mm: mm(r.height_mm, 0, 1800), ...grid,
        accepts: Array.isArray(r.accepts) ? r.accepts.filter((k): k is string => typeof k === "string").slice(0, 12) : undefined,
        source: str(r.source, 32),
      }));
    } else if (r.edit === "move_station" && id) {
      out.push(drop({ edit: "move_station" as const, id, where: str(r.where, 40), distance_mm: mm(r.distance_mm, 100, 3000), dx_mm: mm(r.dx_mm, -3000, 3000), dz_mm: mm(r.dz_mm, -3000, 3000) }));
    } else if (r.edit === "resize_station" && id) out.push(drop({ edit: "resize_station" as const, id, size_mm: size, height_mm: mm(r.height_mm, 0, 1800), ...grid }));
    else if (r.edit === "remove_station" && id) out.push({ edit: "remove_station", id });
    else if (r.edit === "define_part" && kind && ID.test(kind) && triple(r.size_mm) && Number.isFinite(num(r.weight_kg))) {
      out.push(drop({
        edit: "define_part" as const, kind, size_mm: r.size_mm.map((v) => clamp(num(v), 5, 1200)) as [number, number, number],
        weight_kg: clamp(num(r.weight_kg), 0.01, 100), shape: r.shape === "cylinder" ? ("cylinder" as const) : undefined, color: str(r.color, 20),
      }));
    } else if (r.edit === "add_objects" && kind && typeof r.at === "string") {
      const color = r.color === "red" || r.color === "blue" || r.color === "yellow" || r.color === "green" ? r.color : undefined;
      out.push(drop({
        edit: "add_objects" as const, kind, at: r.at, count: int(r.count, 1, 200) ?? 1, color,
        fragile: r.fragile === true ? true : undefined, damaged: r.damaged === true ? true : undefined,
      }));
    } else if (r.edit === "remove_objects") out.push({ edit: "remove_objects", select: cleanSelector(r.select) ?? {} });
    else if (r.edit === "add_signal" && typeof r.name === "string" && ID.test(r.name) && (r.dir === "in" || r.dir === "out")) {
      const means = r.dir === "in" ? partOnly(cleanSelector(r.means)) : null;
      out.push(drop({ edit: "add_signal" as const, name: r.name, dir: r.dir, pin: int(r.pin, 0, 7), means: means ?? undefined }));
    } else if (r.edit === "add_waypoint" && typeof r.name === "string" && ID.test(r.name) && triple(r.xyz_mm)) {
      out.push({ edit: "add_waypoint", name: r.name, xyz_mm: r.xyz_mm.map((v) => clamp(num(v), -3000, 3000)) as [number, number, number] });
    }
  }
  return out;
}

const hasOp = (steps: Step[], ops: string[]): boolean =>
  steps.some((s) => ops.includes(s.op) || (s.op === "repeat" && hasOp(s.body, ops)) || (s.op === "if" && (hasOp(s.then, ops) || hasOp(s.else ?? [], ops))));

/** The steps of a plan with every nested body flattened in, for counting and searching. */
export function allSteps(steps: Step[]): Step[] {
  return steps.flatMap((s) => (s.op === "repeat" ? [s, ...allSteps(s.body)] : s.op === "if" ? [s, ...allSteps(s.then), ...allSteps(s.else ?? [])] : [s]));
}

/**
 * Checks a raw plan against the scene and makes it safe to execute: unknown ids,
 * picks while already holding something and places with an empty gripper are
 * refused (and listed in `refused`), and nothing is left hanging in the gripper at
 * the end. Stations, signals and waypoints the plan's own cell edits create count as
 * known. Whether a move makes physical sense is checked in simulation.
 */
export function validatePlan(raw: unknown, scene: SceneDescription, source: Plan["source"]): Plan {
  const input = (raw ?? {}) as Raw;
  const edits = cleanEdits(input.cell_edits);
  const fresh = edits.some((e) => e.edit === "new_cell");
  const known: Known = {
    objects: new Set(fresh ? [] : scene.objects.map((o) => o.id)),
    locations: new Map(fresh ? [] : scene.locations.map((l) => [l.id, { slots: l.slots }])),
    signals: new Set(fresh ? [] : (scene.signals ?? []).map((s) => s.name)),
    waypoints: new Set(fresh ? [] : scene.waypoints ?? []),
    refused: [],
    left: MAX_STEPS,
  };
  for (const e of edits) {
    if (e.edit === "add_station") known.locations.set(e.id, { slots: (e.cols ?? 12) * (e.rows ?? 12) });
    else if (e.edit === "remove_station") known.locations.delete(e.id);
    else if (e.edit === "add_signal") known.signals.add(e.name);
    else if (e.edit === "add_waypoint") known.waypoints.add(e.name);
  }

  const speed = num(input.max_speed_mm_s);
  // A plan may end holding a part ("pick it up and hold it there"): home then carries it.
  const steps = cleanSteps(input.steps, known, false, 1).steps;
  // A freedrive ends the plan where the operator leaves the arm.
  const last = steps[steps.length - 1]?.op;
  if (steps.some((s) => s.op !== "home") && last !== "home" && last !== "freedrive") steps.push({ op: "home" });

  return {
    reply: typeof input.reply === "string" ? input.reply.trim().slice(0, 600) : "",
    question: typeof input.question === "string" && input.question.trim() ? input.question.trim().slice(0, 400) : null,
    steps,
    max_speed_mm_s: Number.isFinite(speed)
      ? Math.round(clamp(speed, SPEED_LIMITS.min, SPEED_LIMITS.max))
      : SPEED_LIMITS.default,
    source,
    ...(input.playground === true || hasOp(steps, ["throw", "toss"]) ? { playground: true } : {}),
    ...(edits.length ? { cell_edits: edits } : {}),
    ...(known.refused.length ? { refused: known.refused } : {}),
  };
}
