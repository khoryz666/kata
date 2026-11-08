// The arms Kata can program. Joint origins and mesh offsets are from Universal
// Robots' own description files (Universal_Robots_ROS2_Description, config/<model>/
// default_kinematics.yaml and visual_parameters.yaml); reach, payload and the
// force/torque sensor figures are from UR's e-Series spec sheets.

export type ArmModel = "UR3e" | "UR10e";
/** Links checked for collisions; the shoulder turns on top of the pedestal and is left out. */
export type ArmLink = "upperarm" | "forearm" | "wrist1" | "wrist2" | "wrist3";

type Xyz = [number, number, number];

/**
 * The end effector. Fingers: a parallel gripper whose jaws open 15 mm a side wider than the widest
 * part and close over its top `grip` metres. Vacuum: a plate of suction cups that seals on the top
 * face (grip 0), for boxes. Both end ARM.tool below the flange and signal a part on digital input
 * `partInput` (fingers closed on a part, or vacuum reached).
 */
export interface Gripper {
  kind: "fingers" | "vacuum";
  /** Fingers: widest pad-to-pad opening, m. Vacuum: unused (0). */
  open: number;
  /** Vacuum: the cup plate's footprint, along and across the tool's x axis, m. */
  plate?: [number, number];
  /** How far the gripper reaches down over the top of a part, m. */
  grip: number;
  /** Radius of the arm's tool flange, which the coupling plate matches, m. */
  flangeRadius: number;
  /** Mass, kg, and centre of gravity along the tool from the flange, m (for set_payload). */
  kg: number;
  cogZ: number;
  /** Digital input that reads true with a part held. */
  partInput: number;
}

export interface ArmSpec {
  model: ArmModel;
  /** Rated reach from the base axis to the flange, metres. */
  reach: number;
  /** Rated payload, kg. */
  ratedPayload: number;
  /** What it may carry with Kata's gripper on, kg: the rated payload less the gripper's mass. */
  payload: number;
  /** Closest the fingertip may come to the base axis, metres. */
  minRadius: number;
  /** Width of the square pedestal or bench mount under the base, metres. */
  pedestal: number;
  /** Home: fingertip x out and y up from the base, metres, tool down. */
  home: [number, number];
  /** Joint origins, parent to child, as xyz + roll/pitch/yaw (URDF convention). */
  joints: { xyz: Xyz; rpy: Xyz }[];
  /** Mesh offsets per link: [x, y, z], [roll, pitch, yaw]. */
  visual: Record<string, [Xyz, Xyz]>;
  mesh: string;
  /** Each moving link's mesh bounds in its own joint frame, [min, max] (measured from the GLB with the visual offsets). */
  links: Record<ArmLink, [Xyz, Xyz]>;
  /** The gripper Kata fits to this arm (see Gripper). */
  gripper: Gripper;
  /** Built-in 6-axis sensor at the tool flange (every e-Series arm has one). */
  ft: {
    /** Force range, N, and accuracy, N. */
    forceRange: number;
    forceAccuracy: number;
    /** Torque range, Nm, and accuracy, Nm. */
    torqueRange: number;
    torqueAccuracy: number;
  };
}

const HALF = Math.PI / 2;

/** The wrist chain is the same shape on every e-Series arm; only the lengths change. */
function chain(d1: number, a2: number, a3: number, d4: number, d5: number, d6: number): { xyz: Xyz; rpy: Xyz }[] {
  return [
    { xyz: [0, 0, d1], rpy: [0, 0, 0] }, // shoulder_pan
    { xyz: [0, 0, 0], rpy: [HALF, 0, 0] }, // shoulder_lift
    { xyz: [-a2, 0, 0], rpy: [0, 0, 0] }, // elbow
    { xyz: [-a3, 0, d4], rpy: [0, 0, 0] }, // wrist_1
    { xyz: [0, -d5, 0], rpy: [HALF, 0, 0] }, // wrist_2
    { xyz: [0, d6, 0], rpy: [HALF, Math.PI, Math.PI] }, // wrist_3
  ];
}

