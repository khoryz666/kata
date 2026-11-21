import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";
import { nearestTurn, solveIK, type Joints } from "../src/studio/kinematics.ts";
import { HOME_JOINTS, buildProgram, type Program } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";
import { EXAMPLES } from "../src/studio/i18n.ts";

/**
 * The biggest single-joint turn the controller makes running this program: movej goes to the
 * exact angles it's given, and movel follows on from wherever the joints are.
 */
function largestTurn(program: Program): number {
  let q: Joints = HOME_JOINTS;
  let worst = 0;
  for (const c of program.commands) {
    if (c.kind === "movej") {
      worst = Math.max(worst, ...c.joints.map((v, i) => Math.abs(v - q[i])));
      q = c.joints;
    } else if (c.kind === "movel" || c.kind === "touchdown") {
      q = nearestTurn(solveIK(c.pose, q)!, q)!;
    }
  }
  return worst;
}

test("no joint is ever sent the long way round", () => {
  for (const arm of ["UR10e"]) {
    loadCell({ ...DEFAULT_CELL, arm });
    for (const text of [...EXAMPLES.en, "Run production", "Sort by colour"]) {
      const start = CellState.initial();
      const plan = validatePlan(planOffline(text, start.describe()), start.describe(), "offline");
      if (!plan.steps.length || plan.playground) continue;
      const turn = largestTurn(buildProgram(plan, start));
      assert.ok(turn <= Math.PI + 1e-9, `${arm}: "${text}" turns a joint ${((turn * 180) / Math.PI).toFixed(0)} degrees in one move`);
    }
  }
  loadCell(DEFAULT_CELL);
});

test("the nearest turn keeps within the joint limits", () => {
  const ref: Joints = [0, 0, 0, 0, 0, 6];
  // Wrist 3 at 6 rad: -3 is reached forwards at 3.28 rad, still within the 2π limit.
  assert.ok(Math.abs(nearestTurn([0, 0, 0, 0, 0, -3], ref)![5] - (-3 + 2 * Math.PI)) < 1e-12);
  // Going on past +2π isn't allowed, so it winds back the other way.
  assert.ok(Math.abs(nearestTurn([0, 0, 0, 0, 0, 0.5], [0, 0, 0, 0, 0, 6.2])![5] - 0.5) < 1e-12);
});
