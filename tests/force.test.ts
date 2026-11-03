import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, KINDS, loadCell } from "../src/studio/cell.ts";
import { TOUCH_FRAGILE_N, TOUCH_N, buildProgram, canWeigh, touchLimit, type Command } from "../src/studio/motion.ts";
import { wrenchAt } from "../src/studio/forces.ts";
import { FT_LOG_ONLY_REGISTER, toURScript } from "../src/studio/urscript.ts";

const G = 9.81;
const plan = (start: CellState, steps: unknown[]): Plan =>
  validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps }, start.describe(), "ai");
const kinds = (commands: Command[]) => commands.map((c) => c.kind);

test("a pick zeroes the sensor before gripping, weighs after lifting, then sets the payload", () => {
  const start = CellState.initial();
  const program = buildProgram(plan(start, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }, { op: "home" }]), start);
  assert.deepEqual(program.issues, []);
  const k = kinds(program.commands);
  const zero = k.indexOf("ft_zero");
  const close = program.commands.findIndex((c) => c.kind === "gripper" && c.close);
  const weigh = k.indexOf("weigh");
  const payload = program.commands.findIndex((c) => c.kind === "payload" && c.kg > 0);
  assert.ok(zero >= 0 && zero < close && close < weigh && weigh < payload, `order: ${k.join(",")}`);
  assert.deepEqual(program.commands[weigh], { kind: "weigh", object: "box_r1", kg: KINDS.box.kg });
});

test("a place touches down on force, gently for fragile things", () => {
  const start = CellState.initial();
  const steps = [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }, { op: "pick", object: "box_b1" }, { op: "place", location: "pallet_b" }, { op: "home" }];
  const program = buildProgram(plan(start, steps), start);
  const touches = program.commands.filter((c): c is Extract<Command, { kind: "touchdown" }> => c.kind === "touchdown");
  assert.equal(touches.length, 2);
  assert.ok(touches.every((t) => t.limit === TOUCH_N));
  assert.equal(touchLimit(true), TOUCH_FRAGILE_N);
});

test("weighing and contact limits follow the arm's sensor", () => {
  // UR10e: accuracy 5.5 N, so under about 1.1 kg isn't weighed.
  assert.ok(canWeigh(1.2) && !canWeigh(1.0));
  loadCell(BENCH_CELL);
  try {
    // UR3e: accuracy 3.5 N (about 0.7 kg) and a 30 N range, so contact is capped at 15 N.
    assert.ok(canWeigh(KINDS.billet.kg) && !canWeigh(0.5));
    assert.ok(touchLimit(false) <= 15);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("the URScript zeroes, weighs and touches down, and only logs when the bridge says URSim", () => {
  const start = CellState.initial();
  const script = toURScript(buildProgram(plan(start, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }, { op: "home" }]), start), {
    instruction: "test",
    generatedAt: new Date(0),
  });
  assert.match(script, /zero_ftsensor\(\)/);
  assert.match(script, /kg = weighed_kg\(\)/);
  assert.match(script, /if not touch_down\(p\[/);
  assert.ok(script.includes(`ft_strict = not read_input_boolean_register(${FT_LOG_ONLY_REGISTER})`));
  assert.match(script, /if ft_strict:\n\s+popup\([^)]*\)\n\s+halt/);
});

test("the simulated sensor reads the weight while weighing, less at contact, and nothing after release", () => {
  const start = CellState.initial();
  const program = buildProgram(plan(start, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }, { op: "home" }]), start);
  const at = (kind: string, p: number) => {
    let t = 0;
    for (const seg of program.segments) {
      if (seg.kind === kind) return wrenchAt(program, start, t + seg.duration * p);
      t += seg.duration;
    }
    throw new Error(`no ${kind}`);
  };
  const end = program.segments.reduce((a, s) => a + s.duration, 0);
  const weight = KINDS.box.kg * G;
  const noise = 1.5;
  assert.ok(Math.abs(at("weigh", 0.5).force - weight) < noise);
  // Just before the touchdown ends (at its very end the release begins).
  assert.ok(Math.abs(at("touchdown", 0.999).force - (weight - TOUCH_N)) < noise);
  assert.match(at("touchdown", 0.999).note ?? "", /Contact/);
  assert.ok(Math.abs(wrenchAt(program, start, end).force) < noise);
});
