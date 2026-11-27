import { JOINT_NAMES, allSteps, partOnly, type Approach, type Condition, type Facing, type FlipTo, type Orientation, type ObjectKind, type Plan, type Selector, type Step, type ThrowStyle, type TraceShape } from "../shared/plan.ts";
import { BOX, CellState, FLOOR_Y, KINDS, LOCATIONS, LOCATION_BY_ID, MACHINE_IO, PAYLOAD_KG, SAFEGUARDING, aabbAt, compactConveyor, currentCell, extentsFor, extentsOf, isGrabbable, partQuat, safeguardingOf, stationWallTop, type Aabb, type ConveyorIO, type ObjectState } from "./cell.ts";
import { ARM, HOME, HOME_JOINTS, REACH, arcPoint, arcThrough, armBoxes, axesOf, cross3, currentArm, forward, heldCentreY, jointDistance, lerpJoints, lerpPose, nearestTurn, obbBounds, obbOverlaps, orientedOverlaps, poseWith, quatApply, quatFromYawAngle, quatInv, quatMul, rotate3, snapRest, solveIK, solveNear, toolQuat, turnBetween, turnPose, wrap, axesFromQuat, type Joints, type Obb, type Pose, type Quat, type V3 } from "./kinematics.ts";
import { gripperBoxes, gripperObbs } from "./gripper.ts";
import { APPROACH_SPEED, FRAGILE_SPEED, JOINT_ACCEL, JOINT_SPEED, JOINT_SPEED_SLOW, LIN_ACCEL, ROT_ACCEL, ROT_SPEED, TOUCH_SPEED, trapezoid } from "./profile.ts";
import { quatFromYaw, simulateThrow, type Frame } from "./physics.ts";

// Runs a validated plan against the simulated cell: loops, conditions and selectors
// are resolved as it goes, and every motion is checked for reach, clearance, payload
// and fit. The same program drives the animation and the exported controller code.

// Home belongs to the arm in use (arms.ts); re-exported so the bindings follow loadArm().
export { HOME, HOME_JOINTS } from "./kinematics.ts";

const GRIP_TIME = 0.4;
/** Conveyor belt speed, m/s, for timing feeds. */
const BELT_SPEED = 0.45;
const CLEARANCE = 0.08;
const LINK_WORDS = { upperarm: "upper arm", forearm: "forearm", wrist1: "wrist", wrist2: "wrist", wrist3: "wrist" } as const;
const EPS = 0.004;
/** Most a joint may turn between two samples of a straight move with the tool turned, rad. */
const MAX_JOINT_STEP = 0.5;
/** A joint move to a turned tool no further than this (slowest joint, rad) stays in the arm's own configuration. */
const SHORT_HOP = 1.2;
const G = 9.81;

// The arm's built-in force/torque sensor (arms.ts). Picks are weighed and places touch
// down on force, both measured as a change from a baseline, so the gripper's weight and
// sensor drift don't matter.
/** Contact force that ends a touchdown, N; less for fragile things. */
export const TOUCH_N = 15;
export const TOUCH_FRAGILE_N = 8;
/** How far past the expected surface a touchdown may go before giving up, m. */
export const TOUCH_OVERSHOOT = 0.01;
/** A touchdown crawls only the last this-many metres; the approach above it runs at approach speed. */
export const TOUCH_FROM = 0.01;
/** An approach slows down only for its last this-many metres. */
const APPROACH_ZONE = 0.04;
/** Coming down during the swing must clear everything by this much more than an ordinary move, m. */
const LOW_MARGIN = 0.03;
/** The most a carry rounds each corner between its moves (lift, swing, come down), m. */
const CARRY_BLEND = 0.05;
/** A part dropped into a bin is let go with its underside this far over the walls, m. */
const DROP_CLEAR = 0.05;
/** Lift after gripping, before weighing, m. */
const WEIGH_LIFT = 0.03;
const WEIGH_TIME = 0.3;
/** Weighed mass must be within this fraction of the expected mass. */
export const WEIGH_TOLERANCE = 0.3;
/** A simulated wait for an input, and for the operator at a pallet swap, s. */
const INPUT_TIME = 0.6;
const SWAP_TIME = 1.5;
/** A traced path runs this fast and this far over the surface unless the step says otherwise. */
const TRACE_SPEED = 0.1;
const TRACE_HEIGHT = 0.005;

/** Contact limit for a touchdown on this arm: never more than half the sensor's range. */
export function touchLimit(fragile: boolean): number {
  return Math.min(fragile ? TOUCH_FRAGILE_N : TOUCH_N, currentArm().ft.forceRange / 2);
}

/** Things under twice the sensor's accuracy can't be told from noise, so they aren't weighed. */
export function canWeigh(kg: number): boolean {
  return kg * G >= 2 * currentArm().ft.forceAccuracy;
}

// Contact and process moves (Phase 4). The simulator models them kinematically, with nominal
// contact; the export is force-limited on the arm's flange sensor, and stops if contact isn't
// where the simulation put it.
/** A move until contact stops this far short of what it would touch, so the simulated stop is clear of it, m. */
const CONTACT_MARGIN = 0.002;
/** Pushing: the gripper starts this far off the part's face, m; and pushes this fast, m/s. */
const PUSH_GAP = 0.02;
export const PUSH_SPEED = 0.05;
/** The pushing edge rides this far above the station's surface, m. */
const PUSH_LOW = 0.01;
/** Friction a push has to overcome, as a fraction of the part's weight (a conservative guess). */
const PUSH_FRICTION = 0.5;
/** Screwing: wrist 3 turns this fast, rad/s, and at most this far (a third of a turn, so a straight move can only go the one way round) before letting go and taking a new grip. */
export const SCREW_SPEED = 1.0;
export const SCREW_CHUNK = (2 * Math.PI) / 3;
/** How hard screwing presses along the tool to follow the thread, N. */
export const SCREW_PRESS_N = 10;
/** A screwed part is let go and the gripper backs straight off this far before anything else, m. */
export const SCREW_BACKOFF = 0.05;
/** Insertion presses no faster than this along the tool, m/s. */
export const INSERT_SPEED = 0.01;
/** A hand-over comes in no faster than this, m/s; and holds the part out here by default (Studio x, y, z). */
export const HANDOVER_SPEED = 0.15;
/** In front of the base, at a height to take a part from: 600 mm out and 300 up, or nearer on a small arm. */
const handoverAt = (): V3 => [0, Math.min(0.3, 0.4 * REACH), Math.min(0.6, 0.6 * REACH)];

/** The most force a step may ask of this arm's flange sensor: half its range, N. */
export function forceCap(): number {
  return currentArm().ft.forceRange / 2;
}

/** The most torque a step may work to: half the sensor's range, N·m. */
export function torqueCap(): number {
  return currentArm().ft.torqueRange / 2;
}

/** Playground towers may go this many layers high (reach permitting). */
export const TOWER_LAYERS = 8;
/** How many times round a loop that has no fixed count is simulated while looking for the point it repeats. */
export const MAX_LOOPS = 40;
/** A program may make this many picks, places and moves in all before it is cut short. */
const MAX_ACTIONS = 1500;

// Where free throws go: direction (radians, from +x towards +z), distance, extra height of the arc and spin.
const THROWS: Record<ThrowStyle, { dir: number; dist: number; apex: number; spin: number; swing: number }> = {
  baseball: { dir: 2.6, dist: 3.6, apex: 0.7, spin: 16, swing: 0.28 },
  lob: { dir: 2.1, dist: 2.5, apex: 1.4, spin: 6, swing: 0.45 },
  launch: { dir: 2.8, dist: 2.8, apex: 3.2, spin: 9, swing: 0.35 },
};

export type Segment =
  /** ramp: seconds spent speeding up (and again slowing down) in a trapezoidal move (profile.ts); 0 for a scripted swing. */
  | { kind: "movej"; from: Joints; to: Joints; duration: number; ramp: number; step: number }
  /** bead: a traced path, drawn as it is laid. */
  | { kind: "movel"; from: Pose; to: Pose; duration: number; ramp: number; step: number; bead?: boolean }
  /** A circular move from `from` through `via` to `to`, the tool turning evenly from one orientation to the other. */
  | { kind: "movec"; from: Pose; via: V3; to: Pose; duration: number; ramp: number; step: number }
  /** object: what the gripper closed on ("" for nothing). hold: how it holds it, when not by the top of an upright part. */
  | { kind: "grip"; object: string; duration: number; step: number; hold?: Grasp }
  /** The last few centimetres of a place, ended by contact force. */
  | { kind: "touchdown"; from: Pose; to: Pose; object: string; limit: number; duration: number; ramp: number; step: number }
  /** Held still after a pick while the flange sensor weighs the part. */
  | { kind: "weigh"; object: string; kg: number; duration: number; step: number }
  | { kind: "release"; object: string; location: string; slot: number; layer: number; yaw?: number; turn?: Quat; duration: number; step: number }
  | { kind: "wait"; duration: number; step: number }
  | { kind: "machine"; object: string; station: string; duration: number; step: number }
  /** The belt brings boxes forward to the pick position. */
  | { kind: "feed"; station: string; moves: { id: string; fromSlot: number; toSlot: number }[]; duration: number; step: number }
  /** A part arrives at a station that has a source. */
  | { kind: "supply"; object: ObjectState; duration: number; step: number }
  /** A full pallet is exchanged, or a tray reloaded. */
  | { kind: "swap"; station: string; duration: number; step: number }
  /** An output switched, or an input waited for. */
  | { kind: "io"; signal: string; value: boolean; wait: boolean; duration: number; step: number }
  | {
      kind: "throw";
      object: string;
      from: [number, number, number];
      to: [number, number, number];
      rest: [number, number, number];
      apex: number;
      flight: number;
      spin: number;
      yaw: number;
      landing: { location: string; slot: number; layer: number } | null;
      /** Recorded rigid-body flight, when physics is available. */
      frames?: Frame[];
      duration: number;
      step: number;
    }
  | { kind: "toss"; object: string; at: Pose; height: number; flight: number; duration: number; step: number }
  /** The closed gripper slides a part along its station: it starts gap metres off the part's face. */
  | { kind: "push"; from: Pose; to: Pose; object: string; gap: number; location: string; slot: number; duration: number; ramp: number; step: number }
  /** Screwing: let go, turn back, grip again, with the part held still where it is. */
  | { kind: "regrip"; object: string; from: Joints; to: Joints; duration: number; step: number }
  /** The held part is taken by a person and leaves the cell. */
  | { kind: "handover"; object: string; duration: number; step: number };

/**
 * How the gripper holds a part: where the part's centre is and how it is turned, both in the tool's
 * own frame (x the finger axis, z the approach). top: taken by its top face with the tool pointing down.
 */
export interface Grasp {
  p: V3;
  q: Quat;
  top: boolean;
}

/** How far the gripper stands off a part's face before coming in sideways, m. */
const SIDE_STANDOFF = 0.12;
/** Which way the gripper moves coming in from each side of the cell. */
const FROM: Record<Exclude<Approach, "top" | "side">, V3> = { front: [0, 0, -1], back: [0, 0, 1], left: [1, 0, 0], right: [-1, 0, 0] };

/** A digital input as the controller knows it. */
export interface Pin {
  pin: number;
  name: string;
}

export type Command =
  | { kind: "comment"; text: string }
  /** joints: the exact solution the Studio checked, sent as-is so the controller can't pick another arm configuration. */
  /** v: joint speed, rad/s (acceleration JOINT_ACCEL). */
  /** r: blend radius into the next move, m. */
  | { kind: "movej"; pose: Pose; joints: Joints; v: number; r?: number }
  /**
   * v: TCP speed, m/s (acceleration LIN_ACCEL). t: when turning the tool takes longer than the
   * line at v, the time the move is given, s, so the tool turns no faster than simulated.
   */
  | { kind: "movel"; pose: Pose; v: number; t?: number; r?: number }
  /** Through via to pose on a circle; v the TCP speed, m/s. */
  | { kind: "movec"; via: Pose; pose: Pose; v: number }
  /** empty: closing on nothing on purpose, so no part is checked for. */
  | { kind: "gripper"; close: boolean; empty?: boolean }
  | { kind: "sleep"; seconds: number }
  /** Everything on the flange: kg is gripper + part, part is the part alone, cog is their centre of gravity in the flange frame, m. */
  | { kind: "payload"; kg: number; part: number; cog: [number, number, number] }
  /** Zero the flange force/torque sensor. */
  | { kind: "ft_zero" }
  /** Weigh what the gripper holds and stop the run if it isn't kg within tolerance. */
  | { kind: "weigh"; object: string; kg: number }
  /** Move slowly towards pose (TOUCH_OVERSHOOT past it) until limit newtons of contact. */
  | { kind: "touchdown"; pose: Pose; object: string; limit: number }
  | { kind: "feed"; station: string; io: ConveyorIO }
  /** start / done: the machine's cycle-start output and cycle-done input. */
  | { kind: "cycle"; seconds: number; start: number; done: number; station: string }
  // Structure: everything up to the matching "end" is the body.
  /** Round and round: for ever, or until an input reads `value`. */
  | { kind: "loop"; until?: Pin & { value: boolean } }
  | ({ kind: "if"; value: boolean } & Pin)
  | { kind: "else" }
  | { kind: "end" }
  | ({ kind: "set_out"; value: boolean } & Pin)
  | ({ kind: "wait_in"; value: boolean; timeout?: number } & Pin)
  /** blocking: a pendant popup the operator must acknowledge; otherwise a line in the log. */
  | { kind: "popup"; text: string; blocking: boolean }
  | { kind: "counter"; name: string; set?: number; add?: number }
  // A loop that routes parts at run time is written as routines and a little bookkeeping.
  /** A routine: everything up to the matching "end" is its body. */
  | { kind: "def"; name: string }
  /** A condition on the program's own variables; closed by "end". */
  | { kind: "when"; expr: string; note?: string }
  /** One line as it stands: a call, an assignment. */
  | { kind: "raw"; text: string }
  /**
   * A straight crawl to pose that stops at the first contact over limit newtons. expect: the
   * simulation put contact before pose (none is then a fault), or none (contact on the way is).
   * store: the result goes to last_contact for a condition to read, instead of being checked.
   */
  | { kind: "contact"; pose: Pose; limit: number; expect: boolean; store: boolean }
  /** The closed gripper pushes a part to pose; more than limit newtons means it is stuck. */
  | { kind: "push"; pose: Pose; limit: number; object: string }
  /** Press the held part down to pose under force, searching in a spiral this wide if it sticks. */
  | { kind: "insert"; pose: Pose; force: number; spiral: number; object: string }
  /**
   * Turn the held part to pose (a turn about the tool's axis) in t seconds, pressing press newtons
   * along the tool. Over torque N·m means tight (screwing in: stops turning) or stuck (out: a fault).
   */
  | { kind: "screw_turn"; pose: Pose; t: number; torque: number; press: number; tight: boolean; object: string }
  /** Hold still until the part is pulled harder than limit newtons, for at most timeout seconds. */
  | { kind: "hand_over"; limit: number; timeout: number; object: string }
  /** The operator guides the arm by hand. */
  | { kind: "freedrive"; seconds: number }
  /** Pressing straight down (the base's -z) with force newtons, compliant up and down at no more than v m/s, until force_off. */
  | { kind: "force_on"; force: number; v: number }
  | { kind: "force_off" };

export interface Issue {
  step: number;
  kind: "reach" | "limit" | "blocked" | "full" | "collision" | "payload" | "fit" | "fragile" | "machine" | "empty" | "signal" | "grip" | "loop" | "holding" | "safeguarding" | "force";
  detail: string;
}

/**
 * loop_unrolled: a loop never came back to a state it had been in, so the export holds the passes
 * that were simulated rather than a true loop. branch_unchecked: the side of an input condition
 * that simulation didn't follow moves things, so what comes after was checked for the other side only.
 * sim_decided: a condition was decided from what the simulator knows about the parts.
 */
/**
 * force_capped: a force or torque asked for was more than the arm's sensor allows, and was lowered.
 * contact_check: the program has contact moves, which only the arm can confirm. freedrive_end: it
 * ends with the arm wherever the operator left it.
 */
export type Note = "fragile_slow" | "speed_capped" | "loop_unrolled" | "branch_unchecked" | "rerouted" | "sim_decided" | "route_unmapped" | "blend_dropped" | "ends_holding" | "force_capped" | "contact_check" | "freedrive_end";

export interface Program {
  segments: Segment[];
  commands: Command[];
  issues: Issue[];
  notes: Note[];
  collisions: number;
  cycleTime: number;
  speed: number;
  path: [number, number, number][];
  final: CellState;
  /** The last loop without a fixed count: whether it repeats exactly, and how many passes were simulated. */
  loop?: { periodic: boolean; passes: number; /** Decides where parts go from inputs, with a routine for every place. */ routed?: boolean };
  /** Parts set down (other than in bins), parts dropped in bins, and stations swapped. */
  stats: { placed: number; rejected: number; swaps: number };
}

export interface BuildOptions {
  /** Run loops that have no fixed count exactly this many times, without looking for a repeat (live production). */
  passes?: number;
  /** Where the arm is when the program starts (home when not given). */
  from?: { pose: Pose; joints: Joints };
}

/** One motion of a route: a joint move or a straight line to a pose. */
interface Leg {
  to: Pose;
  linear: boolean;
  slow?: boolean;
  /** Objects the gripper is allowed to be around (the one being picked or just released). */
  ignore?: string[];
  /** Tool speed for this leg, m/s. */
  v?: number;
  /** A joint move to exactly these angles (otherwise the solution nearest where the arm is). */
  joints?: Joints;
  /** A circular move through this point (linear is then ignored). */
  via?: V3;
  /** Checked as rounding the corner at its end by up to this much, m. */
  blend?: number;
  /** Checked with everything this much bigger, m: room to spare. */
  margin?: number;
  /**
   * A move through open air that the program makes on its own (lifting, carrying, coming down
   * to an approach, backing away, going home): the corner between two in a row is rounded, so
   * the arm doesn't stop there, wherever the rounded path still clears everything.
   */
  free?: boolean;
  bead?: boolean;
}

