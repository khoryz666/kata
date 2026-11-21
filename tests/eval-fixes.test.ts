// Regressions from the overnight customer evaluation (.agents/eval/FINDINGS.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";

test("a move over a bin or a machine stays above its walls (H: w2-1-0)", async () => {
  const { buildProgram } = await import("../src/studio/motion.ts");
  const { stationWallTop } = await import("../src/studio/cell.ts");
  loadCell(DEFAULT_CELL);
  for (const to of ["reject_bin", "cnc"]) {
    const start = CellState.initial();
    const p = buildProgram(validatePlan({ reply: "", question: null, max_speed_mm_s: 500, steps: [{ op: "move", to }] }, start.describe(), "ai"), start);
    assert.deepEqual(p.issues, [], `${to}: ${JSON.stringify(p.issues)}`);
    const wall = stationWallTop(DEFAULT_CELL.stations.find((s) => s.id === to)!);
    const lowest = Math.min(...p.segments.filter((s) => s.kind === "movel").map((s) => (s.kind === "movel" ? s.to.y : Infinity)));
    assert.ok(lowest > wall, `${to}: went down to ${lowest.toFixed(3)} m, walls at ${wall.toFixed(3)} m`);
  }
});

test("a production loop routed with if/else, or by 'not damaged', exports as a real endless loop", async () => {
  const { buildProgram } = await import("../src/studio/motion.ts");
  const { toURScript } = await import("../src/studio/urscript.ts");
  loadCell(DEFAULT_CELL);
  const held = (select: object) => ({ type: "held", select });
  const swaps = ["pallet_a", "pallet_b", "reject_bin"].map((station) => ({ op: "if", condition: { type: "full", station }, then: [{ op: "swap", station }] }));
  const bodies = [
    // if damaged → bin, else if red → A, else → B
    [...swaps, { op: "pick", select: { kind: "box", at: "conveyor" } }, { op: "if", condition: held({ condition: "damaged" }), then: [{ op: "place", location: "reject_bin" }], else: [{ op: "if", condition: held({ color: "red" }), then: [{ op: "place", location: "pallet_a" }], else: [{ op: "place", location: "pallet_b" }] }] }],
    // damaged → bin, in good condition → A
    [...swaps, { op: "pick", select: { kind: "box", at: "conveyor" } }, { op: "if", condition: held({ condition: "damaged" }), then: [{ op: "place", location: "reject_bin" }] }, { op: "if", condition: held({ condition: "ok" }), then: [{ op: "place", location: "pallet_a" }] }],
  ];
  for (const body of bodies) {
    const start = CellState.initial();
    const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: 500, steps: [{ op: "repeat", forever: true, body }] }, start.describe(), "ai");
    const p = buildProgram(plan, start);
    assert.deepEqual(p.issues, []);
    assert.ok(p.loop?.routed, JSON.stringify({ loop: p.loop, notes: p.notes }));
    assert.match(toURScript(p, { instruction: "production", generatedAt: new Date(0) }), /while \(True\):/);
  }
});

test("a turn that would wind wrist 3 past its limit is reported, not unwound in an instant (URSim C150A0)", async () => {
  const { buildProgram } = await import("../src/studio/motion.ts");
  loadCell(DEFAULT_CELL);
  const turn = (by_deg: number) => {
    const start = CellState.initial();
    return buildProgram(validatePlan({ reply: "", question: null, max_speed_mm_s: 500, steps: [{ op: "rotate", by_deg }] }, start.describe(), "ai"), start);
  };
  // From home, wrist 3 is at -22.8°: anticlockwise a full turn takes it to -382.8°, past -360°.
  assert.ok(turn(360).issues.some((i) => i.kind === "limit"), JSON.stringify(turn(360).issues));
  // The other way round stays inside the limit, and URSim ran it cleanly.
  assert.deepEqual(turn(-360).issues, []);
});
