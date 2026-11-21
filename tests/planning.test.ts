import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { CellState } from "../src/studio/cell.ts";
import { EXAMPLES } from "../src/studio/i18n.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { recorded } from "./plans.ts";
import { UNDO, planUndo } from "../src/studio/undo.ts";
import { toURScript } from "../src/studio/urscript.ts";

const scene = () => CellState.initial().describe();
/** The recorded plan for an instruction, validated against the cell as it stands. */
const recordedPlan = (instruction: string, state = CellState.initial()) =>
  validatePlan(recorded(instruction, state.describe()), state.describe(), "local");
const aiPlan = (steps: unknown[]): Plan =>
  validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps }, scene(), "ai");
const where = (state: CellState, id: string) => {
  const o = state.get(id)!;
  return [o.location, o.slot, o.layer];
};

test("validatePlan drops unknown ids and unpaired steps, keeps a last pick to hold, and ends at home", () => {
  const plan = validatePlan(
    {
      reply: "ok",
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
    // A plan may end holding a part: "pick up the blue box and hold it".
    { op: "pick", object: "box_b1" },
    { op: "home" },
  ]);
  assert.equal(plan.max_speed_mm_s, 1000);
});

test("validatePlan clamps machine cycles and drops them while holding", () => {
  const plan = aiPlan([
    { op: "machine", seconds: 99 },
    { op: "pick", object: "billet_1" },
    { op: "machine", seconds: 3 },
    { op: "place", location: "cnc" },
  ]);
  assert.deepEqual(plan.steps.map((s) => s.op), ["machine", "pick", "place", "home"]);
  assert.deepEqual(plan.steps[0], { op: "machine", seconds: 20 });
});

test("every example chip's recorded plan simulates cleanly", () => {
  for (const text of EXAMPLES) {
    if (UNDO.test(text)) continue;
    const start = CellState.initial();
    const plan = recordedPlan(text, start);
    assert.ok(plan.steps.length > 0 || plan.question || plan.reply, `${text} produced nothing`);
    if (plan.steps.length > 0) {
      const program = buildProgram(plan, start);
      assert.deepEqual(program.issues, [], `${text} ${JSON.stringify(program.issues)}`);
    }
  }
});

test("stacking three high puts all three red boxes in one column", () => {
  const start = CellState.initial();
  const program = buildProgram(recordedPlan("Stack the red boxes on pallet A, three high.", start), start);
  const layers = [...program.final.objects.values()].filter((o) => o.location === "pallet_a").map((o) => [o.slot, o.layer]);
  assert.deepEqual(layers.sort(), [[0, 0], [0, 1], [0, 2]]);
});

test("a follow-up plan works from the new cell state, and the fragile box ends on top", () => {
  const start = CellState.initial();
  const after = buildProgram(recordedPlan("Stack the red boxes on pallet A, three high.", start), start).final;
  const program = buildProgram(recordedPlan("Move everything to pallet B.", after), after);
  assert.deepEqual(program.issues, []);
  const onB = [...program.final.objects.values()].filter((o) => o.location === "pallet_b");
  assert.equal(onB.length, 6); // five boxes plus the crate that was already there
  const fragile = program.final.get("box_y1")!;
  assert.ok(program.final.isTopmost("box_y1"));
  assert.equal(fragile.location, "pallet_b");
});

test("tending the CNC machines every billet and returns it to its nest", () => {
  const start = CellState.initial();
  const plan = recordedPlan("Tend the CNC: machine all the billets.", start);
  assert.equal(plan.steps.filter((s) => s.op === "machine").length, 4);
  const program = buildProgram(plan, start);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  for (const id of ["billet_1", "billet_2", "billet_3", "billet_4"]) {
    const b = program.final.get(id)!;
    assert.equal(b.finished, true);
    assert.deepEqual(where(program.final, id), where(start, id));
  }
  const script = toURScript(program, { instruction: "tend", generatedAt: new Date(0) });
  assert.match(script, /CNC cycle start/);
  // The vacuum gripper (1.4 kg, 70 mm out) plus a 1.2 kg billet held by its top, 230 mm out at its centre.
  assert.match(script, /set_payload\(2\.60, \[0\.000, 0\.000, 0\.144\]\)/);
});

test("tending two parts machines just two", () => {
  const plan = recordedPlan("Machine two billets in the CNC.");
  assert.equal(plan.steps.filter((s) => s.op === "machine").length, 2);
});

test("sorting by colour gives each colour its own stack and bins the damaged box", () => {
  const start = CellState.initial();
  const program = buildProgram(recordedPlan("Sort the boxes by colour.", start), start);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  const f = program.final;
  // Red and blue on their pallets' far corners, yellow at the far end of pallet A's front row.
  for (const id of ["box_r1", "box_r2", "box_r3"]) assert.deepEqual(where(f, id).slice(0, 2), ["pallet_a", 3]);
  assert.deepEqual(where(f, "box_y1").slice(0, 2), ["pallet_a", 1]);
  assert.deepEqual(where(f, "box_b1").slice(0, 2), ["pallet_b", 3]);
  assert.equal(f.get("box_b2")!.location, "reject_bin");
});

test("sorting untangles a mixed stack through the conveyor", () => {
  let state = CellState.initial();
  state = buildProgram(recordedPlan("Move all the boxes to pallet A, four high.", state), state).final;
  const program = buildProgram(recordedPlan("Sort the boxes by colour.", state), state);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  for (const id of ["box_r1", "box_r2", "box_r3"]) assert.deepEqual(where(program.final, id).slice(0, 2), ["pallet_a", 3]);
  assert.deepEqual(where(program.final, "box_b1").slice(0, 2), ["pallet_b", 3]);
});

test("the crate is over the payload: the simulator refuses", () => {
  const program = buildProgram(aiPlan([{ op: "pick", object: "crate_1" }, { op: "place", location: "pallet_a" }]), CellState.initial());
  assert.equal(program.issues[0]?.kind, "payload");
});

test("objects only go where they fit", () => {
  const program = buildProgram(aiPlan([{ op: "pick", object: "box_r1" }, { op: "place", location: "cnc" }]), CellState.initial());
  assert.equal(program.issues[0]?.kind, "fit");
});

test("nothing is stacked on a fragile box, and carrying one slows the arm", () => {
  const start = CellState.initial();
  const plan = aiPlan([
    { op: "pick", object: "box_y1" },
    { op: "place", location: "pallet_a", slot: 0 },
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 0 },
  ]);
  const program = buildProgram(plan, start);
  assert.equal(program.issues[0]?.kind, "fragile");
  assert.ok(program.notes.includes("fragile_slow"));
});

test("damaged boxes go to the reject bin on request", () => {
  const start = CellState.initial();
  const plan = recordedPlan("Reject the damaged boxes.", start);
  const program = buildProgram(plan, start);
  assert.deepEqual(program.issues, []);
  assert.equal(program.final.get("box_b2")!.location, "reject_bin");
});

test("undo puts everything back where it was", () => {
  const start = CellState.initial();
  const after = buildProgram(recordedPlan("Stack the red boxes on pallet A, three high.", start), start).final;
  const undo = planUndo(start, after);
  const program = buildProgram(undo, after);
  assert.deepEqual(program.issues, []);
  for (const id of start.objects.keys()) assert.deepEqual(where(program.final, id), where(start, id));
  assert.equal(planUndo(start, start).steps.length, 0);
});

test("picking from under a stack is reported, not simulated", () => {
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
