import type { Lang, ObjectKind, Plan, ThrowStyle } from "../shared/plan.ts";
import { CellState, FLOOR_Y, KINDS, LOCATION_BY_ID, PAYLOAD_KG, SAFEGUARDING, aabbAt, compactConveyor, currentCell, isGrabbable, safeguardingOf, stationWallTop, type Aabb, type ConveyorIO } from "./cell.ts";
import { ARM, HOME, HOME_JOINTS, REACH, armBoxes, currentArm, forward, heldCentreY, jointDistance, lerpJoints, orientedOverlaps, solveIK, type Joints, type Pose } from "./kinematics.ts";
import { gripperBoxes } from "./gripper.ts";
import { APPROACH_SPEED, FRAGILE_SPEED, JOINT_ACCEL, JOINT_SPEED, JOINT_SPEED_SLOW, LIN_ACCEL, TOUCH_SPEED, trapezoid } from "./profile.ts";
import { quatFromYaw, simulateThrow, type Frame } from "./physics.ts";

// Turns a validated plan into timed robot motion, checking reach, clearance,
// payload and fit along the way. The same program drives the animation and
// the exported controller code.

// Home belongs to the arm in use (arms.ts); re-exported so the bindings follow loadArm().
export { HOME, HOME_JOINTS } from "./kinematics.ts";

const GRIP_TIME = 0.4;
/** Conveyor belt speed, m/s, for timing feeds. */
const BELT_SPEED = 0.45;
const CLEARANCE = 0.08;
const EPS = 0.004;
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
export const TOUCH_FROM = 0.015;
/** A part dropped into a bin is let go with its underside this far over the walls, m. */
const DROP_CLEAR = 0.05;
/** Lift after gripping, before weighing, m. */
const WEIGH_LIFT = 0.03;
const WEIGH_TIME = 0.3;
/** Weighed mass must be within this fraction of the expected mass. */
export const WEIGH_TOLERANCE = 0.3;

/** Contact limit for a touchdown on this arm: never more than half the sensor's range. */
export function touchLimit(fragile: boolean): number {
  return Math.min(fragile ? TOUCH_FRAGILE_N : TOUCH_N, currentArm().ft.forceRange / 2);
}

/** Things under twice the sensor's accuracy can't be told from noise, so they aren't weighed. */
export function canWeigh(kg: number): boolean {
  return kg * G >= 2 * currentArm().ft.forceAccuracy;
}

/** Playground towers may go this many layers high (reach permitting). */
export const TOWER_LAYERS = 8;

// Where free throws go: direction (radians, from +x towards +z), distance, extra height of the arc and spin.
const THROWS: Record<ThrowStyle, { dir: number; dist: number; apex: number; spin: number; swing: number }> = {
  baseball: { dir: 2.6, dist: 3.6, apex: 0.7, spin: 16, swing: 0.28 },
  lob: { dir: 2.1, dist: 2.5, apex: 1.4, spin: 6, swing: 0.45 },
  launch: { dir: 2.8, dist: 2.8, apex: 3.2, spin: 9, swing: 0.35 },
};

export type Segment =
  /** ramp: seconds spent speeding up (and again slowing down) in a trapezoidal move (profile.ts); 0 for a scripted swing. */
  | { kind: "movej"; from: Joints; to: Joints; duration: number; ramp: number; step: number }
  | { kind: "movel"; from: Pose; to: Pose; duration: number; ramp: number; step: number }
  | { kind: "grip"; object: string; duration: number; step: number }
  /** The last few centimetres of a place, ended by contact force. */
  | { kind: "touchdown"; from: Pose; to: Pose; object: string; limit: number; duration: number; ramp: number; step: number }
  /** Held still after a pick while the flange sensor weighs the part. */
  | { kind: "weigh"; object: string; kg: number; duration: number; step: number }
  | { kind: "release"; object: string; location: string; slot: number; layer: number; duration: number; step: number }
  | { kind: "wait"; duration: number; step: number }
  | { kind: "machine"; object: string; duration: number; step: number }
  /** The belt brings boxes forward to the pick position. */
  | { kind: "feed"; station: string; moves: { id: string; fromSlot: number; toSlot: number }[]; duration: number; step: number }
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
  | { kind: "toss"; object: string; at: Pose; height: number; flight: number; duration: number; step: number };

