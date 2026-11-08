import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, SAFEGUARDING, loadCell, safeguardingOf, validateCell } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { maxLinearSpeed, toURScript } from "../src/studio/urscript.ts";

const fast = (start: CellState, steps: { op: string; object?: string; location?: string }[]) =>
  validatePlan({ language: "en", reply: "", question: null, max_speed_mm_s: 1000, steps }, start.describe(), "ai");

test("a collaborative cell caps every move at 250 mm/s, whatever the plan asks for", () => {
  loadCell(BENCH_CELL);
  try {
    assert.equal(safeguardingOf(BENCH_CELL), "collaborative");
    const start = CellState.initial();
    const program = buildProgram(fast(start, [{ op: "pick", object: "billet_1" }, { op: "place", location: "done_tray" }, { op: "home" }]), start);
    assert.deepEqual(program.issues, []);
    assert.equal(program.speed, 250);
    assert.ok(program.notes.includes("speed_capped"));
    const script = toURScript(program, { instruction: "test", generatedAt: new Date(0) });
    assert.ok(maxLinearSpeed(script) <= 250, `fastest movel ${maxLinearSpeed(script)} mm/s`);
    assert.match(script, /# Safeguarding: Collaborative/);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("a fenced or scanner cell keeps the plan's speed", () => {
  const start = CellState.initial();
  const program = buildProgram(fast(start, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }, { op: "home" }]), start);
  assert.equal(safeguardingOf(DEFAULT_CELL), "scanner");
  assert.equal(program.speed, 1000);
  assert.ok(!program.notes.includes("speed_capped"));
  assert.ok(maxLinearSpeed(toURScript(program, { instruction: "test", generatedAt: new Date(0) })) > SAFEGUARDING.collaborative.maxSpeed);
});

test("cells saved before safeguarding existed count as fenced, and a bad value is refused", () => {
  const { safeguarding: _, ...old } = DEFAULT_CELL;
  assert.equal(safeguardingOf(old), "fenced");
  assert.ok(validateCell({ ...DEFAULT_CELL, safeguarding: "trust me" }).errors.some((e) => /safeguarded/.test(e)));
  assert.deepEqual(validateCell(BENCH_CELL).errors, []);
});

test("maxLinearSpeed reads the fastest straight-line move out of a script", () => {
  const script = ["def p():", "  movel(p[0, 0, 0, 0, 0, 0], a=a_lin, v=0.150)", "  movej([0, 0, 0, 0, 0, 0], a=a_joint, v=1.050)", "  movel(p[0, 0, 0, 0, 0, 0], a=a_lin, v=0.400)", "end"].join("\n");
  assert.equal(maxLinearSpeed(script), 400);
  assert.equal(maxLinearSpeed("def p():\nend\n"), 0);
});

test("only a loopback address counts as URSim", async () => {
  const { isLoopback } = await import("../src/shared/hosts.ts");
  for (const h of ["127.0.0.1", "localhost", "::1", "[::1]", "127.1.2.3"]) assert.ok(isLoopback(h), h);
  for (const h of ["192.168.1.10", "10.0.0.5", "ur-cell-3.local", "127.0.0.1.evil.com", ""]) assert.ok(!isLoopback(h), h);
});
