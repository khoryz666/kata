// Kinematics for the Studio's arm, a Universal Robots e-Series (UR3e or UR10e,
// see arms.ts), built from the joint origins in UR's own calibration files, plus
// a 160 mm two-finger gripper. loadArm() switches arm; the bindings below always
// describe the arm in use.
//
// The Studio is y-up with the robot base at the origin. URDF is z-up, so a
// URDF point (x, y, z) sits at (x, z, -y) here. For pick and place the tool
// always points straight down; a pose is the fingertip position plus the
// gripper's yaw about +y.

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

export interface Pose {
  x: number;
  y: number;
  z: number;
  yaw: number;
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

type V3 = [number, number, number];

/** A box turned to some orientation: centre, three unit axes, and half sizes along them (Studio frame). */
export interface OrientedBox {
  link: ArmLink;
  c: V3;
  axes: [V3, V3, V3];
  half: V3;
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
export function orientedOverlaps(o: OrientedBox, min: V3, max: V3, eps = 0): boolean {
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
  const { p, f } = frame(q);
  return { x: p[0], y: p[1], z: p[2], yaw: Math.atan2(f[0], f[2]) };
}

// Inverse kinematics --------------------------------------------------------

const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function residual(q: Joints, target: Pose): number[] {
  const { p, a, f } = frame(q);
  const aT = [0, -1, 0];
  const fT = [Math.sin(target.yaw), 0, Math.cos(target.yaw)];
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
  HOME = { x: spec.home[0], y: spec.home[1], z: 0, yaw: 0 };
  HOME_JOINTS = solveIK(HOME)!;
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

export function solveIK(p: Pose): Joints | null {
  const r = Math.hypot(p.x, p.z);
  if (r < spec.minRadius) return null; // too close to the base axis to reach cleanly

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

/** Joint-space interpolation that takes the short way round on each axis. */
export function lerpJoints(a: Joints, b: Joints, t: number): Joints {
  return a.map((v, i) => v + wrap(b[i] - v) * t) as Joints;
}

export function jointDistance(a: Joints, b: Joints): number {
  return Math.max(...a.map((v, i) => Math.abs(wrap(b[i] - v))));
}
