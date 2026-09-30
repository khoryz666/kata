import { CellState, KINDS } from "./cell.ts";
import { forward, lerpJoints, solveIK, type Joints } from "./kinematics.ts";
import { HOME_JOINTS, type Program, type Segment } from "./motion.ts";
import type { CellScene } from "./scene.ts";

const OPEN = 0.24;
const HATCH_TIME = 0.5;

const ease = (t: number) => t * t * (3 - 2 * t);

// Plays a program on the scene. Rendering is a pure function of time, so the
// timeline can be scrubbed backwards as well as played.
export class Player {
  readonly duration: number;
  time = 0;
  playing = false;
  rate = 1;
  onStep: (step: number | null) => void = () => {};
  onEnd: () => void = () => {};

  private readonly starts: number[] = [];
  private readonly jointsBefore: Joints[] = [];
  private lastStep: number | null = null;

  constructor(
    private readonly scene: CellScene,
    private readonly program: Program,
    private readonly start: CellState,
  ) {
    let t = 0;
    let joints = HOME_JOINTS;
    for (const seg of program.segments) {
      this.starts.push(t);
      this.jointsBefore.push(joints);
      t += seg.duration;
      if (seg.kind === "movej") joints = seg.to;
      if (seg.kind === "movel") joints = solveIK(seg.to) ?? joints;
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
    let gripper = OPEN;
    let joints = HOME_JOINTS;
    let step: number | null = null;
    let hatch = 1;
    let spindle = 0;

    for (let i = 0; i < this.program.segments.length; i++) {
      const seg = this.program.segments[i];
      const t0 = this.starts[i];
      if (this.time < t0) break;
      const p = Math.min(1, (this.time - t0) / seg.duration);
      step = seg.step;
      joints = this.jointsAt(seg, i, p);

      if (seg.kind === "grip") {
        const closed = KINDS[state.get(seg.object)!.kind].d;
        gripper = OPEN + (closed - OPEN) * ease(p);
        held = seg.object;
      } else if (seg.kind === "release") {
        const closed = KINDS[state.get(seg.object)!.kind].d;
        gripper = closed + (OPEN - closed) * ease(p);
        if (p > 0.5) {
          state.move(seg.object, seg.location, seg.slot, seg.layer);
          held = null;
        }
      } else if (seg.kind === "machine") {
        // Hatch shuts, the spindle runs, the hatch opens on a finished part.
        const t = p * seg.duration;
        const close = Math.min(HATCH_TIME, seg.duration / 3);
        hatch = t < close ? 1 - ease(t / close) : t > seg.duration - close ? ease((t - (seg.duration - close)) / close) : 0;
        spindle = t > close && t < seg.duration - close ? 1 : 0;
        if (p >= 1) state.finish(seg.object);
      }
    }
    if (this.time >= this.duration) step = null;

    this.scene.setRobot(joints, gripper);
    this.scene.setMachine(hatch, spindle, this.time);
    this.scene.syncObjects(state);
    if (held) {
      const tip = forward(joints);
      const h = KINDS[state.get(held)!.kind].h;
      this.scene.placeObject(held, [tip.x, tip.y - h / 2, tip.z], tip.yaw);
    }
    if (step !== this.lastStep) {
      this.lastStep = step;
      this.onStep(step);
    }
  }

  private jointsAt(seg: Segment, index: number, p: number): Joints {
    const before = this.jointsBefore[index];
    if (seg.kind === "movej") return lerpJoints(seg.from, seg.to, ease(p));
    if (seg.kind === "movel") {
      const e = ease(p);
      const pose = {
        x: seg.from.x + (seg.to.x - seg.from.x) * e,
        y: seg.from.y + (seg.to.y - seg.from.y) * e,
        z: seg.from.z + (seg.to.z - seg.from.z) * e,
        yaw: seg.to.yaw,
      };
      return solveIK(pose) ?? before;
    }
    return before;
  }
}
