import type { ArmSpec } from "./arms.ts";
import type { Aabb } from "./cell.ts";
import { ARM, type Pose } from "./kinematics.ts";

// The parallel two-finger gripper, one set of numbers for both the 3D model
// (robot.ts) and the collision check (motion.ts). Heights run along the tool
// from the flange; the fingertip is ARM.tool below it. Fingers open along the
// tool's x axis, which the pose's yaw turns about +y.

/** Finger half-thickness, and pad face to finger centre, metres. */
export const FINGER_T = 0.009;
export const FINGER_GAP = 0.015;
/** Finger and body extents along the tool, from the flange, metres. */
export const FINGER_Z: [number, number] = [ARM.tool - 0.075, ARM.tool];
export const BODY_Z: [number, number] = [0.041, 0.091];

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
  const f = fingerOffset(arm, opening);
  return [
    box(-f, FINGER_T, fingerDepth / 2, FINGER_Z),
    box(f, FINGER_T, fingerDepth / 2, FINGER_Z),
    box(0, width / 2, depth / 2, BODY_Z),
    box(0, r, r, [0, BODY_Z[0]]),
  ];
}
