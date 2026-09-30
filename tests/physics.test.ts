import { test, before } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, FLOOR_Y } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";
import { initPhysics } from "../src/studio/physics.ts";

before(async () => {
  assert.equal(await initPhysics(), true);
});

const run = (text: string, state = CellState.initial()) => {
  const plan = validatePlan(planOffline(text, state.describe()), state.describe(), "offline");
  return buildProgram(plan, state);
};

test("a thrown box flies, lands, tumbles and comes to rest on the floor", () => {
  const program = run("Throw this box like a baseball.");
  assert.deepEqual(program.issues, []);
  const seg = program.segments.find((s) => s.kind === "throw");
  assert.ok(seg && seg.kind === "throw" && seg.frames && seg.frames.length > 30, "recorded flight");
  const box = [...program.final.objects.values()].find((o) => o.location === "floor")!;
  const [x, y, z] = box.pose!;
  assert.ok(y > FLOOR_Y && y < FLOOR_Y + 0.25, `rests on the floor, y=${y}`);
  assert.ok(Math.hypot(x, z) > 2, "well out of the cell");
});

test("launched boxes collide instead of passing through each other", () => {
  const program = run("Launch them into the air!");
  assert.deepEqual(program.issues, []);
  const loose = [...program.final.objects.values()].filter((o) => o.location === "floor");
  assert.equal(loose.length, 6);
  for (let i = 0; i < loose.length; i++)
    for (let j = i + 1; j < loose.length; j++) {
      const [a, b] = [loose[i].pose!, loose[j].pose!];
      assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 0.12, `${loose[i].id} and ${loose[j].id} overlap`);
    }
  for (const o of loose) assert.ok(o.pose![1] > FLOOR_Y, `${o.id} fell through the floor`);
});

test("a lob at the bin is a real shot: it ends up at rest somewhere sensible", () => {
  const program = run("Throw the yellow box into the reject bin.");
  assert.deepEqual(program.issues, []);
  const box = program.final.get("box_y1")!;
  const where = program.final.describe().objects.find((o) => o.id === "box_y1")!.at;
  assert.ok(["reject_bin", "floor"].includes(where), where);
  assert.ok(box.pose![1] > FLOOR_Y);
});

test("a box lying on its side can't be picked up again", () => {
  const state = run("Throw this box like a baseball.").final;
  const loose = [...state.objects.values()].find((o) => o.location === "floor")!;
  loose.pose = [0.6, FLOOR_Y + 0.13, 0.9, Math.SQRT1_2, 0, 0, Math.SQRT1_2]; // tipped over, in reach
  const plan = validatePlan(
    { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "pick", object: loose.id }, { op: "place", location: "pallet_a" }] },
    state.describe(),
    "ai",
  );
  assert.equal(buildProgram(plan, state).issues[0]?.kind, "blocked");
});
