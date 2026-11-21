// Kinematics for the Studio's arm, a Universal Robots e-Series (UR3e or UR10e,
// see arms.ts), built from the joint origins in UR's own calibration files, plus
// a 160 mm two-finger gripper. loadArm() switches arm; the bindings below always
// describe the arm in use.
//
// The Studio is y-up with the robot base at the origin. URDF is z-up, so a
// URDF point (x, y, z) sits at (x, z, -y) here. A pose is the fingertip position
// plus the gripper's yaw about +y with the tool pointing straight down, or, when
// `axes` is given, any orientation at all (see Pose).

import { ARMS, gripperFor, type ArmLink, type ArmModel, type ArmSpec } from "./arms.ts";

export const ARM = {
  tool: 0.16, // flange (tool0) to fingertip (or the vacuum cups' face), the TCP
  /** How far the arm in use's gripper reaches down over the top of a part: 40 mm for fingers, 0 for vacuum. */
  get grip(): number {
    return spec.gripper.grip;
  },
};

/** Centre height of a held object of height h: the fingers wrap its top ARM.grip. */
export const heldCentreY = (tipY: number, h: number): number => tipY + ARM.grip - h / 2;

let spec: ArmSpec = ARMS.UR10e;

/** Rated reach of the arm in use, from the base axis to the flange. */
export let REACH = spec.reach;
/** What the arm in use may carry with the gripper on, kg. */
export let PAYLOAD_KG = spec.payload;

/** Home pose and joints of the arm in use. */
export let HOME: Pose = { x: 0, y: 0, z: 0, yaw: 0 };
export let HOME_JOINTS: Joints = [0, 0, 0, 0, 0, 0];

export function currentArm(): ArmSpec {
  return spec;
}

export type Joints = [number, number, number, number, number, number];

export type V3 = [number, number, number];

/**
 * Where the fingertip (TCP) is and which way the tool faces. Without `axes` the tool points
 * straight down and `yaw` turns the fingers about the vertical, which is how pick and place
 * always work. With `axes` the tool may face any way: `a` is the approach (tool z, out of the
 * fingertips) and `f` the axis the fingers open along (tool x), both unit vectors in the Studio
 * frame; `yaw` is then just the heading of `f`. A pose whose tool points down never carries
 * `axes` (see poseWith), so there is exactly one way to write it.
 */
export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  axes?: { a: V3; f: V3 };
}

/** base_link to base_link_inertia: UR's internal frames face backwards. */
export const BASE_YAW = Math.PI;
/** wrist_3 to tool0 (via the flange frame). */
export const TOOL0_RPY: [number, number, number][] = [
  [0, -Math.PI / 2, -Math.PI / 2],
  [Math.PI / 2, 0, Math.PI / 2],
];

const LIMIT = 2 * Math.PI;
const ELBOW_LIMIT = Math.PI;

// 4x4 row-major matrices as flat arrays -------------------------------------

type M = number[];

function mul(a: M, b: M): M {
  const o = new Array(16).fill(0);
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[r * 4 + k] * b[k * 4 + c];
      o[r * 4 + c] = s;
    }
  return o;
}

/** URDF origin: translation, then R = Rz(yaw) Ry(pitch) Rx(roll). */
export function originMatrix([x, y, z]: [number, number, number], [roll, pitch, yaw]: [number, number, number]): M {
  const [cr, sr, cp, sp, cy, sy] = [Math.cos(roll), Math.sin(roll), Math.cos(pitch), Math.sin(pitch), Math.cos(yaw), Math.sin(yaw)];
  return [
    cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr, x,
    sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr, y,
    -sp, cp * sr, cp * cr, z,
    0, 0, 0, 1,
  ];
}

