import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";
import { gripperBoxes, gripperObbs } from "../src/studio/gripper.ts";
import {
  axesOf,
  cross3,
  currentArm,
  forward,
  lerpPose,
  loadArm,
  obbBounds,
  obbOverlaps,
  orientedOverlaps,
  poseWith,
  rotationVector,
  solveIK,
  solveNear,
  turnBetween,
  turnPose,
  wrap,
  type Joints,
  type Obb,
  type Pose,
  type V3,
} from "../src/studio/kinematics.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { toURScript, urPose } from "../src/studio/urscript.ts";

const ARMS = ["UR3e", "UR5e", "UR10e", "UR16e", "UR20", "UR30"] as const;
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;
const toBase = (v: V3): V3 => [-v[0], v[2], v[1]];

/** A small seeded random generator, so failures repeat. */
function random(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** The rotation a URScript rotation vector stands for, as its three columns. */
function fromRotationVector([x, y, z]: V3): [V3, V3, V3] {
  const angle = Math.hypot(x, y, z);
  if (angle < 1e-12) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const k: V3 = [x / angle, y / angle, z / angle];
  const turn = (v: V3): V3 => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const kv = cross3(k, v);
    const d = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
    return [0, 1, 2].map((i) => v[i] * c + kv[i] * s + k[i] * d * (1 - c)) as V3;
  };
  return [turn([1, 0, 0]), turn([0, 1, 0]), turn([0, 0, 1])];
}

const sameVector = (a: V3, b: V3, eps = 1e-6) => a.every((v, i) => near(v, b[i], eps));

test("any reachable orientation solves back to the same pose, and near-solving finds the joints it came from, on every arm", () => {
  const rnd = random(11);
  for (const arm of ARMS) {
    loadArm(arm);
    let tried = 0;
    for (let i = 0; i < 1500; i++) {
      const q = [0, 0, 0, 0, 0, 0].map(() => (rnd() * 2 - 1) * Math.PI) as Joints;
      if (q[2] <= 0.05) continue;
      const p = forward(q);
      if (!p.axes || Math.hypot(p.x, p.z) < currentArm().minRadius) continue;
      tried++;
      // The usual solve may choose a more natural configuration, but it reaches the same pose.
      const usual = solveIK(p, q);
      if (usual) {
        const r = forward(usual);
        assert.ok(near(r.x, p.x) && near(r.y, p.y) && near(r.z, p.z) && turnBetween(r, p) < 1e-5, `${arm}: the usual solution misses the pose`);
      }
      // Following on from where the arm is finds exactly its own configuration.
      const s = solveNear(p, q);
      assert.ok(s, `${arm}: no solution for a pose its own joints reach`);
      const r = forward(s);
      assert.ok(near(r.x, p.x) && near(r.y, p.y) && near(r.z, p.z), `${arm}: position`);
      assert.ok(turnBetween(r, p) < 1e-5, `${arm}: orientation`);
      assert.ok(s.every((v, j) => near(wrap(v - q[j]), 0, 1e-5)), `${arm}: took another configuration than the one it was near`);
    }
    assert.ok(tried > 300, `${arm}: too few samples`);
  }
  loadArm("UR10e");
});

test("a tool pointing down is a plain yaw: no axes, and the same joints as ever", () => {
  const p = poseWith(0.6, 0.1, 0.2, [0, -1, 0], [Math.sin(0.4), 0, Math.cos(0.4)]);
  assert.equal(p.axes, undefined);
  assert.ok(near(p.yaw, 0.4));
  const q = solveIK(p)!;
  const f = forward(q);
  assert.equal(f.axes, undefined);
  // Turning a full circle about the vertical comes back to the same plain pose.
  const round = turnPose(turnPose(p, [0, 1, 0], Math.PI), [0, 1, 0], Math.PI);
  assert.equal(round.axes, undefined);
  assert.ok(near(Math.cos(round.yaw), Math.cos(0.4)) && near(Math.sin(round.yaw), Math.sin(0.4)));
});

test("tilting the tool keeps the fingertip where it is", () => {
  const p: Pose = { x: 0.7, y: 0.2, z: 0.1, yaw: 0 };
  const tilted = turnPose(p, [0, 0, 1], Math.PI / 4);
  assert.ok(tilted.axes);
  const q = solveIK(tilted)!;
  assert.ok(q, "a 45 degree tilt over the table is reachable");
  const r = forward(q);
  assert.ok(near(r.x, 0.7) && near(r.y, 0.2) && near(r.z, 0.1));
  assert.ok(near(Math.acos(-r.axes!.a[1]), Math.PI / 4, 1e-6));
});

