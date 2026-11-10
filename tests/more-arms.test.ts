import { test } from "node:test";
import assert from "node:assert/strict";
import { ARMS, gripperFor, type ArmModel } from "../src/studio/arms.ts";
import { HOME_JOINTS, armBoxes, currentArm, forward, loadArm, solveIK } from "../src/studio/kinematics.ts";

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

const NEW_ARMS: ArmModel[] = ["UR5e", "UR16e", "UR20", "UR30"];

/** Run a test with an arm loaded, and always put the UR10e back. */
function withArm(model: ArmModel, fn: () => void): void {
  loadArm(model);
  try {
    fn();
  } finally {
    loadArm("UR10e");
  }
}

for (const model of NEW_ARMS) {
  test(`${model}: home joints exist and reach the spec's home`, () => {
    withArm(model, () => {
      const arm = ARMS[model];
      assert.equal(currentArm().model, model);
      const p = forward(HOME_JOINTS);
      assert.ok(close(p.x, arm.home[0]) && close(p.y, arm.home[1]) && close(p.z, 0), `home is ${p.x},${p.y},${p.z}`);
    });
  });

  test(`${model}: forward(solveIK(p)) returns p across its workspace, and nothing beyond its reach`, () => {
    withArm(model, () => {
      const arm = ARMS[model];
      const rMin = arm.minRadius + 0.1;
      const rMax = arm.reach - 0.2;
      let solved = 0;
      for (let i = 0; i <= 5; i++) {
        const r = rMin + ((rMax - rMin) * i) / 5;
        for (let k = 0; k < 12; k++) {
          const angle = (k * Math.PI) / 6;
          const x = r * Math.cos(angle);
          const z = r * Math.sin(angle);
          for (const y of [-0.2, 0, 0.2]) {
            const q = solveIK({ x, y, z, yaw: 0.4 });
            if (!q) continue;
            solved++;
            const p = forward(q);
            assert.ok(close(p.x, x) && close(p.y, y) && close(p.z, z), `position mismatch at ${x},${y},${z}`);
          }
        }
      }
      assert.ok(solved > 20, `only ${solved} poses solved`);
      assert.equal(solveIK({ x: arm.reach + 0.1, y: 0, z: 0, yaw: 0 }), null);
    });
  });

  test(`${model}: payload is the rated payload less the gripper, and every link has a box`, () => {
    withArm(model, () => {
      const arm = ARMS[model];
      assert.equal(arm.payload, arm.ratedPayload - arm.gripper.kg);
      const boxes = armBoxes(HOME_JOINTS);
      assert.equal(boxes.length, 5);
      for (const b of boxes) assert.ok(b.half.every((h) => h > 0), `${b.link} has a flat box`);
    });
  });

  test(`${model}: gripperFor gives either kind`, () => {
    const arm = ARMS[model];
    assert.equal(gripperFor(arm, "vacuum").kind, "vacuum");
    assert.equal(gripperFor(arm, "fingers").kind, "fingers");
  });
}