function rotZ(q: number): M {
  const c = Math.cos(q);
  const s = Math.sin(q);
  return [c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

let JOINT_ORIGINS = spec.joints.map((j) => originMatrix(j.xyz, j.rpy));
const BASE = originMatrix([0, 0, 0], [0, 0, BASE_YAW]);
const TOOL0 = mul(originMatrix([0, 0, 0], TOOL0_RPY[0]), originMatrix([0, 0, 0], TOOL0_RPY[1]));
const TCP = mul(TOOL0, originMatrix([0, 0, ARM.tool], [0, 0, 0]));

/** Fingertip frame in URDF base_link coordinates. */
function tcpMatrix(q: Joints): M {
  let t = BASE;
  for (let i = 0; i < 6; i++) t = mul(mul(t, JOINT_ORIGINS[i]), rotZ(q[i]));
  return mul(t, TCP);
}

interface Frame {
  p: [number, number, number];
  /** Approach (tool z) and finger axis (tool x), Studio frame. */
  a: [number, number, number];
  f: [number, number, number];
}

const toStudio = (x: number, y: number, z: number): [number, number, number] => [x, z, -y];

function frame(q: Joints): Frame {
  const t = tcpMatrix(q);
  return {
    p: toStudio(t[3], t[7], t[11]),
    a: toStudio(t[2], t[6], t[10]),
    f: toStudio(t[0], t[4], t[8]),
  };
}

export function wrap(angle: number): number {
  return Math.atan2(Math.sin(angle), Math.cos(angle));
}

// Orientation -----------------------------------------------------------------

const DOWN: V3 = [0, -1, 0];
/** A tool this close to straight down (cosine of its tilt) counts as pointing down: about 0.08°. */
const DOWN_COS = 1 - 1e-6;

export const dot3 = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale3 = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const unit3 = (a: V3): V3 => scale3(a, 1 / (Math.hypot(...a) || 1));

/** The tool's approach (tool z) and finger axis (tool x) at a pose, Studio frame. */
export function axesOf(p: Pose): { a: V3; f: V3 } {
  return p.axes ?? { a: DOWN, f: [Math.sin(p.yaw), 0, Math.cos(p.yaw)] };
}

/**
 * A pose from a position and tool axes (f is made square to a). A tool pointing down comes
 * back as a plain yaw, with no `axes`.
 */
export function poseWith(x: number, y: number, z: number, a: V3, f: V3): Pose {
  const an = unit3(a);
  const fn = unit3(add3(f, scale3(an, -dot3(f, an))));
  const yaw = Math.atan2(fn[0], fn[2]);
  if (-an[1] >= DOWN_COS) return { x, y, z, yaw };
  return { x, y, z, yaw, axes: { a: an, f: fn } };
}

/** Rodrigues: v turned by angle about the unit axis k. */
export function rotate3(v: V3, k: V3, angle: number): V3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return add3(add3(scale3(v, c), scale3(cross3(k, v), s)), scale3(k, dot3(k, v) * (1 - c)));
}

/** The same fingertip position with the tool turned by angle about a direction through the fingertip. */
export function turnPose(p: Pose, axis: V3, angle: number): Pose {
  const k = unit3(axis);
  const { a, f } = axesOf(p);
  return poseWith(p.x, p.y, p.z, rotate3(a, k, angle), rotate3(f, k, angle));
}

/** Unit quaternion [x, y, z, w]. */
export type Quat = [number, number, number, number];

/** The rotation whose columns are x, y and z (right-handed, orthonormal). */
export function quatFromAxes(x: V3, y: V3, z: V3): Quat {
  const [m00, m10, m20] = x;
  const [m01, m11, m21] = y;
  const [m02, m12, m22] = z;
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const s = 2 * Math.sqrt(tr + 1);
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, s / 4];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    q = [s / 4, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    q = [(m01 + m10) / s, s / 4, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    q = [(m02 + m20) / s, (m12 + m21) / s, s / 4, (m10 - m01) / s];
  }
  const n = Math.hypot(...q);
  return q.map((v) => v / n) as Quat;
}

/** Columns x, y, z of a quaternion's rotation. */
export function axesFromQuat([x, y, z, w]: Quat): [V3, V3, V3] {
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w)],
    [2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w)],
    [2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y)],
  ];
}

/** a then b: the rotation b applied in a's frame (a · b). */
export function quatMul([ax, ay, az, aw]: Quat, [bx, by, bz, bw]: Quat): Quat {
  return [aw * bx + ax * bw + ay * bz - az * by, aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw, aw * bw - ax * bx - ay * by - az * bz];
}

export const quatInv = ([x, y, z, w]: Quat): Quat => [-x, -y, -z, w];

/** v turned by q. */
export function quatApply(q: Quat, v: V3): V3 {
  const [x, y, z] = axesFromQuat(q);
  return [x[0] * v[0] + y[0] * v[1] + z[0] * v[2], x[1] * v[0] + y[1] * v[1] + z[1] * v[2], x[2] * v[0] + y[2] * v[1] + z[2] * v[2]];
}

export const quatFromYawAngle = (yaw: number): Quat => [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];

