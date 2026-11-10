import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell, validateCell, type CellDefinition } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";

// Two tables a quarter turn apart with a post between them that is too tall to carry anything over.
const posted = (post: boolean): CellDefinition => ({
  v: 1,
  name: "Post",
  description: "Two tables with a tall post between them.",
  stations: [
    { id: "a", kind: "table", label: "Table A", center: [0.85, 0], size: [0.4, 0.4], surface: -0.15, grid: [1, 1], maxLayers: 1, accepts: ["billet"] },
    { id: "b", kind: "table", label: "Table B", center: [0, 0.85], size: [0.4, 0.4], surface: -0.15, grid: [1, 1], maxLayers: 1, accepts: ["billet"] },
    ...(post ? [{ id: "post", kind: "bin" as const, label: "Post", center: [0.62, 0.62] as [number, number], size: [0.12, 0.12] as [number, number], surface: -0.5, wallTop: 1.45, grid: [1, 1] as [number, number], maxLayers: 1, accepts: ["billet"] }] : []),
  ],
  objects: [{ id: "billet_1", kind: "billet", location: "a", slot: 0, layer: 0 }],
});

function run(def: CellDefinition) {
  assert.deepEqual(validateCell(def).errors, []);
  loadCell(def);
  try {
    const start = CellState.initial();
    const plan = validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "pick", object: "billet_1" }, { op: "place", location: "b" }, { op: "home" }] }, start.describe(), "ai");
    return buildProgram(plan, start);
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

test("with nothing in the way the arm swings straight across", () => {
  const program = run(posted(false));
  assert.deepEqual(program.issues, []);
  assert.ok(!program.notes.includes("rerouted"));
});

test("a post too tall to go over is gone round, not reported", () => {
  const program = run(posted(true));
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  assert.ok(program.notes.includes("rerouted"));
  assert.equal(program.final.get("billet_1")?.location, "b");
});

test("carry height follows what is under the route, not the tallest thing in the cell", () => {
  // The post stands well away from the path between the tables: it no longer lifts every move.
  const far = posted(true);
  far.stations[2] = { ...far.stations[2], center: [-0.8, -0.8] };
  const program = run(far);
  assert.deepEqual(program.issues, []);
  const top = Math.max(...program.path.map((p) => p[1]));
  assert.ok(top < 0.6, `the path rose to ${top.toFixed(2)} m`);
});
