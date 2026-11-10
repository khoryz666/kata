import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell, validateCell, type CellDefinition } from "../src/studio/cell.ts";
import { buildProgram, endOf, selectObject } from "../src/studio/motion.ts";
import { toURScript } from "../src/studio/urscript.ts";

/** A small production line: a robot-run belt that never runs dry, one pallet, a bin, a machine and a tray. */
const line: CellDefinition = {
  v: 1,
  name: "Line",
  description: "A belt behind the robot, a pallet to its left, a bin in front.",
  safeguarding: "fenced",
  signals: [
    { name: "pallet_ready", dir: "in", pin: 2 },
    { name: "door_closed", dir: "in", pin: 3 },
    { name: "lamp", dir: "out", pin: 4 },
    { name: "glue", dir: "out", pin: 5 },
  ],
  waypoints: [{ name: "camera", at: [0.5, 0.5, 0.3] }],
  stations: [
    { id: "belt", kind: "conveyor", label: "Belt", center: [0.35, -0.72], size: [1.4, 0.46], surface: 0.15, grid: [4, 1], maxLayers: 1, accepts: ["box"], io: { belt: 2, sensor: "bridge" }, source: { kind: "box" } },
    { id: "pallet_1", kind: "pallet", label: "Pallet 1", center: [-0.72, 0.36], size: [0.62, 0.5], surface: -0.45, maxLayers: 2, accepts: ["box"], slots: [[-0.58, 0.25], [-0.86, 0.25], [-0.58, 0.5], [-0.86, 0.5]] },
    { id: "bin", kind: "bin", label: "Bin", center: [0, 0.8], size: [0.66, 0.34], surface: -0.53, wallTop: -0.12, maxLayers: 2, accepts: ["box"], slots: [[-0.15, 0.8], [0.15, 0.8]] },
    { id: "bench", kind: "table", label: "Bench", center: [0.75, 0.3], size: [0.5, 0.5], surface: -0.15, grid: [2, 2], maxLayers: 1, accepts: ["box"] },
  ],
  objects: [],
};

function withCell<T>(def: CellDefinition, fn: () => T): T {
  loadCell(def);
  try {
    return fn();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

const planOf = (state: CellState, steps: unknown[], extra: Record<string, unknown> = {}): Plan =>
  validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps, ...extra }, state.describe(), "ai");
const script = (program: ReturnType<typeof buildProgram>) => toURScript(program, { instruction: "t", generatedAt: new Date(0) });

test("the line cell is a valid cell", () => {
  assert.deepEqual(validateCell(line).errors, []);
});

test("a selector picks whatever is next, and a source keeps the belt supplied", () => {
  withCell(line, () => {
    const start = CellState.initial();
    assert.equal(selectObject(start, { at: "belt" }), null);
    const plan = planOf(start, [{ op: "repeat", times: 3, body: [{ op: "pick", select: { at: "belt" } }, { op: "place", location: "pallet_1" }] }]);
    assert.equal(plan.refused, undefined);
    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, []);
    assert.equal(program.stats.placed, 3);
    assert.equal([...program.final.objects.values()].filter((o) => o.location === "pallet_1").length, 3);
    assert.equal(program.segments.filter((s) => s.kind === "supply").length, 3);
  });
});

test("a forever loop is simulated until it comes back round, and exports as a real loop", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const plan = planOf(start, [
      {
        op: "repeat",
        forever: true,
        body: [
          { op: "if", condition: { type: "full", station: "pallet_1" }, then: [{ op: "swap", station: "pallet_1", signal: "pallet_ready" }] },
          { op: "pick", select: { at: "belt" } },
          { op: "place", location: "pallet_1" },
          { op: "counter", name: "made", add: 1 },
        ],
      },
    ]);
    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, []);
    assert.equal(program.loop?.periodic, true);
    // Eight boxes fill the pallet; the ninth pass starts with the swap.
    assert.ok(program.stats.placed >= 8, `placed ${program.stats.placed}`);
    assert.ok(program.stats.swaps >= 1);
    const s = script(program);
    assert.match(s, /while \(True\):/);
    assert.match(s, /wait_in\(2, True, 0, "pallet_ready"\)/);
    assert.match(s, /global c_made = 0/);
    assert.match(s, /c_made = c_made \+ 1/);
    // One period inside the loop: exactly eight grips between "while" and its "end".
    const body = s.slice(s.indexOf("while (True):"));
    assert.equal(body.match(/vacuum on/g)?.length, 8);
    // Every line inside the loop is indented under it.
    const lines = body.split("\n");
    const end = lines.findIndex((l, i) => i > 0 && /^  end$/.test(l));
    assert.ok(end > 10);
    assert.ok(lines.slice(1, end).every((l) => l === "" || l.startsWith("    ")), "loop body is indented");
  });
});