/**
 * The resting orientation nearest q: whichever of the part's own axes is nearest vertical is
 * made exactly vertical, and the part keeps its heading. Upright (its own y up) comes back as a
 * plain yaw; any other way up as a turn, a quaternion that includes the heading.
 */
export function snapRest(q: Quat): { yaw: number; turn?: Quat } {
  const ax = axesFromQuat(q);
  const i = [0, 1, 2].reduce((b, k) => (Math.abs(ax[k][1]) > Math.abs(ax[b][1]) ? k : b), 0);
  const s = Math.sign(ax[i][1]) || 1;
  // The other axis that lies flattest keeps its heading, levelled.
  const others = [0, 1, 2].filter((k) => k !== i);
  const j = others.reduce((b, k) => (Math.abs(ax[k][1]) < Math.abs(ax[b][1]) ? k : b));
  const k = 3 - i - j;
  const level = unit3([ax[j][0], 0, ax[j][2]]);
  const out: V3[] = [];
  out[i] = [0, s, 0];
  out[j] = level;
  // Right-handed: x × y = z, y × z = x, z × x = y.
  out[k] = (j - i + 3) % 3 === 1 ? cross3(out[i], out[j]) : cross3(out[j], out[i]);
  if (i === 1 && s > 0) return { yaw: Math.atan2(out[2][0], out[2][2]) };
  return { yaw: 0, turn: quatFromAxes(out[0], out[1], out[2]) };
}

export function slerp(a: Quat, b: Quat, t: number): Quat {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const c = d < 0 ? (b.map((v) => -v) as Quat) : b;
  d = Math.abs(d);
  if (d > 0.9995) {
    const q = a.map((v, i) => v + (c[i] - v) * t);
    const n = Math.hypot(...q);
    return q.map((v) => v / n) as Quat;
  }
  const th = Math.acos(d);
  const s = Math.sin(th);
  const ka = Math.sin((1 - t) * th) / s;
  const kb = Math.sin(t * th) / s;
  return a.map((v, i) => v * ka + c[i] * kb) as Quat;
}

/** The tool frame at a pose as a quaternion: columns finger axis, a × f, approach. */
export function toolQuat(p: Pose): Quat {
  const { a, f } = axesOf(p);
  return quatFromAxes(f, cross3(a, f), a);
}

/** How far the tool turns between two poses, radians. */
export function turnBetween(p: Pose, q: Pose): number {
  if (!p.axes && !q.axes) return Math.abs(wrap(q.yaw - p.yaw));
  const [a, b] = [toolQuat(p), toolQuat(q)];
  const d = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]);
  return 2 * Math.acos(Math.min(1, d));
}

/**
 * A straight-line move's pose at fraction t, as the controller's movel makes it: the position
 * along the line and the tool turned evenly the short way (slerp).
 */
export function lerpPose(a: Pose, b: Pose, t: number): Pose {
  if (t >= 1) return b;
  const x = a.x + (b.x - a.x) * t;
  const y = a.y + (b.y - a.y) * t;
  const z = a.z + (b.z - a.z) * t;
  if (!a.axes && !b.axes) return { x, y, z, yaw: a.yaw + wrap(b.yaw - a.yaw) * t };
  const [fx, , az] = axesFromQuat(slerp(toolQuat(a), toolQuat(b), t));
  return poseWith(x, y, z, az, fx);
}

/**
 * The rotation vector (axis times angle) of the tool at a pose in a frame given by mapping
 * Studio vectors into it: what URScript's p[x, y, z, rx, ry, rz] wants.
 */
export function rotationVector(p: Pose, into: (v: V3) => V3): V3 {
  const { a, f } = axesOf(p);
  const [x, y, z, w] = quatFromAxes(into(f), into(cross3(a, f)), into(a));
  const [qx, qy, qz, qw] = w < 0 ? [-x, -y, -z, -w] : [x, y, z, w];
  const s = Math.hypot(qx, qy, qz);
  if (s < 1e-12) return [0, 0, 0];
  const angle = 2 * Math.atan2(s, qw);
  return [(qx / s) * angle, (qy / s) * angle, (qz / s) * angle];
}

/** The circle through three points, as the controller's movec makes it: start, through via, to end. */
export interface Arc {
  centre: V3;
  radius: number;
  /** Unit vectors in the circle's plane: u towards the start, v a quarter turn on. */
  u: V3;
  v: V3;
  /** Signed angle from start to end, radians, going the way that passes through via. */
  sweep: number;
  length: number;
}