test("the rotation vector in the script is the tool frame in the controller's base frame", () => {
  const rnd = random(5);
  for (let i = 0; i < 200; i++) {
    const a: V3 = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
    const f: V3 = [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5];
    const p = poseWith(0.5, 0.2, 0.3, a, f);
    if (!p.axes) continue;
    const [x, y, z] = fromRotationVector(rotationVector(p, toBase));
    const t = axesOf(p);
    assert.ok(sameVector(x, toBase(t.f)) && sameVector(y, toBase(cross3(t.a, t.f))) && sameVector(z, toBase(t.a)));
  }
});

test("written out as a turned pose, a tool-down pose means the same rotation as the tool-down formula", () => {
  for (const yaw of [0, 0.5, -1.3, Math.PI / 2, 3]) {
    const plain: Pose = { x: 0.6, y: 0, z: 0.2, yaw };
    const turned: Pose = { ...plain, axes: axesOf(plain) };
    const vec = (s: string) => s.slice(2, -1).split(", ").map(Number).slice(3) as V3;
    const [a, b] = [fromRotationVector(vec(urPose(plain))), fromRotationVector(vec(urPose(turned)))];
    for (let k = 0; k < 3; k++) assert.ok(sameVector(a[k], b[k], 2e-4), `yaw ${yaw}`);
  }
});

test("turned gripper boxes match the tool-down ones when the tool points down", () => {
  for (const gripper of ["vacuum", "fingers"] as const) {
    loadArm("UR10e", gripper);
    for (const yaw of [0, 0.3, Math.PI / 2, -2]) {
      const tip: Pose = { x: 0.6, y: 0.1, z: -0.2, yaw };
      const aabbs = gripperBoxes(currentArm(), tip, 0.05);
      const obbs = gripperObbs(currentArm(), { ...tip, axes: axesOf(tip) }, 0.05);
      assert.equal(obbs.length, aabbs.length);
      obbs.forEach((o, i) => {
        const b = obbBounds(o);
        assert.ok(sameVector(b.min, aabbs[i].min as V3, 1e-9) && sameVector(b.max, aabbs[i].max as V3, 1e-9), `${gripper} yaw ${yaw} part ${i}`);
      });
    }
  }
  loadArm("UR10e");
});

test("oriented boxes overlap only when they do", () => {
  const unit: [V3, V3, V3] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const c = Math.SQRT1_2;
  const diamond: Obb = { c: [0, 0, 0], axes: [[c, c, 0], [-c, c, 0], [0, 0, 1]], half: [0.5, 0.5, 0.5] };
  // Its corner reaches out to 0.707 along x.
  assert.ok(obbOverlaps(diamond, { c: [1.1, 0, 0], axes: unit, half: [0.45, 0.45, 0.45] }));
  assert.ok(!obbOverlaps(diamond, { c: [1.2, 0, 0], axes: unit, half: [0.45, 0.45, 0.45] }));
  // Against an axis-aligned box it agrees with the box test.
  for (const x of [0.9, 1.1, 1.15, 1.3]) {
    const box: Obb = { c: [x, 0.1, 0], axes: unit, half: [0.45, 0.45, 0.45] };
    const b = obbBounds(box);
    assert.equal(obbOverlaps(diamond, box), orientedOverlaps(diamond, b.min, b.max));
  }
});

test("a straight move turns the tool evenly, the short way", () => {
  const a: Pose = { x: 0, y: 0, z: 0, yaw: 3 };
  const b: Pose = { x: 1, y: 0, z: 0, yaw: -3 };
  const mid = lerpPose(a, b, 0.5);
  assert.ok(near(mid.x, 0.5));
  assert.ok(near(Math.abs(wrap(mid.yaw)), Math.PI, 1e-9), "goes through pi, not through 0");
  const down: Pose = { x: 0.6, y: 0.2, z: 0, yaw: 0 };
  const side = turnPose(down, [0, 0, 1], Math.PI / 2);
  const half = lerpPose(down, side, 0.5);
  assert.ok(near(turnBetween(down, half), Math.PI / 4, 1e-9) && near(turnBetween(half, side), Math.PI / 4, 1e-9));
  assert.equal(lerpPose(down, side, 1), side);
});

test("a program that starts with the tool turned straightens it on the way home, and exports the turn", () => {
  loadCell(DEFAULT_CELL);
  const start = CellState.initial();
  const from = turnPose({ x: 0.7, y: -0.2, z: 0.3, yaw: 0 }, [0, 0, 1], 0.5);
  const joints = solveIK(from)!;
  assert.ok(joints);
  const plan = validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "home" }] }, start.describe(), "ai");
  const program = buildProgram(plan, start, { from: { pose: from, joints } });
  assert.deepEqual(program.issues, []);
  const script = toURScript(program, { instruction: "home", generatedAt: new Date(0) });
  // The rise keeps the turn: its rotation vector is not the tool-down one.
  const first = program.commands.find((c) => c.kind === "movel" || c.kind === "movej")!;
  assert.equal(first.kind, "movel");
  assert.ok(first.kind === "movel" && first.pose.axes);
  assert.ok(script.includes(urPose(first.pose)));
});
