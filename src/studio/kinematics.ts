// Kinematics for the Studio's six-axis arm.
//
// Frames follow the scene: y is up, the base sits at the origin. Joint 1 yaws
// about +y, joints 2-4 pitch in the arm plane, and the wrist keeps the tool
// pointing straight down, which is what pick-and-place needs. Joint 5 is held at
// zero and joint 6 sets the gripper yaw.

export const ARM = {
  shoulder: 0.18, // base to shoulder axis
  upper: 0.7, // shoulder to elbow
  fore: 0.62, // elbow to wrist
  wrist: 0.12, // wrist axis to flange
  tool: 0.16, // flange to fingertip (the TCP)
} as const;

export const REACH = ARM.upper + ARM.fore;

export type Joints = [number, number, number, number, number, number];

/** Tool tip position in the base frame, and gripper yaw about +y. */
export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

const LIMITS: [number, number][] = [
  [-2 * Math.PI, 2 * Math.PI],
  [-0.35, Math.PI - 0.2],
  [-2.9, 0],
  [-3.4, 3.4],
  [-Math.PI, Math.PI],
  [-2 * Math.PI, 2 * Math.PI],
];

export function wrap(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

export function solveIK(p: Pose): Joints | null {
  const r = Math.hypot(p.x, p.z);
  if (r < 0.2) return null; // too close to the base axis to reach cleanly

  const q1 = Math.atan2(-p.z, p.x);
  const dx = r;
  const dy = p.y + ARM.wrist + ARM.tool - ARM.shoulder;
  const d = (dx * dx + dy * dy - ARM.upper ** 2 - ARM.fore ** 2) / (2 * ARM.upper * ARM.fore);
  if (d > 1 || d < -1) return null;

  const q3 = -Math.acos(d); // elbow up
  const q2 = Math.atan2(dy, dx) - Math.atan2(ARM.fore * Math.sin(q3), ARM.upper + ARM.fore * Math.cos(q3));
  const q4 = -Math.PI / 2 - (q2 + q3);
  const q6 = wrap(q1 - p.yaw);
  const q: Joints = [q1, q2, q3, q4, 0, q6];

  return q.every((v, i) => v >= LIMITS[i][0] && v <= LIMITS[i][1]) ? q : null;
}

export function forward(q: Joints): Pose {
  const [q1, q2, q3, q4, , q6] = q;
  const a = q2;
  const b = q2 + q3;
  const c = q2 + q3 + q4;
  const r = ARM.upper * Math.cos(a) + ARM.fore * Math.cos(b) + (ARM.wrist + ARM.tool) * Math.cos(c);
  const y = ARM.shoulder + ARM.upper * Math.sin(a) + ARM.fore * Math.sin(b) + (ARM.wrist + ARM.tool) * Math.sin(c);
  return { x: r * Math.cos(q1), y, z: -r * Math.sin(q1), yaw: wrap(q1 - q6) };
}

/** Joint-space interpolation that takes the short way round on each axis. */
export function lerpJoints(a: Joints, b: Joints, t: number): Joints {
  return a.map((v, i) => v + wrap(b[i] - v) * t) as Joints;
}

export function jointDistance(a: Joints, b: Joints): number {
  return Math.max(...a.map((v, i) => Math.abs(wrap(b[i] - v))));
}
