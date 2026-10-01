import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CellState,
  DEFAULT_CELL,
  FIXTURES,
  LOCATIONS,
  LOCATION_BY_ID,
  loadCell,
  stationSlots,
  type CellDefinition,
} from "../src/studio/cell.ts";
import { validatePlan } from "../src/shared/plan.ts";
import { buildProgram } from "../src/studio/motion.ts";

const round = (n: number) => Math.round(n * 1e6) / 1e6;
const boxes = () => FIXTURES.map((a) => [...a.min, ...a.max].map(round));

test("the demo cell's generated collision geometry equals the original hand-written list", () => {
  loadCell(DEFAULT_CELL);
  const F = -0.6;
  const slab = (cx: number, cz: number, sx: number, sz: number, y0: number, y1: number) =>
    [cx - sx / 2, y0, cz - sz / 2, cx + sx / 2, y1, cz + sz / 2].map(round);
  const W = 0.03;
  const expected = [
    slab(0.75, -0.72, 3.4, 0.46, F, 0.15),
    slab(0.72, 0.36, 0.62, 0.5, F, -0.45),
    slab(-0.72, 0.36, 0.62, 0.5, F, -0.45),
    slab(0, 0.8, 0.66, 0.34, F, -0.53),
    slab(0, 0.8 - 0.17, 0.66, W, F, -0.12),
    slab(0, 0.8 + 0.17, 0.66, W, F, -0.12),
    slab(-0.33, 0.8, W, 0.34, F, -0.12),
    slab(0.33, 0.8, W, 0.34, F, -0.12),
    slab(0.8, -0.2, 0.44, 0.44, F, -0.15),
    slab(-0.86, -0.2, 0.56, 0.52, F, -0.1),
    slab(-0.86, -0.2 - 0.26, 0.56, W, -0.1, 0.2),
    slab(-0.86, -0.2 + 0.26, 0.56, W, -0.1, 0.2),
    slab(-0.86 - 0.28, -0.2, W, 0.52, -0.1, 0.2),
    slab(-0.86 + 0.28, -0.2, W, 0.52, -0.1, 0.2),
    slab(0, 0, 0.36, 0.36, F, 0),
  ];
  assert.deepEqual(boxes(), expected);
  assert.deepEqual(
    LOCATIONS.map((l) => [l.id, l.slots, l.max_layers]),
    [["conveyor", 6, 1], ["pallet_a", 4, 4], ["pallet_b", 4, 4], ["reject_bin", 2, 2], ["parts_table", 6, 1], ["cnc", 1, 1]],
  );
});

test("grid slots spread evenly over a station's footprint", () => {
  const slots = stationSlots({ id: "p", kind: "pallet", label: "P", center: [1, 0], size: [0.6, 0.4], surface: -0.4, grid: [2, 2], maxLayers: 3, accepts: ["box"] });
  assert.deepEqual(slots.map(([x, z]) => [round(x), round(z)]), [[0.85, -0.1], [1.15, -0.1], [0.85, 0.1], [1.15, 0.1]]);
});

const custom: CellDefinition = {
  v: 1,
  name: "Line 3",
  description: "A table of boxes in front of the robot and one pallet to its left.",
  stations: [
    { id: "infeed", kind: "table", label: "Infeed table", center: [0.55, 0.45], size: [0.6, 0.5], surface: -0.2, grid: [2, 2], maxLayers: 1, accepts: ["box"] },
    { id: "pallet_1", kind: "pallet", label: "Pallet 1", center: [-0.7, 0.3], size: [0.8, 0.6], surface: -0.45, grid: [2, 2], maxLayers: 3, accepts: ["box"] },
  ],
  objects: [
    { id: "box_1", kind: "box", color: "red", location: "infeed", slot: 0, layer: 0 },
    { id: "box_2", kind: "box", color: "blue", location: "infeed", slot: 1, layer: 0 },
  ],
};

test("a custom cell plans and simulates with its own stations", () => {
  loadCell(custom);
  try {
    assert.ok(LOCATION_BY_ID.has("pallet_1") && !LOCATION_BY_ID.has("conveyor"));
    const start = CellState.initial();
    assert.match(start.describe().cell, /Infeed|table of boxes/);
    const plan = validatePlan(
      { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [
        { op: "pick", object: "box_1" }, { op: "place", location: "pallet_1" },
        { op: "pick", object: "box_2" }, { op: "place", location: "pallet_1", slot: 0 },
        { op: "home" },
      ] },
      start.describe(),
      "ai",
    );
    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, []);
    assert.equal(program.final.get("box_2")!.layer, 1);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("a station out of reach is caught by the simulator", () => {
  loadCell({ ...custom, stations: [custom.stations[0], { ...custom.stations[1], center: [-2.2, 0.3] }] });
  try {
    const start = CellState.initial();
    const plan = validatePlan(
      { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "pick", object: "box_1" }, { op: "place", location: "pallet_1" }, { op: "home" }] },
      start.describe(),
      "ai",
    );
    assert.ok(buildProgram(plan, start).issues.some((i) => i.kind === "reach"));
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("validateCell accepts the demo cell and a custom one, and explains what's wrong with bad ones", async () => {
  const { validateCell } = await import("../src/studio/cell.ts");
  assert.deepEqual(validateCell(DEFAULT_CELL).errors, []);
  assert.deepEqual(validateCell(custom).errors, []);
  const bad = validateCell({
    ...custom,
    stations: [
      { ...custom.stations[0], id: "Infeed!" },
      { ...custom.stations[1], kind: "machine" },
      { ...custom.stations[1], id: "far", center: [9, 0] },
    ],
    objects: [{ id: "box_1", kind: "box", location: "nowhere", slot: 0, layer: 0 }],
  });
  assert.equal(bad.cell, null);
  assert.ok(bad.errors.some((e) => /lower-case/.test(e)));
  assert.ok(bad.errors.some((e) => /machine's id must be "cnc"/.test(e)));
  assert.ok(bad.errors.some((e) => /within 3 m/.test(e)));
  assert.ok(bad.errors.some((e) => /doesn't exist/.test(e)));
  const stacked = validateCell({ ...custom, objects: [{ id: "box_1", kind: "box", location: "infeed", slot: 0, layer: 1 }] });
  assert.ok(stacked.errors.some((e) => /no gaps/.test(e)));
});
