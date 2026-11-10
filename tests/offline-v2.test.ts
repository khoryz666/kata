import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan, type Step } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const offline = (text: string): Plan => {
  const scene = CellState.initial().describe();
  return validatePlan(planOffline(text, scene), scene, "offline");
};

/** Runs the body with another cell loaded, and always puts cell 1 back. */
function withCell(def: CellDefinition, body: () => void): void {
  loadCell(def);
  try {
    body();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

// An infeed table of brackets (a part of the cell's own), an outfeed pallet, and two signals.
const CUSTOM: CellDefinition = {
  v: 1,
  name: "Bracket cell",
  description: "A table of brackets and a pallet to move them to.",
  parts: { bracket: { w: 0.08, h: 0.04, d: 0.12, kg: 0.5 } },
  signals: [
    { name: "door_open", dir: "in", pin: 2 },
    { name: "lamp", dir: "out", pin: 3 },
  ],
  stations: [
    {
      id: "infeed", kind: "table", label: "Infeed",
      center: [0.6, 0.1], size: [0.4, 0.3], surface: -0.3, maxLayers: 1, accepts: ["bracket"],
      slots: [[0.5, 0], [0.6, 0], [0.7, 0]],
    },
    {
      id: "outfeed", kind: "pallet", label: "Outfeed",
      center: [-0.6, 0.1], size: [0.4, 0.3], surface: -0.45, maxLayers: 3, accepts: ["bracket"],
      slots: [[-0.7, 0], [-0.5, 0]],
    },
  ],
  objects: [
    { id: "bracket_1", kind: "bracket", location: "infeed", slot: 0, layer: 0 },
    { id: "bracket_2", kind: "bracket", location: "infeed", slot: 1, layer: 0 },
    { id: "bracket_3", kind: "bracket", location: "infeed", slot: 2, layer: 0 },
  ],
};

const forever = (plan: Plan) => plan.steps.find((s): s is Extract<Step, { op: "repeat" }> => s.op === "repeat" && s.forever === true);

for (const text of ["Run production.", "Jalankan pengeluaran.", "开始生产。"]) {
  test(`production loop: ${text}`, () => {
    const plan = offline(text);
    assert.equal(plan.question, null);
    assert.equal(plan.steps.filter((s) => s.op === "repeat").length, 1);
    const loop = forever(plan);
    assert.ok(loop, "a repeat forever");
    assert.equal(loop.body[0].op, "if");
    assert.deepEqual(loop.body[0], { op: "if", condition: { type: "full", station: "pallet_a" }, then: [{ op: "swap", station: "pallet_a" }] });
    assert.ok(loop.body.some((s) => s.op === "pick" && s.select?.at === "conveyor"));
    assert.equal(plan.max_speed_mm_s, 800);
  });
}

test("palletize names the stations, the layers and the interlock", () => {
  const plan = offline("palletize the conveyor onto pallet A, 2 layers, interlocked");
  const step = plan.steps.find((s) => s.op === "palletize");
  assert.ok(step && step.op === "palletize");
  assert.equal(step.from, "conveyor");
  assert.equal(step.to, "pallet_a");
  assert.equal(step.layers, 2);
  assert.equal(step.interlock, true);
});

test("a repeat count wraps a state-free plan and leaves picks by id alone", () => {
  const looped = offline("palletize the conveyor onto pallet A 3 times");
  const repeat = looped.steps.find((s) => s.op === "repeat");
  assert.ok(repeat && repeat.op === "repeat" && repeat.times === 3);
  assert.deepEqual(repeat.body.map((s) => s.op), ["palletize"]);

  const once = offline("Put the blue boxes on pallet B 3 times.");
  assert.ok(!once.steps.some((s) => s.op === "repeat"));
  assert.match(once.reply, /once/);
});

test("cell edits come back with no steps", () => {
  const add = offline("add a pallet on the left");
  assert.deepEqual(add.cell_edits, [{ edit: "add_station", id: "pallet_c", kind: "pallet", where: "left" }]);
  assert.equal(add.steps.length, 0);
  assert.equal(add.question, null);

  assert.deepEqual(offline("switch to a UR5e").cell_edits, [{ edit: "set_arm", arm: "UR5e" }]);
  assert.deepEqual(offline("add 3 blue boxes to pallet B").cell_edits, [{ edit: "add_objects", kind: "box", at: "pallet_b", count: 3, color: "blue" }]);
  assert.deepEqual(offline("use a vacuum gripper").cell_edits, [{ edit: "set_gripper", gripper: "vacuum" }]);
  assert.deepEqual(offline("move pallet B 200 mm to the right").cell_edits, [{ edit: "move_station", id: "pallet_b", dx_mm: 200 }]);
  assert.deepEqual(offline("remove the reject bin").cell_edits, [{ edit: "remove_station", id: "reject_bin" }]);
  assert.deepEqual(offline("start a new cell with a UR10e").cell_edits, [{ edit: "new_cell", arm: "UR10e" }]);
});

test("removing the damaged boxes is still a move to the reject bin", () => {
  const plan = offline("remove the damaged boxes");
  assert.equal(plan.cell_edits, undefined);
  assert.deepEqual(plan.steps.filter((s) => s.op === "pick"), [{ op: "pick", object: "box_b2" }]);
  assert.ok(plan.steps.some((s) => s.op === "place" && s.location === "reject_bin"));
});

test("a custom cell's stations and parts are understood", () => {
  withCell(CUSTOM, () => {
    const scene = CellState.initial().describe();
    const plan = validatePlan(planOffline("move all brackets to the outfeed", scene), scene, "offline");
    assert.equal(plan.question, null);
    assert.equal(plan.steps.filter((s) => s.op === "pick").length, 3);
    assert.equal(plan.steps.filter((s) => s.op === "place" && s.location === "outfeed").length, 3);
  });
});

test("signals are driven and awaited, in order", () => {
  withCell(CUSTOM, () => {
    const scene = CellState.initial().describe();
    const plan = validatePlan(planOffline("wait for door open then turn on the lamp", scene), scene, "offline");
    assert.deepEqual(plan.steps.map((s) => s.op), ["wait_input", "set_output", "home"]);
    assert.deepEqual(plan.steps[0], { op: "wait_input", signal: "door_open", value: true, timeout_s: 30 });
    assert.deepEqual(plan.steps[1], { op: "set_output", signal: "lamp", value: true });
  });
});

test("tracing a path on a station", () => {
  const plan = offline("trace a circle on the parts table");
  const step = plan.steps.find((s) => s.op === "trace");
  assert.ok(step && step.op === "trace");
  assert.equal(step.shape, "circle");
  assert.equal(step.station, "parts_table");
});
