import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { applyCellEdits } from "../src/studio/celledit.ts";
import { buildProgram, describeIssue, type Program } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

// A conversation with the Studio, offline: each request plans against the cell as the last one
// left it, changes the cell if it asks to, and is simulated.
interface Turn {
  applied: string[];
  refused: string[];
  reply: string;
  question: string | null;
  program: Program | null;
}

function talk(requests: string[], from: CellDefinition = DEFAULT_CELL): { turns: Turn[]; cell: CellDefinition; state: CellState } {
  let cell = from;
  loadCell(cell);
  let state = new CellState(cell.objects);
  const turns: Turn[] = [];
  try {
    for (const text of requests) {
      const scene = state.describe();
      const plan = validatePlan(planOffline(text, scene), scene, "offline");
      let applied: string[] = [];
      let refused: string[] = [];
      if (plan.cell_edits?.length) {
        const r = applyCellEdits(cell, plan.cell_edits, [...state.objects.values()]);
        ({ applied, refused } = r);
        if (applied.length) {
          cell = r.cell;
          loadCell(cell);
          state = new CellState(cell.objects);
        }
      }
      const program = plan.steps.length ? buildProgram(plan, state) : null;
      if (program && program.issues.length === 0) state = program.final.clone();
      turns.push({ applied, refused, reply: plan.reply, question: plan.question, program });
    }
  } finally {
    loadCell(DEFAULT_CELL);
  }
  return { turns, cell, state };
}

const clean = (t: Turn, what: string) => {
  assert.ok(t.program, `${what}: a program`);
  assert.deepEqual(t.program.issues, [], what);
};
const at = (state: CellState, station: string) => [...state.objects.values()].filter((o) => o.location === station).length;

test("one sentence builds a whole cell: stations, where they go and what is on them", () => {
  const { turns, cell } = talk(["new cell with a UR10e, a conveyor with 6 red boxes at the back, two pallets on the left, a bin on the right and a table with 6 billets in front"]);
  assert.deepEqual(turns[0].refused, []);
  assert.equal(cell.arm, "UR10e");
  assert.deepEqual(cell.stations.map((s) => s.kind), ["conveyor", "pallet", "pallet", "bin", "table"]);
  const [belt, a, b, bin, table] = cell.stations;
  assert.ok(belt.center[1] < 0 && a.center[0] < 0 && b.center[0] < 0 && bin.center[0] > 0 && table.center[1] > 0, "each on the side asked for");
  assert.equal(cell.objects.filter((o) => o.location === belt.id && o.kind === "box" && o.color === "red").length, 6);
  assert.equal(cell.objects.filter((o) => o.location === table.id && o.kind === "billet").length, 6);
});

test("adding to a cell takes several things at once, and leaves 'the table' meaning the one already there", () => {
  const { turns, cell } = talk(["new cell with a UR10e and a table", "add 3 billets to the table", "add a pallet on the left and a bin at the back"]);
  assert.deepEqual(turns.flatMap((t) => t.refused), []);
  assert.deepEqual(cell.stations.map((s) => s.kind), ["table", "pallet", "bin"]);
  assert.equal(cell.objects.length, 3);
});

// The cells Kata lays out are ones its own arm can work: nothing out of reach, nothing in the way.
for (const arm of ["UR3e", "UR5e", "UR10e", "UR16e", "UR20", "UR30"]) {
  test(`a ${arm} cell built from a sentence runs without a collision or a reach problem`, () => {
    const small = arm === "UR3e" || arm === "UR5e";
    const { turns, cell, state } = talk(
      small
        ? [`new cell with a ${arm}, a table with 4 billets on the right, a machine on the left and a bin in front`, "tend the machine", "move the billets to the bin"]
        : [`new cell with a ${arm}, a conveyor with 3 boxes in front, a pallet on the left and a pallet on the right`, "palletize the boxes onto pallet a", "move them to pallet b"],
    );
    assert.deepEqual(turns[0].refused, []);
    assert.equal(cell.arm, arm);
    clean(turns[1], "first job");
    clean(turns[2], "second job");
    // A small arm's bin is a small bin: it takes what fits and the rest stay put.
    if (small) assert.ok(at(state, "bin_1") >= 2);
    else assert.equal(at(state, "pallet_b"), 3);
  });
}

test("a station is laid out for what is put on it, and grows to hold the number asked for", () => {
  const { turns, cell } = talk(["new cell with a UR10e and a table in front", "add 3 crates to the table", "add a pallet on the left", "add 12 boxes to the pallet"]);
  assert.deepEqual(turns.flatMap((t) => t.refused), []);
  const [table, pallet] = cell.stations;
  assert.ok(table.accepts.includes("crate"));
  assert.equal(cell.objects.filter((o) => o.kind === "crate").length, 3);
  assert.equal(cell.objects.filter((o) => o.kind === "box" && o.location === pallet.id).length, 12);
  assert.match(turns[1].applied[0], /3 crates/);
  assert.match(turns[3].applied[0], /12 boxes/);
});

