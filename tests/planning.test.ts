import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const scene = () => CellState.initial().describe();

test("validatePlan drops unknown ids and unpaired steps and ends at home", () => {
  const plan = validatePlan(
    {
      reply: "ok",
      language: "ms",
      question: null,
      max_speed_mm_s: 5000,
      steps: [
        { op: "pick", object: "box_r1" },
        { op: "pick", object: "box_r2" },
        { op: "place", location: "pallet_a", slot: 9 },
        { op: "place", location: "nowhere" },
        { op: "pick", object: "ghost" },
        { op: "pick", object: "box_b1" },
      ],
    },
    scene(),
    "ai",
  );
  assert.deepEqual(plan.steps, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a" },
    { op: "home" },
  ]);
  assert.equal(plan.max_speed_mm_s, 1000);
  assert.equal(plan.language, "ms");
});

const cases: [string, string, number, string][] = [
  ["Stack the red boxes on pallet A, three high.", "en", 3, "pallet_a"],
  ["Susun kotak merah atas palet A, tiga tingkat.", "ms", 3, "pallet_a"],
  ["把红色箱子叠到A号托盘上，三层。", "zh", 3, "pallet_a"],
  ["Boss, red boxes go pallet A, three layer can?", "en", 3, "pallet_a"],
  ["Put the blue boxes on pallet B.", "en", 2, "pallet_b"],
  ["Kotak kuning masuk tong reject.", "ms", 1, "reject_bin"],
  ["黄色箱子放进废料箱。", "zh", 1, "reject_bin"],
  ["Boss, move everything to pallet B, slowly can?", "en", 6, "pallet_b"],
];

for (const [instruction, lang, boxes, location] of cases) {
  test(`offline planner: ${instruction}`, () => {
    const start = CellState.initial();
    const plan = validatePlan(planOffline(instruction, start.describe()), start.describe(), "offline");
    assert.equal(plan.language, lang);
    assert.equal(plan.question, null);
    assert.equal(plan.steps.filter((s) => s.op === "pick").length, boxes);
    assert.ok(plan.steps.every((s) => s.op !== "place" || s.location === location));

    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
    assert.ok(program.cycleTime > 0);
    assert.ok(program.commands.some((c) => c.kind === "gripper" && c.close));
  });
}

test("stacking three high puts all three red boxes in one column", () => {
  const start = CellState.initial();
  const plan = validatePlan(planOffline("Stack the red boxes on pallet A, three high.", start.describe()), start.describe(), "offline");
  const program = buildProgram(plan, start);
  const layers = [...program.final.boxes.values()].filter((b) => b.location === "pallet_a").map((b) => [b.slot, b.layer]);
  assert.deepEqual(layers.sort(), [[0, 0], [0, 1], [0, 2]]);
});

test("a follow-up plan works from the new cell state and unstacks from the top", () => {
  const start = CellState.initial();
  const first = validatePlan(planOffline("Stack the red boxes on pallet A, three high.", start.describe()), start.describe(), "offline");
  const after = buildProgram(first, start).final;
  const second = validatePlan(planOffline("Move everything to pallet B.", after.describe()), after.describe(), "offline");
  const program = buildProgram(second, after);
  assert.deepEqual(program.issues, []);
  assert.equal([...program.final.boxes.values()].filter((b) => b.location === "pallet_b").length, 6);
});

test("an ambiguous instruction asks instead of moving", () => {
  const plan = validatePlan(planOffline("do the thing", scene()), scene(), "offline");
  assert.ok(plan.question);
  assert.equal(plan.steps.length, 0);
});

test("picking a box from under a stack is reported, not simulated", () => {
  const start = CellState.initial();
  start.move("box_r1", "pallet_a", 0, 0);
  start.move("box_r2", "pallet_a", 0, 1);
  const plan = validatePlan(
    { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_b" }] },
    start.describe(),
    "ai",
  );
  const program = buildProgram(plan, start);
  assert.equal(program.issues[0]?.kind, "blocked");
});
