import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan } from "../src/shared/plan.ts";
import { ARMS } from "../src/studio/arms.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, KINDS, LOCATIONS, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { PAYLOAD_KG, REACH, currentArm, forward, solveIK } from "../src/studio/kinematics.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;

/** Run a test with a cell loaded, and always put cell 1 (and the UR10e) back. */
function withCell(def: CellDefinition, fn: () => void): void {
  loadCell(def);
  try {
    fn();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

test("loading a cell loads its arm, and cell 1 is a UR10e", () => {
  assert.equal(currentArm().model, "UR10e");
  withCell(BENCH_CELL, () => {
    assert.equal(currentArm().model, "UR3e");
    assert.equal(REACH, ARMS.UR3e.reach);
    assert.equal(PAYLOAD_KG, ARMS.UR3e.payload);
  });
  assert.equal(REACH, 1.3);
});

test("UR3e: forward(solveIK(p)) returns p across its workspace, and nothing beyond its reach", () => {
  withCell(BENCH_CELL, () => {
    let solved = 0;
    for (let x = -0.45; x <= 0.45; x += 0.15) {
      for (let z = -0.45; z <= 0.45; z += 0.15) {
        for (const y of [-0.2, 0, 0.15]) {
          const q = solveIK({ x, y, z, yaw: 0.4 });
          if (!q) continue;
          solved++;
          const p = forward(q);
          assert.ok(close(p.x, x) && close(p.y, y) && close(p.z, z), `position mismatch at ${x},${y},${z}`);
        }
      }
    }
    assert.ok(solved > 20, `only ${solved} poses solved`);
    assert.equal(solveIK({ x: REACH + 0.1, y: 0, z: 0, yaw: 0 }), null);
  });
});

test("every slot in the bench cell is reachable, to pick and to carry over the cell", () => {
  withCell(BENCH_CELL, () => {
    const h = KINDS.billet.h;
    for (const loc of LOCATIONS) {
      for (let slot = 0; slot < loc.slots; slot++) {
        const [x, y, z] = CellState.centreAt(loc.id, slot, 0, "billet");
        assert.ok(solveIK({ x, y: y + h / 2, z, yaw: 0 }), `${loc.id} slot ${slot} unreachable`);
        assert.ok(solveIK({ x, y: CellState.initial().highestTop() + h + 0.08, z, yaw: 0 }), `${loc.id} slot ${slot} unreachable carrying`);
      }
    }
  });
});

test("the UR3e tends the CNC on the bench without issues", () => {
  withCell(BENCH_CELL, () => {
    const start = CellState.initial();
    const plan = validatePlan(planOffline("Tend the CNC: machine all the billets.", start.describe()), start.describe(), "offline");
    assert.ok(plan.steps.some((s) => s.op === "machine"), "the plan machines something");
    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, []);
    assert.ok([...program.final.objects.values()].every((o) => o.finished));
  });
});

test("the UR3e refuses a box over its payload", () => {
  const withBox: CellDefinition = {
    ...BENCH_CELL,
    stations: [...BENCH_CELL.stations, { id: "box_shelf", kind: "table", label: "Box shelf", center: [0.05, -0.3], size: [0.3, 0.24], surface: -0.25, maxLayers: 1, accepts: ["box"], slots: [[0.05, -0.3]] }],
    objects: [...BENCH_CELL.objects, { id: "box_1", kind: "box", color: "red", location: "box_shelf", slot: 0, layer: 0 }],
  };
  withCell(withBox, () => {
    const start = CellState.initial();
    assert.equal(start.describe().robot.payload_kg, 2.1); // 3 kg rated, less the 0.9 kg gripper
    assert.match(start.describe().robot.name, /UR3e/);
    const plan = validatePlan(
      { reply: "", language: "en", question: null, max_speed_mm_s: 250, steps: [{ op: "pick", object: "box_1" }, { op: "place", location: "done_tray" }, { op: "home" }] },
      start.describe(),
      "ai",
    );
    assert.ok(buildProgram(plan, start).issues.some((i) => i.kind === "payload"));
  });
});
