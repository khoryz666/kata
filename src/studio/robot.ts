import * as THREE from "three";
import { ARM, type Joints } from "./kinematics.ts";

// A six-axis arm built from primitives. The group hierarchy mirrors the
// kinematic chain in kinematics.ts, so setting joint angles here moves the
// tool tip exactly where the planner expects it.

const SHELL = new THREE.MeshPhysicalMaterial({ color: 0xeceae4, roughness: 0.34, metalness: 0.05, clearcoat: 0.7, clearcoatRoughness: 0.25 });
const JOINT = new THREE.MeshStandardMaterial({ color: 0x1c222b, roughness: 0.55, metalness: 0.35 });
const SIGNAL = new THREE.MeshPhysicalMaterial({ color: 0xff5a1f, roughness: 0.32, metalness: 0.05, clearcoat: 0.8, clearcoatRoughness: 0.2 });
const STEEL = new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.35, metalness: 0.6 });
const FINGER = new THREE.MeshStandardMaterial({ color: 0x9aa3af, roughness: 0.3, metalness: 0.7 });

function cylinder(radius: number, length: number, material: THREE.Material, axis: "x" | "y" | "z"): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 40), material);
  if (axis === "x") mesh.rotation.z = Math.PI / 2;
  if (axis === "z") mesh.rotation.x = Math.PI / 2;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/** A rounded link: a capsule along the given axis. */
function capsule(radius: number, length: number, material: THREE.Material, axis: "x" | "y"): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, Math.max(0.001, length - 2 * radius), 12, 40), material);
  if (axis === "x") mesh.rotation.z = Math.PI / 2;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function box(w: number, h: number, d: number, material: THREE.Material): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  mesh.castShadow = true;
  return mesh;
}

export class RobotModel {
  readonly root = new THREE.Group();
  private readonly j1 = new THREE.Group();
  private readonly j2 = new THREE.Group();
  private readonly j3 = new THREE.Group();
  private readonly j4 = new THREE.Group();
  private readonly j5 = new THREE.Group();
  private readonly j6 = new THREE.Group();
  private readonly fingers: THREE.Mesh[] = [];
  /** Sits at the fingertip centre, for cameras that follow the tool. */
  readonly tip = new THREE.Object3D();

  constructor() {
    const base = cylinder(0.11, 0.07, JOINT, "y");
    base.position.y = 0.035;
    this.root.add(base, this.j1);

    const column = cylinder(0.085, ARM.shoulder, SHELL, "y");
    column.position.y = ARM.shoulder / 2;
    const shoulderCap = cylinder(0.09, 0.22, JOINT, "z");
    shoulderCap.position.y = ARM.shoulder;
    this.j1.add(column, shoulderCap, this.j2);

    this.j2.position.y = ARM.shoulder;
    const upper = capsule(0.062, ARM.upper, SHELL, "x");
    upper.position.x = ARM.upper / 2;
    const elbow = cylinder(0.078, 0.19, SIGNAL, "z");
    elbow.position.x = ARM.upper;
    this.j2.add(upper, elbow, this.j3);

    this.j3.position.x = ARM.upper;
    const fore = capsule(0.052, ARM.fore, SHELL, "x");
    fore.position.x = ARM.fore / 2;
    const wristCap = cylinder(0.058, 0.15, JOINT, "z");
    wristCap.position.x = ARM.fore;
    this.j3.add(fore, wristCap, this.j4);

    this.j4.position.x = ARM.fore;
    const wristLink = cylinder(0.048, ARM.wrist * 0.6, SHELL, "x");
    wristLink.position.x = ARM.wrist * 0.3;
    this.j4.add(wristLink, this.j5);

    this.j5.position.x = ARM.wrist * 0.6;
    const wrist3 = cylinder(0.05, ARM.wrist * 0.4, JOINT, "x");
    wrist3.position.x = ARM.wrist * 0.2;
    this.j5.add(wrist3, this.j6);

    // Tool frame: local +x points along the tool, towards the fingertips.
    this.j6.position.x = ARM.wrist * 0.4;
    const flange = cylinder(0.045, 0.012, STEEL, "x");
    flange.position.x = 0.006;
    const palm = box(0.05, 0.07, 0.28, STEEL);
    palm.position.x = 0.04;
    this.j6.add(flange, palm);
    this.tip.position.x = ARM.tool;
    this.j6.add(this.tip);
    for (const side of [-1, 1]) {
      const finger = box(ARM.tool - 0.065, 0.05, 0.018, FINGER);
      finger.position.set(0.065 + (ARM.tool - 0.065) / 2, 0, side * 0.12);
      finger.userData.side = side;
      this.fingers.push(finger);
      this.j6.add(finger);
    }
  }

  setJoints([q1, q2, q3, q4, q5, q6]: Joints): void {
    this.j1.rotation.y = q1;
    this.j2.rotation.z = q2;
    this.j3.rotation.z = q3;
    this.j4.rotation.z = q4;
    this.j5.rotation.x = q5;
    this.j6.rotation.x = q6;
  }

  /** Distance between the finger pads, in metres. */
  setGripper(opening: number): void {
    for (const f of this.fingers) f.position.z = f.userData.side * (opening / 2 + 0.009);
  }
}