export type Command =
  | { kind: "comment"; text: string }
  /** joints: the exact solution the Studio checked, sent as-is so the controller can't pick another arm configuration. */
  /** v: joint speed, rad/s (acceleration JOINT_ACCEL). */
  | { kind: "movej"; pose: Pose; joints: Joints; v: number }
  /** v: TCP speed, m/s (acceleration LIN_ACCEL). */
  | { kind: "movel"; pose: Pose; v: number }
  | { kind: "gripper"; close: boolean }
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
  | { kind: "cycle"; seconds: number };

export interface Issue {
  step: number;
  kind: "reach" | "blocked" | "full" | "collision" | "payload" | "fit" | "fragile" | "machine";
  detail: string;
}

export type Note = "fragile_slow" | "speed_capped";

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
}

export function buildProgram(plan: Plan, start: CellState): Program {
  const state = start.clone();
  const segments: Segment[] = [];
  const commands: Command[] = [];
  const issues: Issue[] = [];
  const notes = new Set<Note>();
  const path: [number, number, number][] = [];
  // The cell's safeguarding caps the speed whatever the plan asks for.
  const speedCap = SAFEGUARDING[safeguardingOf(currentCell())].maxSpeed;
  const planSpeed = Math.min(plan.max_speed_mm_s, speedCap) / 1000;
  if (plan.max_speed_mm_s > speedCap && plan.steps.length) notes.add("speed_capped");
  const collided = new Set<string>();

  let pose: Pose = HOME;
  let joints: Joints = HOME_JOINTS;
  let holding: string | null = null;
  let step = 0;

  const held = () => (holding ? state.get(holding)! : null);
  const heldH = () => (holding ? KINDS[held()!.kind].h : 0);
  const gentle = () => Boolean(held()?.fragile) && planSpeed > FRAGILE_SPEED;
  const speed = () => (gentle() ? FRAGILE_SPEED : planSpeed);
  const safeY = () => state.highestTop(holding ? [holding] : []) + heldH() + CLEARANCE;

  const hit = (label: string) => {
    const key = `${step}:${label}`;
    if (!collided.has(key)) {
      collided.add(key);
      issues.push({ step, kind: "collision", detail: label });
    }
  };

  /** The arm at joints q (fingertip at tip) against the cell, and its gripper and load against its own upper arm. */
  const clearOf = (tip: Pose, q: Joints, obstacles: Aabb[], label: string) => {
    // The fingertip, the gripper itself (closed on what it holds, otherwise open), and the held part.
    const opening = holding ? KINDS[held()!.kind].d : currentArm().gripper.open;
    const shapes: Aabb[] = [pointBox(tip), ...gripperBoxes(currentArm(), tip, opening)];
    if (holding) shapes.push(aabbAt([tip.x, heldCentreY(tip.y, heldH()), tip.z], held()!.kind));
    if (shapes.some((s) => obstacles.some((o) => overlaps(s, o)))) return hit(label);
    // The links themselves: upper arm, forearm and wrists.
    const links = armBoxes(q);
    if (links.some((l) => obstacles.some((o) => orientedOverlaps(l, o.min, o.max, EPS)))) return hit(label);
    const upper = links.find((l) => l.link === "upperarm")!;
    if (shapes.slice(1).some((s) => orientedOverlaps(upper, s.min, s.max, EPS))) hit(label);
  };

  const moveL = (to: Pose, slow: boolean, ignore: string[] = [], contact?: { object: string; limit: number }) => {
    const dist = Math.hypot(to.x - pose.x, to.y - pose.y, to.z - pose.z);
    if (dist < 1e-4) return;
    const obstacles = state.obstacles([...ignore, ...(holding ? [holding] : [])]);
    const samples = Math.max(2, Math.ceil(dist / 0.02));
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const p = { x: lerp(pose.x, to.x, t), y: lerp(pose.y, to.y, t), z: lerp(pose.z, to.z, t), yaw: to.yaw };
      const q = solveIK(p);
      if (!q) {
        issues.push({ step, kind: "reach", detail: "out of reach" });
        return;
      }
      clearOf(p, q, obstacles, "linear move");
      if (i % 3 === 0 || i === samples) path.push([p.x, p.y, p.z]);
    }
    if (gentle()) notes.add("fragile_slow");
    if (contact) {
      // A crawl, so the force check can stop the arm within a few millimetres; then a moment to read the force.
      const prof = trapezoid(dist, TOUCH_SPEED, LIN_ACCEL);
      segments.push({ kind: "touchdown", from: pose, to, ...contact, duration: prof.duration + 0.25, ramp: prof.ramp, step });
      commands.push({ kind: "touchdown", pose: to, ...contact });
    } else {
      const v = slow ? Math.min(speed(), APPROACH_SPEED) : speed();
      const prof = trapezoid(dist, v, LIN_ACCEL);
      segments.push({ kind: "movel", from: pose, to, duration: prof.duration, ramp: prof.ramp, step });
      commands.push({ kind: "movel", pose: to, v });
    }
    pose = to;
    joints = solveIK(to)!;
  };

  const moveJ = (to: Pose) => {
    const target = solveIK(to);
    if (!target) {
      issues.push({ step, kind: "reach", detail: "out of reach" });
      return;
    }
    const obstacles = state.obstacles(holding ? [holding] : []);
    const dq = jointDistance(joints, target);
    const samples = Math.max(4, Math.ceil(dq / 0.05));
    for (let i = 1; i <= samples; i++) {
      const q = lerpJoints(joints, target, i / samples);
      const p = forward(q);
      clearOf(p, q, obstacles, "joint move");
      if (i % 2 === 0 || i === samples) path.push([p.x, p.y, p.z]);
    }
    if (gentle()) notes.add("fragile_slow");
    // movej sets joint speed, not TCP speed. With the tool about 70% of the reach out, this keeps the
    // tool near the plan's speed limit; fragile loads get UR's slower joint speed on top.
    const v = Math.min(gentle() ? JOINT_SPEED_SLOW : JOINT_SPEED, speed() / (0.7 * REACH));
    const prof = trapezoid(dq, v, JOINT_ACCEL);
    segments.push({ kind: "movej", from: joints, to: target, duration: prof.duration, ramp: prof.ramp, step });
    commands.push({ kind: "movej", pose: to, joints: target, v });
    pose = to;
    joints = target;
  };

  const rise = () => {
    const y = safeY();
    if (pose.y < y - 1e-3) moveL({ ...pose, y }, false);
  };

  path.push([pose.x, pose.y, pose.z]);
  plan.steps.forEach((s, index) => {
    step = index;
    if (issues.some((i) => i.kind !== "collision")) return;

    if (s.op === "home") {
      commands.push({ kind: "comment", text: `${pad(index)} HOME` });
      rise();
      // Above home height (a tall stack), cross over first so the open fingers don't sweep the stack.
      const over = { ...HOME, y: pose.y };
      if (pose.y > HOME.y + 1e-3 && lineInReach(pose, over)) moveL(over, false);
      moveJ(HOME);
    } else if (s.op === "pick") {
      commands.push({ kind: "comment", text: `${pad(index)} PICK ${s.object}` });
      const obj = state.get(s.object)!;
      const kg = KINDS[obj.kind].kg;
      if (kg > PAYLOAD_KG) {
        issues.push({ step, kind: "payload", detail: `${s.object} weighs ${kg} kg` });
        return;
      }
      if (obj.location === "floor" && obj.pose && !isGrabbable(obj.pose)) {
        issues.push({ step, kind: "blocked", detail: `${s.object} is lying on its side or out of reach` });
        return;
      }
      if (!state.isTopmost(s.object)) {
        issues.push({ step, kind: "blocked", detail: `${s.object} has something on top` });
        return;
      }
      // A robot-run conveyor: only the front box can be picked, and the belt runs until it's at the pick position.
      const belt = LOCATION_BY_ID.get(obj.location);
      if (belt?.io) {
        const front = [...state.objects.values()].filter((o) => o.location === belt.id).sort((a, b) => a.slot - b.slot)[0];
        if (front?.id !== s.object) {
          issues.push({ step, kind: "blocked", detail: `${s.object} isn't at the front of the belt` });
          return;
        }
        const moves = compactConveyor(state, belt.id);
        const travel = moves.length ? Math.abs(belt.slotXZ[moves[0].fromSlot][0] - belt.slotXZ[0][0]) : 0;
        commands.push({ kind: "feed", station: belt.id, io: belt.io });
        segments.push({ kind: "feed", station: belt.id, moves, duration: travel / BELT_SPEED + 0.3, step });
      }
      const [x, y, z] = state.centre(s.object);
      const top = y + KINDS[obj.kind].h / 2;
      rise();
      moveJ({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 });
      // Down until the fingers straddle the top of the box.
      moveL({ x, y: top - ARM.grip, z, yaw: 0 }, true, [s.object]);
      // Zero the sensor with the fingers around the part, so the lift reads only its weight.
      segments.push({ kind: "grip", object: s.object, duration: GRIP_TIME, step });
      commands.push({ kind: "ft_zero" }, { kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME });
      holding = s.object;
      if (canWeigh(kg)) {
        moveL({ x, y: top - ARM.grip + WEIGH_LIFT, z, yaw: 0 }, true);
        segments.push({ kind: "weigh", object: s.object, kg, duration: WEIGH_TIME, step });
        commands.push({ kind: "weigh", object: s.object, kg });
      }
      commands.push(payloadCommand(obj.kind));
      rise();
    } else if (s.op === "place") {
      const loc = LOCATION_BY_ID.get(s.location)!;
      commands.push({ kind: "comment", text: `${pad(index)} PLACE ${holding} -> ${loc.label}` });
      const obj = held();
      if (!obj) return;
      if (!loc.accepts.includes(obj.kind)) {
        issues.push({ step, kind: "fit", detail: `${obj.kind} does not belong on ${loc.label}` });
        return;
      }
      const target = state.chooseSlot(s.location, s.slot, plan.playground ? TOWER_LAYERS : undefined);
      if (!target) {
        issues.push({ step, kind: "full", detail: `${loc.label} has no room left` });
        return;
      }
      if (!plan.playground && state.top(s.location, target.slot)?.fragile) {
        issues.push({ step, kind: "fragile", detail: `slot ${target.slot + 1} has a fragile box on top` });
        return;
      }
      const [x, y, z] = CellState.centreAt(s.location, target.slot, target.layer, obj.kind);
      const top = y + KINDS[obj.kind].h / 2;
      rise();
      const bin = currentCell().stations.find((st) => st.id === s.location && st.kind === "bin");
      if (bin) {
        // Rejects are dropped, as at a real reject station: let go with the part's underside just over
        // the walls rather than reach the wrist down inside past them, and the part falls into its place.
        const h = KINDS[obj.kind].h;
        const releaseY = Math.max(stationWallTop(bin) + DROP_CLEAR + h - ARM.grip, top - ARM.grip);
        moveJ({ x, y: Math.max(safeY(), releaseY), z, yaw: 0 });
        moveL({ x, y: releaseY, z, yaw: 0 }, true);
        const from: [number, number, number] = [x, heldCentreY(releaseY, h), z];
        const flight = Math.sqrt((2 * Math.max(0, from[1] - y)) / G);
        segments.push({ kind: "throw", object: obj.id, from, to: [x, y, z], rest: [x, y, z], apex: from[1], flight, spin: 0, yaw: 0, landing: { location: s.location, ...target }, duration: flight, step });
        commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
        state.move(obj.id, s.location, target.slot, target.layer);
        holding = null;
        return;
      }
      moveJ({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 });
      // Down at approach speed to just above the surface, then the force-limited crawl for the rest.
      moveL({ x, y: top - ARM.grip + TOUCH_FROM, z, yaw: 0 }, true);
      moveL({ x, y: top - ARM.grip, z, yaw: 0 }, true, [], { object: obj.id, limit: touchLimit(Boolean(obj.fragile)) });
      segments.push({ kind: "release", object: obj.id, location: s.location, ...target, duration: GRIP_TIME, step });
      commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, payloadCommand(null));
      state.move(obj.id, s.location, target.slot, target.layer);
      holding = null;
      // The fingers start around the box they just let go of.
      moveL({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 }, true, [obj.id]);
    } else if (s.op === "wait") {
      commands.push({ kind: "comment", text: `${pad(index)} WAIT` }, { kind: "sleep", seconds: s.seconds });
      segments.push({ kind: "wait", duration: s.seconds, step });
    } else if (s.op === "throw") {
      commands.push({ kind: "comment", text: `${pad(index)} THROW (simulation only)` });
      const obj = held();
      if (!obj) return;
      const k = KINDS[obj.kind];
      const style = THROWS[s.style];
      let land: [number, number, number];
      let landing: { location: string; slot: number; layer: number } | null = null;
      if (s.location) {
        const loc = LOCATION_BY_ID.get(s.location)!;
        if (!loc.accepts.includes(obj.kind)) {
          issues.push({ step, kind: "fit", detail: `${obj.kind} does not belong on ${loc.label}` });
          return;
        }
        const t = state.chooseSlot(s.location, undefined, TOWER_LAYERS);
        if (!t) {
          issues.push({ step, kind: "full", detail: `${loc.label} has no room left` });
          return;
        }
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
      rise();
      // Wind up behind the shoulder, then a fast swing towards the target.
      // Wind-up and release are sized for the UR10e and scale with the arm in use.
      const scale = REACH / 1.3;
      moveJ({ x: Math.cos(dir + Math.PI) * 0.55 * scale, y: 0.55 * scale, z: Math.sin(dir + Math.PI) * 0.55 * scale, yaw: 0 });
      const release: Pose = { x: Math.cos(dir) * 0.7 * scale, y: 0.72 * scale, z: Math.sin(dir) * 0.7 * scale, yaw: 0 };
      const swingTo = solveIK(release);
      if (!swingTo) {
        issues.push({ step, kind: "reach", detail: "out of reach" });
        return;
      }
      segments.push({ kind: "movej", from: joints, to: swingTo, duration: style.swing, ramp: 0, step });
      pose = release;
      joints = swingTo;
      const from: [number, number, number] = [release.x, heldCentreY(release.y, k.h), release.z];
      const apex = Math.max(from[1], land[1]) + (landing ? Math.min(style.apex, 0.9) : style.apex);
      const flight = Math.sqrt((2 * (apex - from[1])) / G) + Math.sqrt((2 * (apex - land[1])) / G);
      const slide = landing ? 0 : 0.18;
      const rest: [number, number, number] = [land[0] + Math.cos(dir) * slide, land[1], land[2] + Math.sin(dir) * slide];
      const yaw = (index * 1.7) % Math.PI;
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
        spin: [across[0] * style.spin * 0.6, (index % 2 ? 1 : -1) * 1.5, across[2] * style.spin * 0.6],
      });
      if (frames) {
        const end = frames[frames.length - 1];
        segments.push({ kind: "throw", object: obj.id, from, to: land, rest: end.p, apex, flight, spin: style.spin, yaw, landing: null, frames, duration: end.t, step });
        state.drop(obj.id, [...end.p, ...end.q]);
        holding = null;
        return;
      }
      segments.push({
        kind: "throw",
        object: obj.id,
        from,
        to: land,
        rest,
        apex,
        flight,
        spin: style.spin,
        yaw,
        landing,
        duration: flight + (landing ? 0.05 : 0.4),
        step,
      });
      if (landing) state.move(obj.id, landing.location, landing.slot, landing.layer);
      else state.drop(obj.id, [...rest, ...quatFromYaw(yaw)]);
      holding = null;
    } else if (s.op === "toss") {
      commands.push({ kind: "comment", text: `${pad(index)} TOSS (simulation only)` });
      const obj = held();
      if (!obj) return;
      rise();
      if (Math.hypot(pose.x - HOME.x, pose.y - HOME.y, pose.z - HOME.z) > 0.01) moveJ(HOME);
      const flight = 2 * Math.sqrt((2 * s.height) / G);
      segments.push({ kind: "toss", object: obj.id, at: pose, height: s.height, flight, duration: flight + 0.3, step });
    } else if (s.op === "machine") {
      commands.push({ kind: "comment", text: `${pad(index)} MACHINE` });
      const part = state.top("cnc", 0);
      if (!part) {
        issues.push({ step, kind: "machine", detail: "the CNC is empty" });
        return;
      }
      // Stand clear while the hatch is shut and the spindle runs.
      rise();
      commands.push({ kind: "cycle", seconds: s.seconds });
      segments.push({ kind: "machine", object: part.id, duration: s.seconds, step });
      state.finish(part.id);
    }
  });

  return {
    segments,
    commands,
    issues,
    notes: [...notes],
    collisions: issues.filter((i) => i.kind === "collision").length,
    cycleTime: segments.reduce((t, s) => t + s.duration, 0),
    speed: Math.min(plan.max_speed_mm_s, speedCap),
    path,
    final: state,
  };
}

