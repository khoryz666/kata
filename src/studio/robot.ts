import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import type { ArmSpec } from "./arms.ts";
import { BODY_Z, CUP_R, CUP_Z, FINGER_T, FINGER_Z, PLATE_Z, VACUUM_BODY, fingerOffset, gripperSize } from "./gripper.ts";
import { ARM, BASE_YAW, TOOL0_RPY, currentArm, type Joints } from "./kinematics.ts";

// A Universal Robots e-Series arm (meshes from UR's ROS 2 description,
// BSD-3-Clause) on the exact joint chain in kinematics.ts, with a two-finger
// gripper. The scene is y-up; the robot's own frames are z-up like its URDF.

const LINKS = ["shoulder", "upperarm", "forearm", "wrist1", "wrist2", "wrist3"];

const GRIPPER = new THREE.MeshStandardMaterial({ color: 0x2a313c, roughness: 0.45, metalness: 0.6 });
const PAD = new THREE.MeshStandardMaterial({ color: 0x0e1116, roughness: 0.9 });
const ACCENT = new THREE.MeshStandardMaterial({ color: 0x3a3f46, roughness: 0.4, metalness: 0.4 });

function place(obj: THREE.Object3D, xyz: [number, number, number], rpy: [number, number, number]): THREE.Object3D {
  obj.position.set(...xyz);
  obj.rotation.set(rpy[0], rpy[1], rpy[2], "ZYX");
  return obj;
}

function part(geo: THREE.BufferGeometry, mat: THREE.Material, [x, y, z]: [number, number, number]): THREE.Mesh {
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

export class RobotModel {
  readonly root = new THREE.Group();
  private readonly rotors: THREE.Group[] = [];
  private readonly mounts = new Map<string, THREE.Group>();
  private readonly fingers: THREE.Object3D[] = [];
  /** Sits at the fingertip centre, for cameras that follow the tool. */
  readonly tip = new THREE.Object3D();
  readonly ready: Promise<void>;

  readonly arm: ArmSpec;

  /** Builds the arm in use (kinematics.ts) unless told otherwise. */
  constructor(arm: ArmSpec = currentArm()) {
    this.arm = arm;
    // URDF z-up into the scene's y-up, then UR's backwards-facing internal base frame.
    const urdf = new THREE.Group();
    urdf.rotation.x = -Math.PI / 2;
    this.root.add(urdf);
    const base = place(new THREE.Group(), [0, 0, 0], [0, 0, BASE_YAW]) as THREE.Group;
    urdf.add(base);
    this.mounts.set("base", base);

    let parent: THREE.Object3D = base;
    arm.joints.forEach((j, i) => {
      const joint = place(new THREE.Group(), j.xyz, j.rpy);
      const rotor = new THREE.Group();
      joint.add(rotor);
      parent.add(joint);
      this.rotors.push(rotor);
      this.mounts.set(LINKS[i], rotor);
      parent = rotor;
    });

    // Flange and tool0, then the gripper along tool0's +z.
    const flange = place(new THREE.Group(), [0, 0, 0], TOOL0_RPY[0]);
    const tool0 = place(new THREE.Group(), [0, 0, 0], TOOL0_RPY[1]);
    parent.add(flange);
    flange.add(tool0);
    this.buildGripper(tool0);
    this.tip.position.z = ARM.tool;
    tool0.add(this.tip);

    this.ready = new GLTFLoader()
      .loadAsync(arm.mesh)
      .then((gltf) => {
        for (const name of Object.keys(arm.visual)) {
          const link = gltf.scene.getObjectByName(name);
          const mount = this.mounts.get(name);
          const offset = arm.visual[name];
          if (!link || !mount) continue;
          place(link, offset[0], offset[1]);
          link.traverse((m) => {
            const mesh = m as THREE.Mesh;
            if (!mesh.isMesh) return;
            mesh.castShadow = true;
            mesh.receiveShadow = true;
            const mat = mesh.material as THREE.MeshStandardMaterial;
            // UR's light grey shell and blue joint caps, with a satin finish.
            mat.roughness = 0.38;
            mat.metalness = 0.15;
          });
          mount.add(link);
        }
      })
      .catch(() => undefined);
  }

  /**
   * The arm's gripper (gripper.ts), on a coupling plate the size of the tool flange
   * and a short adapter. Vacuum: a generator block, a plate and four suction cups.
   * Fingers: a body as wide as the finger stroke so the fingers always ride on it,
   * opening along tool x. Either way the fingertips or cups end ARM.tool past the flange.
   */
  private buildGripper(tool0: THREE.Object3D): void {
    const r = this.arm.gripper.flangeRadius;
    const { width, depth, fingerDepth } = gripperSize(this.arm);
    const mid = (z: [number, number]) => (z[0] + z[1]) / 2;
    tool0.add(part(new THREE.CylinderGeometry(r, r, 0.012, 40).rotateX(Math.PI / 2), ACCENT, [0, 0, 0.006]));
    tool0.add(part(new THREE.CylinderGeometry(r, r * 0.85, BODY_Z[0] - 0.012, 40).rotateX(Math.PI / 2), GRIPPER, [0, 0, (0.012 + BODY_Z[0]) / 2]));
    if (this.arm.gripper.kind === "vacuum") {
      // Vacuum generator block, the plate, and a suction cup near each corner.
      const [along, across] = this.arm.gripper.plate!;
      const body: [number, number] = [BODY_Z[0], PLATE_Z[0]];
      tool0.add(part(new THREE.BoxGeometry(VACUUM_BODY[0], VACUUM_BODY[1], body[1] - body[0]), GRIPPER, [0, 0, mid(body)]));
      tool0.add(part(new THREE.BoxGeometry(along, across, PLATE_Z[1] - PLATE_Z[0]), ACCENT, [0, 0, mid(PLATE_Z)]));
      const cup = new THREE.CylinderGeometry(CUP_R * 0.8, CUP_R, CUP_Z[1] - CUP_Z[0], 24).rotateX(Math.PI / 2);
      for (const sx of [-1, 1])
        for (const sy of [-1, 1]) tool0.add(part(cup, PAD, [sx * (along / 2 - CUP_R - 0.008), sy * (across / 2 - CUP_R - 0.008), mid(CUP_Z)]));
      return;
    }
    tool0.add(part(new THREE.BoxGeometry(width, depth, BODY_Z[1] - BODY_Z[0]), GRIPPER, [0, 0, mid(BODY_Z)]));
    for (const side of [-1, 1]) {
      const finger = new THREE.Group();
      finger.userData.side = side;
      finger.add(part(new THREE.BoxGeometry(2 * FINGER_T, fingerDepth, FINGER_Z[1] - FINGER_Z[0]), GRIPPER, [0, 0, mid(FINGER_Z)]));
      finger.add(part(new THREE.BoxGeometry(0.006, depth * 0.75, 0.05), PAD, [-side * (FINGER_T + 0.003), 0, FINGER_Z[1] - 0.03]));
      this.fingers.push(finger);
      tool0.add(finger);
    }
  }

  setJoints(q: Joints): void {
    this.rotors.forEach((r, i) => (r.rotation.z = q[i]));
  }

  /** Distance between the finger pads, in metres, up to the gripper's stroke. */
  setGripper(opening: number): void {
    const x = fingerOffset(this.arm, opening);
    for (const f of this.fingers) f.position.x = f.userData.side * x;
  }
}
