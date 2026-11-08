import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BENCH_CELL,
  CellState,
  DEFAULT_CELL,
  FIXTURES,
  LOCATIONS,
  LOCATION_BY_ID,
  loadCell,
  machineParts,
  stationSlots,
  stationWallTop,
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
  const box = (x: number, y: number, z: number, hx: number, hy: number, hz: number) =>
    [x - hx, y - hy, z - hz, x + hx, y + hy, z + hz].map(round);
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
    // The CNC: 0.46 m deep, centred at z −0.23.
    slab(-0.86, -0.23, 0.56, 0.46, F, -0.1),
    slab(-0.86, -0.23 - 0.23, 0.56, W, -0.1, 0.2),
    slab(-0.86, -0.23 + 0.23, 0.56, W, -0.1, 0.2),
    slab(-0.86 - 0.28, -0.23, W, 0.46, -0.1, 0.2),
    slab(-0.86 + 0.28, -0.23, W, 0.46, -0.1, 0.2),
    // The CNC's column, spindle head, parked spindle and status light (k = 1, s = 1)
    box(-0.86 - 0.28 - 0.07, -0.1 + 0.375, -0.23, 0.07, 0.475, 0.46 * 0.35),
    box(Math.min(-0.86 - 0.07, -0.86 - 0.28 + 0.05) - 0.12, -0.1 + 0.8, -0.23, 0.12, 0.04, 0.05),
    box(Math.min(-0.86 - 0.07, -0.86 - 0.28 + 0.05) - 0.12 + 0.08, -0.1 + 0.8 - 0.13, -0.23, 0.03, 0.09, 0.03),
    [-0.86 + 0.28 - 0.012 - 0.022, 0.2 + 0.012, -0.23 - 0.23 + 0.012 - 0.022, -0.86 + 0.28 - 0.012 + 0.022, 0.2 + 0.012 + 0.08, -0.23 - 0.23 + 0.012 + 0.022].map(round),
    slab(0, 0, 0.36, 0.36, F, 0),
  ];
  assert.deepEqual(boxes(), expected);
  assert.deepEqual(
    LOCATIONS.map((l) => [l.id, l.slots, l.max_layers]),
    [["conveyor", 6, 1], ["pallet_a", 4, 4], ["pallet_b", 4, 4], ["reject_bin", 2, 2], ["parts_table", 6, 1], ["cnc", 1, 1]],
  );
});

test("no machine part reaches into the vise area, so the gripper can drop straight in", () => {
  for (const cell of [DEFAULT_CELL, BENCH_CELL]) {
    for (const st of cell.stations.filter((s) => s.kind === "machine")) {
      const [cx, cz] = st.center;
      const vise = { min: [cx - 0.06, st.surface, cz - 0.06], max: [cx + 0.06, stationWallTop(st), cz + 0.06] };
      for (const [name, part] of Object.entries(machineParts(st))) {
        const overlaps = [0, 1, 2].every((i) => part.min[i] < vise.max[i] && part.max[i] > vise.min[i]);
        assert.ok(!overlaps, `${cell.name}: ${st.id} ${name} overlaps the vise area`);
      }
    }
  }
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
    // The first box goes where the pallet fills first (its farthest slot); the second is stacked on it by slot.
    const first = start.chooseSlot("pallet_1")!.slot;
    const plan = validatePlan(
      { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [
        { op: "pick", object: "box_1" }, { op: "place", location: "pallet_1" },
        { op: "pick", object: "box_2" }, { op: "place", location: "pallet_1", slot: first },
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

const fed: CellDefinition = {
  v: 1,
  name: "Fed line",
  description: "A conveyor behind the robot brings boxes to the pick position; one pallet to its left.",
  stations: [
    { id: "belt", kind: "conveyor", label: "Belt", center: [0.35, -0.72], size: [1.4, 0.46], surface: 0.15, grid: [4, 1], maxLayers: 1, accepts: ["box"], io: { belt: 2, sensor: "bridge" } },
    { id: "pallet_1", kind: "pallet", label: "Pallet 1", center: [-0.7, 0.3], size: [0.62, 0.5], surface: -0.45, grid: [2, 2], maxLayers: 3, accepts: ["box"] },
  ],
  objects: [
    { id: "belt_1", kind: "box", color: "red", location: "belt", slot: 1, layer: 0 },
    { id: "belt_2", kind: "box", color: "blue", location: "belt", slot: 3, layer: 0 },
  ],
};

test("a robot-run conveyor feeds the front box to the pick position before each pick", async () => {
  const { toURScript } = await import("../src/studio/urscript.ts");
  const { validateCell, feedConveyor } = await import("../src/studio/cell.ts");
  assert.deepEqual(validateCell(fed).errors, []);
  loadCell(fed);
  try {
    const start = CellState.initial();
    const scene = start.describe();
    assert.equal(scene.locations.find((l) => l.id === "belt")?.fed, true);
    const steps = (ids: string[]) =>
      validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [...ids.flatMap((id) => [{ op: "pick", object: id }, { op: "place", location: "pallet_1" }]), { op: "home" }] }, scene, "ai");

    // Picking the back box first is refused: it isn't at the front of the belt.
    assert.ok(buildProgram(steps(["belt_2"]), start).issues.some((i) => /front of the belt/.test(i.detail)));

    const program = buildProgram(steps(["belt_1", "belt_2"]), start);
    assert.deepEqual(program.issues, []);
    const feeds = program.segments.filter((s) => s.kind === "feed");
    assert.equal(feeds.length, 2);
    assert.deepEqual((feeds[0] as { moves: unknown[] }).moves, [{ id: "belt_1", fromSlot: 1, toSlot: 0 }, { id: "belt_2", fromSlot: 3, toSlot: 1 }]);
    const script = toURScript(program, { instruction: "t", generatedAt: new Date(0) });
    assert.match(script, /set_digital_out\(2, True\)/);
    assert.match(script, /while not read_input_boolean_register\(64\):/);
    assert.match(script, /write_output_boolean_register\(64, False\)/);
    assert.equal(script.match(/belt on/g)?.length, 2);

    // Feeding by hand fills the belt from the far end and closes the gaps.
    const s2 = CellState.initial();
    const rides = feedConveyor(s2, "belt", 5, "green");
    assert.deepEqual([...s2.objects.values()].filter((o) => o.location === "belt").map((o) => o.slot).sort(), [0, 1, 2, 3]);
    assert.equal(rides.filter((r) => r.id.startsWith("belt_f")).length, 2);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("conveyor I/O is checked: no gripper or CNC lines, conveyors only", async () => {
  const { validateCell } = await import("../src/studio/cell.ts");
  const withIo = (io: unknown, kind = "conveyor") => validateCell({ ...fed, stations: [{ ...fed.stations[0], kind, io }, fed.stations[1]] }).errors;
  assert.ok(withIo({ belt: 0, sensor: 2 }).some((e) => /output 2 to 7/.test(e)));
  assert.ok(withIo({ belt: 2, sensor: 1 }).some((e) => /input 0 or 2 to 7/.test(e)));
  assert.ok(withIo({ belt: 3, sensor: 4 }, "table").some((e) => /only conveyors/.test(e)));
  assert.deepEqual(withIo({ belt: 3, sensor: 4 }), []);
});
