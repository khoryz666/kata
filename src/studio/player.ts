import { BOX, CellState, KINDS, LOCATION_BY_ID } from "./cell.ts";
import { HOME_JOINTS, arcPoint, arcThrough, axesOf, cross3, currentArm, forward, heldCentre, heldCentreY, lerpJoints, lerpPose, quatApply, quatFromAxes, quatMul, solveIK, toolQuat, type Joints } from "./kinematics.ts";
import type { Grasp, Program, Segment } from "./motion.ts";
import { SETTLE, wrenchAt, type Wrench } from "./forces.ts";
import { progress, segmentFraction } from "./profile.ts";
import { quatFromYaw, sampleFrames, type Quat } from "./physics.ts";
import type { CellScene } from "./scene.ts";

const G = 9.81;
const HATCH_TIME = 0.5;

const ease = (t: number) => t * t * (3 - 2 * t);

export type { Wrench } from "./forces.ts";

// Plays a program on the scene. Rendering is a pure function of time, so the
// timeline can be scrubbed backwards as well as played.
export class Player {
  readonly duration: number;
  time = 0;
  playing = false;
  rate = 1;
  onStep: (step: number | null) => void = () => {};
  onEnd: () => void = () => {};
  /** The signal being driven or waited for at this moment, for the readout. */
  signal: { name: string; value: boolean; wait: boolean } | null = null;

  private readonly starts: number[] = [];
  private readonly jointsBefore: Joints[] = [];
  private lastStep: number | null = null;

  constructor(
    private readonly scene: CellScene,
    private readonly program: Program,
    private readonly start: CellState,
    /** Where the arm is when the program begins: home, or where the last one left it. */
    private readonly from: Joints = HOME_JOINTS,
  ) {
    let t = 0;
    let joints = from;
    for (const seg of program.segments) {
      this.starts.push(t);
      this.jointsBefore.push(joints);
      t += seg.duration;
      if (seg.kind === "movej" || seg.kind === "regrip") joints = seg.to;
      if (seg.kind === "movel" || seg.kind === "touchdown" || seg.kind === "movec" || seg.kind === "push") joints = solveIK(seg.to, joints) ?? joints;
    }
    this.duration = t;
  }

  play(): void {
    if (this.time >= this.duration) this.time = 0;
    this.playing = true;
  }

  pause(): void {
    this.playing = false;
  }

  seek(time: number): void {
    this.time = Math.min(this.duration, Math.max(0, time));
    this.render();
  }

  tick(dt: number): void {
    if (!this.playing) return;
    this.time = Math.min(this.duration, this.time + dt * this.rate);
    this.render();
    if (this.time >= this.duration) {
      this.playing = false;
      this.onEnd();
    }
  }

