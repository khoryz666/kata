import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const run = (text: string, state = CellState.initial()) => {
  const plan = validatePlan(planOffline(text, state.describe()), state.describe(), "offline");
  return { plan, program: buildProgram(plan, state) };
};

test("throwing a box like a baseball sends it flying out of the cell", () => {
  const { plan, program } = run("Throw this box like a baseball.");
  assert.equal(plan.playground, true);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  const thrown = [...program.final.objects.values()].filter((o) => o.location === "floor");
  assert.equal(thrown.length, 1);
  const [x, , z] = thrown[0].pose!;
  assert.ok(Math.hypot(x, z) > 3, "lands well outside the cell");
  const flight = program.segments.find((s) => s.kind === "throw");
  assert.ok(flight && flight.kind === "throw" && flight.flight > 0.5);
});

test("a lob into the reject bin lands in the bin", () => {
  const { program } = run("Throw the yellow box into the reject bin.");
  assert.deepEqual(program.issues, []);
  assert.equal(program.final.get("box_y1")!.location, "reject_bin");
});

test("launching them sends every box up and out", () => {
  const { plan, program } = run("Launch them into the air!");
  assert.equal(plan.steps.filter((s) => s.op === "throw").length, 6);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  const apex = Math.max(...program.segments.flatMap((s) => (s.kind === "throw" ? [s.apex] : [])));
  assert.ok(apex > 3);
});

test("juggling tosses and catches, then puts the box back", () => {
  const start = CellState.initial();
  const { plan, program } = run("Juggle the red box.", start);
  assert.equal(plan.steps.filter((s) => s.op === "toss").length, 5);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  const b = program.final.get("box_r1")!;
  assert.deepEqual([b.location, b.slot], ["conveyor", 0]);
});

test("a tower goes above the normal layer limit, fragile on top", () => {
  const { plan, program } = run("Build a tower on pallet A.");
  assert.equal(plan.playground, true);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  const stack = program.final.stack("pallet_a", 0);
  assert.equal(stack.length, 6);
  assert.equal(stack.at(-1)!.id, "box_y1");
});

test("stunts work in BM and Chinese too", () => {
  assert.equal(run("Lempar kotak merah macam besbol.").plan.language, "ms");
  assert.ok(run("Lempar kotak merah macam besbol.").plan.steps.some((s) => s.op === "throw"));
  assert.ok(run("把红色箱子像棒球一样扔出去。").plan.steps.some((s) => s.op === "throw"));
  assert.ok(run("用箱子杂耍。").plan.steps.some((s) => s.op === "toss"));
});

test("everyday plans stay out of the playground", () => {
  assert.equal(run("Stack the red boxes on pallet A, three high.").plan.playground, undefined);
});
