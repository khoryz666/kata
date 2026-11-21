import { test } from "node:test";
import assert from "node:assert/strict";

// planner.ts reads the page's address to tell the demo from the app.
(globalThis as { location?: unknown }).location = { pathname: "/app", search: "", origin: "http://localhost" };
const { CellState, DEFAULT_CELL, feedConveyor, loadCell } = await import("../src/studio/cell.ts");
const { applyCellEdits } = await import("../src/studio/celledit.ts");
const { planChecked } = await import("../src/studio/planner.ts");
const { recordedPlanner } = await import("./plans.ts");
const { planRows, programNotes } = await import("../src/studio/plantext.ts");

const ask = (instruction: string, edits: boolean) => {
  loadCell(DEFAULT_CELL);
  const state = CellState.initial();
  return planChecked({ instruction, scene: state.describe() }, recordedPlanner, { cell: DEFAULT_CELL, state, edits });
};

test("where the cell can't be changed, a request to change it is flagged and leaves no edits in the plan", async () => {
  const app = await ask("add a pallet at the back", false);
  assert.equal(app.wantsCell, true);
  assert.equal(app.plan.cell_edits, undefined, "nothing for the server to refuse when the program is saved");
  assert.deepEqual(app.applied, []);
  assert.equal(app.cell, DEFAULT_CELL);

  const studio = await ask("add a pallet at the back", true);
  assert.equal(studio.wantsCell, undefined);
  assert.equal(studio.applied.length, 1);
  loadCell(DEFAULT_CELL);
});

test("the plan list shows what is inside a loop, and the notes say how it is exported", async () => {
  const { plan, program, start } = await ask("Run production.", false);
  assert.ok(program);
  const rows = planRows(plan, program, start);
  assert.deepEqual(rows.filter((r) => r.numbered).map((r) => r.op), ["REPEAT", "HOME"]);
  assert.ok(rows.some((r) => r.depth === 1 && r.op === "PICK"));
  assert.ok(rows.some((r) => r.depth === 2 && r.op === "PLACE" && r.detail === "reject bin"));
  assert.ok(programNotes(plan, program).some((n) => /real loop/.test(n)));
  loadCell(DEFAULT_CELL);
});

test("the plan list names where each part is picked from and the slot it lands in", async () => {
  const { plan, program, start } = await ask("move the red box to pallet A", false);
  assert.ok(program);
  assert.deepEqual(planRows(plan, program, start).map((r) => [r.op, r.detail]), [
    ["PICK", "red box · conveyor"],
    ["PLACE", "pallet a · slot 1 · layer 1"],
    ["HOME", "home position"],
  ]);
  loadCell(DEFAULT_CELL);
});

test("feeding a belt puts on the part it carries, not always boxes", () => {
  const built = applyCellEdits(DEFAULT_CELL, [
    { edit: "new_cell", arm: "UR10e" },
    { edit: "define_part", kind: "bracket", size_mm: [80, 40, 120], weight_kg: 0.5 },
    { edit: "add_station", id: "belt", kind: "conveyor", where: "front", accepts: ["bracket"] },
  ]);
  assert.deepEqual(built.refused, []);
  loadCell(built.cell);
  try {
    const state = new CellState(built.cell.objects);
    assert.equal(feedConveyor(state, "belt", 2, "mixed").length, 2);
    assert.deepEqual([...state.objects.values()].map((o) => [o.kind, o.color]), [["bracket", undefined], ["bracket", undefined]]);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});