  render(): void {
    const state = this.start.clone();
    let held: string | null = null;
    // How it is held, when it isn't simply by the top of an upright part.
    let hold: Grasp | undefined;
    // Fully open for the arm in use (its gripper's stroke).
    const OPEN = currentArm().gripper.open;
    let gripper = OPEN;
    let joints = this.from;
    // Which machine is busy, the signal being driven or waited for, and the bead of a traced path so far.
    let machine: string | undefined;
    let signal: { name: string; value: boolean; wait: boolean } | null = null;
    const bead: [number, number, number][] = [];
    const dOf = (id: string) => (KINDS[state.get(id)?.kind ?? "box"] ?? BOX).d;
    let step: number | null = null;
    let hatch = 1;
    let spindle = 0;
    // An object in free flight: position plus tumble.
    let airborne: { id: string; pos: [number, number, number]; yaw: number; pitch: number; q?: Quat } | null = null;
    // Boxes riding the belt during a feed: id -> current x.
    const riding = new Map<string, number>();
    // A part being pushed along, and where it is now; a part held still while the gripper takes a new grip.
    let pushed: { id: string; at: [number, number, number] } | null = null;
    let still: Joints | null = null;

    for (let i = 0; i < this.program.segments.length; i++) {
      const seg = this.program.segments[i];
      const t0 = this.starts[i];
      if (this.time < t0) break;
      const p = segmentFraction(this.time, t0, seg.duration);
      step = seg.step;
      joints = this.jointsAt(seg, i, p);

      if (seg.kind === "grip") {
        // Closing on nothing closes all the way.
        const closed = seg.object ? dOf(seg.object) : 0;
        gripper = OPEN + (closed - OPEN) * ease(p);
        held = seg.object;
        hold = seg.hold;
      } else if (seg.kind === "release") {
        const closed = dOf(seg.object);
        gripper = closed + (OPEN - closed) * ease(p);
        if (p > 0.5) {
          state.move(seg.object, seg.location, seg.slot, seg.layer, seg.yaw ?? 0, seg.turn);
          held = null;
        }
      } else if (seg.kind === "push") {
        // The gripper closes the gap, then carries the part ahead of it.
        const e = progress(seg, p * seg.duration);
        const len = Math.hypot(seg.to.x - seg.from.x, seg.to.z - seg.from.z);
        const moved = Math.max(0, e * len - seg.gap);
        if (p >= 1) {
          const o = state.get(seg.object);
          if (o) state.move(seg.object, seg.location, seg.slot, 0, o.yaw ?? 0, o.turn);
          pushed = null;
        } else if (len > 0) {
          const [x, y, z] = state.centre(seg.object);
          pushed = { id: seg.object, at: [x + ((seg.to.x - seg.from.x) / len) * moved, y, z + ((seg.to.z - seg.from.z) / len) * moved] };
        }
      } else if (seg.kind === "regrip") {
        // Open, turn back, close: the part stays put where the last turn left it.
        const closed = dOf(seg.object);
        const open = Math.min(1, p * 4, (1 - p) * 4);
        gripper = closed + (OPEN - closed) * ease(open);
        still = p < 1 ? seg.from : null;
      } else if (seg.kind === "handover") {
        const closed = dOf(seg.object);
        const t = Math.max(0, (p - 0.6) / 0.4);
        gripper = closed + (OPEN - closed) * ease(Math.min(1, t * 2));
        if (p > 0.8) {
          state.objects.delete(seg.object);
          held = null;
        }
      } else if (seg.kind === "supply") {
        state.objects.set(seg.object.id, { ...seg.object });
      } else if (seg.kind === "swap") {
        if (p >= 0.5) state.swap(seg.station);
      } else if (seg.kind === "io") {
        signal = p < 1 ? { name: seg.signal, value: seg.value, wait: seg.wait } : null;
      } else if (seg.kind === "movel" && seg.bead) {
        if (!bead.length) bead.push([seg.from.x, seg.from.y, seg.from.z]);
        const e = seg.ramp > 0 ? progress(seg, p * seg.duration) : p;
        bead.push([seg.from.x + (seg.to.x - seg.from.x) * e, seg.from.y + (seg.to.y - seg.from.y) * e, seg.from.z + (seg.to.z - seg.from.z) * e]);
      } else if (seg.kind === "throw") {
        const t = p * seg.duration;
        const closed = dOf(seg.object);
        gripper = closed + (OPEN - closed) * ease(Math.min(1, t / 0.12));
        held = null;
        if (seg.frames) {
          const f = sampleFrames(seg.frames, t);
          if (p < 1) airborne = { id: seg.object, pos: f.p, yaw: 0, pitch: 0, q: f.q };
          else state.drop(seg.object, [...f.p, ...f.q]);
        } else if (p < 1) {
          airborne = { id: seg.object, ...flightAt(seg, t) };
        } else if (seg.landing) {
          state.move(seg.object, seg.landing.location, seg.landing.slot, seg.landing.layer);
        } else {
          state.drop(seg.object, [...seg.rest, ...quatFromYaw(seg.yaw)]);
        }
      } else if (seg.kind === "toss") {
        // Flick up, open, let it fly, close on the catch.
        const t = p * seg.duration;
        const launch = 0.12;
        const inAir = t > launch && t < launch + seg.flight;
        const dip = t < launch ? Math.sin((t / launch) * Math.PI) * 0.05 : t > launch + seg.flight ? Math.sin(((t - launch - seg.flight) / 0.18) * Math.PI) * 0.05 : 0;
        joints = solveIK({ ...seg.at, y: seg.at.y - Math.max(0, dip) }) ?? joints;
        const closed = dOf(seg.object);
        gripper = inAir ? Math.max(closed, OPEN * 0.75) : closed;
        if (inAir) {
          const f = t - launch;
          const vy = Math.sqrt(2 * G * seg.height);
          const h = (KINDS[state.get(seg.object)!.kind] ?? BOX).h;
          const y = heldCentreY(seg.at.y, h) + vy * f - (G * f * f) / 2;
          airborne = { id: seg.object, pos: [seg.at.x, y, seg.at.z], yaw: f * 5, pitch: (f / seg.flight) * Math.PI * 2 };
        }
      } else if (seg.kind === "feed") {
        const loc = LOCATION_BY_ID.get(seg.station);
        for (const m of seg.moves) {
          const o = state.get(m.id);
          if (!o || !loc) continue;
          if (p >= 1) Object.assign(o, { slot: m.toSlot, layer: 0 });
          else riding.set(m.id, loc.slotXZ[m.fromSlot][0] + (loc.slotXZ[m.toSlot][0] - loc.slotXZ[m.fromSlot][0]) * ease(p));
        }
      } else if (seg.kind === "machine") {
        // Hatch shuts, the spindle runs, the hatch opens on a finished part.
        const t = p * seg.duration;
        const close = Math.min(HATCH_TIME, seg.duration / 3);
        hatch = t < close ? 1 - ease(t / close) : t > seg.duration - close ? ease((t - (seg.duration - close)) / close) : 0;
        spindle = t > close && t < seg.duration - close ? 1 : 0;
        machine = seg.station;
        if (p >= 1) for (const o of state.objects.values()) if (o.location === seg.station) o.finished = true;
      }
    }
    if (this.time >= this.duration) step = null;

    this.scene.setRobot(joints, gripper);
    this.scene.setMachine(hatch, spindle, this.time, machine);
    this.scene.syncObjects(state);
    this.scene.showTrace(bead.length > 1 ? bead : null);
    this.signal = signal;
    if (pushed) this.scene.placeObject(pushed.id, pushed.at, state.get(pushed.id)?.yaw ?? 0);
    for (const [id, x] of riding) {
      const [, y, z] = state.centre(id);
      this.scene.placeObject(id, [x, y, z]);
    }
    if (airborne) {
      if (airborne.q) this.scene.placeObjectQ(airborne.id, airborne.pos, airborne.q);
      else this.scene.placeObject(airborne.id, airborne.pos, airborne.yaw, airborne.pitch);
    } else if (held && state.get(held)) {
      // Held still during a new grip: where the last turn left it, not where the opening gripper is.
      const tip = forward(still ?? joints);
      const h = (KINDS[state.get(held)!.kind] ?? BOX).h;
      if (hold) {
        const t = toolQuat(tip);
        const off = quatApply(t, hold.p);
        this.scene.placeObjectQ(held, [tip.x + off[0], tip.y + off[1], tip.z + off[2]], quatMul(t, hold.q));
      } else if (!tip.axes) this.scene.placeObject(held, [tip.x, heldCentreY(tip.y, h), tip.z], tip.yaw);
      else {
        // Turned with the tool: width across the fingers' plane, height up the approach, depth along the fingers.
        const { a, f } = axesOf(tip);
        this.scene.placeObjectQ(held, heldCentre(tip, h), quatFromAxes(cross3(f, a), [-a[0], -a[1], -a[2]], f));
      }
    }
    if (step !== this.lastStep) {
      this.lastStep = step;
      this.onStep(step);
    }
  }

