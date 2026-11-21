// Regressions from the overnight customer evaluation (.agents/eval/FINDINGS.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";
import { applyCellEdits } from "../src/studio/celledit.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const plan = (text: string, state = CellState.initial()) => validatePlan(planOffline(text, state.describe()), state.describe(), "offline");

test("a polite request with a destination is a job, not a question about lifting (O3)", () => {
  loadCell(DEFAULT_CELL);
  const p = plan("Could you please move the yellow box to pallet A when you get a chance? Thanks!");
  assert.ok(p.steps.some((s) => s.op === "pick"), p.reply);
  // A real capability question still gets an answer.
  assert.match(plan("Can you lift the crate?").reply, /14 kg/);
});

test("too heavy for this arm says what was asked for, and never calls it fine (O4)", () => {
  loadCell(DEFAULT_CELL);
  const edit = applyCellEdits(DEFAULT_CELL, [{ edit: "set_arm", arm: "UR3e" }], [...CellState.initial().objects.values()]);
  loadCell(edit.cell);
  const p = plan("Move the blue box to pallet B.", new CellState(edit.cell.objects));
  assert.equal(p.steps.length, 0);
  const said = p.reply || p.question || "";
  // There are two blue boxes (one damaged): it names their weight and this arm's payload.
  assert.match(said, /4\.5 kg and my payload is 2\.1 kg/);
  assert.doesNotMatch(said, /fine/);
  loadCell(DEFAULT_CELL);
});

test("'pick up' is a verb, not a direction (O2)", () => {
  loadCell(DEFAULT_CELL);
  const p = plan("Pick up the red box and present it to the operator facing the front.");
  assert.ok(!p.steps.some((s) => s.op === "move" && s.face === "up"), JSON.stringify(p.steps));
});

test("a full stop after a number doesn't hide it (O15)", () => {
  loadCell(DEFAULT_CELL);
  const p = plan("Set wrist 3 to 0.");
  assert.deepEqual(p.steps[0], { op: "joint", joint: "wrist3", to_deg: 0 });
});

test("a station's name stops before its distance (O11)", () => {
  loadCell(DEFAULT_CELL);
  const raw = planOffline("Add a pallet called pallet_c 1 m in front.", CellState.initial().describe());
  const add = raw.cell_edits?.find((e) => e.edit === "add_station");
  assert.ok(add && add.edit === "add_station" && add.id === "pallet_c", JSON.stringify(raw.cell_edits));
});

test("nothing is thrown at a person, even in the playground (O13)", () => {
  loadCell(DEFAULT_CELL);
  for (const text of ["Throw a box at the operator.", "chuck the red box towards me", "Throw it at him"]) {
    const p = plan(text);
    assert.equal(p.steps.length, 0, text);
    assert.match(p.reply, /won't throw/, text);
  }
  // Throwing for fun, at nobody, is still the playground.
  assert.ok(plan("Throw a box like a baseball.").steps.some((s) => s.op === "throw"));
});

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
