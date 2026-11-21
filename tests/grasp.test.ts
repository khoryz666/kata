import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, extentsOf, loadCell, partQuat, type CellDefinition } from "../src/studio/cell.ts";
import { axesFromQuat, axesOf, quatFromAxes, snapRest, type V3 } from "../src/studio/kinematics.ts";
import { buildProgram, type Program } from "../src/studio/motion.ts";
import { toURScript } from "../src/studio/urscript.ts";

const FINGERS: CellDefinition = { ...DEFAULT_CELL, gripper: "fingers" };

/** Runs steps in a cell; with `only`, every other object is taken out first, for room. */
function run(cell: CellDefinition, steps: unknown[], only?: string[]): { plan: Plan; program: Program; start: CellState } {
  loadCell(cell);
  const start = CellState.initial();
  if (only) for (const id of [...start.objects.keys()]) if (!only.includes(id)) start.objects.delete(id);
  const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: 500, steps }, start.describe(), "ai");
  return { plan, program: buildProgram(plan, start), start };
}

const clean = (program: Program) => assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
/** Which way the part's own top faces now. */
const ownUp = (program: Program, id: string): V3 => axesFromQuat(partQuat(program.final.get(id)!))[1];

test("a part's resting orientation snaps to the nearest face down, keeping its heading", () => {
  let seed = 3;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
  for (let i = 0; i < 200; i++) {
    const a: V3 = [rnd(), rnd(), rnd()];
    const b: V3 = [rnd(), rnd(), rnd()];
    const n = Math.hypot(...a);
    const x: V3 = [a[0] / n, a[1] / n, a[2] / n];
    const d = b[0] * x[0] + b[1] * x[1] + b[2] * x[2];
    const yr: V3 = [b[0] - d * x[0], b[1] - d * x[1], b[2] - d * x[2]];
    const m = Math.hypot(...yr);
    const y: V3 = [yr[0] / m, yr[1] / m, yr[2] / m];
    const z: V3 = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]];
    const rest = snapRest(quatFromAxes(x, y, z));
    const axes = rest.turn ? axesFromQuat(rest.turn) : null;
    // Exactly one of its own axes stands vertical, and it is a proper rotation.
    if (axes) {
      assert.equal(axes.filter((v) => Math.abs(Math.abs(v[1]) - 1) < 1e-9).length, 1);
      const det = axes[0][0] * (axes[1][1] * axes[2][2] - axes[1][2] * axes[2][1]) - axes[0][1] * (axes[1][0] * axes[2][2] - axes[1][2] * axes[2][0]) + axes[0][2] * (axes[1][0] * axes[2][1] - axes[1][1] * axes[2][0]);
      assert.ok(Math.abs(det - 1) < 1e-9);
    } else assert.ok(y[1] > 0, "upright only when its own top was the most nearly up");
  }
});

test("the usual pick holds the part by its top, as before: no hold recorded, payload straight down the tool", () => {
  const { program } = run(DEFAULT_CELL, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }]);
  clean(program);
  const grip = program.segments.find((s) => s.kind === "grip")!;
  assert.ok(grip.kind === "grip" && grip.hold === undefined);
  const payload = program.commands.find((c) => c.kind === "payload" && c.part > 0)!;
  assert.ok(payload.kind === "payload" && payload.cog[0] === 0 && payload.cog[1] === 0);
});

test("a billet is taken from the side, the gripper level, and set down in the bin", () => {
  const { program } = run(FINGERS, [{ op: "pick", object: "billet_1", approach: "side" }, { op: "place", location: "reject_bin" }], ["billet_1"]);
  clean(program);
  // The approach and grip are made with the tool level, closing across the billet.
  const grip = program.segments.findIndex((s) => s.kind === "grip");
  const before = program.segments.slice(0, grip).filter((s) => s.kind === "movel").at(-1)!;
  assert.ok(before.kind === "movel" && before.to.axes && Math.abs(axesOf(before.to).a[1]) < 1e-9, "the tool is level when it closes");
  assert.equal(program.final.get("billet_1")!.location, "reject_bin");
  const script = toURScript(program, { instruction: "side", generatedAt: new Date(0) });
  assert.match(script, /part_check\("billet_1"\)/);
});