/** Which way the tool points for each facing, and the directions a tilt can lean. */
const FACE: Record<Facing, V3> = { down: [0, -1, 0], up: [0, 1, 0], front: [0, 0, 1], back: [0, 0, -1], left: [-1, 0, 0], right: [1, 0, 0] };
const DEG = Math.PI / 180;

const asksTurn = (o: Orientation) => o.face !== undefined || o.tilt_deg !== undefined || o.yaw_deg !== undefined;

/**
 * A pose at (x, y, z) turned the way a step asks. Facing a way starts the fingers square (along
 * the front-back line pointing down or up, level otherwise); a tilt then leans it towards a side
 * and yaw_deg turns it about its own axis. Without a facing it starts from `from` (a relative
 * move), or from tool down, heading 0. Asking for nothing keeps `from`'s orientation, or points down.
 */
function orientAs(x: number, y: number, z: number, o: Orientation, from: Pose | null): Pose {
  if (!asksTurn(o)) return from ? { x, y, z, yaw: from.yaw, ...(from.axes ? { axes: from.axes } : {}) } : { x, y, z, yaw: 0 };
  let a: V3;
  let f: V3;
  if (o.face) {
    a = FACE[o.face];
    f = o.face === "down" || o.face === "up" ? [0, 0, 1] : cross3([0, 1, 0], a);
  } else ({ a, f } = axesOf(from ?? { x, y, z, yaw: 0 }));
  if (o.tilt_deg) {
    const k = cross3(a, FACE[o.tilt_toward ?? "front"]);
    const n = Math.hypot(...k);
    if (n > 1e-9) {
      const unit: V3 = [k[0] / n, k[1] / n, k[2] / n];
      a = rotate3(a, unit, o.tilt_deg * DEG);
      f = rotate3(f, unit, o.tilt_deg * DEG);
    }
  }
  // About the tool's own axis, anticlockwise as seen from behind it (from above when it points down).
  if (o.yaw_deg) f = rotate3(f, [-a[0], -a[1], -a[2]], o.yaw_deg * DEG);
  return poseWith(x, y, z, a, f);
}

/**
 * A routing chain written with else ("if damaged, the bin; else if red, pallet A; else pallet B")
 * as the flat run of cases it means, first match first, the last as "everything else".
 */
function routesOf(s: Step): Step[] {
  if (s.op !== "if" || s.condition.type !== "held" || !s.else?.length || s.then.length !== 1 || s.then[0].op !== "place") return [s];
  const { else: rest, ...first } = s;
  if (rest.length !== 1) return [s];
  const next = rest[0];
  const tail: Step[] = next.op === "place" ? [{ op: "if", condition: { type: "held", select: {} }, then: [next] }] : routesOf(next);
  return tail.length === 1 && tail[0] === next ? [s] : [first, ...tail];
}

export function matches(o: ObjectState, sel: Selector): boolean {
  return (
    (!sel.kind || o.kind === sel.kind) &&
    (!sel.color || o.color === sel.color) &&
    (!sel.at || o.location === sel.at) &&
    (sel.fragile === undefined || Boolean(o.fragile) === sel.fragile) &&
    (!sel.condition || (sel.condition === "damaged") === Boolean(o.damaged)) &&
    (!sel.state || (sel.state === "finished") === Boolean(o.finished))
  );
}

const reachOut = (state: CellState, id: string) => {
  const [x, , z] = state.centre(id);
  return Math.hypot(x, z);
};

/** The object a selector means right now: something the arm could actually take (on top, and at the front of a robot-run belt). */
export function selectObject(state: CellState, sel: Selector): ObjectState | null {
  const found = [...state.objects.values()].filter((o) => {
    if (!matches(o, sel) || !state.isTopmost(o.id)) return false;
    if (o.location === "floor") return Boolean(o.pose && isGrabbable(o.pose));
    const loc = LOCATION_BY_ID.get(o.location);
    if (!loc) return false;
    // A machine's own part isn't "the next part" unless the selector asks for that station.
    if (loc.kind === "machine" && sel.at !== loc.id) return false;
    return !loc.io || o.slot === Math.min(...[...state.objects.values()].filter((b) => b.location === loc.id).map((b) => b.slot));
  });
  const order = sel.order ?? "front";
  found.sort((a, b) =>
    order === "top" ? b.layer - a.layer || a.slot - b.slot
    : order === "nearest" ? reachOut(state, a.id) - reachOut(state, b.id)
    : order === "farthest" ? reachOut(state, b.id) - reachOut(state, a.id)
    : a.slot - b.slot || b.layer - a.layer,
  );
  return found[0] ?? null;
}

