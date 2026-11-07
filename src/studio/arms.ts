// The arms Kata can program. Joint origins and mesh offsets are from Universal
// Robots' own description files (Universal_Robots_ROS2_Description, config/<model>/
// default_kinematics.yaml and visual_parameters.yaml); reach, payload and the
// force/torque sensor figures are from UR's e-Series spec sheets.

export type ArmModel = "UR3e" | "UR10e";

type Xyz = [number, number, number];

export interface ArmSpec {
  model: ArmModel;
  /** Rated reach from the base axis to the flange, metres. */
  reach: number;
  /** Rated payload, kg. */
  ratedPayload: number;
  /** What it may carry with Kata's gripper on, kg: the rated payload less a margin for the tool. */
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
  /** The parallel gripper Kata fits: widest finger opening (it must clear the widest part this arm
   *  handles), and the radius of the arm's tool flange, which the gripper's coupling plate matches. */
  gripper: { open: number; flangeRadius: number };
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
    payload: 10,
    minRadius: 0.25,
    pedestal: 0.36,
    home: [0.45, 0.45],
    joints: chain(0.1807, 0.6127, 0.57155, 0.17415, 0.11985, 0.11655),
    visual: visual(0.1762, 0.0393, -0.135, -0.12, [0, -0.0005, -0.1168]),
    mesh: "/models/ur10e.glb",
    // Jaws set to open 230 mm: the 200 mm boxes and crate plus 15 mm a side.
    gripper: { open: 0.23, flangeRadius: 0.0448 },
    ft: { forceRange: 100, forceAccuracy: 5.5, torqueRange: 10, torqueAccuracy: 0.5 },
  },
  UR3e: {
    model: "UR3e",
    reach: 0.5,
    ratedPayload: 3,
    payload: 2.5,
    minRadius: 0.15,
    pedestal: 0.2,
    home: [0.25, 0.2],
    joints: chain(0.15185, 0.24355, 0.2132, 0.13105, 0.08535, 0.0921),
    visual: visual(0.12, 0.027, -0.104, -0.08535, [0, 0, -0.0921]),
    mesh: "/models/ur3e.glb",
    // Jaws set to open 120 mm: the 90 mm billets plus 15 mm a side.
    gripper: { open: 0.12, flangeRadius: 0.0313 },
    ft: { forceRange: 30, forceAccuracy: 3.5, torqueRange: 10, torqueAccuracy: 0.1 },
  },
};

export const ARM_MODELS = Object.keys(ARMS) as ArmModel[];

export function isArmModel(v: unknown): v is ArmModel {
  return typeof v === "string" && v in ARMS;
}
