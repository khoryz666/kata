import { test } from "node:test";
import assert from "node:assert/strict";
import { BENCH_CELL, CellState, DEFAULT_CELL, KINDS, aabbAt, loadCell, stationFixtures, type Aabb, type CellDefinition } from "../src/studio/cell.ts";
import { gripperBoxes } from "../src/studio/gripper.ts";
import { ARM, currentArm } from "../src/studio/kinematics.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { validatePlan } from "../src/shared/plan.ts";

const overlaps = (a: Aabb, b: Aabb) => [0, 1, 2].every((i) => a.max[i] > b.min[i] + 1e-6 && a.min[i] < b.max[i] - 1e-6);

function withCell(def: CellDefinition, fn: () => void): void {
  loadCell(def);
  try {
    fn();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

// At every slot, the gripper around a part (closed on it, and open to let go or
// before it closes) must miss the station's walls and a part in every other slot.
for (const def of [DEFAULT_CELL, BENCH_CELL]) {
  test(`${def.name}: the open and closed gripper clear neighbouring parts and walls at every slot`, () => {
    withCell(def, () => {
      for (const st of def.stations) {
        if (st.kind === "conveyor") continue; // one box at a time reaches the pick point
        const kind = st.accepts[0];
        const slots = st.slots ?? [];
        slots.forEach((_, slot) => {
          const [x, y, z] = CellState.centreAt(st.id, slot, 0, kind);
          const tip = { x, y: y + KINDS[kind].h / 2 - ARM.grip, z, yaw: 0 };
          const others = slots.map((__, s) => s).filter((s) => s !== slot).map((s) => aabbAt(CellState.centreAt(st.id, s, 0, kind), kind));
          // A wall beside the part counts; the bed under it can't be reached by the fingers.
          const walls = stationFixtures(st).slice(1);
          for (const opening of [KINDS[kind].d, currentArm().gripper.open]) {
            for (const g of gripperBoxes(currentArm(), tip, opening)) {
              for (const o of [...others, ...walls]) assert.ok(!overlaps(g, o), `${st.id} slot ${slot}, opening ${opening}: the gripper hits a neighbour or wall`);
            }
          }
        });
      }
    });
  });
}

test("the gripper's fingers are part of the collision check, not just the fingertip", () => {
  // Two billets side by side across the gripper, 100 mm apart: the fingertip clears the
  // neighbour but an open finger would land inside it, so the plan must be flagged.
  const tight: CellDefinition = {
    ...BENCH_CELL,
    stations: BENCH_CELL.stations.map((st) =>
      st.id === "parts_table" ? { ...st, slots: [[0.22, -0.2], [0.22, -0.1]] as [number, number][] } : st,
    ),
    objects: [
      { id: "billet_1", kind: "billet", location: "parts_table", slot: 0, layer: 0 },
      { id: "billet_2", kind: "billet", location: "parts_table", slot: 1, layer: 0 },
    ],
  };
  withCell(tight, () => {
    const start = CellState.initial();
    const plan = validatePlan(
      { language: "en", reply: "", max_speed_mm_s: 250, steps: [{ op: "pick", object: "billet_1" }, { op: "place", location: "done_tray" }, { op: "home" }] },
      start.describe(),
      "offline",
    );
    const program = buildProgram(plan, start);
    assert.ok(program.issues.some((i) => i.kind === "collision"), JSON.stringify(program.issues));
  });
});