  /** The simulated flange sensor reading at time t (forces.ts). */
  wrenchAt(t: number): Wrench {
    return wrenchAt(this.program, this.start, t);
  }

  private jointsAt(seg: Segment, index: number, p: number): Joints {
    const before = this.jointsBefore[index];
    if (seg.kind === "movej") return lerpJoints(seg.from, seg.to, shaped(seg, p));
    if (seg.kind === "touchdown") {
      // Straight down at a steady crawl, then held against the surface for the settle.
      const move = { duration: seg.duration - SETTLE, ramp: seg.ramp };
      const e = progress(move, Math.min(p * seg.duration, move.duration));
      return solveIK(lerpPose(seg.from, seg.to, e), before) ?? before;
    }
    if (seg.kind === "movec") {
      const arc = arcThrough([seg.from.x, seg.from.y, seg.from.z], seg.via, [seg.to.x, seg.to.y, seg.to.z]);
      const e = shaped(seg, p);
      if (!arc) return before;
      const [x, y, z] = arcPoint(arc, e);
      return solveIK({ ...lerpPose(seg.from, seg.to, e), x, y, z }, before) ?? before;
    }
    if (seg.kind === "movel" || seg.kind === "push") {
      return solveIK(lerpPose(seg.from, seg.to, shaped(seg, p)), before) ?? before;
    }
    if (seg.kind === "regrip") {
      // Turning back while the gripper is open, between letting go and gripping again.
      const turn = Math.min(1, Math.max(0, (p - 0.25) / 0.5));
      return lerpJoints(seg.from, seg.to, ease(turn));
    }
    return before;
  }
}

/** Ballistic flight to the landing point, then a small bounce and slide on the floor. */
function flightAt(seg: Extract<Segment, { kind: "throw" }>, t: number): { pos: [number, number, number]; yaw: number; pitch: number } {
  const [x0, y0, z0] = seg.from;
  if (t <= seg.flight) {
    const f = t / seg.flight;
    const vy = Math.sqrt(2 * G * (seg.apex - y0));
    return {
      pos: [x0 + (seg.to[0] - x0) * f, y0 + vy * t - (G * t * t) / 2, z0 + (seg.to[2] - z0) * f],
      yaw: seg.yaw * f,
      pitch: seg.spin * t,
    };
  }
  const b = Math.min(1, (t - seg.flight) / Math.max(0.01, seg.duration - seg.flight));
  const hop = 4 * 0.07 * b * (1 - b);
  return {
    pos: [seg.to[0] + (seg.rest[0] - seg.to[0]) * b, seg.to[1] + hop, seg.to[2] + (seg.rest[2] - seg.to[2]) * b],
    yaw: seg.yaw,
    pitch: (1 - b) * 0.6,
  };
}

/** How far along a move is at fraction p of its time: the real speed-up and slow-down, or a smooth ease for scripted swings. */
function shaped(seg: { duration: number; ramp: number }, p: number): number {
  return seg.ramp > 0 ? progress(seg, p * seg.duration) : ease(p);
}