export function arcThrough(a: V3, b: V3, c: V3): Arc | null {
  const ab: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = cross3(ab, ac);
  const nn = dot3(n, n);
  // Three points (nearly) in a line, or two of them the same, make no circle.
  if (nn < 1e-10 || Math.hypot(...ab) < 1e-4 || Math.hypot(...ac) < 1e-4) return null;
  const off = scale3(add3(scale3(cross3(n, ab), dot3(ac, ac)), scale3(cross3(ac, n), dot3(ab, ab))), 1 / (2 * nn));
  const centre = add3(a, off);
  const radius = Math.hypot(...off);
  const u = unit3(scale3(off, -1));
  const v = cross3(unit3(n), u);
  const angle = (p: V3) => {
    const d: V3 = [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]];
    const t = Math.atan2(dot3(d, v), dot3(d, u));
    return t < 0 ? t + 2 * Math.PI : t;
  };
  // With v taken from a × b × c, going the positive way from a reaches b before c.
  const sweep = angle(c);
  return { centre, radius, u, v, sweep, length: radius * Math.abs(sweep) };
}

/** The point at fraction t along an arc. */
export function arcPoint(arc: Arc, t: number): V3 {
  const th = arc.sweep * t;
  return add3(arc.centre, add3(scale3(arc.u, arc.radius * Math.cos(th)), scale3(arc.v, arc.radius * Math.sin(th))));
}

/** Centre of a held part of height h: the gripper takes it by the top, ARM.grip down its sides. */
export function heldCentre(tip: Pose, h: number): V3 {
  const { a } = axesOf(tip);
  return add3([tip.x, tip.y, tip.z], scale3(a, h / 2 - ARM.grip));
}

/** A box turned to some orientation: centre, three unit axes, and half sizes along them (Studio frame). */
export interface Obb {
  c: V3;
  axes: [V3, V3, V3];
  half: V3;
  name?: string;
}

/** One of the arm's own links, as its box. */
export interface OrientedBox extends Obb {
  link: ArmLink;
}

/** Whether two oriented boxes overlap by more than eps (separating axis test, all 15 axes). */
export function obbOverlaps(p: Obb, q: Obb, eps = 0): boolean {
  const d: V3 = [q.c[0] - p.c[0], q.c[1] - p.c[1], q.c[2] - p.c[2]];
  const separates = (axis: V3) => {
    const len = Math.hypot(...axis);
    if (len < 1e-9) return false;
    const n = scale3(axis, 1 / len);
    const r1 = p.half[0] * Math.abs(dot3(p.axes[0], n)) + p.half[1] * Math.abs(dot3(p.axes[1], n)) + p.half[2] * Math.abs(dot3(p.axes[2], n));
    const r2 = q.half[0] * Math.abs(dot3(q.axes[0], n)) + q.half[1] * Math.abs(dot3(q.axes[1], n)) + q.half[2] * Math.abs(dot3(q.axes[2], n));
    return Math.abs(dot3(d, n)) >= r1 + r2 - eps;
  };
  for (const a of [...p.axes, ...q.axes]) if (separates(a)) return false;
  for (const a of p.axes) for (const b of q.axes) if (separates(cross3(a, b))) return false;
  return true;
}

/** The box around an oriented box, axis-aligned. */
export function obbBounds(o: Obb): { min: V3; max: V3 } {
  const ext = [0, 1, 2].map((k) => o.half[0] * Math.abs(o.axes[0][k]) + o.half[1] * Math.abs(o.axes[1][k]) + o.half[2] * Math.abs(o.axes[2][k]));
  return { min: [o.c[0] - ext[0], o.c[1] - ext[1], o.c[2] - ext[2]], max: [o.c[0] + ext[0], o.c[1] + ext[1], o.c[2] + ext[2]] };
}

/** Each moving link of the arm at joints q, as the box around its mesh (arms.ts `links`). */
export function armBoxes(q: Joints): OrientedBox[] {
  const out: OrientedBox[] = [];
  let t = BASE;
  for (let i = 0; i < 6; i++) {
    t = mul(mul(t, JOINT_ORIGINS[i]), rotZ(q[i]));
    const link = LINK_ORDER[i];
    if (!link) continue;
    const [lo, hi] = spec.links[link];
    const mid = [0, 1, 2].map((k) => (lo[k] + hi[k]) / 2);
    const p = [0, 1, 2].map((r) => t[r * 4] * mid[0] + t[r * 4 + 1] * mid[1] + t[r * 4 + 2] * mid[2] + t[r * 4 + 3]);
    const axis = (k: number) => toStudio(t[k], t[4 + k], t[8 + k]);
    out.push({ link, c: toStudio(p[0], p[1], p[2]), axes: [axis(0), axis(1), axis(2)], half: [0, 1, 2].map((k) => (hi[k] - lo[k]) / 2) as V3 });
  }
  return out;
}

