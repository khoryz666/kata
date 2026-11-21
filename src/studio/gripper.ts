import type { ArmSpec } from "./arms.ts";
import type { Aabb } from "./cell.ts";
import { ARM, axesOf, cross3, type Obb, type Pose } from "./kinematics.ts";

// The grippers, one set of numbers for both the 3D model (robot.ts) and the
// collision check (motion.ts): a parallel two-finger gripper, and a vacuum plate
// for boxes. Heights run along the tool from the flange; the fingertips or the
// cups' faces are ARM.tool below it. Fingers open along the tool's x axis, which
// the pose's yaw turns about +y; a vacuum plate's `plate[0]` runs along it too.

/** Finger half-thickness, and pad face to finger centre, metres. */
export const FINGER_T = 0.009;
export const FINGER_GAP = 0.015;
/** Finger and body extents along the tool, from the flange, metres. */
export const FINGER_Z: [number, number] = [ARM.tool - 0.075, ARM.tool];
export const BODY_Z: [number, number] = [0.041, 0.091];
/** Vacuum: the generator block down to the plate, the plate, and the cups below it. */
export const VACUUM_BODY: [number, number] = [0.09, 0.07];
export const PLATE_Z: [number, number] = [0.12, 0.135];
export const CUP_Z: [number, number] = [PLATE_Z[1], ARM.tool];
export const CUP_R = 0.022;

export interface GripperSize {
  /** Body width along the finger axis: the full stroke plus both fingers. */
  width: number;
  /** Body depth across the finger axis; the fingers are a little narrower. */
  depth: number;
  fingerDepth: number;
}

export function gripperSize(arm: ArmSpec): GripperSize {
  const { open, flangeRadius } = arm.gripper;
  const depth = Math.min(0.06, 2 * flangeRadius);
  return { width: open + 2 * (FINGER_GAP + FINGER_T) + 0.01, depth, fingerDepth: depth * 0.85 };
}

/** Finger centre from the tool axis for a pad-to-pad opening (clamped to the stroke). */
export function fingerOffset(arm: ArmSpec, opening: number): number {
  return Math.min(Math.max(opening, 0), arm.gripper.open) / 2 + FINGER_GAP;
}

/**
 * World boxes around the gripper at a tool-down fingertip pose: both fingers
 * at this opening, the body, and the coupling up to the flange. Each is the
 * axis-aligned box around the yawed part, so at odd yaws it errs on the safe side.
 */
export function gripperBoxes(arm: ArmSpec, tip: Pose, opening: number): Aabb[] {
  const { width, depth, fingerDepth } = gripperSize(arm);
  const r = arm.gripper.flangeRadius;
  const s = Math.sin(tip.yaw);
  const c = Math.cos(tip.yaw);
  // A part centred `along` the finger axis, with half sizes along it and across it.
  const box = (along: number, halfAlong: number, halfAcross: number, z: [number, number]): Aabb => {
    const cx = tip.x + s * along;
    const cz = tip.z + c * along;
    const hx = Math.abs(s) * halfAlong + Math.abs(c) * halfAcross;
    const hz = Math.abs(c) * halfAlong + Math.abs(s) * halfAcross;
    // Up from the fingertip: a part at z from the flange sits ARM.tool - z above it.
    return { min: [cx - hx, tip.y + ARM.tool - z[1], cz - hz], max: [cx + hx, tip.y + ARM.tool - z[0], cz + hz] };
  };
  if (arm.gripper.kind === "vacuum") {
    const [along, across] = arm.gripper.plate!;
    return [
      box(0, along / 2, across / 2, [PLATE_Z[0], CUP_Z[1]]),
      box(0, VACUUM_BODY[0] / 2, VACUUM_BODY[1] / 2, [BODY_Z[0], PLATE_Z[0]]),
      box(0, r, r, [0, BODY_Z[0]]),
    ];
  }
  const f = fingerOffset(arm, opening);
  return [
    box(-f, FINGER_T, fingerDepth / 2, FINGER_Z),
    box(f, FINGER_T, fingerDepth / 2, FINGER_Z),
    box(0, width / 2, depth / 2, BODY_Z),
    box(0, r, r, [0, BODY_Z[0]]),
  ];
}

/**
 * The same parts as gripperBoxes, as boxes turned with the tool: for a tool that isn't
 * pointing down, where boxes around boxes would be far too big.
 */
export function gripperObbs(arm: ArmSpec, tip: Pose, opening: number): Obb[] {
  const { width, depth, fingerDepth } = gripperSize(arm);
  const r = arm.gripper.flangeRadius;
  const { a, f: fx } = axesOf(tip);
  const sy = cross3(a, fx);
  // A part centred `along` the finger axis, z from the flange along the tool.
  const box = (along: number, halfAlong: number, halfAcross: number, z: [number, number]): Obb => {
    const back = ARM.tool - (z[0] + z[1]) / 2;
    return {
      c: [tip.x + fx[0] * along - a[0] * back, tip.y + fx[1] * along - a[1] * back, tip.z + fx[2] * along - a[2] * back],
      axes: [fx, sy, a],
      half: [halfAlong, halfAcross, (z[1] - z[0]) / 2],
    };
  };
  if (arm.gripper.kind === "vacuum") {
    const [along, across] = arm.gripper.plate!;
    return [box(0, along / 2, across / 2, [PLATE_Z[0], CUP_Z[1]]), box(0, VACUUM_BODY[0] / 2, VACUUM_BODY[1] / 2, [BODY_Z[0], PLATE_Z[0]]), box(0, r, r, [0, BODY_Z[0]])];
  }
  const f = fingerOffset(arm, opening);
  return [box(-f, FINGER_T, fingerDepth / 2, FINGER_Z), box(f, FINGER_T, fingerDepth / 2, FINGER_Z), box(0, width / 2, depth / 2, BODY_Z), box(0, r, r, [0, BODY_Z[0]])];
}
