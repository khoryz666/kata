import { test } from "node:test";
import assert from "node:assert/strict";
import { forward, solveIK, REACH } from "../src/studio/kinematics.ts";
import { CellState, LOCATIONS, BOX } from "../src/studio/cell.ts";

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

test("forward(solveIK(p)) returns p across the workspace", () => {
  for (let x = -1; x <= 1; x += 0.25) {
    for (let z = -1; z <= 1; z += 0.25) {
      for (const y of [-0.3, 0, 0.3, 0.6]) {
        for (const yaw of [0, 0.7, -1.2]) {
          const q = solveIK({ x, y, z, yaw });
          if (!q) continue;
          const p = forward(q);
          assert.ok(close(p.x, x) && close(p.y, y) && close(p.z, z), `position mismatch at ${x},${y},${z}`);
          assert.ok(close(Math.cos(p.yaw), Math.cos(yaw)) && close(Math.sin(p.yaw), Math.sin(yaw)), "yaw mismatch");
        }
      }
    }
  }
});

test("targets beyond the arm's reach are rejected", () => {
  assert.equal(solveIK({ x: REACH + 0.2, y: 0.2, z: 0, yaw: 0 }), null);
});

test("every slot in the cell is reachable at every layer", () => {
  for (const loc of LOCATIONS) {
    for (let slot = 0; slot < loc.slots; slot++) {
      for (let layer = 0; layer < loc.max_layers; layer++) {
        const [x, y, z] = CellState.centreAt(loc.id, slot, layer);
        const top = y + BOX.h / 2;
        assert.ok(solveIK({ x, y: top, z, yaw: 0 }), `${loc.id} slot ${slot} layer ${layer} unreachable`);
        // Carrying a box, the planner travels one box height plus clearance above the tallest stack.
        const carry = top + BOX.h + 0.1;
        assert.ok(solveIK({ x, y: carry, z, yaw: 0 }), `${loc.id} slot ${slot} layer ${layer} unreachable from above`);
      }
    }
  }
});