export function buildProgram(plan: Plan, start: CellState, options: BuildOptions = {}): Program {
  let state = start.clone();
  let segments: Segment[] = [];
  const commands: Command[] = [];
  const issues: Issue[] = [];
  const notes = new Set<Note>();
  let path: [number, number, number][] = [];
  // The cell's safeguarding caps the speed whatever the plan asks for.
  const speedCap = SAFEGUARDING[safeguardingOf(currentCell())].maxSpeed;
  let planSpeed = Math.min(plan.max_speed_mm_s, speedCap) / 1000;
  let topSpeed = planSpeed;
  if (plan.max_speed_mm_s > speedCap && plan.steps.length) notes.add("speed_capped");
  const collided = new Set<string>();
  const signals = new Map((currentCell().signals ?? []).map((s) => [s.name, s]));
  const waypoints = new Map((currentCell().waypoints ?? []).map((w) => [w.name, w.at]));
  /** Positions the program itself remembered (save_waypoint), orientation and all. */
  const taught = new Map<string, Pose>();
  /** Whether the last move until contact was simulated as touching; a contact condition reads it. */
  let lastContact = false;
  /** A contact condition reads the result on the arm, so contact moves keep it rather than check it. */
  const storesContact = allSteps(plan.steps).some((x) => x.op === "if" && x.condition.type === "contact");
  const collaborative = safeguardingOf(currentCell()) === "collaborative";
  const capForce = (n: number) => {
    if (n > forceCap()) notes.add("force_capped");
    return Math.min(n, forceCap());
  };

  let pose: Pose = options.from?.pose ?? HOME;
  let joints: Joints = options.from?.joints ?? HOME_JOINTS;
  let holding: string | null = null;
  let step = 0;
  let actions = 0;
  let loop: Program["loop"];
  // While trying the side of a condition that simulation doesn't follow, nothing is shown.
  let silent = false;

  const held = () => (holding ? state.get(holding)! : null);
  const kindOf = (kind: ObjectKind) => KINDS[kind] ?? BOX;
  /** How the held part is held (set by pick and grip). */
  let grasp: Grasp | null = null;
  /** Held the usual way at this pose: an upright part by its top, the tool pointing down. */
  const plainHold = (tip: Pose) => !holding || (grasp?.top !== false && !tip.axes && !held()!.turn);
  /** Where the held part is with the tool at tip: its centre and orientation. */
  const heldPose = (tip: Pose): { c: V3; q: Quat } => {
    const t = toolQuat(tip);
    const off = quatApply(t, grasp!.p);
    return { c: [tip.x + off[0], tip.y + off[1], tip.z + off[2]], q: quatMul(t, grasp!.q) };
  };
  /** How far below the fingertip the held part reaches (the whole height for the usual hold, as always). */
  const heldH = () => {
    if (!holding) return 0;
    if (plainHold(pose)) return kindOf(held()!.kind).h;
    const { c, q } = heldPose(pose);
    return Math.max(0, pose.y - (c[1] - extentsFor(held()!.kind, q)[1] / 2));
  };
  const gentle = () => Boolean(held()?.fragile) && planSpeed > FRAGILE_SPEED;
  const speed = () => (gentle() ? FRAGILE_SPEED : planSpeed);
  const safeY = () => state.highestTop(holding ? [holding] : []) + heldH() + CLEARANCE;
  const failed = () => issues.some((i) => i.kind !== "collision");
  const fail = (kind: Issue["kind"], detail: string) => {
    issues.push({ step, kind, detail });
  };

  /** What the last pose that touched something was touching: "the forearm and Conveyor 1". */
  let touching = "";
  const hit = (label: string) => {
    const key = `${step}:${label}`;
    if (!collided.has(key)) {
      collided.add(key);
      issues.push({ step, kind: "collision", detail: touching ? `${label}: ${touching}` : label });
    }
  };

  /** Whether the arm at joints q (fingertip at tip) touches the cell, or its gripper and load its own upper arm. */
  const touches = (tip: Pose, q: Joints, obstacles: Aabb[]): boolean => {
    // The fingertip, the gripper itself (closed on what it holds, otherwise open), and the held part at its real turn.
    const opening = holding ? across() : currentArm().gripper.open;
    const what = (o: Aabb) => o.name ?? "the cell";
    const upper = () => armBoxes(q).find((l) => l.link === "upperarm")!;
    let selfHit: () => boolean;
    if (!tip.axes && plainHold(tip)) {
      // Pointing down: boxes around the turned parts, which err a little on the safe side.
      const shapes: Aabb[] = [pointBox(tip), ...gripperBoxes(currentArm(), tip, opening)];
      if (holding) shapes.push(aabbAt([tip.x, heldCentreY(tip.y, heldH()), tip.z], held()!.kind, tip.yaw));
      for (let i = 0; i < shapes.length; i++) {
        const o = obstacles.find((b) => overlaps(shapes[i], b));
        if (!o) continue;
        touching = `${holding && i === shapes.length - 1 ? holding : "the gripper"} and ${what(o)}`;
        return true;
      }
      selfHit = () => shapes.slice(1).some((s) => orientedOverlaps(upper(), s.min, s.max, EPS));
    } else {
      // Turned any other way: the gripper and the part as boxes turned with the tool.
      const shapes: Obb[] = [{ c: [tip.x, tip.y, tip.z], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], half: [0, 0, 0] }, ...gripperObbs(currentArm(), tip, opening)];
      if (holding) shapes.push(heldBox(tip));
      for (let i = 0; i < shapes.length; i++) {
        const o = obstacles.find((b) => orientedOverlaps(shapes[i], b.min, b.max, EPS));
        if (!o) continue;
        touching = `${holding && i === shapes.length - 1 ? holding : "the gripper"} and ${what(o)}`;
        return true;
      }
      selfHit = () => shapes.slice(1).some((s) => obbOverlaps(upper(), s, EPS));
    }
    // The links themselves: upper arm, forearm and wrists.
    for (const l of armBoxes(q)) {
      const o = obstacles.find((b) => orientedOverlaps(l, b.min, b.max, EPS));
      if (!o) continue;
      touching = `the ${LINK_WORDS[l.link]} and ${what(o)}`;
      return true;
    }
    if (!selfHit()) return false;
    touching = `${holding ? holding : "the gripper"} and the arm's own upper arm`;
    return true;
  };

  /** The held part as a box turned with it. */
  const heldBox = (tip: Pose): Obb => {
    const k = kindOf(held()!.kind);
    const { c, q } = heldPose(tip);
    return { c, axes: axesFromQuat(q), half: [k.w / 2, k.h / 2, k.d / 2] };
  };

  /** How wide the held part is between the fingers: its size along the tool's x. */
  const across = (): number => {
    const k = kindOf(held()!.kind);
    if (!grasp) return k.d;
    const [x, y, z] = axesFromQuat(grasp.q);
    return Math.abs(x[0]) * k.w + Math.abs(y[0]) * k.h + Math.abs(z[0]) * k.d;
  };

  interface Checked {
    reachable: boolean;
    /** Unreachable only because a joint would turn past its limit. */
    limit?: boolean;
    hits: boolean;
    joints: Joints;
    /** Distance: metres for a line, radians of the slowest joint for a joint move. */
    travel: number;
    points: [number, number, number][];
    /** A joint move: the most the fingertip travels per radian of the joint that moves furthest, m/rad. */
    lever?: number;
  }

  /** Follows one leg from a pose without committing to it. */
  const check = (from: { pose: Pose; joints: Joints }, leg: Leg): Checked => {
    const near = state.obstacles([...(leg.ignore ?? []), ...(holding ? [holding] : [])]);
    // A rounded corner strays up to the blend radius from it, so everything counts as that much bigger.
    const b = Math.max(leg.blend ?? 0, leg.margin ?? 0);
    const obstacles = b ? near.map((o) => ({ ...o, min: [o.min[0] - b, o.min[1] - b, o.min[2] - b] as V3, max: [o.max[0] + b, o.max[1] + b, o.max[2] + b] as V3 })) : near;
    const points: [number, number, number][] = [];
    let hits = false;
    /** The joints at p, following on from last without a jump; null if there are none, or only past a joint's limit. */
    const follow = (p: Pose, last: Joints): { q: Joints | null; limit: boolean } => {
      const sol = solveIK(p, last);
      let q = sol && nearestTurn(sol, last);
      // The usual configuration isn't where the arm is (a joint move left it elsewhere): stay on the arm's own.
      if (!q || jointDistance(last, q) > MAX_JOINT_STEP) {
        const own = solveNear(p, last);
        const turned = own && nearestTurn(own, last);
        if (turned && jointDistance(last, turned) <= MAX_JOINT_STEP) q = turned;
        else {
          // No way on without a jump, which a real movel can't make: the controller keeps turning and stops
          // at the limit (protective stop C150A0), or carries on in a configuration the Studio isn't checking.
          // A jump of a whole turn is a joint that would have to pass its limit.
          const wound = (x: Joints | null) => Boolean(x && x.some((v, i) => Math.abs(v - last[i]) > Math.PI));
          return { q: null, limit: wound(q) || wound(turned) || Boolean(own && !turned) || Boolean(sol && !q) };
        }
      }
      return { q, limit: false };
    };
    if (leg.via) {
      const arc = arcThrough([from.pose.x, from.pose.y, from.pose.z], leg.via, [leg.to.x, leg.to.y, leg.to.z]);
      if (!arc) return { reachable: false, hits, joints: from.joints, travel: 0, points };
      const samples = Math.max(4, Math.ceil(arc.length / 0.02), Math.ceil(turnBetween(from.pose, leg.to) / 0.05));
      let last = from.joints;
      for (let i = 1; i <= samples; i++) {
        const t = i / samples;
        const [x, y, z] = arcPoint(arc, t);
        const p = { ...lerpPose(from.pose, leg.to, t), x, y, z };
        const f = follow(p, last);
        if (!f.q) return { reachable: false, limit: f.limit, hits, joints: from.joints, travel: arc.length, points };
        hits ||= touches(p, f.q, obstacles);
        if (i % 3 === 0 || i === samples) points.push([x, y, z]);
        last = f.q;
      }
      return { reachable: true, hits, joints: last, travel: arc.length, points };
    }
    if (leg.linear) {
      const { to } = leg;
      const dist = Math.hypot(to.x - from.pose.x, to.y - from.pose.y, to.z - from.pose.z);
      // Every 2 cm along the line, and every 3 degrees the tool turns.
      const samples = Math.max(2, Math.ceil(dist / 0.02), Math.ceil(turnBetween(from.pose, to) / 0.05));
      let last = from.joints;
      for (let i = 1; i <= samples; i++) {
        const p = lerpPose(from.pose, to, i / samples);
        // Joints that would have to jump mean a singularity in the way, where a real movel stops.
        const { q, limit } = follow(p, last);
        if (!q) return { reachable: false, limit, hits, joints: from.joints, travel: dist, points };
        hits ||= touches(p, q, obstacles);
        if (i % 3 === 0 || i === samples) points.push([p.x, p.y, p.z]);
        last = q;
      }
      return { reachable: true, hits, joints: last, travel: dist, points };
    }
    // A turned tool keeps the arm's own configuration for a short hop, rather than swinging it over to the usual one.
    const own = !leg.joints && leg.to.axes ? solveNear(leg.to, from.joints) : null;
    const ownTurned = own && nearestTurn(own, from.joints);
    const sol = leg.joints ?? (ownTurned && jointDistance(from.joints, ownTurned) < SHORT_HOP ? ownTurned : solveIK(leg.to, from.joints));
    const target = sol && (leg.joints ?? nearestTurn(sol, from.joints));
    if (!target) return { reachable: false, limit: Boolean(sol), hits, joints: from.joints, travel: 0, points };
    const dq = jointDistance(from.joints, target);
    const samples = Math.max(4, Math.ceil(dq / 0.05));
    // movej turns every joint in step, so the fingertip's speed is the lead joint's speed times this lever.
    let lever = 0;
    let prev = forward(from.joints);
    for (let i = 1; i <= samples; i++) {
      const q = lerpJoints(from.joints, target, i / samples);
      const p = forward(q);
      hits ||= touches(p, q, obstacles);
      if (i % 2 === 0 || i === samples) points.push([p.x, p.y, p.z]);
      if (dq > 1e-9) lever = Math.max(lever, Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z) / (dq / samples));
      prev = p;
    }
    return { reachable: true, hits, joints: target, travel: dq, points, lever };
  };

  /** The last leg made, so its corner can be rounded into the next one (blendLast). */
  let lastLeg: { from: { pose: Pose; joints: Joints }; leg: Leg; command: Command; at: number; seg: number } | null = null;

  /** How fast the tool may turn: no point of the gripper or of what it holds faster than the plan's speed. */
  const turnSpeed = () => {
    const k = holding ? kindOf(held()!.kind) : null;
    const reach = Math.max(ARM.tool, k ? Math.hypot(k.w, k.h, k.d) : 0) + 0.05;
    return Math.min(ROT_SPEED, speed() / reach);
  };

  /** A line's profile, or the turn's when turning the tool takes longer. */
  const slower = (line: { duration: number; ramp: number }, turn: number) => {
    if (turn < 1e-6) return line;
    const rot = trapezoid(turn, turnSpeed(), ROT_ACCEL);
    return rot.duration > line.duration ? rot : line;
  };

  /** Makes one leg, recording what it does and anything it hits. False if it can't be reached. */
  const go = (leg: Leg, contact?: { object: string; limit: number }, as?: (to: Pose, duration: number) => Command): boolean => {
    const { to } = leg;
    if (leg.linear && !leg.via && Math.hypot(to.x - pose.x, to.y - pose.y, to.z - pose.z) < 1e-4 && turnBetween(pose, to) < 1e-4) return true;
    const from = { pose, joints };
    const c = check(from, leg);
    if (!c.reachable) {
      if (c.limit) fail("limit", "a joint would turn past its limit");
      else fail("reach", leg.via ? "the arc is out of reach, or its three points are in a line" : "out of reach");
      return false;
    }
    if (c.hits) hit(leg.via ? "arc" : leg.linear ? "linear move" : "joint move");
    path.push(...c.points);
    if (gentle()) notes.add("fragile_slow");
    let command: Command;
    if (leg.via) {
      const v = leg.v ?? speed();
      const prof = slower(trapezoid(c.travel, v, LIN_ACCEL), turnBetween(pose, to));
      segments.push({ kind: "movec", from: pose, via: leg.via, to, duration: prof.duration, ramp: prof.ramp, step });
      command = { kind: "movec", via: { ...lerpPose(pose, to, 0.5), x: leg.via[0], y: leg.via[1], z: leg.via[2] }, pose: to, v };
    } else if (leg.linear && contact) {
      // A crawl, so the force check can stop the arm within a few millimetres; then a moment to read the force.
      const prof = trapezoid(c.travel, TOUCH_SPEED, LIN_ACCEL);
      segments.push({ kind: "touchdown", from: pose, to, ...contact, duration: prof.duration + 0.25, ramp: prof.ramp, step });
      command = { kind: "touchdown", pose: to, ...contact };
    } else if (leg.linear) {
      const v = leg.v ?? (leg.slow ? Math.min(speed(), APPROACH_SPEED) : speed());
      const line = trapezoid(c.travel, v, LIN_ACCEL);
      const prof = slower(line, turnBetween(pose, to));
      segments.push({ kind: "movel", from: pose, to, duration: prof.duration, ramp: prof.ramp, step, ...(leg.bead ? { bead: true } : {}) });
      // When turning takes longer than the line, the move is given that long, so the turn is as slow as simulated.
      command = { kind: "movel", pose: to, v, ...(prof !== line ? { t: Math.ceil(prof.duration * 100) / 100 } : {}) };
    } else {
      // movej sets joint speed, not TCP speed: the fastest the joints may turn with the fingertip never
      // over the plan's speed anywhere along this move (its lever, sampled), and no faster than the
      // joints' own limit; fragile loads get UR's slower joint speed on top.
      const lever = Math.max(c.lever ?? 0, 0.05 * REACH);
      const v = Math.min(gentle() ? JOINT_SPEED_SLOW : JOINT_SPEED, speed() / lever);
      const prof = trapezoid(c.travel, v, JOINT_ACCEL);
      segments.push({ kind: "movej", from: joints, to: c.joints, duration: prof.duration, ramp: prof.ramp, step });
      command = { kind: "movej", pose: to, joints: c.joints, v };
    }
    // Contact and process moves are the same motion, written as their own guarded command.
    if (as) command = as(to, segments[segments.length - 1].duration);
    commands.push(command);
    const made = { from, leg, command, at: commands.length - 1, seg: segments.length - 1 };
    if (leg.free && lastLeg?.leg.free && lastLeg.at === made.at - 1 && lastLeg.seg === made.seg - 1) roundCorner(lastLeg, made);
    lastLeg = made;
    pose = to;
    joints = c.joints;
    actions++;
    return true;
  };

  /**
   * Rounds the corner at the end of the last move, if it was made since command `since`, by up
   * to mm, when it is still clear with everything that much bigger; otherwise it stops there, and says so.
   */
  const blendLast = (mm: number, since: number) => {
    const last = lastLeg;
    if (!last || last.at < since || (last.command.kind !== "movel" && last.command.kind !== "movej")) return;
    const r = mm / 1000;
    const c = check(last.from, { ...last.leg, blend: r });
    if (c.reachable && !c.hits) last.command.r = r;
    else notes.add("blend_dropped");
  };

  /**
   * A straight move. slow: an approach, at approach speed only for its last APPROACH_ZONE; anything
   * further is covered first at the plan's speed, along the same line.
   */
  const moveL = (to: Pose, slow: boolean, ignore: string[] = [], contact?: { object: string; limit: number }) => {
    const dist = Math.hypot(to.x - pose.x, to.y - pose.y, to.z - pose.z);
    if (slow && !contact && dist > APPROACH_ZONE + 0.02 && turnBetween(pose, to) < 1e-6) {
      const near = lerpPose(pose, to, 1 - APPROACH_ZONE / dist);
      if (!go({ to: near, linear: true, ignore, free: true })) return false;
    }
    return go({ to, linear: true, slow, ignore }, contact);
  };
  const moveJ = (to: Pose) => go({ to, linear: false });

  /** Whether every leg of a route can be reached without touching anything. */
  const clean = (legs: Leg[]): boolean => {
    let at = { pose, joints };
    for (const leg of legs) {
      const c = check(at, leg);
      if (!c.reachable || c.hits) return false;
      at = { pose: leg.to, joints: c.joints };
    }
    return true;
  };

  /** Whether every leg of a route can at least be reached. */
  const reachable = (legs: Leg[]): boolean => {
    let at = { pose, joints };
    for (const leg of legs) {
      const c = check(at, leg);
      if (!c.reachable) return false;
      at = { pose: leg.to, joints: c.joints };
    }
    return true;
  };

  /**
   * The carry height a route over these points (x, z) actually needs: over whatever lies under
   * the tool's track, rather than over the tallest thing in the whole cell. Between points the
   * track is taken as a joint move's: the bearing and the distance from the base both sweep evenly.
   */
  const heightOver = (...via: [number, number][]): number => {
    const k = holding ? kindOf(held()!.kind) : null;
    const plate = currentArm().gripper.plate;
    // Half the widest thing being carried, plus a margin for the arc a joint move really takes.
    const half = Math.max(k ? (plainHold(pose) ? Math.hypot(k.w, k.d) : Math.hypot(k.w, k.h, k.d)) / 2 : 0, plate ? Math.hypot(plate[0], plate[1]) / 2 : currentArm().gripper.open / 2 + 0.04) + 0.1;
    const obstacles = state.obstacles(holding ? [holding] : []).filter((o) => !o.beside);
    let top = FLOOR_Y;
    let [fx, fz] = [pose.x, pose.z];
    for (const [x, z] of via) {
      const r0 = Math.hypot(fx, fz);
      const r1 = Math.hypot(x, z);
      const a0 = Math.atan2(fz, fx);
      const turn = Math.atan2(z, x) - a0;
      const a1 = a0 + Math.atan2(Math.sin(turn), Math.cos(turn));
      for (let i = 0; i <= 16; i++) {
        const r = lerp(r0, r1, i / 16);
        const a = lerp(a0, a1, i / 16);
        const [px, pz] = [Math.cos(a) * r, Math.sin(a) * r];
        for (const o of obstacles) {
          const dx = Math.max(o.min[0] - px, 0, px - o.max[0]);
          const dz = Math.max(o.min[2] - pz, 0, pz - o.max[2]);
          if (Math.hypot(dx, dz) < half) top = Math.max(top, o.max[1]);
        }
      }
      [fx, fz] = [x, z];
    }
    return top + heldH() + CLEARANCE;
  };

  /**
   * Takes the tool to (x, z) at a carry height, at least minY up. Tries routes in turn and uses
   * the first that is clean: straight over at the height this route needs, over at the cell's
   * full clearance height, higher still, pulled in close to the base and turned (straight across,
   * then each way round the base), and by way of home. If none is, it takes one it can at least
   * reach and the collision is reported.
   */
  const carryTo = (x: number, z: number, yaw: number, minY: number, axes?: Pose["axes"]): boolean => {
    const full = safeY();
    // Arriving turned the way it is asked (tool down at this yaw, unless axes say otherwise); leaving as the tool is.
    const there = (px: number, py: number, pz: number): Pose => (axes ? { x: px, y: py, z: pz, yaw, axes } : { x: px, y: py, z: pz, yaw });
    const here = (px: number, py: number, pz: number): Pose => (pose.axes ? { x: px, y: py, z: pz, yaw: pose.yaw, axes: pose.axes } : { x: px, y: py, z: pz, yaw: pose.yaw });
    const rise = (h: number): Leg[] => (pose.y < h - 1e-3 ? [{ to: { ...pose, y: h }, linear: true }] : []);
    const over = (h: number): Leg[] => [...rise(h), { to: there(x, Math.max(h, minY), z), linear: false }];
    const local = heightOver([x, z]);
    // Round an obstacle rather than over it: in close to the base, no higher than that track needs.
    const r = Math.max(currentArm().minRadius + 0.12, 0.4 * REACH);
    const a0 = Math.atan2(pose.z, pose.x);
    const a1 = Math.atan2(z, x);
    const [in0, in1]: [number, number][] = [[Math.cos(a0) * r, Math.sin(a0) * r], [Math.cos(a1) * r, Math.sin(a1) * r]];
    const round = Math.min(full, heightOver(in0, in1, [x, z]));
    const homeward = Math.min(full, heightOver([HOME.x, HOME.z], [x, z]));
    // Each way round the base, by a point half way: one of them is the side a tall machine isn't on.
    const turn = Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0));
    const by = (sweep: number): Leg[] => {
      const mid: [number, number] = [Math.cos(a0 + sweep / 2) * r, Math.sin(a0 + sweep / 2) * r];
      const h = Math.min(full, heightOver(in0, mid, in1, [x, z]));
      const y = Math.max(h, pose.y);
      return [
        ...rise(h),
        { to: here(in0[0], y, in0[1]), linear: false },
        { to: there(mid[0], y, mid[1]), linear: false },
        { to: there(in1[0], y, in1[1]), linear: false },
        { to: there(x, Math.max(h, minY), z), linear: false },
      ];
    };
    const routes: Leg[][] = [
      ...(local < full - 0.02 ? [over(local)] : []),
      over(full),
      over(full + 0.15),
      [...rise(round), { to: here(in0[0], Math.max(round, pose.y), in0[1]), linear: false }, { to: there(in1[0], Math.max(round, pose.y), in1[1]), linear: false }, { to: there(x, Math.max(round, minY), z), linear: false }],
      ...(Math.abs(turn) > 0.6 ? [by(turn), by(turn - Math.sign(turn) * 2 * Math.PI)] : []),
      [...rise(homeward), { to: { ...HOME, y: Math.max(homeward, HOME.y) }, linear: false }, { to: there(x, Math.max(homeward, minY), z), linear: false }],
    ];
    // Each way, first coming down during the swing, as a production program does, where that clears
    // everything with room to spare; then arriving high to come straight down. Last, the same ways
    // coming down on the last leg with no more than the usual room: far out, a smaller arm can't
    // hold the height it carried at closer in.
    const low = (legs: Leg[], margin?: number): Leg[] | null => {
      const last = legs[legs.length - 1];
      return last.to.y > minY + 1e-3 ? [...legs.slice(0, -1), { to: there(x, minY, z), linear: false, ...(margin ? { margin } : {}) }] : null;
    };
    const tries: { legs: Leg[]; base: number }[] = [];
    routes.forEach((legs, base) => {
      const down = low(legs, LOW_MARGIN);
      if (down) tries.push({ legs: down, base });
      tries.push({ legs, base });
    });
    routes.forEach((legs, base) => {
      const down = low(legs);
      if (down) tries.push({ legs: down, base });
    });
    const usual = local < full - 0.02 ? 1 : 0;
    let chosen = tries.findIndex((t) => clean(t.legs));
    if (chosen >= 0 && tries[chosen].base > usual) notes.add("rerouted");
    // Nothing clean: the usual way if it can be reached, else any way that can, so the collision is what gets reported.
    if (chosen < 0) {
      const at = tries.findIndex((t) => t.base === usual && !t.legs[t.legs.length - 1].margin);
      chosen = reachable(tries[at].legs) ? at : Math.max(at, tries.findIndex((t) => reachable(t.legs)));
    }
    return carry(tries[chosen].legs);
  };

  /**
   * Makes a carry's moves, rounding each corner between them (lift into swing, swing into coming
   * down) where the rounded path still clears everything by the blend radius: the arm keeps moving
   * instead of stopping at each one. Each corner takes at most 40% of either move, so blends never overlap.
   */
  const carry = (legs: Leg[]): boolean => legs.every((leg) => go({ ...leg, free: true }));

  const roundCorner = (a: { from: { pose: Pose; joints: Joints }; leg: Leg; at: number; seg: number }, b: { from: { pose: Pose; joints: Joints }; leg: Leg; at: number; seg: number }) => {
    const ca = commands[a.at];
    const sa = segments[a.seg];
    const sb = segments[b.seg];
    if (ca.kind !== "movel" && ca.kind !== "movej") return;
    if (!("ramp" in sa) || !("ramp" in sb)) return;
    const len = (f: Pose, t: Pose) => Math.hypot(t.x - f.x, t.y - f.y, t.z - f.z);
    const r = Math.min(CARRY_BLEND, 0.4 * len(a.from.pose, a.leg.to), 0.4 * len(b.from.pose, b.leg.to));
    if (r < 0.01) return;
    const ok = [check(a.from, { ...a.leg, blend: r }), check(b.from, { ...b.leg, blend: r })].every((c) => c.reachable && !c.hits);
    if (!ok) return;
    ca.r = r;
    // It no longer stops at the corner: the slowing down into it and the speeding up out of it overlap.
    const saved = Math.min(sa.ramp, sb.ramp);
    sa.duration -= saved;
    sa.ramp = Math.min(sa.ramp, sa.duration / 2);
  };

  const pin = (name: string, dir: "in" | "out"): number | null => {
    const s = signals.get(name);
    if (!s) fail("signal", `there is no signal called ${name}`);
    else if (s.dir !== dir) fail("signal", `${name} is an ${s.dir === "in" ? "input" : "output"}`);
    else return s.pin;
    return null;
  };

  /** A condition the simulator can decide. Inputs are read on the real controller; here they read as expected. */
  const holds = (c: Condition): boolean => {
    const cmp = (a: number) => {
      const b = c.value ?? 1;
      return c.cmp === "<" ? a < b : c.cmp === "<=" ? a <= b : c.cmp === "==" ? a === b : c.cmp === "!=" ? a !== b : c.cmp === ">" ? a > b : a >= b;
    };
    let result = true;
    if (c.type === "count") result = cmp([...state.objects.values()].filter((o) => matches(o, c.select ?? {})).length);
    else if (c.type === "full") result = state.chooseSlot(c.station!) === null;
    else if (c.type === "empty") result = ![...state.objects.values()].some((o) => o.location === c.station);
    else if (c.type === "counter") result = cmp(state.counters.get(c.name!) ?? 0);
    else if (c.type === "held") result = Boolean(holding) && matches(held()!, c.select ?? {});
    if (c.type !== "input" && c.type !== "counter") notes.add("sim_decided");
    return c.not ? !result : result;
  };

  // Steps ------------------------------------------------------------------

  /**
   * A pick any other way than from above an upright part: from above a part lying on a side or
   * upside down (the fingers across whichever level side fits), or from the side, the gripper
   * level and coming in square to the part's nearest face. The grasp is what the tool then holds.
   */
  const pickTurned = (obj: ObjectState, approach: Approach): boolean => {
    const k = kindOf(obj.kind);
    const g = currentArm().gripper;
    const c = state.centre(obj.id);
    const q = partQuat(obj);
    const ext = extentsOf(obj);
    const axes = axesFromQuat(q);
    const dims = [k.w, k.h, k.d];
    // The part's own level axes, both ways: the faces a gripper can come square to, or close across.
    const level = [0, 1, 2].filter((i) => Math.abs(axes[i][1]) < 0.5).flatMap((i) => [{ n: axes[i], size: dims[i] }, { n: axes[i].map((v) => -v) as V3, size: dims[i] }]);
    const fits = (size: number) => g.kind !== "fingers" || size <= g.open + 1e-6;
    let tip: Pose;
    let standoff: Pose | null = null;
    if (approach === "top") {
      // Fingers across the narrower level side that fits.
      const across = level.filter((l) => fits(l.size)).sort((a, b) => a.size - b.size)[0];
      if (!across) return fail("grip", `${obj.id} is too wide for the fingers whichever way it is taken`), false;
      const yaw = Math.atan2(across.n[0], across.n[2]);
      tip = { x: c[0], y: c[1] + ext[1] / 2 - ARM.grip, z: c[2], yaw };
    } else {
      const r = Math.hypot(c[0], c[2]) || 1;
      const want: V3 = approach === "side" ? [c[0] / r, 0, c[2] / r] : FROM[approach];
      // Square to a face, the fingers closing across the part, level. From a named side, the face that
      // way; from "the side", the faces nearest the robot first, and the first one the arm can come in to cleanly.
      const ways = level
        .filter((l) => approach === "side" ? dot(l.n, want) > -0.5 : l === level.reduce((b, m) => (dot(m.n, want) > dot(b.n, want) ? m : b)))
        .sort((x, y) => dot(y.n, want) - dot(x.n, want))
        .map((face) => {
          const a = face.n;
          const f: V3 = [a[2], 0, -a[0]];
          const width = level.find((l) => Math.abs(dot(l.n, f)) > 0.9)?.size ?? k.d;
          const reach = face.size / 2 - ARM.grip;
          const at = poseWith(c[0] - a[0] * reach, c[1], c[2] - a[2] * reach, a, f);
          return { width, tip: at, standoff: { ...at, x: at.x - a[0] * SIDE_STANDOFF, z: at.z - a[2] * SIDE_STANDOFF } as Pose };
        })
        .filter((w) => fits(w.width));
      if (!ways.length) return fail("grip", `${obj.id} is too wide for the fingers from ${approach === "side" ? "any side" : `the ${approach}`}`), false;
      const way = ways.find((w) => clean([{ to: w.standoff, linear: false }, { to: w.tip, linear: true, ignore: [obj.id] }])) ?? ways[0];
      tip = way.tip;
      standoff = way.standoff;
    }
    const first = standoff ?? tip;
    if (!carryTo(first.x, first.z, first.yaw, first.y + (standoff ? 0 : CLEARANCE), first.axes)) return false;
    if (standoff && pose.y > standoff.y + 1e-3 && !moveL(standoff, false)) return false;
    if (!moveL(tip, true, [obj.id])) return false;
    segments.push({ kind: "grip", object: obj.id, duration: GRIP_TIME, step, hold: holdOf(tip, c, q) });
    commands.push({ kind: "ft_zero" }, { kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME });
    holding = obj.id;
    grasp = holdOf(tip, c, q);
    if (canWeigh(k.kg)) {
      moveL({ ...pose, y: pose.y + WEIGH_LIFT }, true);
      segments.push({ kind: "weigh", object: obj.id, kg: k.kg, duration: WEIGH_TIME, step });
      commands.push({ kind: "weigh", object: obj.id, kg: k.kg });
    }
    commands.push(payloadCommand(obj.kind, grasp.p));
    // Straight up until the part's underside clears its own top, before swinging away.
    const lift = Math.min(safeY(), tip.y + ext[1] + CLEARANCE);
    if (pose.y < lift - 1e-3) go({ to: { ...pose, y: lift }, linear: true, free: true });
    return !failed();
  };

  /**
   * Tries something and keeps it only if it runs clean: no new problem and nothing touched.
   * Otherwise the cell, the arm, the program and its record are put back as they were.
   */
  const attempt = (fn: () => boolean): boolean => {
    const before = { at: snapshot(), issues: issues.length, commands: commands.length, collided: [...collided], notes: [...notes], lastLeg };
    if (fn() && issues.length === before.issues) return true;
    restore(before.at);
    issues.length = before.issues;
    commands.length = before.commands;
    collided.clear();
    for (const c of before.collided) collided.add(c);
    notes.clear();
    for (const n of before.notes) notes.add(n);
    lastLeg = before.lastLeg;
    return false;
  };

  /**
   * Turns a part over where it lies, a quarter turn at a time, the way a person would with one
   * hand: take it by the top, lift it clear, swing the tool over a quarter turn so it points level
   * one way, which rolls the part that way, and set it down again on the same spot. The face that
   * should end up on top is first turned, in hand, to face the way it will roll. Each pass tries
   * rolling it towards the robot, away from it, then to either side, and keeps the first that is clean.
   */
  const flip = (id: string, to: FlipTo): boolean => {
    for (let pass = 0; pass < 3; pass++) {
      const obj = state.get(id)!;
      const ownUp = axesFromQuat(partQuat(obj))[1];
      const done = to === "upright" ? ownUp[1] > 0.9 : to === "upside_down" ? ownUp[1] < -0.9 : Math.abs(ownUp[1]) < 0.5;
      if (done) return true;
      const c = state.centre(id);
      const r = Math.hypot(c[0], c[2]) || 1;
      const out: V3 = [c[0] / r, 0, c[2] / r];
      const ways: V3[] = [[-out[0], 0, -out[2]], out, [out[2], 0, -out[0]], [-out[2], 0, out[0]]];
      if (ways.some((d) => attempt(() => roll(id, to, d)))) continue;
      // None runs clean: make the usual one for real, so what stops it is reported.
      roll(id, to, ways[0]);
      return false;
    }
    return fail("blocked", `${id} couldn't be turned ${to.replace("_", " ")}`), false;
  };

  /** One quarter turn of a flip: the tool swings from pointing down to pointing level along d, and the part's face towards d comes up. */
  const roll = (id: string, to: FlipTo, d: V3): boolean => {
    const obj = state.get(id)!;
    const ownUp = axesFromQuat(partQuat(obj))[1];
    const { location, slot } = obj;
    const k = kindOf(obj.kind);
    const c = state.centre(id);
    // The face that is to come up: the part's own top for upright, its bottom for upside down.
    const want: V3 = to === "upside_down" ? (ownUp.map((v) => -v) as V3) : ownUp;
    if (!pick(id)) return false;
    // High enough over whatever is within its reach as it swings (not the whole cell) to turn it freely.
    const swing = Math.hypot(k.w, k.h, k.d);
    const nearby = state.obstacles([id]).filter((o) => !o.beside && Math.hypot(Math.max(o.min[0] - c[0], 0, c[0] - o.max[0]), Math.max(o.min[2] - c[2], 0, c[2] - o.max[2])) < swing);
    const clear = Math.max(FLOOR_Y, ...nearby.map((o) => o.max[1])) + swing + CLEARANCE;
    if (pose.y < clear - 1e-3 && !moveL({ ...pose, y: clear }, false)) return false;
    if (to !== "on_side" && Math.abs(want[1]) < 0.5) {
      // Lying with that face to one side: turn it in hand until the face looks the way it will roll.
      const turn = Math.atan2(want[2] * d[0] - want[0] * d[2], want[0] * d[0] + want[2] * d[2]);
      const n = Math.ceil(Math.abs(turn) / (Math.PI / 2) - 1e-9);
      for (let i = 0; i < n; i++) if (!go({ to: turnPose(pose, [0, 1, 0], turn / n), linear: true })) return false;
    }
    if (!go({ to: turnPose(pose, cross3(axesOf(pose).a, d), Math.PI / 2), linear: true })) return false;
    // Set down just as it now hangs (a turn of nothing), on the spot it came from.
    return place(location, slot, 0);
  };

  /** The grasp of a part centred at c turned q, by a tool at tip. */
  const holdOf = (tip: Pose, c: V3, q: Quat): Grasp => {
    const t = toolQuat(tip);
    return { p: quatApply(quatInv(t), [c[0] - tip.x, c[1] - tip.y, c[2] - tip.z]), q: quatMul(quatInv(t), q), top: !tip.axes && Math.abs(c[0] - tip.x) < 1e-6 && Math.abs(c[2] - tip.z) < 1e-6 };
  };

  /**
   * Sets the held part down any other way than the usual: it lands with whichever of its faces is
   * nearest down as it is held (turned by yaw about the vertical first, if given), and the tool goes
   * wherever that puts it. It comes down from above, touches down on force, and backs off the way the
   * tool points: straight up for a tool pointing down, back out sideways for a level one.
   */
  const placeTurned = (location: string, target: { slot: number; layer: number }, yaw: number | null): boolean => {
    const obj = held()!;
    const now = heldPose(pose).q;
    let rest = snapRest(yaw !== null ? quatMul(quatFromYawAngle(yaw), now) : now);
    if (yaw === null) {
      // No heading asked for: of the four ways round it can land, the one that has the tool pointing
      // out from the robot there, as an arm reaching for it naturally would (an upright tool can't tell).
      const [sx, sz] = LOCATION_BY_ID.get(location)!.slotXZ[target.slot];
      const r = Math.hypot(sx, sz) || 1;
      const outward = (k: number) => {
        const t = quatMul(quatMul(quatFromYawAngle((k * Math.PI) / 2), rest.turn ?? quatFromYawAngle(rest.yaw)), quatInv(grasp!.q));
        const a = axesFromQuat(t)[2];
        return (a[0] * sx + a[2] * sz) / r;
      };
      const best = [0, 1, 2, 3].reduce((b, k) => (outward(k) > outward(b) + 1e-6 ? k : b), 0);
      if (best) rest = snapRest(quatMul(quatFromYawAngle((best * Math.PI) / 2), rest.turn ?? quatFromYawAngle(rest.yaw)));
    }
    const q = rest.turn ?? quatFromYawAngle(rest.yaw);
    const up = extentsFor(obj.kind, q)[1];
    const off = state.objects.get(obj.id)!;
    state.objects.delete(obj.id);
    const c = state.centreOn(location, target.slot, target.layer, obj.kind, up);
    state.objects.set(obj.id, off);
    const t = quatMul(q, quatInv(grasp!.q));
    const back = quatApply(t, grasp!.p);
    const [tx, , tz] = axesFromQuat(t);
    let tip = poseWith(c[0] - back[0], c[1] - back[1], c[2] - back[2], tz, tx);
    const bin = currentCell().stations.find((st) => st.id === location && st.kind === "bin");
    const settle = () => {
      state.move(obj.id, location, target.slot, target.layer, rest.yaw, rest.turn);
      holding = null;
    };
    if (bin) {
      // Let go with its underside just over the walls, as the usual way does.
      const lift = Math.max(0, stationWallTop(bin) + DROP_CLEAR - (c[1] - up / 2));
      tip = { ...tip, y: tip.y + lift };
      if (!carryTo(tip.x, tip.z, tip.yaw, tip.y, tip.axes)) return false;
      if (!moveL(tip, true)) return false;
      const from: V3 = [c[0], c[1] + lift, c[2]];
      const flight = Math.sqrt((2 * lift) / G);
      segments.push({ kind: "throw", object: obj.id, from, to: c, rest: c, apex: from[1], flight, spin: 0, yaw: 0, landing: { location, ...target }, duration: flight, step });
      commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
      settle();
      return true;
    }
    if (!carryTo(tip.x, tip.z, tip.yaw, tip.y + CLEARANCE, tip.axes)) return false;
    if (!moveL({ ...tip, y: tip.y + TOUCH_FROM }, true)) return false;
    if (!moveL(tip, true, [], { object: obj.id, limit: touchLimit(Boolean(obj.fragile)) })) return false;
    segments.push({ kind: "release", object: obj.id, location, ...target, ...(rest.yaw && !rest.turn ? { yaw: rest.yaw } : {}), ...(rest.turn ? { turn: rest.turn } : {}), duration: GRIP_TIME, step });
    commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
    settle();
    // Back off the way the tool points: up from above, out sideways from the side.
    const a = axesOf(tip).a;
    if (a[1] < -0.7) moveL({ ...tip, y: tip.y + CLEARANCE }, true, [obj.id]);
    else {
      const out: Pose = { ...tip, x: tip.x - a[0] * SIDE_STANDOFF, y: tip.y - a[1] * SIDE_STANDOFF, z: tip.z - a[2] * SIDE_STANDOFF };
      // Then up until the lowest part of the level gripper is clear over the part's top.
      const low = Math.min(...gripperObbs(currentArm(), out, currentArm().gripper.open).map((b) => obbBounds(b).min[1]));
      const rise = Math.max(CLEARANCE, c[1] + up / 2 + CLEARANCE - low);
      if (moveL(out, true, [obj.id])) moveL({ ...out, y: out.y + rise }, true, [obj.id]);
    }
    return !failed();
  };

  const pick = (id: string, approach: Approach = "top"): boolean => {
    const obj = state.get(id)!;
    const k = kindOf(obj.kind);
    commands.push({ kind: "comment", text: `${pad(step)} PICK ${id}` });
    if (holding) {
      fail("holding", "the gripper is already holding something");
      return false;
    }
    if (k.kg > PAYLOAD_KG) {
      fail("payload", `${id} weighs ${k.kg} kg`);
      return false;
    }
    const g = currentArm().gripper;
    const plain = approach === "top" && !obj.turn;
    if (plain && g.kind === "fingers" && k.d > g.open + 1e-6) {
      fail("grip", `${id} is ${Math.round(k.d * 1000)} mm across and the fingers open ${Math.round(g.open * 1000)} mm`);
      return false;
    }
    if (obj.location === "floor" && obj.pose && !isGrabbable(obj.pose)) {
      fail("blocked", `${id} is lying on its side or out of reach`);
      return false;
    }
    if (!state.isTopmost(id)) {
      fail("blocked", `${id} has something on top`);
      return false;
    }
    // A robot-run conveyor: only the front box can be picked, and the belt runs until it's at the pick position.
    const belt = LOCATION_BY_ID.get(obj.location);
    if (belt?.io) {
      const front = [...state.objects.values()].filter((o) => o.location === belt.id).sort((a, b) => a.slot - b.slot)[0];
      if (front?.id !== id) {
        fail("blocked", `${id} isn't at the front of the belt`);
        return false;
      }
      const moves = compactConveyor(state, belt.id);
      const travel = moves.length ? Math.abs(belt.slotXZ[moves[0].fromSlot][0] - belt.slotXZ[0][0]) : 0;
      commands.push({ kind: "feed", station: belt.id, io: belt.io });
      segments.push({ kind: "feed", station: belt.id, moves, duration: travel / BELT_SPEED + 0.3, step });
    }
    if (!plain) return pickTurned(obj, approach);
    const [x, y, z] = state.centre(id);
    const yaw = obj.location === "floor" ? 0 : obj.yaw ?? 0;
    const top = y + k.h / 2;
    if (!carryTo(x, z, yaw, top + CLEARANCE)) return false;
    // Down until the fingers straddle the top of the box.
    if (!moveL({ x, y: top - ARM.grip, z, yaw }, true, [id])) return false;
    // Zero the sensor with the fingers around the part, so the lift reads only its weight.
    segments.push({ kind: "grip", object: id, duration: GRIP_TIME, step });
    commands.push({ kind: "ft_zero" }, { kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME });
    holding = id;
    grasp = { p: [0, 0, k.h / 2 - ARM.grip], q: quatMul(quatInv(toolQuat(pose)), quatFromYawAngle(yaw)), top: true };
    if (canWeigh(k.kg)) {
      moveL({ x, y: top - ARM.grip + WEIGH_LIFT, z, yaw }, true);
      segments.push({ kind: "weigh", object: id, kg: k.kg, duration: WEIGH_TIME, step });
      commands.push({ kind: "weigh", object: id, kg: k.kg });
    }
    commands.push(payloadCommand(obj.kind));
    // Straight up clear of its neighbours before swinging away.
    const lift = Math.min(safeY(), top + k.h + CLEARANCE);
    if (pose.y < lift - 1e-3) go({ to: { ...pose, y: lift }, linear: true, free: true });
    return !failed();
  };

  /** yaw: the heading to set it down at (the usual hold), or how far to turn it first (any other); null for as it is. */
  const place = (location: string, slot: number | undefined, yaw: number | null, maxLayers?: number): boolean => {
    const loc = LOCATION_BY_ID.get(location)!;
    commands.push({ kind: "comment", text: `${pad(step)} PLACE ${holding} -> ${loc.label}` });
    const obj = held();
    if (!obj) {
      fail("holding", "there is nothing in the gripper to put down");
      return false;
    }
    const k = kindOf(obj.kind);
    if (!loc.accepts.includes(obj.kind)) {
      fail("fit", `${obj.kind} does not belong on ${loc.label}`);
      return false;
    }
    // The part is in the gripper, not where it was picked from: its old spot counts as free.
    const off = state.objects.get(obj.id)!;
    state.objects.delete(obj.id);
    const target = state.chooseSlot(location, slot, maxLayers ?? (plan.playground ? TOWER_LAYERS : undefined));
    const under = target && state.top(location, target.slot);
    // Where it lands on the usual hold: on whatever really is under it there.
    const landing = target && state.centreOn(location, target.slot, target.layer, obj.kind);
    state.objects.set(obj.id, off);
    if (!target) {
      fail("full", `${loc.label} has no room left`);
      return false;
    }
    if (!plan.playground && under?.fragile) {
      fail("fragile", `slot ${target.slot + 1} has a fragile box on top`);
      return false;
    }
    if (!plainHold(pose)) return placeTurned(location, target, yaw);
    yaw ??= 0;
    const [x, y, z] = landing!;
    const top = y + k.h / 2;
    const bin = currentCell().stations.find((st) => st.id === location && st.kind === "bin");
    if (bin) {
      // Rejects are dropped, as at a real reject station: let go with the part's underside just over
      // the walls rather than reach the wrist down inside past them, and the part falls into its place.
      const releaseY = Math.max(stationWallTop(bin) + DROP_CLEAR + k.h - ARM.grip, top - ARM.grip);
      if (!carryTo(x, z, yaw, releaseY)) return false;
      if (!moveL({ x, y: releaseY, z, yaw }, true)) return false;
      const from: [number, number, number] = [x, heldCentreY(releaseY, k.h), z];
      const flight = Math.sqrt((2 * Math.max(0, from[1] - y)) / G);
      segments.push({ kind: "throw", object: obj.id, from, to: [x, y, z], rest: [x, y, z], apex: from[1], flight, spin: 0, yaw: 0, landing: { location, ...target }, duration: flight, step });
      commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
      state.move(obj.id, location, target.slot, target.layer);
      holding = null;
      return true;
    }
    if (!carryTo(x, z, yaw, top + CLEARANCE)) return false;
    // Down at approach speed to just above the surface, then the force-limited crawl for the rest.
    if (!moveL({ x, y: top - ARM.grip + TOUCH_FROM, z, yaw }, true)) return false;
    if (!moveL({ x, y: top - ARM.grip, z, yaw }, true, [], { object: obj.id, limit: touchLimit(Boolean(obj.fragile)) })) return false;
    segments.push({ kind: "release", object: obj.id, location, ...target, ...(yaw ? { yaw } : {}), duration: GRIP_TIME, step });
    commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
    state.move(obj.id, location, target.slot, target.layer, yaw);
    holding = null;
    // The fingers start around the box they just let go of: up and away at the usual speed.
    go({ to: { x, y: top + CLEARANCE, z, yaw }, linear: true, ignore: [obj.id], free: true });
    return !failed();
  };

  /** The object a pick by selector takes; a station with a source supplies one if it has run dry. */
  const next = (sel: Selector): ObjectState | null => {
    const found = selectObject(state, sel);
    if (found || !sel.at) return found;
    const arrived = state.supply(sel.at);
    if (!arrived) return null;
    segments.push({ kind: "supply", object: { ...arrived }, duration: 0, step });
    return matches(arrived, sel) ? arrived : selectObject(state, sel);
  };

  const home = () => {
    commands.push({ kind: "comment", text: `${pad(step)} HOME` });
    const local: Leg[] = [];
    const up = Math.min(safeY(), heightOver([HOME.x, HOME.z]));
    if (pose.y < up - 1e-3) local.push({ to: { ...pose, y: up }, linear: true });
    // Exactly the home angles, not a wrist turn away: every script starts by moving to them.
    local.push({ to: HOME, linear: false, joints: HOME_JOINTS });
    // The way it was always done: up to full clearance, across above home if that is higher, then down.
    const full: Leg[] = [];
    const y = Math.max(pose.y, safeY());
    if (pose.y < y - 1e-3) full.push({ to: { ...pose, y }, linear: true });
    const across = { ...HOME, y };
    if (y > HOME.y + 1e-3 && lineInReach({ ...pose, y }, across)) full.push({ to: across, linear: true });
    full.push({ to: HOME, linear: false, joints: HOME_JOINTS });
    // Or round whatever is in the way, in close to the base.
    const r = Math.max(currentArm().minRadius + 0.12, 0.4 * REACH);
    const a0 = Math.atan2(pose.z, pose.x);
    const a1 = Math.atan2(HOME.z, HOME.x);
    const [in0, in1]: [number, number][] = [[Math.cos(a0) * r, Math.sin(a0) * r], [Math.cos(a1) * r, Math.sin(a1) * r]];
    const h = Math.max(pose.y, Math.min(safeY(), heightOver(in0, in1, [HOME.x, HOME.z])));
    const round: Leg[] = [
      ...(pose.y < h - 1e-3 ? [{ to: { ...pose, y: h }, linear: true }] : []),
      { to: { x: in0[0], y: h, z: in0[1], yaw: 0 }, linear: false },
      { to: { x: in1[0], y: Math.max(h, HOME.y), z: in1[1], yaw: 0 }, linear: false },
      { to: HOME, linear: false, joints: HOME_JOINTS },
    ];
    // Each way round the base by a point half way, for something tall standing between.
    const turn = Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0));
    const by = (sweep: number): Leg[] => {
      const mid: [number, number] = [Math.cos(a0 + sweep / 2) * r, Math.sin(a0 + sweep / 2) * r];
      const hy = Math.max(pose.y, Math.min(safeY(), heightOver(in0, mid, in1, [HOME.x, HOME.z])));
      return [
        ...(pose.y < hy - 1e-3 ? [{ to: { ...pose, y: hy }, linear: true }] : []),
        { to: { x: in0[0], y: hy, z: in0[1], yaw: 0 }, linear: false },
        { to: { x: mid[0], y: hy, z: mid[1], yaw: 0 }, linear: false },
        { to: { x: in1[0], y: Math.max(hy, HOME.y), z: in1[1], yaw: 0 }, linear: false },
        { to: HOME, linear: false, joints: HOME_JOINTS },
      ];
    };
    const routes = [local, full, round, ...(Math.abs(turn) > 0.6 ? [by(turn), by(turn - Math.sign(turn) * 2 * Math.PI)] : [])];
    let chosen = routes.findIndex(clean);
    if (chosen === 2) notes.add("rerouted");
    if (chosen < 0) chosen = reachable(full) ? 1 : Math.max(0, routes.findIndex(reachable));
    for (const leg of routes[chosen]) if (!go({ ...leg, free: true })) return;
  };

  const tracePoints = (shape: TraceShape, cx: number, cz: number, w: number, d: number, extra: { points_mm?: [number, number][]; turns?: number } = {}): [number, number][] => {
    if (shape === "line") return [[cx - w / 2, cz], [cx + w / 2, cz]];
    if (shape === "path") return (extra.points_mm ?? []).map(([x, z]) => [cx + x / 1000, cz + z / 1000] as [number, number]);
    if (shape === "spiral") {
      // Outwards from the middle, 24 points a turn, to the size given.
      const turns = extra.turns ?? 3;
      const r = Math.min(w, d) / 2;
      const n = Math.ceil(24 * turns);
      return Array.from({ length: n + 1 }, (_, i) => {
        const a = (i / 24) * 2 * Math.PI;
        const rr = (r * i) / n;
        return [cx + Math.cos(a) * rr, cz + Math.sin(a) * rr] as [number, number];
      });
    }
    if (shape === "circle") {
      const r = Math.min(w, d) / 2;
      return Array.from({ length: 25 }, (_, i) => [cx + Math.cos((i / 24) * 2 * Math.PI) * r, cz + Math.sin((i / 24) * 2 * Math.PI) * r] as [number, number]);
    }
    if (shape === "zigzag") {
      const rows = Math.max(2, Math.round(d / 0.04) + 1);
      return Array.from({ length: rows }, (_, i) => {
        const z = cz - d / 2 + (i / (rows - 1)) * d;
        const xs = i % 2 ? [cx + w / 2, cx - w / 2] : [cx - w / 2, cx + w / 2];
        return xs.map((x) => [x, z] as [number, number]);
      }).flat();
    }
    const [x0, x1, z0, z1] = [cx - w / 2, cx + w / 2, cz - d / 2, cz + d / 2];
    return [[x0, z0], [x1, z0], [x1, z1], [x0, z1], [x0, z0]];
  };

  /** Everything that must be put back to try the other side of a condition and then carry on from this one. */
  const snapshot = () => ({ state: state.clone(), pose, joints, holding, grasp, planSpeed, segments: segments.length, path: path.length, actions });
  const restore = (s: ReturnType<typeof snapshot>) => {
    ({ state, pose, joints, holding, grasp, planSpeed, actions } = s);
    segments = segments.slice(0, s.segments);
    path = path.slice(0, s.path);
  };

  /** A loop with no fixed count: round until the cell and the arm are back where a pass began, and mark that stretch as the loop. */
  const loopUntilRepeat = (body: Step[], until?: Pin & { value: boolean }, most = MAX_LOOPS) => {
    // What the body's decisions can depend on: the cell, the gripper, where the arm is, and (if it reads them) its counters.
    const counted = JSON.stringify(body).includes('"type":"counter"');
    const mark = () => `${state.signature(counted)}#${holding ? 1 : 0}#${[pose.x, pose.y, pose.z, pose.yaw, ...(pose.axes ? [...pose.axes.a, ...pose.axes.f] : [])].map((v) => v.toFixed(3)).join(",")}`;
    const seen = new Map<string, { at: number; joints: Joints }>();
    const limit = options.passes ?? most;
    let passes = 0;
    let from = -1;
    for (; passes < limit && !failed() && actions < MAX_ACTIONS; passes++) {
      if (options.passes === undefined) {
        const sig = mark();
        const was = seen.get(sig);
        // Back where a pass began, with every joint at the same angle (not a turn further round).
        if (was && jointDistance(was.joints, joints) < 1e-6) {
          from = was.at;
          break;
        }
        seen.set(sig, { at: commands.length, joints });
      }
      const before = commands.length;
      run(body, false);
      // A pass that does nothing would go round for ever without showing anything.
      if (commands.length === before) break;
    }
    loop = { periodic: from >= 0, passes };
    if (from >= 0) {
      commands.push({ kind: "end" });
      commands.splice(from, 0, { kind: "loop", ...(until ? { until } : {}) });
    } else if (options.passes === undefined && !failed()) notes.add("loop_unrolled");
  };

  /**
   * A loop that sends each part somewhere according to what it is, written so the controller can
   * run it for ever: the "is it damaged, is it red" questions become inputs (signals whose
   * `means` matches), each destination gets a counter, and there is one checked routine for
   * every place a part can go. Each routine starts where a pick ends and finishes back over the
   * pick position, and is checked with every other destination full, the most there can be in
   * its way. Null when the loop isn't of that shape or an input is missing.
   */
  const routedLoop = (body: Step[], until?: Pin & { value: boolean }): Command[] | null => {
    type Route = { station: string; test?: Pin & { value: boolean } };
    const guards: Extract<Step, { op: "swap" }>[] = [];
    const counters: Extract<Step, { op: "counter" }>[] = [];
    const routes: Route[] = [];
    let source: string | undefined;
    for (const s of body.flatMap(routesOf)) {
      const only = s.op === "if" && !s.else?.length && s.then.length === 1 ? s.then[0] : null;
      if (s.op === "counter") counters.push(s);
      else if (s.op === "if" && s.condition.type === "full" && !s.condition.not && only?.op === "swap" && only.station === s.condition.station && !source) guards.push(only);
      else if (s.op === "pick" && s.select?.at && !source) source = s.select.at;
      else if (s.op === "place" && source && s.slot === undefined && !s.yaw_deg) routes.push({ station: s.location });
      else if (s.op === "if" && s.condition.type === "held" && only?.op === "place" && source && only.slot === undefined && !only.yaw_deg) {
        const part = partOnly(s.condition.select);
        // "Holding anything" is always true here; anything else needs an input that reports it.
        if (!part) routes.push({ station: only.location });
        else {
          const same = (a: Selector) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(part).sort());
          const signal = [...signals.values()].find((g) => g.dir === "in" && g.means && same(g.means));
          // "In good condition" is "not damaged": the damaged input, read off.
          const good = part.condition === "ok" && Object.keys(part).length === 1;
          const damaged = good ? [...signals.values()].find((g) => g.dir === "in" && g.means && JSON.stringify(g.means) === '{"condition":"damaged"}') : undefined;
          if (!signal && !damaged) {
            notes.add("route_unmapped");
            return null;
          }
          if (signal) routes.push({ station: only.location, test: { pin: signal.pin, name: signal.name, value: !s.condition.not } });
          else routes.push({ station: only.location, test: { pin: damaged!.pin, name: damaged!.name, value: Boolean(s.condition.not) } });
        }
      } else return null;
    }
    const from = source ? LOCATION_BY_ID.get(source) : undefined;
    if (!from || !routes.some((r) => r.test) || routes.some((r) => !LOCATION_BY_ID.has(r.station))) return null;
    const kind = from.supply?.kind ?? [...state.objects.values()].find((o) => o.location === from.id)?.kind;
    if (!kind) return null;
    const k = kindOf(kind);
    const [px, pz] = from.slotXZ[0];
    const above: Pose = { x: px, y: from.surface + k.h + CLEARANCE, z: pz, yaw: 0 };
    const aboveJoints = solveIK(above);
    if (!aboveJoints) return null;

    const begin = snapshot();
    const wasSilent = silent;
    silent = true;
    const part = (id: string, location: string, slot: number, layer: number): ObjectState => ({ id, kind, location, slot, layer, ...(kind === "box" ? { color: "red" as const } : {}) });
    const stations = [...new Set(routes.map((r) => r.station))];
    // Each destination as it is after an exchange, and how many parts it then takes.
    const empty = begin.state.clone();
    for (const o of [...empty.objects.values()]) if (o.location === from.id) empty.objects.delete(o.id);
    for (const id of stations) empty.swap(id);
    const fill = (cell: CellState, id: string, n: number): number => {
      let i = 0;
      for (; i < n; i++) {
        const at = cell.chooseSlot(id);
        if (!at) break;
        cell.objects.set(`_${id}_${i}`, part(`_${id}_${i}`, id, at.slot, at.layer));
      }
      return i;
    };
    const room = new Map(stations.map((id) => [id, fill(empty.clone(), id, 200)]));
    /** The cell with `n` parts on `id`, every other destination full, and the next part waiting at the pick position. */
    const cellWith = (id: string | null, n: number): CellState => {
      const cell = empty.clone();
      for (const other of stations) fill(cell, other, other === id ? n : room.get(other)!);
      cell.objects.set("_next", part("_next", from.id, 0, 0));
      return cell;
    };
    const capture = (fn: () => void): Command[] => {
      const at = commands.length;
      fn();
      return commands.splice(at);
    };
    const backOver = () => {
      if (carryTo(above.x, above.z, above.yaw, above.y) && pose.y > above.y + 1e-3) moveL(above, false);
      // The pick routine starts from exactly these angles; a wrist a turn further round is wound back here, where it was checked.
      if (!failed() && jointDistance(joints, aboveJoints) > 1e-6) go({ to: above, linear: false, joints: aboveJoints });
    };
    const out: Command[] = [];

    // The pick: always the same, from over the pick position.
    state = cellWith(null, 0);
    state.objects.set(kind, { ...state.get("_next")!, id: kind });
    state.objects.delete("_next");
    pose = above;
    joints = aboveJoints;
    holding = null;
    out.push({ kind: "def", name: `pick_${from.id}` }, ...capture(() => pick(kind)), { kind: "end" });
    const lifted = { pose, joints };
    const picked = grasp;

    // One routine for each place on each destination.
    for (const id of stations) {
      for (let n = 0; n < room.get(id)!; n++) {
        state = cellWith(id, n);
        state.objects.set(kind, part(kind, from.id, 0, 0));
        state.objects.delete("_next");
        ({ pose, joints } = lifted);
        holding = kind;
        grasp = picked;
        const moves = capture(() => {
          if (!place(id, undefined, 0)) return;
          state.objects.set("_next", part("_next", from.id, 0, 0));
          backOver();
        });
        out.push({ kind: "def", name: `place_${id}_${n}` }, ...moves, { kind: "end" });
      }
    }

    // How full each destination is as the loop starts; one that matches no count is exchanged first.
    const starts = new Map(
      stations.map((id) => {
        const here = (cell: CellState) => [...cell.objects.values()].filter((o) => o.location === id).map((o) => `${o.kind}|${o.slot}|${o.layer}`).sort().join(";");
        const now = here(begin.state);
        for (let n = 0; n <= room.get(id)!; n++) {
          const cell = empty.clone();
          fill(cell, id, n);
          if (here(cell) === now) return [id, n] as const;
        }
        return [id, room.get(id)!] as const;
      }),
    );

    // From wherever the arm is to over the pick position, in the cell as it really is.
    restore(begin);
    silent = true;
    const approach = capture(backOver);
    const swaps = new Map(guards.map((g) => [g.station, capture(() => exec(g))]));
    restore(begin);
    silent = wasSilent;

    out.push({ kind: "comment", text: "How many parts are on each destination" });
    for (const id of stations) out.push({ kind: "raw", text: `n_${id} = ${starts.get(id)}` });
    out.push(...approach, { kind: "loop", ...(until ? { until } : {}) });
    for (const id of stations) {
      const exchange = swaps.get(id);
      if (!exchange) continue;
      out.push({ kind: "when", expr: `n_${id} >= ${room.get(id)}`, note: `${LOCATION_BY_ID.get(id)!.label} is full` }, ...exchange, { kind: "raw", text: `n_${id} = 0` }, { kind: "end" });
    }
    out.push({ kind: "raw", text: `pick_${from.id}()` }, { kind: "raw", text: "placed = False" });
    for (const r of routes) {
      const label = LOCATION_BY_ID.get(r.station)!.label;
      const test = r.test ? ` and get_standard_digital_in(${r.test.pin}) == ${r.test.value ? "True" : "False"}` : "";
      out.push({ kind: "when", expr: `not placed${test}`, note: r.test ? `${r.test.name}: to ${label}` : `everything else: to ${label}` });
      for (let n = 0; n < room.get(r.station)!; n++) {
        out.push({ kind: "when", expr: `n_${r.station} == ${n}` }, { kind: "raw", text: `place_${r.station}_${n}()` }, { kind: "end" });
      }
      out.push(
        { kind: "when", expr: `n_${r.station} >= ${room.get(r.station)}` },
        { kind: "popup", text: `${label} is full`, blocking: true },
        { kind: "raw", text: "halt" },
        { kind: "end" },
        { kind: "raw", text: `n_${r.station} = n_${r.station} + 1` },
        { kind: "raw", text: "placed = True" },
        { kind: "end" },
      );
    }
    out.push({ kind: "when", expr: "not placed" }, { kind: "popup", text: "No input says where this part goes", blocking: true }, { kind: "raw", text: "halt" }, { kind: "end" });
    for (const c of counters) out.push({ kind: "counter", name: c.name, ...(c.set !== undefined ? { set: c.set } : { add: c.add ?? 1 }) });
    out.push({ kind: "end" });
    return out;
  };

  /** A loop with no fixed count: written to route by inputs where it can be, else found by simulating until it repeats. */
  const anyLoop = (body: Step[], until?: Pin & { value: boolean }) => {
    const routed = options.passes === undefined ? routedLoop(body, until) : null;
    if (!routed) return loopUntilRepeat(body, until);
    // A few passes are still simulated, for the picture and the cycle time; the program is the routed one.
    const at = commands.length;
    const decided = notes.has("sim_decided");
    loopUntilRepeat(body, until, 3);
    commands.length = at;
    commands.push(...routed);
    notes.delete("loop_unrolled");
    if (!decided) notes.delete("sim_decided");
    loop = { periodic: true, passes: loop?.passes ?? 0, routed: true };
  };

  /** What "over" a station is measured from: its surface, or the top of its walls for a bin or a machine. */
  const floorOf = (id: string): number => {
    const st = currentCell().stations.find((x) => x.id === id);
    const loc = LOCATION_BY_ID.get(id)!;
    return st && (st.kind === "bin" || st.kind === "machine") ? Math.max(loc.surface, stationWallTop(st)) : loc.surface;
  };

  /** Where a move ends: as moveStep works it out. Null (and the issue raised) when there is no such place. */
  const moveTarget = (s: Extract<Step, { op: "move" }>): Pose | null => {
    if (s.by_mm) {
      const [dx, dy, dz] = s.by_mm.map((v) => v / 1000);
      let d: V3 = [dx, dy, dz];
      if (s.frame === "tool") {
        const { a, f } = axesOf(pose);
        const y = cross3(a, f);
        d = [0, 1, 2].map((i) => f[i] * dx + y[i] * dy + a[i] * dz) as V3;
      }
      return orientAs(pose.x + d[0], pose.y + d[1], pose.z + d[2], s, pose);
    }
    const loc = s.to ? LOCATION_BY_ID.get(s.to) : undefined;
    const saved = s.to && !loc ? taught.get(s.to) : undefined;
    if (loc) {
      const slot = s.slot ?? 0;
      const [x, z] = loc.slots > 1 && s.slot === undefined ? centreOf(loc.slotXZ) : loc.slotXZ[slot];
      const tops = state.obstacles(holding ? [holding] : []).filter((o) => !o.beside && x > o.min[0] && x < o.max[0] && z > o.min[2] && z < o.max[2]).map((o) => o.max[1]);
      return orientAs(x, Math.max(floorOf(loc.id), ...tops) + heldH() + (s.above_mm ?? 100) / 1000, z, s, null);
    }
    if (saved) return asksTurn(s) ? orientAs(saved.x, saved.y, saved.z, s, null) : saved;
    const at = s.to ? waypoints.get(s.to) : s.xyz_mm ? (s.xyz_mm.map((v) => v / 1000) as [number, number, number]) : undefined;
    if (!at) {
      fail("reach", `there is no station or waypoint called ${s.to}`);
      return null;
    }
    return orientAs(at[0], at[1], at[2], s, null);
  };

  /**
   * How far along a straight line from here to `to` the tool, or what it holds, first comes within
   * CONTACT_MARGIN of the cell (0 to 1), or null if it touches nothing on the way.
   */
  const contactAlong = (to: Pose): number | null => {
    const obstacles = state.obstacles(holding ? [holding] : []);
    const dist = Math.hypot(to.x - pose.x, to.y - pose.y, to.z - pose.z);
    const samples = Math.max(2, Math.ceil(dist / 0.001));
    const grow = (b: Aabb): Aabb => ({ min: b.min.map((v) => v - CONTACT_MARGIN) as V3, max: b.max.map((v) => v + CONTACT_MARGIN) as V3 });
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const tip = lerpPose(pose, to, t);
      const lead = grow(holding ? (plainHold(tip) && !tip.axes ? aabbAt([tip.x, heldCentreY(tip.y, heldH()), tip.z], held()!.kind, tip.yaw) : obbBounds(heldBox(tip))) : pointBox(tip));
      if (lead.min[1] <= FLOOR_Y || obstacles.some((o) => overlaps(lead, o))) return (i - 1) / samples;
    }
    return null;
  };

  /** A straight crawl that stops on contact: where the simulation puts the contact, the arm must find it. */
  const contactMove = (s: Extract<Step, { op: "move" }>) => {
    const target = moveTarget(s);
    if (!target) return;
    const limit = capForce(s.until_contact_n!);
    const at = contactAlong(target);
    const stop = at === null ? target : lerpPose(pose, target, at);
    const dist = Math.hypot(target.x - pose.x, target.y - pose.y, target.z - pose.z);
    // On the arm it is allowed a little past where contact should come, never past the move's end.
    const past = at === null ? target : lerpPose(pose, target, Math.min(1, at + (CONTACT_MARGIN + TOUCH_OVERSHOOT) / Math.max(dist, 1e-6)));
    lastContact = at !== null;
    notes.add("contact_check");
    go({ to: stop, linear: true }, { object: holding ?? "", limit }, () => ({ kind: "contact", pose: past, limit, expect: lastContact, store: storesContact }));
  };

  /** Where a move goes: over a station, to a remembered or named position, to a point, or this far from where it is. */
  const moveStep = (s: Extract<Step, { op: "move" }>) => {
    if (s.by_mm) {
      const [dx, dy, dz] = s.by_mm.map((v) => v / 1000);
      let d: V3 = [dx, dy, dz];
      if (s.frame === "tool") {
        const { a, f } = axesOf(pose);
        const y = cross3(a, f);
        d = [0, 1, 2].map((i) => f[i] * dx + y[i] * dy + a[i] * dz) as V3;
      }
      go({ to: orientAs(pose.x + d[0], pose.y + d[1], pose.z + d[2], s, pose), linear: true });
      return;
    }
    let target: Pose;
    const loc = s.to ? LOCATION_BY_ID.get(s.to) : undefined;
    const saved = s.to && !loc ? taught.get(s.to) : undefined;
    if (loc) {
      const slot = s.slot ?? 0;
      const [x, z] = loc.slots > 1 && s.slot === undefined ? centreOf(loc.slotXZ) : loc.slotXZ[slot];
      const tops = state.obstacles(holding ? [holding] : []).filter((o) => !o.beside && x > o.min[0] && x < o.max[0] && z > o.min[2] && z < o.max[2]).map((o) => o.max[1]);
      target = orientAs(x, Math.max(floorOf(loc.id), ...tops) + heldH() + (s.above_mm ?? 100) / 1000, z, s, null);
    } else if (saved) target = asksTurn(s) ? orientAs(saved.x, saved.y, saved.z, s, null) : saved;
    else {
      const at = s.to ? waypoints.get(s.to) : s.xyz_mm ? (s.xyz_mm.map((v) => v / 1000) as [number, number, number]) : undefined;
      if (!at) return fail("reach", `there is no station or waypoint called ${s.to}`);
      target = orientAs(at[0], at[1], at[2], s, null);
    }
    if (s.linear) moveL(target, false);
    else if (!target.axes) {
      if (carryTo(target.x, target.z, target.yaw, target.y) && pose.y > target.y + 1e-3) moveL(target, false);
    } else if (clean([{ to: target, linear: false }])) go({ to: target, linear: false });
    else {
      // Turned: over there with the tool down the usual way, then turn into it where it stands.
      const down: Pose = { x: target.x, y: target.y, z: target.z, yaw: target.yaw };
      if (!carryTo(down.x, down.z, down.yaw, down.y)) return;
      if (pose.y > down.y + 1e-3 && !moveL(down, false)) return;
      go({ to: target, linear: true });
    }
  };

  /** A point an arc passes through or ends at: given in mm, a remembered or named position, or just over a station. */
  const pointOf = (id?: string, mm?: [number, number, number]): V3 | null => {
    if (mm) return mm.map((v) => v / 1000) as V3;
    if (!id) return null;
    const saved = taught.get(id);
    if (saved) return [saved.x, saved.y, saved.z];
    const loc = LOCATION_BY_ID.get(id);
    if (loc) {
      // 100 mm over whatever stands at the station's middle, as a move there goes.
      const [x, z] = centreOf(loc.slotXZ);
      const tops = state.obstacles(holding ? [holding] : []).filter((o) => !o.beside && x > o.min[0] && x < o.max[0] && z > o.min[2] && z < o.max[2]).map((o) => o.max[1]);
      return [x, Math.max(floorOf(loc.id), ...tops) + heldH() + 0.1, z];
    }
    return (waypoints.get(id) as V3 | undefined) ?? null;
  };

  /** Closes the gripper. A part whose top is between the fingers (tool down) is then held; otherwise it closes on nothing. */
  const grip = () => {
    if (holding) return fail("holding", "the gripper is already holding something");
    const between = pose.axes
      ? undefined
      : [...state.objects.values()].find((o) => {
          if (!state.isTopmost(o.id)) return false;
          const b = state.aabb(o.id);
          return pose.x > b.min[0] && pose.x < b.max[0] && pose.z > b.min[2] && pose.z < b.max[2] && Math.abs(pose.y - (b.max[1] - ARM.grip)) < 0.015;
        });
    if (between) {
      const k = kindOf(between.kind);
      const g = currentArm().gripper;
      if (k.kg > PAYLOAD_KG) return fail("payload", `${between.id} weighs ${k.kg} kg`);
      if (g.kind === "fingers" && k.d > g.open + 1e-6) return fail("grip", `${between.id} is ${Math.round(k.d * 1000)} mm across and the fingers open ${Math.round(g.open * 1000)} mm`);
    }
    segments.push({ kind: "grip", object: between?.id ?? "", duration: GRIP_TIME, step, ...(between?.turn ? { hold: holdOf(pose, state.centre(between.id), partQuat(between)) } : {}) });
    if (!between) {
      commands.push({ kind: "gripper", close: true, empty: true }, { kind: "sleep", seconds: GRIP_TIME });
      return;
    }
    holding = between.id;
    grasp = holdOf(pose, state.centre(between.id), partQuat(between));
    commands.push({ kind: "ft_zero" }, { kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(between.kind, grasp.p));
  };

  /** Opens the gripper. A part resting on a station spot is set down there; anything else falls from where it is. */
  const release = () => {
    commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME });
    if (!holding) {
      segments.push({ kind: "wait", duration: GRIP_TIME, step });
      return;
    }
    commands.push(payloadCommand(null));
    const obj = held()!;
    const { c, q: hq } = heldPose(pose);
    const rest = snapRest(hq);
    const up = extentsFor(obj.kind, rest.turn ?? quatFromYawAngle(rest.yaw))[1];
    for (const loc of LOCATIONS) {
      if (!loc.accepts.includes(obj.kind)) continue;
      for (let i = 0; i < loc.slots; i++) {
        if (Math.hypot(loc.slotXZ[i][0] - c[0], loc.slotXZ[i][1] - c[2]) > 0.03) continue;
        const at = state.chooseSlot(loc.id, i);
        if (!at || at.slot !== i || Math.abs(state.centreOn(loc.id, i, at.layer, obj.kind, up)[1] - c[1]) > 0.015) continue;
        segments.push({ kind: "release", object: obj.id, location: loc.id, slot: i, layer: at.layer, ...(rest.yaw && !rest.turn ? { yaw: rest.yaw } : {}), ...(rest.turn ? { turn: rest.turn } : {}), duration: GRIP_TIME, step });
        state.move(obj.id, loc.id, i, at.layer, rest.yaw, rest.turn);
        holding = null;
        return;
      }
    }
    holding = null;
    // Let go in mid-air: it falls, tumbling with real physics when that is loaded.
    const yaw = pose.yaw;
    const frames = simulateThrow({ state, id: obj.id, from: c, yaw, q: hq, velocity: [0, 0, 0], spin: [0, 0, 0] });
    if (frames) {
      const end = frames[frames.length - 1];
      segments.push({ kind: "throw", object: obj.id, from: c, to: end.p, rest: end.p, apex: c[1], flight: end.t, spin: 0, yaw, landing: null, frames, duration: end.t, step });
      state.drop(obj.id, [...end.p, ...end.q]);
      return;
    }
    // Without physics: straight down onto whatever is under it.
    const under = state.obstacles([obj.id]).filter((o) => c[0] > o.min[0] && c[0] < o.max[0] && c[2] > o.min[2] && c[2] < o.max[2] && o.max[1] <= c[1] - up / 2 + 1e-6);
    const lands: V3 = [c[0], Math.max(FLOOR_Y, ...under.map((o) => o.max[1])) + up / 2, c[2]];
    const flight = Math.sqrt((2 * Math.max(0, c[1] - lands[1])) / G);
    segments.push({ kind: "throw", object: obj.id, from: c, to: lands, rest: lands, apex: c[1], flight, spin: 0, yaw, landing: null, duration: flight + 0.05, step });
    state.drop(obj.id, [...lands, ...(rest.turn ?? quatFromYawAngle(rest.yaw))]);
  };

  /** Slides a part along its station to another slot, the closed gripper (or the vacuum plate's edge) pushing it. */
  const push = (s: Extract<Step, { op: "push" }>) => {
    const obj = s.object ? state.get(s.object) : next(s.select ?? {});
    if (!obj) return fail("empty", "nothing like that to push");
    const loc = LOCATION_BY_ID.get(obj.location);
    if (!loc) return fail("blocked", `${obj.id} is lying loose, not on a station`);
    if (loc.io) return fail("blocked", `${obj.id} is on a running belt`);
    if (loc.kind === "bin" || loc.kind === "machine") return fail("blocked", `${obj.id} is inside ${loc.label}, with no room to push it`);
    if (holding) return fail("holding", "the gripper must be empty to push");
    if (obj.layer > 0 || !state.isTopmost(obj.id)) return fail("blocked", `${obj.id} is in a stack: only a part standing alone on the surface can be pushed`);
    commands.push({ kind: "comment", text: `${pad(step)} PUSH ${obj.id}` });
    const [x0, z0] = loc.slotXZ[obj.slot];
    let to = s.to_slot;
    if (to === undefined) {
      const [bx, bz] = (s.by_mm ?? [0, 0]).map((v) => v / 1000);
      const near = loc.slotXZ.map(([x, z], i) => [Math.hypot(x - (x0 + bx), z - (z0 + bz)), i] as const).sort((a, b) => a[0] - b[0])[0];
      if (!near || near[0] > 0.03) return fail("blocked", `there is no spot on ${loc.label} there to push ${obj.id} to`);
      to = near[1];
    }
    if (to >= loc.slots) return fail("blocked", `${loc.label} has no slot ${to + 1}`);
    if (to === obj.slot) return;
    if (state.stack(loc.id, to).length) return fail("blocked", `slot ${to + 1} of ${loc.label} isn't empty`);
    const [x1, z1] = loc.slotXZ[to];
    const dist = Math.hypot(x1 - x0, z1 - z0);
    const d: V3 = [(x1 - x0) / dist, 0, (z1 - z0) / dist];
    const box = state.aabb(obj.id);
    const k = kindOf(obj.kind);
    // Nothing else may be in the part's way along the surface.
    for (let t = 0; t <= dist + 1e-9; t += 0.01) {
      const swept: Aabb = { min: [box.min[0] + d[0] * t, box.min[1], box.min[2] + d[2] * t], max: [box.max[0] + d[0] * t, box.max[1], box.max[2] + d[2] * t] };
      const other = [...state.objects.values()].find((o) => o.id !== obj.id && o.location !== "floor" && overlaps(swept, state.aabb(o.id)));
      if (other) return fail("blocked", `${other.id} is in the way`);
    }
    const friction = PUSH_FRICTION * k.kg * G;
    const limit = Math.round(capForce(s.force_n ?? Math.max(15, 3 * friction)));
    if (friction > limit) return fail("force", `pushing ${obj.id} takes about ${Math.round(friction)} N, more than the ${Math.round(limit)} N allowed`);
    // The fingers' outer face square to the push; only what reaches below the part's top pushes it.
    const yaw = Math.atan2(d[0], d[2]);
    const y = loc.surface + PUSH_LOW;
    const probe: Pose = { x: 0, y, z: 0, yaw };
    const low = gripperBoxes(currentArm(), probe, 0).filter((b) => b.min[1] < box.max[1] - 0.005);
    if (!low.length) return fail("blocked", `${obj.id} is too low for the gripper to push`);
    const lead = Math.max(...low.flatMap((b) => [b.min[0] * d[0] + b.min[2] * d[2], b.max[0] * d[0] + b.max[2] * d[2], b.min[0] * d[0] + b.max[2] * d[2], b.max[0] * d[0] + b.min[2] * d[2]]));
    const half = (Math.abs(d[0]) * (box.max[0] - box.min[0]) + Math.abs(d[2]) * (box.max[2] - box.min[2])) / 2;
    const back = half + lead + PUSH_GAP;
    const start: Pose = { x: x0 - d[0] * back, y, z: z0 - d[2] * back, yaw };
    const end: Pose = { x: x1 - d[0] * (half + lead), y, z: z1 - d[2] * (half + lead), yaw };
    if (!carryTo(start.x, start.z, yaw, box.max[1] + CLEARANCE)) return;
    if (currentArm().gripper.kind === "fingers") grip();
    if (!moveL(start, true)) return;
    const fromPose = pose;
    const ok = go({ to: end, linear: true, ignore: [obj.id], v: PUSH_SPEED }, undefined, () => ({ kind: "push", pose: end, limit, object: obj.id }));
    if (!ok) return;
    const line = segments.pop() as Extract<Segment, { kind: "movel" }>;
    segments.push({ kind: "push", from: fromPose, to: end, object: obj.id, gap: PUSH_GAP, location: loc.id, slot: to, duration: line.duration, ramp: line.ramp, step });
    state.move(obj.id, loc.id, to, 0, obj.yaw ?? 0, obj.turn);
    moveL({ ...pose, y: box.max[1] + CLEARANCE }, true, [obj.id]);
    if (currentArm().gripper.kind === "fingers") release();
  };

  /** Where the held part would sit at a station spot, the usual hold only. Null (issue raised) when it can't go there. */
  const seatOf = (location: string, slot: number | undefined, what: string): { x: number; y: number; z: number; target: { slot: number; layer: number }; top: number } | null => {
    const loc = LOCATION_BY_ID.get(location)!;
    const obj = held();
    if (!obj) {
      fail("holding", `there is nothing in the gripper to ${what}`);
      return null;
    }
    if (!loc.accepts.includes(obj.kind)) {
      fail("fit", `${obj.kind} does not belong on ${loc.label}`);
      return null;
    }
    if (loc.kind === "bin") {
      fail("fit", `nothing is ${what === "insert" ? "inserted" : "screwed"} into a bin`);
      return null;
    }
    if (!plainHold(pose)) {
      fail("blocked", `to ${what} a part it must be held by its top, upright`);
      return null;
    }
    const off = state.objects.get(obj.id)!;
    state.objects.delete(obj.id);
    const target = state.chooseSlot(location, slot);
    const under = target && state.top(location, target.slot);
    const landing = target && state.centreOn(location, target.slot, target.layer, obj.kind);
    state.objects.set(obj.id, off);
    if (!target) {
      fail("full", `${loc.label} has no room left`);
      return null;
    }
    if (under?.fragile) {
      fail("fragile", `slot ${target.slot + 1} has a fragile box on top`);
      return null;
    }
    const [x, y, z] = landing!;
    return { x, y, z, target, top: y + kindOf(obj.kind).h / 2 };
  };

  /** Lets the part go where it now sits, and backs off. */
  const letGo = (location: string, target: { slot: number; layer: number }, yaw: number, backoff?: number) => {
    const obj = held()!;
    segments.push({ kind: "release", object: obj.id, location, ...target, ...(yaw ? { yaw } : {}), duration: GRIP_TIME, step });
    commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
    state.move(obj.id, location, target.slot, target.layer, yaw);
    holding = null;
    grasp = null;
    if (backoff) {
      // Straight back along the tool from wherever the arm stopped: on the arm, tight can come before the last turn.
      go({ to: { ...pose, y: pose.y + backoff }, linear: true, ignore: [obj.id] }, undefined, () => ({ kind: "raw", text: `movel(pose_trans(get_actual_tcp_pose(), p[0, 0, ${(-backoff).toFixed(3)}, 0, 0, 0]), a=a_lin, v=${APPROACH_SPEED.toFixed(3)})  # straight back off the part` }));
    }
    moveL({ ...pose, y: Math.max(pose.y, state.aabb(obj.id).max[1] + CLEARANCE) }, true, [obj.id]);
  };

  /** Presses the held part into a fixture: down at approach speed to depth above its seat, then the rest under force. */
  const insert = (s: Extract<Step, { op: "insert" }>) => {
    commands.push({ kind: "comment", text: `${pad(step)} INSERT ${holding} -> ${LOCATION_BY_ID.get(s.location)!.label}` });
    const seat = seatOf(s.location, s.slot, "insert");
    if (!seat) return;
    const obj = held()!;
    const force = capForce(obj.fragile ? Math.min(s.force_n, 2 * TOUCH_FRAGILE_N) : s.force_n);
    const yaw = pose.yaw;
    const rest: Pose = { x: seat.x, y: seat.top - ARM.grip, z: seat.z, yaw };
    const depth = s.depth_mm / 1000;
    if (!carryTo(seat.x, seat.z, yaw, rest.y + depth + CLEARANCE)) return;
    if (!moveL({ ...rest, y: rest.y + depth }, true)) return;
    notes.add("contact_check");
    if (!go({ to: rest, linear: true, slow: true }, { object: obj.id, limit: force }, () => ({ kind: "insert", pose: rest, force, spiral: s.spiral_mm / 1000, object: obj.id }))) return;
    letGo(s.location, seat.target, yaw);
  };

  /** A turn of wrist 3 through angle (anticlockwise from above when positive) in chunks, with a new grip between them. */
  const screwTurns = (obj: ObjectState, angle: number, rise: number, torque: number, tightens: boolean): boolean => {
    const n = Math.max(1, Math.ceil(Math.abs(angle) / SCREW_CHUNK - 1e-9));
    const chunk = angle / n;
    const press = tightens ? Math.min(SCREW_PRESS_N, forceCap() / 2) : 0;
    if (tightens) commands.push({ kind: "raw", text: "sc_tight = False" });
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        if (tightens) commands.push({ kind: "when", expr: "not sc_tight", note: "not yet tight: take a new grip and turn on" });
        // Let go, turn back with the gripper open, grip again: the part stays where it is.
        const id = holding;
        const keep = grasp;
        holding = null;
        commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME });
        const before = joints;
        if (!go({ to: turnPose(pose, [0, 1, 0], -chunk), linear: true, ignore: [obj.id] })) return false;
        const back = segments.pop()!;
        segments.push({ kind: "regrip", object: obj.id, from: before, to: joints, duration: back.duration + 2 * GRIP_TIME, step });
        commands.push({ kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME });
        holding = id;
        grasp = keep;
      }
      const to = { ...turnPose(pose, [0, 1, 0], chunk), y: pose.y + rise / n };
      if (!go({ to, linear: true }, undefined, (at, duration) => ({ kind: "screw_turn", pose: at, t: Math.max(duration, Math.abs(chunk) / SCREW_SPEED), torque, press, tight: tightens, object: obj.id }))) return false;
      if (i > 0 && tightens) commands.push({ kind: "end" });
    }
    return true;
  };

  /** Screws the held part down onto a station spot (in), or unscrews one and holds it (out). */
  const screw = (s: Extract<Step, { op: "screw" }>) => {
    const torque = Math.min(s.torque_nm, torqueCap());
    if (s.torque_nm > torqueCap()) notes.add("force_capped");
    const length = (s.turns * s.pitch_mm) / 1000;
    const angle = s.turns * 2 * Math.PI;
    notes.add("contact_check");
    if (s.direction === "in") {
      commands.push({ kind: "comment", text: `${pad(step)} SCREW ${holding} -> ${LOCATION_BY_ID.get(s.location!)!.label}` });
      const seat = seatOf(s.location!, s.slot, "screw");
      if (!seat) return;
      const obj = held()!;
      const rest: Pose = { x: seat.x, y: seat.top - ARM.grip, z: seat.z, yaw: pose.yaw };
      // The thread starts length above the seat: touch down on it there, then turn clockwise (seen from above) down to the seat.
      const start = { ...rest, y: rest.y + length };
      if (!carryTo(seat.x, seat.z, rest.yaw, start.y + CLEARANCE)) return;
      if (!moveL({ ...start, y: start.y + TOUCH_FROM }, true)) return;
      if (!moveL(start, true, [], { object: obj.id, limit: touchLimit(Boolean(obj.fragile)) })) return;
      if (!screwTurns(obj, -angle, -length, torque, true)) return;
      letGo(s.location!, seat.target, wrap(pose.yaw), SCREW_BACKOFF);
      return;
    }
    const obj = s.object ? state.get(s.object) : next(s.select ?? {});
    if (!obj) return fail("empty", "nothing like that to unscrew");
    commands.push({ kind: "comment", text: `${pad(step)} UNSCREW ${obj.id}` });
    if (!LOCATION_BY_ID.has(obj.location)) return fail("blocked", `${obj.id} is lying loose, not on a station`);
    if (obj.turn) return fail("blocked", `${obj.id} isn't upright`);
    if (!state.isTopmost(obj.id)) return fail("blocked", `${obj.id} has something on top`);
    const k = kindOf(obj.kind);
    if (k.kg > PAYLOAD_KG) return fail("payload", `${obj.id} weighs ${k.kg} kg`);
    const g = currentArm().gripper;
    if (g.kind === "fingers" && k.d > g.open + 1e-6) return fail("grip", `${obj.id} is ${Math.round(k.d * 1000)} mm across and the fingers open ${Math.round(g.open * 1000)} mm`);
    const [x, y, z] = state.centre(obj.id);
    const yaw = obj.yaw ?? 0;
    const top = y + k.h / 2;
    if (!carryTo(x, z, yaw, top + CLEARANCE)) return;
    if (!moveL({ x, y: top - ARM.grip, z, yaw }, true, [obj.id])) return;
    segments.push({ kind: "grip", object: obj.id, duration: GRIP_TIME, step });
    commands.push({ kind: "ft_zero" }, { kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(obj.kind));
    holding = obj.id;
    grasp = { p: [0, 0, k.h / 2 - ARM.grip], q: quatMul(quatInv(toolQuat(pose)), quatFromYawAngle(yaw)), top: true };
    // Anticlockwise, rising with the thread; past the torque limit it is stuck.
    if (!screwTurns(obj, angle, length, torque, false)) return;
    const lift = Math.min(safeY(), pose.y + k.h + CLEARANCE);
    if (pose.y < lift - 1e-3) go({ to: { ...pose, y: lift }, linear: true, free: true });
  };

  /** Brings the held part to a person and lets go when they take it. Only where people work beside the running arm. */
  const handOver = (s: Extract<Step, { op: "hand_over" }>) => {
    const obj = held();
    commands.push({ kind: "comment", text: `${pad(step)} HAND OVER ${holding}` });
    if (!obj) return fail("holding", "there is nothing in the gripper to hand over");
    if (!collaborative) return fail("safeguarding", "a hand-over needs a collaborative cell, where people may be beside the running arm");
    const saved = s.to ? taught.get(s.to) : undefined;
    const at = saved ? [saved.x, saved.y, saved.z] : s.to ? waypoints.get(s.to) : s.xyz_mm ? s.xyz_mm.map((v) => v / 1000) : handoverAt();
    if (!at) return fail("reach", `there is no waypoint called ${s.to}`);
    commands.push({ kind: "popup", text: `Hand-over: the arm will bring ${obj.id} to you. Press OK, then take it from the gripper once it stops`, blocking: true });
    segments.push({ kind: "wait", duration: 1, step });
    const usual = planSpeed;
    planSpeed = Math.min(planSpeed, HANDOVER_SPEED);
    const ok = carryTo(at[0], at[2], pose.yaw, at[1]) && (pose.y <= at[1] + 1e-3 || moveL({ ...pose, y: at[1] }, true));
    planSpeed = usual;
    if (!ok) return;
    commands.push({ kind: "hand_over", limit: s.pull_n, timeout: s.timeout_s, object: obj.id });
    commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
    segments.push({ kind: "handover", object: obj.id, duration: 2 + GRIP_TIME, step });
    state.objects.delete(obj.id);
    holding = null;
    grasp = null;
    notes.add("contact_check");
    moveL({ ...pose, y: pose.y + 0.1 }, true);
  };

  /** The operator guides the arm by hand; the program ends there. */
  const freedrive = (s: Extract<Step, { op: "freedrive" }>) => {
    commands.push({ kind: "comment", text: `${pad(step)} FREEDRIVE` });
    if (!collaborative) return fail("safeguarding", "guiding the arm by hand needs a collaborative cell; in a guarded cell use the pendant's freedrive button");
    commands.push({ kind: "freedrive", seconds: s.seconds });
    segments.push({ kind: "wait", duration: s.seconds, step });
    notes.add("freedrive_end");
  };

  const exec = (s: Step): void => {
    // A plan checked against another cell can name stations this one lacks.
    const named = s.op === "place" || s.op === "throw" || s.op === "insert" ? [s.location] : s.op === "screw" && s.location ? [s.location] : s.op === "trace" || s.op === "swap" ? [s.station] : s.op === "palletize" ? [s.from, s.to] : [];
    for (const id of named) if (id && !LOCATION_BY_ID.has(id)) return fail("reach", `there is no station called ${id}`);
    if (s.op === "home") {
      home();
    } else if (s.op === "pick") {
      const obj = s.object ? state.get(s.object) : next(s.select ?? {});
      if (obj) pick(obj.id, s.approach);
      else fail("empty", s.select?.at ? `nothing to pick at ${LOCATION_BY_ID.get(s.select.at)?.label ?? s.select.at}` : "nothing like that to pick");
    } else if (s.op === "place") {
      place(s.location, s.slot, s.yaw_deg !== undefined ? (s.yaw_deg * Math.PI) / 180 : null);
    } else if (s.op === "wait") {
      commands.push({ kind: "comment", text: `${pad(step)} WAIT` }, { kind: "sleep", seconds: s.seconds });
      segments.push({ kind: "wait", duration: s.seconds, step });
    } else if (s.op === "set_speed") {
      planSpeed = Math.min(s.mm_s, speedCap) / 1000;
      topSpeed = Math.max(topSpeed, planSpeed);
      if (s.mm_s > speedCap) notes.add("speed_capped");
    } else if (s.op === "set_output" || s.op === "pulse_output") {
      const p = pin(s.signal, "out");
      if (p === null) return;
      if (s.op === "set_output") {
        commands.push({ kind: "set_out", pin: p, name: s.signal, value: s.value });
        segments.push({ kind: "io", signal: s.signal, value: s.value, wait: false, duration: 0.1, step });
      } else {
        commands.push({ kind: "set_out", pin: p, name: s.signal, value: true }, { kind: "sleep", seconds: s.seconds }, { kind: "set_out", pin: p, name: s.signal, value: false });
        segments.push({ kind: "io", signal: s.signal, value: true, wait: false, duration: s.seconds, step }, { kind: "io", signal: s.signal, value: false, wait: false, duration: 0.05, step });
      }
    } else if (s.op === "wait_input") {
      const p = pin(s.signal, "in");
      if (p === null) return;
      commands.push({ kind: "wait_in", pin: p, name: s.signal, value: s.value, ...(s.timeout_s ? { timeout: s.timeout_s } : {}) });
      segments.push({ kind: "io", signal: s.signal, value: s.value, wait: true, duration: INPUT_TIME, step });
    } else if (s.op === "message") {
      commands.push({ kind: "popup", text: s.text, blocking: Boolean(s.popup) });
      if (s.popup) segments.push({ kind: "wait", duration: 1, step });
    } else if (s.op === "counter") {
      state.counters.set(s.name, s.set ?? (state.counters.get(s.name) ?? 0) + (s.add ?? 1));
      commands.push({ kind: "counter", name: s.name, ...(s.set !== undefined ? { set: s.set } : { add: s.add ?? 1 }) });
    } else if (s.op === "move") {
      commands.push({ kind: "comment", text: `${pad(step)} MOVE` });
      const since = commands.length;
      const usual = planSpeed;
      if (s.speed_mm_s) {
        planSpeed = Math.min(s.speed_mm_s, speedCap) / 1000;
        topSpeed = Math.max(topSpeed, planSpeed);
        if (s.speed_mm_s > speedCap) notes.add("speed_capped");
      }
      if (s.until_contact_n) contactMove(s);
      else moveStep(s);
      planSpeed = usual;
      if (s.blend_mm && !failed()) blendLast(s.blend_mm, since);
    } else if (s.op === "rotate") {
      commands.push({ kind: "comment", text: `${pad(step)} ROTATE` });
      const about = s.about ?? "vertical";
      const a = axesOf(pose).a;
      // Through the fingertip: up (anticlockwise from above), the tool's own axis the same way when it points down, and the two level axes.
      const axis: V3 = about === "vertical" ? [0, 1, 0] : about === "pitch" ? [-1, 0, 0] : about === "roll" ? [0, 0, 1] : [-a[0], -a[1], -a[2]];
      const angle = s.to_deg !== undefined ? wrap(s.to_deg * DEG - pose.yaw) : (s.by_deg ?? 0) * DEG;
      // A quarter turn at most per move, so each straight move turns the way it was asked.
      const n = Math.max(1, Math.ceil(Math.abs(angle) / (Math.PI / 2) - 1e-9));
      for (let i = 0; i < n; i++) if (!go({ to: turnPose(pose, axis, angle / n), linear: true })) return;
    } else if (s.op === "joint") {
      commands.push({ kind: "comment", text: `${pad(step)} JOINT` });
      const target = [...joints] as Joints;
      if (s.joints_deg) s.joints_deg.forEach((v, i) => (target[i] = v * DEG));
      else {
        const i = JOINT_NAMES.indexOf(s.joint!);
        target[i] = s.by_deg !== undefined ? joints[i] + s.by_deg * DEG : (s.to_deg ?? 0) * DEG;
      }
      if (target.some((v) => Math.abs(v) > 2 * Math.PI + 1e-9)) return fail("limit", "a joint would turn past its limit");
      go({ to: forward(target), linear: false, joints: target });
    } else if (s.op === "grip") {
      commands.push({ kind: "comment", text: `${pad(step)} GRIP` });
      grip();
    } else if (s.op === "release") {
      commands.push({ kind: "comment", text: `${pad(step)} RELEASE` });
      release();
    } else if (s.op === "turn_part") {
      const obj = s.object ? state.get(s.object) : next(s.select ?? {});
      if (!obj) return fail("empty", "nothing like that to turn");
      if (!LOCATION_BY_ID.has(obj.location)) return fail("blocked", `${obj.id} is lying loose, not on a station`);
      // Taking a part off a belt the robot runs moves the next one up into its place.
      if (LOCATION_BY_ID.get(obj.location)!.io) return fail("blocked", `${obj.id} is on a running belt, where the next part takes its place: put it somewhere else turned instead`);
      commands.push({ kind: "comment", text: `${pad(step)} TURN ${obj.id}` });
      const { location, slot } = obj;
      // Upright: set down at its new heading. Any other way up: turned by the angle as it is held.
      const yaw = obj.turn ? s.by_deg * DEG : wrap((obj.yaw ?? 0) + s.by_deg * DEG);
      if (pick(obj.id)) place(location, slot, yaw);
    } else if (s.op === "flip") {
      const obj = s.object ? state.get(s.object) : next(s.select ?? {});
      if (!obj) return fail("empty", "nothing like that to flip");
      if (!LOCATION_BY_ID.has(obj.location)) return fail("blocked", `${obj.id} is lying loose, not on a station`);
      if (LOCATION_BY_ID.get(obj.location)!.io) return fail("blocked", `${obj.id} is on a running belt, where the next part takes its place`);
      commands.push({ kind: "comment", text: `${pad(step)} FLIP ${obj.id}` });
      flip(obj.id, s.to ?? "upside_down");
    } else if (s.op === "save_waypoint") {
      commands.push({ kind: "comment", text: `${pad(step)} REMEMBER ${s.name}` });
      taught.set(s.name, pose);
    } else if (s.op === "arc") {
      commands.push({ kind: "comment", text: `${pad(step)} ARC` });
      const via = pointOf(s.via, s.via_mm);
      const end = pointOf(s.to, s.to_mm);
      if (!via || !end) return fail("reach", `there is no station or waypoint called ${!via ? s.via : s.to}`);
      const v = s.speed_mm_s ? Math.min(s.speed_mm_s, speedCap) / 1000 : undefined;
      if (v) topSpeed = Math.max(topSpeed, v);
      go({ to: { ...pose, x: end[0], y: end[1], z: end[2] }, linear: true, via, ...(v ? { v } : {}) });
    } else if (s.op === "machine") {
      commands.push({ kind: "comment", text: `${pad(step)} MACHINE` });
      const station = s.station ?? LOCATIONS.find((l) => l.kind === "machine")?.id;
      const loc = station ? LOCATION_BY_ID.get(station) : undefined;
      if (!loc || loc.kind !== "machine") return fail("machine", "this cell has no machine");
      if (holding) return fail("holding", "the gripper must be empty to run the machine");
      const parts = [...state.objects.values()].filter((o) => o.location === loc.id);
      if (!parts.length) return fail("machine", `${loc.label} is empty`);
      // Stand clear while the hatch is shut and the spindle runs.
      const y = safeY();
      if (pose.y < y - 1e-3) moveL({ ...pose, y }, false);
      const io = loc.machine ?? MACHINE_IO;
      commands.push({ kind: "cycle", seconds: s.seconds, start: io.start, done: io.done, station: loc.id });
      segments.push({ kind: "machine", object: parts[0].id, station: loc.id, duration: s.seconds, step });
      for (const p of parts) state.finish(p.id);
    } else if (s.op === "swap") {
      const loc = LOCATION_BY_ID.get(s.station)!;
      commands.push({ kind: "comment", text: `${pad(step)} SWAP ${loc.label}` });
      if (s.signal) {
        const p = pin(s.signal, "in");
        if (p === null) return;
        commands.push({ kind: "wait_in", pin: p, name: s.signal, value: true });
      } else commands.push({ kind: "popup", text: `${loc.label}: exchange it, then continue`, blocking: true });
      segments.push({ kind: "swap", station: s.station, duration: SWAP_TIME, step });
      state.swap(s.station);
    } else if (s.op === "trace") {
      const loc = LOCATION_BY_ID.get(s.station)!;
      const st = currentCell().stations.find((x) => x.id === s.station)!;
      commands.push({ kind: "comment", text: `${pad(step)} TRACE ${s.shape} on ${loc.label}` });
      const out = s.signal ? pin(s.signal, "out") : null;
      if (s.signal && out === null) return;
      const [w, d] = s.size_mm ? [s.size_mm[0] / 1000, s.size_mm[1] / 1000] : [st.size[0] * 0.6, st.size[1] * 0.6];
      // Over whatever is on the station, the tool (or the part it holds) this far above it.
      const tops = [...state.objects.values()].filter((o) => o.location === s.station && o.id !== holding).map((o) => state.aabb(o.id).max[1]);
      const y = Math.max(loc.surface, ...tops) + (s.height_mm !== undefined ? s.height_mm / 1000 : TRACE_HEIGHT) + (holding ? heldH() - ARM.grip : 0);
      const pts = tracePoints(s.shape, st.center[0], st.center[1], w, d, s);
      const v = Math.min(s.speed_mm_s !== undefined ? s.speed_mm_s / 1000 : TRACE_SPEED, planSpeed);
      const on = [...state.objects.values()].filter((o) => o.location === s.station).map((o) => o.id);
      const press = s.press_n ? capForce(s.press_n) : 0;
      // Leaning back from the way it is going, the tip ahead of the wrist: one pose per stretch of the path.
      const lean = (s.tilt_deg ?? 0) * DEG;
      // Leaning, the gripper's far edge dips below the tip: lift the tip so its lowest corner keeps the trace's height.
      // Pressed onto the surface: simulated at that height; on the arm, force mode takes it down onto the surface and follows it.
      const corners = gripperBoxes(currentArm(), { x: 0, y: 0, z: 0, yaw: 0 }, holding ? across() : currentArm().gripper.open).flatMap((b) =>
        [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]]),
      );
      const dip = lean ? Math.max(0, ...corners.map(([cx, cy, cz]) => Math.hypot(cx, cz) * Math.sin(lean) - cy * Math.cos(lean))) : 0;
      const at = y + dip;
      const along = (x: number, z: number, dx: number, dz: number): Pose => {
        if (!lean) return { x, y: at, z, yaw: 0 };
        const n = Math.hypot(dx, dz) || 1;
        const [ux, uz] = [dx / n, dz / n];
        return poseWith(x, at, z, [ux * Math.sin(lean), -Math.cos(lean), uz * Math.sin(lean)], [-uz, 0, ux]);
      };
      const first = along(pts[0][0], pts[0][1], pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
      if (!carryTo(first.x, first.z, first.yaw, at + CLEARANCE, first.axes)) return;
      if (!moveL({ ...first, y: at }, true, on)) return;
      if (press) {
        notes.add("contact_check");
        commands.push({ kind: "force_on", force: press, v: TOUCH_SPEED });
      }
      for (let n = 0; n < (s.passes ?? 1); n++) {
        if (out !== null) {
          commands.push({ kind: "set_out", pin: out, name: s.signal!, value: true });
          segments.push({ kind: "io", signal: s.signal!, value: true, wait: false, duration: 0.05, step });
        }
        const route = n % 2 ? [...pts].reverse() : pts;
        for (let i = 1; i < route.length; i++) {
          const [x, z] = route[i];
          const [px, pz] = route[i - 1];
          const there = along(x, z, x - px, z - pz);
          // A corner: turn into the new heading where the tool stands, then carry on.
          if (lean && turnBetween(pose, there) > 1e-3 && !go({ to: { ...there, x: pose.x, y: pose.y, z: pose.z }, linear: true, ignore: on })) return;
          if (!go({ to: there, linear: true, v, ignore: on, bead: true })) return;
        }
        if (out !== null) {
          commands.push({ kind: "set_out", pin: out, name: s.signal!, value: false });
          segments.push({ kind: "io", signal: s.signal!, value: false, wait: false, duration: 0.05, step });
        }
      }
      if (press) commands.push({ kind: "force_off" });
      moveL({ ...pose, y: Math.max(y, at) + CLEARANCE }, true, on);
    } else if (s.op === "palletize") {
      const to = LOCATION_BY_ID.get(s.to)!;
      const layers = Math.min(to.max_layers, s.layers ?? to.max_layers);
      for (let n = 0; n < (s.count ?? 500) && !failed() && actions < MAX_ACTIONS; n++) {
        // Lowest layer first, farthest slot first, never on a fragile part.
        let best: { slot: number; layer: number } | null = null;
        for (let slot = 0; slot < to.slots; slot++) {
          const height = state.stack(s.to, slot).length;
          if (height >= layers || state.top(s.to, slot)?.fragile) continue;
          const far = (i: number) => Math.hypot(...to.slotXZ[i]);
          if (!best || height < best.layer || (height === best.layer && far(slot) > far(best.slot))) best = { slot, layer: height };
        }
        if (!best) break;
        const obj = next({ ...s.select, at: s.from });
        if (!obj) break;
        if (!pick(obj.id)) break;
        place(s.to, best.slot, s.interlock && best.layer % 2 ? Math.PI / 2 : 0, layers);
      }
    } else if (s.op === "repeat") {
      if (s.times) {
        for (let n = 0; n < s.times && !failed() && actions < MAX_ACTIONS; n++) run(s.body, false);
      } else if (s.until && s.until.type !== "input") {
        for (let n = 0; n < 500 && !holds(s.until) && !failed() && actions < MAX_ACTIONS; n++) {
          const before = commands.length;
          run(s.body, false);
          if (commands.length === before) break;
        }
      } else if (s.until) {
        const p = pin(s.until.signal!, "in");
        if (p !== null) anyLoop(s.body, { pin: p, name: s.until.signal!, value: (s.until.is !== false) !== Boolean(s.until.not) });
      } else anyLoop(s.body);
    } else if (s.op === "if") {
      if (s.condition.type !== "input" && s.condition.type !== "contact") {
        run(holds(s.condition) ? s.then : s.else ?? [], false);
        return;
      }
      // Read on the controller when the program runs. Simulation follows the side it expects (an input
      // reads as asked; contact as simulated) and tries the other; the export reads it for real.
      let main = s.then;
      let otherSide = s.else ?? [];
      if (s.condition.type === "input") {
        const p = pin(s.condition.signal!, "in");
        if (p === null) return;
        commands.push({ kind: "if", pin: p, name: s.condition.signal!, value: (s.condition.is !== false) !== Boolean(s.condition.not) });
      } else {
        const touched = lastContact !== Boolean(s.condition.not);
        if (!touched) [main, otherSide] = [otherSide, main];
        // The side simulated comes first in the script, so it reads the contact the way the simulation found it.
        commands.push({ kind: "when", expr: lastContact ? "last_contact" : "not last_contact", note: lastContact ? "touched, as simulated" : "touched nothing, as simulated" });
      }
      const fork = snapshot();
      const wasSilent = silent;
      silent = true;
      const mark = () => `${state.signature()}#${holding}`;
      const cmdsAt = commands.length;
      run(otherSide, false);
      const other = commands.splice(cmdsAt);
      const otherEnd = mark();
      restore(fork);
      silent = wasSilent;
      run(main, false);
      if (other.length) commands.push({ kind: "else" }, ...other);
      commands.push({ kind: "end" });
      if (otherEnd !== mark()) notes.add("branch_unchecked");
    } else if (s.op === "push") {
      push(s);
    } else if (s.op === "insert") {
      insert(s);
    } else if (s.op === "screw") {
      screw(s);
    } else if (s.op === "hand_over") {
      handOver(s);
    } else if (s.op === "freedrive") {
      freedrive(s);
    } else if (s.op === "throw") {
      throwIt(s);
    } else if (s.op === "toss") {
      commands.push({ kind: "comment", text: `${pad(step)} TOSS (simulation only)` });
      const obj = held();
      if (!obj) return;
      const y = safeY();
      if (pose.y < y - 1e-3) moveL({ ...pose, y }, false);
      if (Math.hypot(pose.x - HOME.x, pose.y - HOME.y, pose.z - HOME.z) > 0.01) moveJ(HOME);
      const flight = 2 * Math.sqrt((2 * s.height) / G);
      segments.push({ kind: "toss", object: obj.id, at: pose, height: s.height, flight, duration: flight + 0.3, step });
    }
  };

  const throwIt = (s: Extract<Step, { op: "throw" }>) => {
    commands.push({ kind: "comment", text: `${pad(step)} THROW (simulation only)` });
    const obj = held();
    if (!obj) return;
    const k = kindOf(obj.kind);
    const style = THROWS[s.style];
    let land: [number, number, number];
    let landing: { location: string; slot: number; layer: number } | null = null;
    if (s.location) {
      const loc = LOCATION_BY_ID.get(s.location)!;
      if (!loc.accepts.includes(obj.kind)) return fail("fit", `${obj.kind} does not belong on ${loc.label}`);
      const t = state.chooseSlot(s.location, undefined, TOWER_LAYERS);
      if (!t) return fail("full", `${loc.label} has no room left`);
      landing = { location: s.location, ...t };
      land = CellState.centreAt(s.location, t.slot, t.layer, obj.kind);
    } else {
      // Fan successive throws out so they don't all land in one spot.
      const n = [...state.objects.values()].filter((o) => o.location === "floor").length;
      const a = style.dir + (n % 5) * 0.22 - 0.44;
      const d = style.dist + (n % 3) * 0.25;
      land = [Math.cos(a) * d, FLOOR_Y + k.h / 2, Math.sin(a) * d];
    }
    const dir = Math.atan2(land[2], land[0]);
    const y = safeY();
    if (pose.y < y - 1e-3) moveL({ ...pose, y }, false);
    // Wind up behind the shoulder, then a fast swing towards the target.
    // Wind-up and release are sized for the UR10e and scale with the arm in use.
    const scale = REACH / 1.3;
    moveJ({ x: Math.cos(dir + Math.PI) * 0.55 * scale, y: 0.55 * scale, z: Math.sin(dir + Math.PI) * 0.55 * scale, yaw: 0 });
    const release: Pose = { x: Math.cos(dir) * 0.7 * scale, y: 0.72 * scale, z: Math.sin(dir) * 0.7 * scale, yaw: 0 };
    const solved = solveIK(release);
    const swingTo = solved && nearestTurn(solved, joints);
    if (!swingTo) return fail("reach", "out of reach");
    segments.push({ kind: "movej", from: joints, to: swingTo, duration: style.swing, ramp: 0, step });
    pose = release;
    joints = swingTo;
    const from: [number, number, number] = [release.x, heldCentreY(release.y, k.h), release.z];
    const apex = Math.max(from[1], land[1]) + (landing ? Math.min(style.apex, 0.9) : style.apex);
    const flight = Math.sqrt((2 * (apex - from[1])) / G) + Math.sqrt((2 * (apex - land[1])) / G);
    const slide = landing ? 0 : 0.18;
    const rest: [number, number, number] = [land[0] + Math.cos(dir) * slide, land[1], land[2] + Math.sin(dir) * slide];
    const yaw = (step * 1.7) % Math.PI;
    // Real physics: launch with the ballistic velocity for this arc and let it tumble, bounce and collide.
    const up = Math.sqrt((2 * (apex - from[1])) / G);
    const vy = G * up;
    const across = [-Math.sin(dir), 0, Math.cos(dir)];
    const frames = simulateThrow({
      state,
      id: obj.id,
      from,
      yaw,
      velocity: [(land[0] - from[0]) / flight, vy, (land[2] - from[2]) / flight],
      spin: [across[0] * style.spin * 0.6, (step % 2 ? 1 : -1) * 1.5, across[2] * style.spin * 0.6],
    });
    if (frames) {
      const end = frames[frames.length - 1];
      segments.push({ kind: "throw", object: obj.id, from, to: land, rest: end.p, apex, flight, spin: style.spin, yaw, landing: null, frames, duration: end.t, step });
      state.drop(obj.id, [...end.p, ...end.q]);
      holding = null;
      return;
    }
    segments.push({ kind: "throw", object: obj.id, from, to: land, rest, apex, flight, spin: style.spin, yaw, landing, duration: flight + (landing ? 0.05 : 0.4), step });
    if (landing) state.move(obj.id, landing.location, landing.slot, landing.layer);
    else state.drop(obj.id, [...rest, ...quatFromYaw(yaw)]);
    holding = null;
  };

  function run(list: Step[], top: boolean): void {
    for (let i = 0; i < list.length; i++) {
      if (top) step = i;
      if (failed()) return;
      if (actions >= MAX_ACTIONS) {
        if (!issues.some((x) => x.kind === "loop")) fail("loop", "the program is too long to simulate in one go");
        return;
      }
      exec(list[i]);
    }
  }

  path.push([pose.x, pose.y, pose.z]);
  run(plan.steps, true);
  if (holding && !failed()) notes.add("ends_holding");

  const bins = new Set(LOCATIONS.filter((l) => l.kind === "bin").map((l) => l.id));
  const stats = { placed: 0, rejected: 0, swaps: 0 };
  for (const seg of segments) {
    if (seg.kind === "swap") stats.swaps++;
    else if (seg.kind === "release") stats.placed++;
    else if (seg.kind === "throw" && seg.landing) stats[bins.has(seg.landing.location) ? "rejected" : "placed"]++;
  }

  return {
    segments,
    commands,
    issues,
    notes: [...notes],
    collisions: issues.filter((i) => i.kind === "collision").length,
    cycleTime: segments.reduce((t, s) => t + s.duration, 0),
    speed: Math.round(topSpeed * 1000),
    path,
    final: state,
    ...(loop ? { loop } : {}),
    stats,
  };
}