export function describeIssue(issue: Issue, lang: Lang): string {
  const n = issue.step + 1;
  const text: Record<Issue["kind"], Record<Lang, string>> = {
    reach: {
      en: `Step ${n} is out of the arm's reach.`,
      ms: `Langkah ${n} di luar jangkauan lengan.`,
      zh: `第${n}步超出机械臂的工作范围。`,
    },
    blocked: {
      en: `Step ${n}: something is stacked on top of that.`,
      ms: `Langkah ${n}: ada benda lain di atasnya.`,
      zh: `第${n}步：上面还压着别的东西。`,
    },
    full: {
      en: `Step ${n}: there's no room left there.`,
      ms: `Langkah ${n}: tempat itu sudah penuh.`,
      zh: `第${n}步：那里已经放满了。`,
    },
    collision: {
      en: `Step ${n} would hit something in the cell.`,
      ms: `Langkah ${n} akan melanggar sesuatu dalam sel.`,
      zh: `第${n}步会碰到工作单元里的物体。`,
    },
    payload: {
      en: `Step ${n}: that weighs more than the arm's ${PAYLOAD_KG} kg payload. It needs a forklift or two people.`,
      ms: `Langkah ${n}: berat itu melebihi muatan lengan ${PAYLOAD_KG} kg. Guna forklift atau dua orang.`,
      zh: `第${n}步：它超过了机械臂${PAYLOAD_KG}公斤的负载，需要叉车或两个人搬。`,
    },
    fit: {
      en: `Step ${n}: that doesn't belong there. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`,
      ms: `Langkah ${n}: itu tidak sesuai di situ. Kotak di konveyor, palet atau tong; bilet di meja komponen, CNC atau tong.`,
      zh: `第${n}步：它不能放在那里。箱子放传送带、托盘或废料箱；坯料放零件台、机床或废料箱。`,
    },
    fragile: {
      en: `Step ${n}: I won't stack anything on a fragile box.`,
      ms: `Langkah ${n}: saya tidak akan menyusun apa-apa atas kotak mudah pecah.`,
      zh: `第${n}步：易碎箱上不能再叠东西。`,
    },
    machine: {
      en: `Step ${n}: load a billet into the CNC before running it.`,
      ms: `Langkah ${n}: masukkan bilet ke dalam CNC dahulu.`,
      zh: `第${n}步：先把坯料装进机床再开机。`,
    },
  };
  return text[issue.kind][lang];
}