/** Joint i turns this link (the shoulder, joint 0's, is left out: it sits on the pedestal). */
const LINK_ORDER: (ArmLink | null)[] = [null, "upperarm", "forearm", "wrist1", "wrist2", "wrist3"];

/** Whether an oriented box and an axis-aligned box overlap by more than eps (separating axis test). */
export function orientedOverlaps(o: Obb, min: V3, max: V3, eps = 0): boolean {
  const c2: V3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const h2: V3 = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2];
  const world: [V3, V3, V3] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const d: V3 = [c2[0] - o.c[0], c2[1] - o.c[1], c2[2] - o.c[2]];
  const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const separates = (axis: V3) => {
    const len = Math.hypot(...axis);
    if (len < 1e-9) return false;
    const n: V3 = [axis[0] / len, axis[1] / len, axis[2] / len];
    const r1 = o.half[0] * Math.abs(dot(o.axes[0], n)) + o.half[1] * Math.abs(dot(o.axes[1], n)) + o.half[2] * Math.abs(dot(o.axes[2], n));
    const r2 = h2[0] * Math.abs(n[0]) + h2[1] * Math.abs(n[1]) + h2[2] * Math.abs(n[2]);
    return Math.abs(dot(d, n)) >= r1 + r2 - eps;
  };
  for (const a of [...o.axes, ...world]) if (separates(a)) return false;
  for (const a of o.axes) for (const b of world) if (separates(cross(a, b))) return false;
  return true;
}

export function forward(q: Joints): Pose {
  const { p, a, f } = frame(q);
  // Pointing down: the plain yaw, read straight off the finger axis.
  if (-a[1] >= DOWN_COS) return { x: p[0], y: p[1], z: p[2], yaw: Math.atan2(f[0], f[2]) };
  return poseWith(p[0], p[1], p[2], a, f);
}

// Inverse kinematics --------------------------------------------------------

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function residual(q: Joints, target: Pose): number[] {
  const { p, a, f } = frame(q);
  const { a: aT, f: fT } = axesOf(target);
  const ca = cross(a, aT);
  const cf = cross(f, fT);
  return [target.x - p[0], target.y - p[1], target.z - p[2], 0.5 * (ca[0] + cf[0]), 0.5 * (ca[1] + cf[1]), 0.5 * (ca[2] + cf[2])];
}

/** Solve A x = b for a 6x6 system by Gaussian elimination. */
function solve6(A: number[][], b: number[]): number[] | null {
  const n = 6;
  const m = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[pivot][c])) pivot = r;
    if (Math.abs(m[pivot][c]) < 1e-12) return null;
    [m[c], m[pivot]] = [m[pivot], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = m[r][c] / m[c][c];
      for (let j = c; j <= n; j++) m[r][j] -= k * m[c][j];
    }
  }
  return m.map((row, i) => row[n] / row[i]);
}

/** Damped least-squares refinement from a seed. */
function refine(seed: Joints, target: Pose): { q: Joints; err: number } {
  const q = [...seed] as Joints;
  const h = 1e-6;
  let r = residual(q, target);
  for (let iter = 0; iter < 60; iter++) {
    const err = Math.hypot(...r);
    if (err < 1e-9) break;
    const J: number[][] = Array.from({ length: 6 }, () => new Array(6).fill(0));
    for (let j = 0; j < 6; j++) {
      const dq = [...q] as Joints;
      dq[j] += h;
      const rj = residual(dq, target);
      for (let i = 0; i < 6; i++) J[i][j] = -(rj[i] - r[i]) / h;
    }
    // (J Jt + λ² I) y = r, dq = Jt y
    const lambda = err > 0.05 ? 0.05 : 0.001;
    const JJt = J.map((ri, i) => J.map((rk, k) => ri.reduce((s, v, j) => s + v * rk[j], 0) + (i === k ? lambda * lambda : 0)));
    const y = solve6(JJt, r);
    if (!y) break;
    for (let j = 0; j < 6; j++) q[j] += J.reduce((s, row, i) => s + row[j] * y[i], 0);
    r = residual(q, target);
  }
  return { q, err: Math.hypot(...r) };
}