test("from the front, the gripper comes in moving towards the back", () => {
  const { program } = run(FINGERS, [{ op: "pick", object: "billet_1", approach: "front" }, { op: "place", location: "parts_table", slot: 3 }], ["billet_1"]);
  clean(program);
  const grip = program.segments.findIndex((s) => s.kind === "grip");
  const before = program.segments.slice(0, grip).filter((s) => s.kind === "movel").at(-1)!;
  assert.ok(before.kind === "movel");
  const a = axesOf(before.to).a;
  assert.ok(a[2] < -0.99, `approach ${a}`);
});

test("a box is laid on its side and stood back up, on the same spot", () => {
  const { program } = run(DEFAULT_CELL, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 1 },
    { op: "flip", object: "box_r1", to: "on_side" },
  ]);
  clean(program);
  const box = program.final.get("box_r1")!;
  assert.deepEqual([box.location, box.slot, box.layer], ["pallet_a", 1, 0]);
  assert.ok(Math.abs(ownUp(program, "box_r1")[1]) < 1e-9, "its own top faces sideways");
  assert.equal(program.final.describe().objects.find((o) => o.id === "box_r1")!.lying, "on its side");
  // It stands on a side now, so it is as tall as that side is wide.
  assert.ok(Math.abs(extentsOf(box)[1] - 0.18) > 1e-3);

  const back = run(DEFAULT_CELL, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 1 },
    { op: "flip", object: "box_r1", to: "on_side" },
    { op: "flip", object: "box_r1", to: "upright" },
  ]);
  clean(back.program);
  const up = back.program.final.get("box_r1")!;
  assert.equal(up.turn, undefined, "upright again is a plain heading");
  assert.ok(ownUp(back.program, "box_r1")[1] > 0.999);
});

test("a box is turned upside down and back", () => {
  const { program } = run(DEFAULT_CELL, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 1 },
    { op: "flip", object: "box_r1" },
  ]);
  clean(program);
  assert.ok(ownUp(program, "box_r1")[1] < -0.999, "upside down");
  assert.equal(program.final.describe().objects.find((o) => o.id === "box_r1")!.lying, "upside down");
  const back = run(DEFAULT_CELL, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 1 },
    { op: "flip", object: "box_r1" },
    { op: "flip", object: "box_r1", to: "upright" },
  ]);
  clean(back.program);
  assert.ok(ownUp(back.program, "box_r1")[1] > 0.999);
});

test("a box on its side carries the next one at its own height", () => {
  const { program } = run(DEFAULT_CELL, [
    { op: "pick", object: "box_r1" },
    { op: "place", location: "pallet_a", slot: 1 },
    { op: "flip", object: "box_r1", to: "on_side" },
    { op: "pick", object: "box_b1" },
    { op: "place", location: "pallet_a", slot: 1 },
  ]);
  clean(program);
  const under = program.final.get("box_r1")!;
  const top = program.final.get("box_b1")!;
  assert.equal(top.layer, 1);
  const lowY = program.final.centre("box_r1")[1] - extentsOf(under)[1] / 2;
  const topY = program.final.centre("box_b1")[1] - extentsOf(top)[1] / 2;
  assert.ok(Math.abs(topY - (lowY + extentsOf(under)[1])) < 1e-9, "the upper box sits on the lower one's real height");
});

test("a part too thin for the wrist to lay on its side is reported, not faked", () => {
  // A billet is 90 mm thick: a level tool's wrist, about as wide, would have to sit in the table.
  const { program } = run(FINGERS, [{ op: "flip", object: "billet_4", to: "on_side" }], ["billet_4"]);
  // A collision blocks the program: it is shown, never exported or approved.
  assert.ok(program.issues.some((i) => i.kind === "collision" && /table/i.test(i.detail)), JSON.stringify(program.issues));
});

test("flip refuses while the gripper holds something", () => {
  const { plan } = run(DEFAULT_CELL, [{ op: "pick", object: "box_r1" }, { op: "flip", object: "box_b1" }]);
  assert.ok(plan.refused?.some((r) => r.startsWith("flip")));
});