function pad(i: number): string {
  return String(i + 1).padStart(2, "0");
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * set_payload for the arm in use: its gripper plus, when holding one, a part of this kind. The part's
 * centre hangs ARM.tool − ARM.grip + h/2 below the flange (the gripper takes it by the top).
 */
export function payloadCommand(kind: ObjectKind | null): Extract<Command, { kind: "payload" }> {
  const g = currentArm().gripper;
  const part = kind ? KINDS[kind].kg : 0;
  const partZ = kind ? ARM.tool - ARM.grip + KINDS[kind].h / 2 : 0;
  const kg = g.kg + part;
  const cogZ = (g.kg * g.cogZ + part * partZ) / kg;
  return { kind: "payload", kg: round3(kg), part, cog: [0, 0, round3(cogZ)] };
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** Whether a straight move stays in reach, sampled as moveL samples it. */
function lineInReach(from: Pose, to: Pose): boolean {
  const samples = Math.max(2, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) / 0.02));
  for (let i = 1; i <= samples; i++) {
    const t = i / samples;
    if (!solveIK({ x: lerp(from.x, to.x, t), y: lerp(from.y, to.y, t), z: lerp(from.z, to.z, t), yaw: to.yaw })) return false;
  }
  return true;
}

function pointBox(p: Pose): Aabb {
  return { min: [p.x, p.y, p.z], max: [p.x, p.y, p.z] };
}

function overlaps(a: Aabb, b: Aabb): boolean {
  for (let i = 0; i < 3; i++) {
    if (a.max[i] <= b.min[i] + EPS || a.min[i] >= b.max[i] - EPS) return false;
  }
  return true;
}