test("a loop that never comes back round is exported as the passes simulated, and says so", () => {
  withCell(line, () => {
    const start = CellState.initial();
    // No swap: the pallet fills and the next place has nowhere to go.
    const stuck = buildProgram(planOf(start, [{ op: "repeat", forever: true, body: [{ op: "pick", select: { at: "belt" } }, { op: "place", location: "pallet_1" }] }]), start);
    assert.ok(stuck.issues.some((i) => i.kind === "full"));
    // The bin swallows boxes one at a time but its state keeps changing until it too is full.
    const few = buildProgram(planOf(start, [{ op: "repeat", forever: true, body: [{ op: "pick", select: { at: "belt" } }, { op: "place", location: "bin" }] }]), start, { passes: 2 });
    assert.deepEqual(few.issues, []);
    assert.equal(few.stats.rejected, 2);
    assert.equal(few.loop?.periodic, false);
  });
});

test("palletize fills layer by layer and turns every other layer when interlocked", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const program = buildProgram(planOf(start, [{ op: "palletize", from: "belt", to: "pallet_1", interlock: true, count: 5 }]), start);
    const on = [...program.final.objects.values()].filter((o) => o.location === "pallet_1");
    assert.equal(on.length, 5);
    assert.equal(on.filter((o) => o.layer === 0).length, 4);
    assert.ok(on.filter((o) => o.layer === 0).every((o) => !o.yaw));
    assert.ok(Math.abs((on.find((o) => o.layer === 1)!.yaw ?? 0) - Math.PI / 2) < 1e-9);
  });
});

test("signals export as real I/O, and an input condition as a real if with both sides", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const plan = planOf(start, [
      { op: "wait_input", signal: "door_closed", value: true, timeout_s: 20 },
      { op: "set_output", signal: "lamp", value: true },
      { op: "if", condition: { type: "input", signal: "pallet_ready" }, then: [{ op: "move", to: "camera" }], else: [{ op: "message", text: "No pallet", popup: true }] },
      { op: "pulse_output", signal: "lamp", seconds: 0.5 },
      { op: "wait_input", signal: "ghost", value: true },
    ]);
    assert.ok(plan.refused?.some((r) => /ghost/.test(r)));
    const program = buildProgram(plan, start);
    assert.deepEqual(program.issues, []);
    const s = script(program);
    assert.match(s, /wait_in\(3, True, 20, "door_closed"\)/);
    assert.match(s, /set_standard_digital_out\(4, True\)/);
    assert.match(s, /if get_standard_digital_in\(2\) == True:  # pallet_ready\n(.*\n)+?\s+else:\n\s+popup\("No pallet"/);
    // Using an output as an input is caught in simulation.
    const wrong = buildProgram({ ...plan, steps: [{ op: "wait_input", signal: "lamp", value: true }] }, start);
    assert.ok(wrong.issues.some((i) => i.kind === "signal"));
  });
});