test("a station that can't go on the side asked for goes as near as it can, and says so", () => {
  const { turns, cell } = talk(["add a pallet on the left"]);
  assert.equal(cell.stations.length, DEFAULT_CELL.stations.length + 1);
  assert.match(turns[0].applied[0], /no room for it on the left/);
});

test("'them' and 'it' mean what is not yet where it is going, and 'the red box' is one box", () => {
  const { turns, state } = talk(["new cell with a UR10e, a table with 4 billets on the right and a pallet on the left", "move all the billets to the pallet", "put them back on the table", "move the billet to the pallet"]);
  clean(turns[1], "there");
  clean(turns[2], "back");
  clean(turns[3], "one");
  assert.equal(at(state, "pallet_a"), 1);
  assert.equal(at(state, "table_1"), 3);

  const demo = talk(["move the red box to pallet A"]);
  clean(demo.turns[0], "one red box");
  assert.match(demo.turns[0].reply, /1 red box\b/);
});

test("tending takes the raw parts from wherever they are when no table holds any", () => {
  const { turns, state } = talk([
    "new cell with a UR10e, a pallet on the right and a machine on the left",
    "add 6 billets to the pallet",
    "tend the machine",
    "add a table in front",
    "tend the machine",
  ]);
  assert.deepEqual(turns.flatMap((t) => t.refused), []);
  // Stacked on the pallet, with nowhere else for a finished part to go: it asks rather than burying the next raw one.
  assert.equal(turns[2].program, null);
  assert.match(turns[2].question ?? "", /stacked/);
  clean(turns[4], "tending from a stack onto the new table");
  assert.equal(at(state, "table_1"), 6);
});

test("a tall machine between two stations is gone round, not through", () => {
  const { turns } = talk([
    "new cell with a UR5e, a table with 4 billets on the right and a pallet on the left",
    "add a machine at the back",
    "move all the billets to the pallet",
    "put them back on the table",
  ]);
  clean(turns[2], "across");
  clean(turns[3], "and back");
});

test("a collision says what would touch what", () => {
  // The demo cell is laid out for a UR10e; a UR30's forearm is too thick for it.
  const { turns } = talk(["use a UR30", "Run production."]);
  const issue = turns[1].program!.issues.find((i) => i.kind === "collision");
  assert.ok(issue, "a collision");
  assert.match(issue.detail, /: the \w+( \w+)? and [\w ]+$/);
  assert.match(describeIssue(issue, "en"), /would touch/);
});

test("jobs joined by 'then' are planned in turn, each against what the last one left", () => {
  const { turns, state } = talk([
    "new cell with a UR5e, a table with 4 billets on the right, a machine at the back and a pallet on the left",
    "tend the machine, then move all the billets to the pallet",
  ]);
  clean(turns[1], "tend, then move");
  assert.match(turns[1].reply, /Tending machine 1.* Then: Moving 4 billets to pallet A/);
  assert.equal(at(state, "pallet_a"), 4);
  assert.ok([...state.objects.values()].every((o) => o.finished), "all four were machined first");

  const demo = talk(["move the red boxes to pallet A, then put the blue boxes on pallet B, then reject the damaged boxes"]);
  clean(demo.turns[0], "three jobs");
  assert.equal(demo.turns[0].program!.final.describe().objects.filter((o) => o.at === "reject_bin").length, 1);

  // A job that picks its parts as it runs can only come last: the rest is asked for again.
  const loop = talk(["Run production, then tend the CNC"]);
  assert.match(loop.turns[0].reply, /Say the rest once that is done/);
});

test("a cell's own parts, signals, waypoints and name can be given in words", () => {
  const { turns, cell, state } = talk([
    "new cell with a UR10e, a table in front and a pallet on the left",
    "add a part called bracket, 80 x 40 x 120 mm, 0.5 kg",
    "add 6 brackets to the table",
    "add an input called door open on pin 3",
    "add an output called lamp",
    "add an input called part_damaged that means damaged",
    "add a waypoint called safe at 400, 300, 200 mm",
    "rename the cell to Bracket line 2",
    "move the brackets to the pallet",
  ]);
  assert.deepEqual(turns.flatMap((t) => t.refused), []);
  assert.equal(cell.name, "Bracket line 2");
  assert.deepEqual(cell.parts?.bracket, { w: 0.08, h: 0.04, d: 0.12, kg: 0.5 });
  assert.deepEqual(cell.signals, [
    { name: "door_open", dir: "in", pin: 3 },
    { name: "lamp", dir: "out", pin: 2 },
    { name: "part_damaged", dir: "in", pin: 2, means: { condition: "damaged" } },
  ]);
  assert.deepEqual(cell.waypoints, [{ name: "safe", at: [0.4, 0.3, 0.2] }]);
  // The pallet was there before the part was defined, and takes it all the same.
  clean(turns[8], "moving the new part");
  assert.equal(at(state, "pallet_a"), 6);
});
