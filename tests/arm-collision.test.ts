import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { armBoxes, orientedOverlaps, solveIK } from "../src/studio/kinematics.ts";
import { buildProgram, payloadCommand } from "../src/studio/motion.ts";
import { trapezoid, progress } from "../src/studio/profile.ts";

function withCell(def: CellDefinition, fn: () => void): void {
  loadCell(def);
  try {
    fn();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

test("the link boxes follow the arm: reaching out moves the wrist boxes out with the fingertip", () => {
  const near = armBoxes(solveIK({ x: 0.5, y: 0.2, z: 0, yaw: 0 })!);
  const far = armBoxes(solveIK({ x: 1.0, y: 0.2, z: 0, yaw: 0 })!);
  const wrist = (b: ReturnType<typeof armBoxes>) => b.find((l) => l.link === "wrist3")!.c[0];
  assert.ok(wrist(far) - wrist(near) > 0.4, `${wrist(near)} -> ${wrist(far)}`);
  // The wrist sits above the fingertip (the tool points down).
  assert.ok(near.find((l) => l.link === "wrist3")!.c[1] > 0.2);
});

test("a wall in the forearm's way is a collision even when the gripper and part clear it", () => {
  // A tall, thin wall halfway out to an infeed table, beside the gripper's straight-down path
  // but in the forearm's: the old fingertip-and-gripper check would have passed this plan.
  const walled: CellDefinition = {
    ...BENCH_CELL,
    stations: [
      ...BENCH_CELL.stations,
      { id: "fence", kind: "bin", label: "Fence", center: [0.16, -0.13], size: [0.03, 0.26], surface: -0.36, wallTop: 0.05, maxLayers: 1, accepts: ["billet"], slots: [[0.16, -0.13]] },
    ],
  };
  withCell(walled, () => {
    const start = CellState.initial();
    const plan = validatePlan(
      { language: "en", reply: "", question: null, max_speed_mm_s: 250, steps: [{ op: "pick", object: "billet_1" }, { op: "place", location: "done_tray" }, { op: "home" }] },
      start.describe(),
      "offline",
    );
    const program = buildProgram(plan, start);
    assert.ok(program.issues.some((i) => i.kind === "collision"), JSON.stringify(program.issues));
  });
});

test("the oriented-box test separates and overlaps where it should", () => {
  const box = { link: "forearm" as const, c: [0, 0, 0] as [number, number, number], axes: [[Math.SQRT1_2, Math.SQRT1_2, 0], [-Math.SQRT1_2, Math.SQRT1_2, 0], [0, 0, 1]] as [[number, number, number], [number, number, number], [number, number, number]], half: [0.1, 0.1, 0.1] as [number, number, number] };
  // Turned 45°, its corner reaches 0.141 along x.
  assert.ok(orientedOverlaps(box, [0.13, -0.01, -0.01], [0.2, 0.01, 0.01]));
  assert.ok(!orientedOverlaps(box, [0.15, -0.01, -0.01], [0.2, 0.01, 0.01]));
});

test("moves take their real time: a 1 m move at 0.5 m/s and 0.8 m/s² takes 2.625 s, not 2 s", () => {
  const p = trapezoid(1, 0.5, 0.8);
  assert.equal(p.duration, 2.625);
  assert.equal(progress(p, p.duration / 2), 0.5);
  // Too short to reach full speed: a triangle.
  const short = trapezoid(0.05, 0.5, 0.8);
  assert.equal(short.duration, 2 * Math.sqrt(0.05 / 0.8));
});

test("the payload counts the gripper and puts the part's centre of gravity below the flange", () => {
  const empty = payloadCommand(null);
  assert.equal(empty.kg, 1.4);
  assert.deepEqual(empty.cog, [0, 0, 0.07]);
  const box = payloadCommand("box");
  // 1.4 kg gripper at 70 mm, 4.5 kg box held by its top with its centre 160 + 90 mm out.
  assert.equal(box.kg, 5.9);
  assert.equal(box.part, 4.5);
  assert.equal(box.cog[2], Math.round(((1.4 * 0.07 + 4.5 * 0.25) / 5.9) * 1000) / 1000);
});
