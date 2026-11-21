import { KINDS, type CellState } from "./cell.ts";
import { currentArm } from "./kinematics.ts";
import type { Program } from "./motion.ts";

// The flange force/torque sensor, simulated for the Studio. Like the program on the
// arm, the sensor is zeroed at each grip, so it reads the part once it's lifted, and
// contact during a touchdown shows as the load falling. A pure function of time, so
// the player can scrub backwards and draw a trace.

const G = 9.81;

/** A touchdown ends with this long, s, held on the surface while the force is read and contact builds (motion.ts). */
export const SETTLE = 0.25;

/** What the flange sensor reads at a moment of the program. */
export interface Wrench {
  /** Load on the flange, N: the held part's weight, less the surface pushing back during a touchdown. */
  force: number;
  /** What's happening, for the readout: weighing, contact or release. */
  note: string | null;
}

const ease = (t: number) => t * t * (3 - 2 * t);

export function wrenchAt(program: Program, start: CellState, t: number): Wrench {
  const { forceAccuracy } = currentArm().ft;
  const kgOf = (id: string) => KINDS[start.get(id)?.kind ?? "box"].kg;
  let weight = 0;
  let force = 0;
  let note: string | null = null;
  let t0 = 0;
  for (let i = 0; i < program.segments.length; i++) {
    const seg = program.segments[i];
    if (t < t0) break;
    const p = Math.min(1, (t - t0) / seg.duration);
    t0 += seg.duration;
    note = null;
    if (seg.kind === "grip") weight = 0;
    else if (seg.kind === "weigh") {
      weight = seg.kg * G;
      note = `Weighing ${seg.object}: ${seg.kg} kg expected`;
    } else if (seg.kind === "touchdown") {
      if (!weight && seg.object) weight = kgOf(seg.object) * G;
      // The cups or fingers meet the surface as the arm stops, over the final settle.
      const settled = Math.max(0, (p * seg.duration - (seg.duration - SETTLE)) / SETTLE);
      const contact = seg.limit * ease(Math.min(1, settled));
      force = weight - contact;
      if (contact > 0) note = `Contact: ${contact.toFixed(0)} of ${seg.limit} N`;
      continue;
    } else if (seg.kind === "release") {
      note = p < 1 ? "Released" : null;
      weight = 0;
    } else if (seg.kind === "throw" || seg.kind === "toss" || seg.kind === "handover") weight = 0;
    else if (seg.kind === "movel" || seg.kind === "movej") {
      // Lifted after a grip without weighing (too light to tell from noise): the load is still there.
      const prev = program.segments[i - 1];
      if (prev?.kind === "grip" && !weight) weight = kgOf(prev.object) * G;
    }
    force = weight;
  }
  // A little sensor noise, the same at the same moment so the trace doesn't shimmer.
  const noise = (Math.sin(t * 37.1) + Math.sin(t * 91.7) * 0.5) * forceAccuracy * 0.08;
  return { force: force + noise, note };
}