function visual(shoulderOffset: number, elbowOffset: number, wrist1: number, wrist2: number, wrist3: Xyz): Record<string, [Xyz, Xyz]> {
  return {
    base: [[0, 0, 0], [0, 0, Math.PI]],
    shoulder: [[0, 0, 0], [0, 0, Math.PI]],
    upperarm: [[0, 0, shoulderOffset], [HALF, 0, -HALF]],
    forearm: [[0, 0, elbowOffset], [HALF, 0, -HALF]],
    wrist1: [[0, 0, wrist1], [HALF, 0, 0]],
    wrist2: [[0, 0, wrist2], [0, 0, 0]],
    wrist3: [wrist3, [HALF, 0, 0]],
  };
}

export const ARMS: Record<ArmModel, ArmSpec> = {
  UR10e: {
    model: "UR10e",
    reach: 1.3,
    ratedPayload: 12.5,
    payload: 12.5 - 1.4,
    minRadius: 0.25,
    pedestal: 0.36,
    home: [0.45, 0.45],
    joints: chain(0.1807, 0.6127, 0.57155, 0.17415, 0.11985, 0.11655),
    visual: visual(0.1762, 0.0393, -0.135, -0.12, [0, -0.0005, -0.1168]),
    mesh: "/models/ur10e.glb",
    links: {
      upperarm: [[-0.672, -0.076, 0.095], [0.077, 0.076, 0.269]],
      forearm: [[-0.618, -0.058, -0.019], [0.059, 0.058, 0.106]],
      wrist1: [[-0.047, -0.067, -0.068], [0.047, 0.057, 0.047]],
      wrist2: [[-0.047, -0.057, -0.053], [0.047, 0.068, 0.046]],
      wrist3: [[-0.045, -0.051, -0.049], [0.045, 0.045, 0]],
    },
    // Palletising: a vacuum plate a little inside the boxes' tops (200 mm along the tool's x at yaw 0, 260 mm across).
    gripper: { kind: "vacuum", open: 0, plate: [0.16, 0.22], grip: 0, flangeRadius: 0.0448, kg: 1.4, cogZ: 0.07, partInput: 0 },
    ft: { forceRange: 100, forceAccuracy: 5.5, torqueRange: 10, torqueAccuracy: 0.5 },
  },
  UR3e: {
    model: "UR3e",
    reach: 0.5,
    ratedPayload: 3,
    payload: 3 - 0.9,
    minRadius: 0.15,
    pedestal: 0.2,
    home: [0.25, 0.2],
    joints: chain(0.15185, 0.24355, 0.2132, 0.13105, 0.08535, 0.0921),
    visual: visual(0.12, 0.027, -0.104, -0.08535, [0, 0, -0.0921]),
    mesh: "/models/ur3e.glb",
    links: {
      upperarm: [[-0.283, -0.047, 0.063], [0.047, 0.047, 0.178]],
      forearm: [[-0.245, -0.037, -0.02], [0.038, 0.038, 0.077]],
      wrist1: [[-0.032, -0.05, -0.054], [0.032, 0.047, 0.032]],
      wrist2: [[-0.032, -0.047, -0.035], [0.032, 0.05, 0.032]],
      wrist3: [[-0.031, -0.037, -0.042], [0.031, 0.031, 0]],
    },
    // Machine tending: parallel fingers whose jaws open 120 mm, the 90 mm billets plus 15 mm a side.
    gripper: { kind: "fingers", open: 0.12, grip: 0.04, flangeRadius: 0.0313, kg: 0.9, cogZ: 0.06, partInput: 0 },
    ft: { forceRange: 30, forceAccuracy: 3.5, torqueRange: 10, torqueAccuracy: 0.1 },
  },
};

export const ARM_MODELS = Object.keys(ARMS) as ArmModel[];

export function isArmModel(v: unknown): v is ArmModel {
  return typeof v === "string" && v in ARMS;
}