/** Where the arm is at the end of a program, to start the next one from: the joints as they really are, turns and all. */
export function endOf(program: Program, from: Joints = HOME_JOINTS): { pose: Pose; joints: Joints } | undefined {
  // Guided by hand at the end: only the arm knows where it is.
  if (program.notes.includes("freedrive_end")) return undefined;
  let at: { pose: Pose; joints: Joints } | undefined;
  let joints = from;
  for (const seg of program.segments) {
    if (seg.kind === "movej") at = { pose: forward(seg.to), joints: (joints = seg.to) };
    else if (seg.kind === "regrip") at = { pose: forward(seg.to), joints: (joints = seg.to) };
    else if (seg.kind === "movel" || seg.kind === "touchdown" || seg.kind === "movec" || seg.kind === "push") {
      const q = solveIK(seg.to, joints);
      const turned = q && nearestTurn(q, joints);
      if (!turned) return undefined;
      at = { pose: seg.to, joints: (joints = turned) };
    }
  }
  return at;
}

/** Where a step leaves the tool, in the robot base frame: the end of its last move (null if it doesn't move). */
export function stepEnd(program: Program, step: number): V3 | null {
  const segments = program.segments.filter((s) => s.step === step);
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i];
    if (s.kind === "movel" || s.kind === "movec" || s.kind === "touchdown") return [s.to.x, s.to.y, s.to.z];
    if (s.kind === "movej") {
      const p = forward(s.to);
      return [p.x, p.y, p.z];
    }
  }
  return null;
}