/**
 * The seed picks the branch: shoulder facing the target, elbow up, wrist
 * over the flange. It depends only on the target, so the same pose always
 * gives the same joints and paths stay on one branch.
 */
// Link lengths of the arm in use, read back from its joint origins.
let D1 = 0;
let A2 = 0;
let A3 = 0;
let D4 = 0;
let D5 = 0;
let D6 = 0;

/** Makes this arm the one every kinematic, planning and payload check uses. */
export function loadArm(model: ArmModel, gripper?: "vacuum" | "fingers"): void {
  spec = gripper && gripper !== ARMS[model].gripper.kind ? { ...ARMS[model], gripper: gripperFor(ARMS[model], gripper) } : ARMS[model];
  REACH = spec.reach;
  PAYLOAD_KG = spec.payload;
  JOINT_ORIGINS = spec.joints.map((j) => originMatrix(j.xyz, j.rpy));
  const [pan, , elbow, wrist1, wrist2, wrist3] = spec.joints;
  D1 = pan.xyz[2];
  A2 = -elbow.xyz[0];
  A3 = -wrist1.xyz[0];
  D4 = wrist1.xyz[2];
  D5 = -wrist2.xyz[1];
  D6 = wrist3.xyz[1];
  // For the closed-form solver: the shoulder-lift axis at pan 0, and how far the wrist sits off the arm's plane.
  const lift0 = mul(mul(BASE, JOINT_ORIGINS[0]), JOINT_ORIGINS[1]);
  ALPHA0 = Math.atan2(lift0[6], lift0[2]);
  let w2 = lift0;
  for (const i of [2, 3, 4]) w2 = mul(w2, JOINT_ORIGINS[i]);
  OFF = w2[3] * lift0[2] + w2[7] * lift0[6];
  // dot(approach, lift axis) as a function of wrist 2: A cos q5 + B sin q5 + C.
  const k = (q5: number) => mul(mul(rotOnly(JOINT_ORIGINS[4]), rotZ(q5)), rotOnly(JOINT_ORIGINS[5]))[10];
  const [k0, kh, kp] = [k(0), k(Math.PI / 2), k(Math.PI)];
  WRIST_C = (k0 + kp) / 2;
  WRIST_A = (k0 - kp) / 2;
  WRIST_B = kh - WRIST_C;
  HOME = { x: spec.home[0], y: spec.home[1], z: 0, yaw: 0 };
  HOME_JOINTS = solveIK(HOME)!;
}

// Closed-form solver constants for the arm in use (set by loadArm).
let ALPHA0 = 0;
let OFF = 0;
let WRIST_A = 0;
let WRIST_B = 0;
let WRIST_C = 0;

function rotOnly(m: M): M {
  return [m[0], m[1], m[2], 0, m[4], m[5], m[6], 0, m[8], m[9], m[10], 0, 0, 0, 0, 1];
}

function transpose(m: M): M {
  return [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
}

/** Inverse of a rigid transform. */
function rigidInverse(m: M): M {
  const r = transpose(m);
  const [x, y, z] = [m[3], m[7], m[11]];
  r[3] = -(r[0] * x + r[1] * y + r[2] * z);
  r[7] = -(r[4] * x + r[5] * y + r[6] * z);
  r[11] = -(r[8] * x + r[9] * y + r[10] * z);
  return r;
}

const apply = (m: M, v: number[]): V3 => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2] + m[3], m[4] * v[0] + m[5] * v[1] + m[6] * v[2] + m[7], m[8] * v[0] + m[9] * v[1] + m[10] * v[2] + m[11]];
const fromStudio = (v: V3): V3 => [v[0], -v[2], v[1]];

/**
 * Every arm configuration (up to eight) that puts the tool at this pose, worked out in the
 * arm's own frames: the wrist-2 centre sits D6 back along the approach, which fixes the base
 * (two ways); the approach against the shoulder axis fixes wrist 2 (two ways) and then wrist 3;
 * what is left is a planar two-link problem for the shoulder and elbow (two ways) and wrist 1.
 */