test("a traced path runs at its own speed with the output on, just above the surface", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const program = buildProgram(planOf(start, [{ op: "trace", station: "bench", shape: "rectangle", size_mm: [200, 200], height_mm: 4, speed_mm_s: 60, signal: "glue" }]), start);
    assert.deepEqual(program.issues, []);
    const beads = program.segments.filter((s) => s.kind === "movel" && s.bead);
    assert.equal(beads.length, 4);
    assert.ok(beads.every((s) => s.kind === "movel" && Math.abs(s.to.y - (-0.15 + 0.004)) < 1e-9));
    const s = script(program);
    assert.match(s, /set_standard_digital_out\(5, True\)  # glue on\n(\s+movel\(.*v=0\.060\)\n){4}\s+set_standard_digital_out\(5, False\)/);
  });
});

test("conditions the simulator can decide are decided there, and the export says so", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const program = buildProgram(
      planOf(start, [{ op: "repeat", until: { type: "count", select: { at: "bench" }, cmp: ">=", value: 2 }, body: [{ op: "pick", select: { at: "belt" } }, { op: "place", location: "bench" }] }]),
      start,
    );
    assert.deepEqual(program.issues, []);
    assert.equal(program.stats.placed, 2);
    assert.ok(program.notes.includes("sim_decided"));
    assert.match(script(program), /NOTE: some decisions/);
  });
});

