import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";
import { nearestTurn, solveIK, type Joints } from "../src/studio/kinematics.ts";
import { HOME_JOINTS, buildProgram, type Program } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";
import { EXAMPLES } from "../src/studio/i18n.ts";

/**
 * Whether the controller turns the joints exactly as the Studio simulated: movej goes to the exact
 * angles it's given, in a straight line from wherever the joints are, and movel follows on from
 * there. So every simulated joint move must start where the controller's joints really are and end
 * at the angles the script sends; then the path the arm sweeps is the path that was checked.
 */
function mismatch(program: Program): string | null {
  const sent = program.commands.filter((c) => c.kind === "movej").map((c) => (c as Extract<typeof c, { kind: "movej" }>).joints);
  let q: Joints = HOME_JOINTS;
  let n = 0;
  const off = (a: Joints, b: Joints) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  for (const seg of program.segments) {
    if (seg.kind === "movej") {
      if (off(seg.from, q) > 1e-6) return `joint move ${n + 1} was simulated from other angles than the arm is at`;
      if (!sent[n] || off(seg.to, sent[n]) > 1e-6) return `joint move ${n + 1} was simulated to other angles than the script sends`;
      q = seg.to;
      n++;
    } else if (seg.kind === "movel" || seg.kind === "touchdown" || seg.kind === "movec") {
      q = nearestTurn(solveIK(seg.to, q)!, q)!;
    }
  }
  return n === sent.length ? null : "the script sends joint moves that weren't simulated";
}

test("every joint move turns on the arm exactly as it was simulated", () => {
  for (const arm of ["UR10e"] as const) {
    loadCell({ ...DEFAULT_CELL, arm });
    for (const text of [...EXAMPLES.en, "Run production", "Sort by colour"]) {
      const start = CellState.initial();
      const plan = validatePlan(planOffline(text, start.describe()), start.describe(), "offline");
      if (!plan.steps.length || plan.playground) continue;
      const program = buildProgram(plan, start);
      // A loop is simulated pass after pass for the picture but written once (or as routines that
      // start and end at fixed angles), so its moves don't line up one for one with the script's.
      if (program.loop) continue;
      const wrong = mismatch(program);
      assert.equal(wrong, null, `${arm}: "${text}": ${wrong}`);
    }
  }
  loadCell(DEFAULT_CELL);
});

test("a program that winds the wrist round ends at exactly the home angles, unwinding where that was checked", () => {
  loadCell(DEFAULT_CELL);
  const start = CellState.initial();
  const steps = [{ op: "move", xyz_mm: [700, 250, 0] }, { op: "rotate", by_deg: 270 }, { op: "home" }];
  const plan = validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps }, start.describe(), "ai");
  const program = buildProgram(plan, start);
  assert.deepEqual(program.issues, []);
  assert.equal(mismatch(program), null);
  const last = program.commands.filter((c) => c.kind === "movej").at(-1) as Extract<Program["commands"][number], { kind: "movej" }>;
  assert.deepEqual(last.joints, HOME_JOINTS);
});

test("the nearest turn keeps within the joint limits", () => {
  const ref: Joints = [0, 0, 0, 0, 0, 6];
  // Wrist 3 at 6 rad: -3 is reached forwards at 3.28 rad, still within the 2π limit.
  assert.ok(Math.abs(nearestTurn([0, 0, 0, 0, 0, -3], ref)![5] - (-3 + 2 * Math.PI)) < 1e-12);
  // Going on past +2π isn't allowed, so it winds back the other way.
  assert.ok(Math.abs(nearestTurn([0, 0, 0, 0, 0, 0.5], [0, 0, 0, 0, 0, 6.2])![5] - 0.5) < 1e-12);
});