export function describeIssue(issue: Issue): string {
  const n = issue.step + 1;
  // "linear move: the forearm and CNC machine" names what touched what.
  const touching = issue.kind === "collision" ? issue.detail.split(": ")[1] : undefined;
  if (touching) {
    return `Step ${n}: ${touching} would touch, and I found no way round.`;
  }
  const text: Record<Issue["kind"], string> = {
    reach: `Step ${n} is out of the arm's reach.`,
    limit: `Step ${n}: a joint would have to turn past its limit (360° either way). Turn it back the other way first.`,
    blocked: `Step ${n}: ${issue.detail}.`,
    full: `Step ${n}: there's no room left there.`,
    collision: `Step ${n} would hit something in the cell, and I found no way round it.`,
    payload: `Step ${n}: that weighs more than the arm's ${PAYLOAD_KG} kg payload. It needs a forklift or two people.`,
    fit: `Step ${n}: that doesn't belong there. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`,
    fragile: `Step ${n}: I won't stack anything on a fragile box.`,
    machine: `Step ${n}: load a billet into the CNC before running it.`,
    empty: `Step ${n}: ${issue.detail}.`,
    signal: `Step ${n}: ${issue.detail}. Name the signal first, for example "add an input called door_closed".`,
    grip: `Step ${n}: ${issue.detail}. A vacuum gripper could take it by the top.`,
    loop: `Step ${n}: ${issue.detail}.`,
    holding: `Step ${n}: ${issue.detail}.`,
    safeguarding: `Step ${n}: ${issue.detail}.`,
    force: `Step ${n}: ${issue.detail}.`,
  };
  return text[issue.kind];
}