function analytic(p: Pose): Joints[] {
  const { a, f } = axesOf(p);
  const [fa, sa, aa, pa] = [fromStudio(f), fromStudio(cross3(a, f)), fromStudio(a), fromStudio([p.x, p.y, p.z])];
  const target: M = [fa[0], sa[0], aa[0], pa[0], fa[1], sa[1], aa[1], pa[1], fa[2], sa[2], aa[2], pa[2], 0, 0, 0, 1];
  const w3 = mul(target, rigidInverse(TCP));
  const z3: V3 = [w3[2], w3[6], w3[10]];
  const p5: V3 = [w3[3] - D6 * z3[0], w3[7] - D6 * z3[1], w3[11] - D6 * z3[2]];
  const r = Math.hypot(p5[0], p5[1]);
  if (r <= Math.abs(OFF) + 1e-9) return [];
  const beta = Math.atan2(p5[1], p5[0]);
  const lift0 = mul(mul(BASE, JOINT_ORIGINS[0]), JOINT_ORIGINS[1]);
  const t5 = [JOINT_ORIGINS[4][3], JOINT_ORIGINS[4][7], JOINT_ORIGINS[4][11]];
  const out: Joints[] = [];
  for (const s1 of [1, -1]) {
    const q1 = wrap(beta - ALPHA0 + s1 * Math.acos(OFF / r));
    const lift = mul(rotZ(q1), lift0);
    const z2: V3 = [lift[2], lift[6], lift[10]];
    // A cos q5 + B sin q5 = dot(wrist 3 axis, z2) - C.
    const R = Math.hypot(WRIST_A, WRIST_B);
    const c5 = (dot3(z3, z2) - WRIST_C) / R;
    if (Math.abs(c5) > 1 + 1e-9) continue;
    const phi = Math.atan2(WRIST_B, WRIST_A);
    const t = apply(transpose(rotOnly(w3)), z2);
    for (const s5 of [1, -1]) {
      const q5 = wrap(phi + s5 * Math.acos(Math.max(-1, Math.min(1, c5))));
      // The shoulder axis seen from wrist 3 fixes wrist 3's turn (free at a wrist singularity).
      const g = apply(transpose(mul(mul(rotOnly(JOINT_ORIGINS[4]), rotZ(q5)), rotOnly(JOINT_ORIGINS[5]))), [0, 0, 1]);
      const q6 = Math.hypot(g[0], g[1]) < 1e-7 ? 0 : wrap(Math.atan2(g[1], g[0]) - Math.atan2(t[1], t[0]));
      const rel = mul(mul(mul(rotOnly(JOINT_ORIGINS[4]), rotZ(q5)), rotOnly(JOINT_ORIGINS[5])), rotZ(q6));
      const w1 = mul(rotOnly(w3), transpose(rel));
      const off = apply(w1, t5);
      const p4: V3 = [p5[0] - off[0], p5[1] - off[1], p5[2] - off[2]];
      const v = apply(rigidInverse(lift), p4);
      const c3 = (v[0] * v[0] + v[1] * v[1] - A2 * A2 - A3 * A3) / (2 * A2 * A3);
      if (Math.abs(c3) > 1 + 1e-9) continue;
      const m = mul(transpose(rotOnly(lift)), w1);
      for (const s3 of [1, -1]) {
        const q3 = s3 * Math.acos(Math.max(-1, Math.min(1, c3)));
        const q2 = wrap(Math.atan2(v[1], v[0]) - Math.atan2(-A3 * Math.sin(q3), -A2 - A3 * Math.cos(q3)));
        const q4 = wrap(Math.atan2(m[4], m[0]) - q2 - q3);
        out.push([q1, q2, q3, q4, q5, q6]);
      }
    }
  }
  return out;
}
loadArm("UR10e");

/**
 * Exact seed for a tool-down pose: the wrist sits D4 to the side of the arm
 * plane, D5 further out and D6 + tool above the fingertip, which leaves a
 * planar two-link problem for the shoulder and elbow (elbow up). The damped
 * solver then only has to tidy up the last micrometres and the gripper yaw.
 */
function seedsFor(p: Pose): Joints[] {
  const ux = p.x;
  const uy = -p.z;
  const r = Math.hypot(ux, uy);
  if (r <= D4) return [];
  const pan = wrap(Math.atan2(uy, ux) - Math.asin(D4 / r));
  const reach = Math.sqrt(r * r - D4 * D4) - D5;
  const height = p.y + D6 + ARM.tool - D1;
  const cos = (reach * reach + height * height - A2 * A2 - A3 * A3) / (2 * A2 * A3);
  if (cos < -1 || cos > 1) return [];
  const bend = Math.acos(cos);
  const theta = Math.atan2(height, reach) + Math.atan2(A3 * Math.sin(bend), A2 + A3 * Math.cos(bend));
  const lift = -theta;
  const elbow = bend;
  const wrist1 = -Math.PI / 2 - lift - elbow;
  return [wrap(pan - p.yaw), wrap(pan + p.yaw), wrap(pan - p.yaw + Math.PI)].map((w6) => [pan, lift, elbow, wrist1, -Math.PI / 2, w6] as Joints);
}