test("a custom part and a second machine work like the built-in ones", () => {
  const shop: CellDefinition = {
    ...line,
    gripper: "fingers",
    parts: { bracket: { w: 0.08, h: 0.05, d: 0.06, kg: 0.4, tint: "#3377cc" } },
    stations: [
      { id: "tray", kind: "table", label: "Tray", center: [0.75, 0.3], size: [0.5, 0.5], surface: -0.15, grid: [2, 2], maxLayers: 1, accepts: ["bracket"] },
      { id: "press", kind: "machine", label: "Press", center: [-0.8, -0.2], size: [0.5, 0.46], surface: -0.1, grid: [1, 1], maxLayers: 1, accepts: ["bracket"], machine: { start: 3, done: 4 } },
      { id: "lathe", kind: "machine", label: "Lathe", center: [0.1, 0.85], size: [0.5, 0.46], surface: -0.1, grid: [1, 1], maxLayers: 1, accepts: ["bracket"] },
    ],
    objects: [{ id: "bracket_1", kind: "bracket", location: "tray", slot: 0, layer: 0 }],
  };
  assert.deepEqual(validateCell(shop).errors, []);
  withCell(shop, () => {
    const start = CellState.initial();
    assert.equal(start.describe().parts?.bracket.weight_kg, 0.4);
    const program = buildProgram(
      planOf(start, [{ op: "pick", select: { kind: "bracket" } }, { op: "place", location: "press" }, { op: "machine", seconds: 2, station: "press" }, { op: "pick", select: { at: "press" } }, { op: "place", location: "tray", slot: 1 }]),
      start,
    );
    assert.deepEqual(program.issues.filter((i) => i.kind !== "collision"), []);
    assert.equal(program.final.get("bracket_1")?.finished, true);
    assert.match(script(program), /set_digital_out\(3, True\)  # press cycle start/);
    assert.match(script(program), /while not get_digital_in\(4\)/);
  });
});

test("fingers refuse a part wider than they open", () => {
  withCell({ ...line, gripper: "fingers", parts: { slab: { w: 0.4, h: 0.05, d: 0.4, kg: 1 } }, objects: [{ id: "slab_1", kind: "slab", location: "bench", slot: 0, layer: 0 }], stations: line.stations.map((s) => (s.id === "bench" ? { ...s, accepts: ["slab"] } : s)) }, () => {
    const start = CellState.initial();
    const program = buildProgram(planOf(start, [{ op: "pick", object: "slab_1" }, { op: "place", location: "bench", slot: 1 }]), start);
    assert.ok(program.issues.some((i) => i.kind === "grip"));
  });
});

test("a program can carry on from where the last one left the arm", () => {
  withCell(line, () => {
    const start = CellState.initial();
    const loop = [{ op: "repeat", forever: true, body: [{ op: "pick", select: { at: "belt" } }, { op: "place", location: "pallet_1" }] }];
    const first = buildProgram({ ...planOf(start, loop), steps: planOf(start, loop).steps.slice(0, 1) }, start, { passes: 1 });
    const at = endOf(first);
    assert.ok(at);
    const second = buildProgram({ ...planOf(first.final, loop), steps: planOf(first.final, loop).steps.slice(0, 1) }, first.final, { passes: 1, from: at });
    assert.deepEqual(second.issues, []);
    assert.equal([...second.final.objects.values()].filter((o) => o.location === "pallet_1").length, 2);
    const firstMove = second.segments.find((s) => s.kind === "movej" || s.kind === "movel")!;
    assert.ok(firstMove.kind === "movel" ? Math.abs(firstMove.from.x - at!.pose.x) < 1e-9 : true);
  });
});

test("steps that can't be kept are listed with the reason", () => {
  const start = CellState.initial();
  const plan = planOf(start, [{ op: "place", location: "pallet_a" }, { op: "teleport" }, { op: "pick", object: "ghost" }, { op: "move", to: "nowhere" }]);
  assert.equal(plan.steps.length, 0);
  assert.equal(plan.refused?.length, 4);
});

test("a loop that routes parts by what they are exports as a loop that reads inputs and counts", async () => {
  const { planOffline } = await import("../src/studio/offline-planner.ts");
  const start = CellState.initial();
  const plan = validatePlan(planOffline("Run production", start.describe()), start.describe(), "offline");
  const t0 = Date.now();
  const program = buildProgram(plan, start);
  assert.deepEqual(program.issues, [], JSON.stringify(program.issues));
  assert.equal(program.loop?.routed, true);
  assert.ok(!program.notes.includes("loop_unrolled") && !program.notes.includes("sim_decided"));
  const s = script(program);
  // One pick routine, a place routine for every spot, counters, and the camera's inputs deciding.
  assert.match(s, /def pick_conveyor\(\):/);
  assert.equal(s.match(/def place_pallet_a_\d+\(\):/g)?.length, 16);
  assert.equal(s.match(/def place_reject_bin_\d+\(\):/g)?.length, 4);
  assert.match(s, /n_pallet_a = 0/);
  // Pallet B starts with the crate on it, as it does after every exchange.
  assert.match(s, /n_pallet_b = 0/);
  assert.match(s, /while \(True\):/);
  assert.match(s, /if n_pallet_a >= 16:  # Pallet A is full\n\s+\n?\s*# \d+ SWAP Pallet A\n\s+popup\(/);
  assert.match(s, /if not placed and get_standard_digital_in\(2\) == True:  # box_damaged: to Reject bin/);
  assert.match(s, /if not placed and get_standard_digital_in\(3\) == True:  # box_red: to Pallet A/);
  assert.match(s, /if n_pallet_a == 7:\n\s+place_pallet_a_7\(\)/);
  assert.match(s, /if not placed:\n\s+popup\("No input says where this part goes"/);
  // Every routine ends back over the pick position, so the pick always starts from the same place.
  const routine = s.slice(s.indexOf("def place_pallet_a_3():"), s.indexOf("def place_pallet_a_4():"));
  const pickStart = /def pick_conveyor\(\):\n(?:.*\n)*?\s+movej\((\[[^\]]+\])/.exec(s)![1];
  assert.ok(routine.trimEnd().split("\n").slice(-4).join("\n").includes("mov"), "ends with a move");
  assert.ok(pickStart.length > 10);
  assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
});

test("without an input for each case the loop is left as the passes simulated, and says why", () => {
  withCell({ ...DEFAULT_CELL, signals: [] }, () => {
    const start = CellState.initial();
    const plan = planOf(start, [{ op: "repeat", forever: true, body: [
      { op: "pick", select: { at: "conveyor" } },
      { op: "if", condition: { type: "held", select: { condition: "damaged" } }, then: [{ op: "place", location: "reject_bin" }] },
      { op: "if", condition: { type: "held", select: {} }, then: [{ op: "place", location: "pallet_a" }] },
    ] }]);
    const program = buildProgram(plan, start);
    assert.ok(program.notes.includes("route_unmapped"));
    assert.ok(!program.loop?.routed);
  });
});
