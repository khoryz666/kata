// How long a move really takes. UR's movel and movej speed up at a fixed
// acceleration, cruise, and slow down at the same rate (no blending between
// moves), so a move's time is a trapezoid, not distance ÷ speed. The Studio's
// clock, its animation and the exported URScript all use these numbers.

/** Linear (TCP) acceleration, m/s²: brisk for production, within what every e-Series arm does with its rated payload. */
export const LIN_ACCEL = 1.5;
/** Joint acceleration, rad/s². */
export const JOINT_ACCEL = 2.5;
/** Joint speed for movej, rad/s (the UR10e's base and shoulder top out near 2.1), and while carrying something fragile. */
export const JOINT_SPEED = 2.0;
export const JOINT_SPEED_SLOW = 0.5;
/** TCP speeds, m/s: the last few centimetres of an approach, carrying something fragile, and a force touchdown. */
export const APPROACH_SPEED = 0.25;
export const FRAGILE_SPEED = 0.25;
export const TOUCH_SPEED = 0.03;
/** How fast the tool may turn in a straight move, rad/s (about 45°/s), and how quickly it gets there, rad/s². */
export const ROT_SPEED = 0.8;
export const ROT_ACCEL = 1.6;

/** A move along one axis of travel (metres, or radians for the slowest joint). */
export interface Profile {
  /** Total time, s. */
  duration: number;
  /** Time spent speeding up, and again slowing down, s. */
  ramp: number;
}

/** Trapezoidal move over dist at up to speed v with acceleration a; a triangle when it never reaches v. */
export function trapezoid(dist: number, v: number, a: number): Profile {
  const d = Math.abs(dist);
  if (d <= 0 || v <= 0 || a <= 0) return { duration: 0, ramp: 0 };
  // Distance spent speeding up to v and slowing back down.
  if (d <= (v * v) / a) {
    const ramp = Math.sqrt(d / a);
    return { duration: 2 * ramp, ramp };
  }
  const ramp = v / a;
  return { duration: d / v + ramp, ramp };
}

/** Fraction of the distance covered after t seconds of a move with this profile (0..1). */
/**
 * How far through a segment the clock is, from 0 to 1. A segment that takes no time (a move
 * home from home) is done as soon as it starts, never 0/0.
 */
export function segmentFraction(time: number, start: number, duration: number): number {
  if (duration <= 0) return time >= start ? 1 : 0;
  return Math.min(1, Math.max(0, (time - start) / duration));
}

export function progress(p: Profile, t: number): number {
  const { duration: T, ramp: r } = p;
  if (T <= 0 || t >= T) return 1;
  if (t <= 0) return 0;
  // Peak speed × (T − r) is the whole distance; the area under the speed curve so far, over that.
  const whole = T - r;
  if (t < r) return (t * t) / (2 * r) / whole;
  if (t <= T - r) return (t - r / 2) / whole;
  const left = T - t;
  return 1 - (left * left) / (2 * r) / whole;
}