/**
 * Joints that put the tool at p, or null if the arm can't. A tool-down pose always gets the
 * same answer (shoulder facing it, elbow up, wrist over the flange), so paths stay on one
 * branch. Any other orientation takes the configuration nearest `near` (the joints the arm
 * is coming from) among those with the elbow up, or nearest the tool-down answer at that point.
 */
export function solveIK(p: Pose, near?: Joints): Joints | null {
  const r = Math.hypot(p.x, p.z);
  if (r < spec.minRadius) return null; // too close to the base axis to reach cleanly
  return p.axes ? solveAny(p, near) : solveDown(p);
}

/**
 * The configuration nearest `near` that puts the tool at p, on any branch (elbow up or down):
 * how a straight move carries on from wherever a joint move has left the arm.
 */
export function solveNear(p: Pose, near: Joints): Joints | null {
  if (Math.hypot(p.x, p.z) < spec.minRadius) return null;
  return solveAny({ ...p, axes: axesOf(p) }, near, true);
}

function solveAny(p: Pose, near?: Joints, anyElbow = false): Joints | null {
  const ref = near ?? solveDown({ x: p.x, y: p.y, z: p.z, yaw: p.yaw }) ?? HOME_JOINTS;
  let best: Joints | null = null;
  let bestD = Infinity;
  for (const seed of analytic(p)) {
    let q = seed;
    if (Math.hypot(...residual(q, p)) > 1e-9) {
      const s = refine(seed, p);
      if (s.err > 1e-6) continue;
      q = s.q;
    }
    q = q.map(wrap) as Joints;
    if (!anyElbow && (q[2] <= 0 || Math.abs(q[2]) > ELBOW_LIMIT)) continue;
    // The way a person would set the arm: shoulder lifted (upper arm above the shoulder, not
    // folded down past the pedestal), unless only the arm's own configuration is wanted.
    const awkward = !anyElbow && (q[1] > 0 || q[1] < -Math.PI) ? 100 : 0;
    const d = awkward + q.reduce((sum, v, i) => sum + wrap(v - ref[i]) ** 2, 0);
    if (d < bestD) {
      best = q;
      bestD = d;
    }
  }
  return best;
}

function solveDown(p: Pose): Joints | null {
  const fT = [Math.sin(p.yaw), 0, Math.cos(p.yaw)];
  for (const seed of seedsFor(p)) {
    const s = refine(seed, p);
    if (s.err > 1e-6) continue;
    const q = s.q.map(wrap) as Joints;
    const { a, f } = frame(q);
    // Right way up, fingers the right way round, elbow up.
    if (a[1] > -0.999 || f[0] * fT[0] + f[2] * fT[2] < 0.999) continue;
    if (q[2] <= 0 || Math.abs(q[2]) > ELBOW_LIMIT || q.some((v) => Math.abs(v) > LIMIT)) continue;
    return q;
  }
  return null;
}

/**
 * The same arm configuration as q written as the angles nearest ref: each joint the short way
 * round from where it is, unless that would take it past its limit (±2π), when it goes the
 * other way. Null if neither way stays within the limits. A controller's movej goes to the
 * exact joint values it is given, so every joint target is written this way: the arm then
 * turns exactly as the Studio checked, never the long way round.
 */
export function nearestTurn(q: Joints, ref: Joints): Joints | null {
  const out = q.map((v, i) => {
    if (Math.abs(v - ref[i]) <= Math.PI) return v;
    let x = ref[i] + wrap(v - ref[i]);
    if (x > LIMIT) x -= 2 * Math.PI;
    else if (x < -LIMIT) x += 2 * Math.PI;
    return x;
  }) as Joints;
  return out.some((v) => Math.abs(v) > LIMIT + 1e-9) ? null : out;
}

/** Joint-space interpolation, as the controller's movej makes it: straight from one set of angles to the other. */
export function lerpJoints(a: Joints, b: Joints, t: number): Joints {
  return a.map((v, i) => v + (b[i] - v) * t) as Joints;
}

/** How far the slowest joint turns between two sets of angles, rad. */
export function jointDistance(a: Joints, b: Joints): number {
  return Math.max(...a.map((v, i) => Math.abs(b[i] - v)));
}