function pad(i: number): string {
  return String(i + 1).padStart(2, "0");
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function centreOf(points: [number, number][]): [number, number] {
  return [points.reduce((s, p) => s + p[0], 0) / points.length, points.reduce((s, p) => s + p[1], 0) / points.length];
}

/**
 * set_payload for the arm in use: its gripper plus, when holding one, a part of this kind. The part's
 * centre hangs ARM.tool − ARM.grip + h/2 below the flange (the gripper takes it by the top).
 */
export function payloadCommand(kind: ObjectKind | null, at?: V3): Extract<Command, { kind: "payload" }> {
  const g = currentArm().gripper;
  const k = kind ? KINDS[kind] ?? BOX : null;
  const part = k ? k.kg : 0;
  // The part's centre in the flange frame: taken by the top, straight down the tool; otherwise as held.
  const [px, py, pz] = k ? (at ? [at[0], at[1], ARM.tool + at[2]] : [0, 0, ARM.tool - ARM.grip + k.h / 2]) : [0, 0, 0];
  const kg = g.kg + part;
  const cog = (p: number, own: number) => round3((g.kg * own + part * p) / kg);
  return { kind: "payload", kg: round3(kg), part, cog: [cog(px, 0), cog(py, 0), cog(pz, g.cogZ)] };
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Whether a straight move stays in reach, sampled as moveL samples it. */
function lineInReach(from: Pose, to: Pose): boolean {
  const samples = Math.max(2, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) / 0.02), Math.ceil(turnBetween(from, to) / 0.05));
  let last: Joints | undefined;
  for (let i = 1; i <= samples; i++) {
    const q = solveIK(lerpPose(from, to, i / samples), last);
    if (!q) return false;
    last = q;
  }
  return true;
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function pointBox(p: Pose): Aabb {
  return { min: [p.x, p.y, p.z], max: [p.x, p.y, p.z] };
}

function overlaps(a: Aabb, b: Aabb): boolean {
  for (let i = 0; i < 3; i++) {
    if (a.max[i] <= b.min[i] + EPS || a.min[i] >= b.max[i] - EPS) return false;
  }
  return true;
}
