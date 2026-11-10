import { test } from "node:test";
import assert from "node:assert/strict";
import type { CellEdit } from "../src/shared/plan.ts";
import { DEFAULT_CELL, validateCell, type StationDef } from "../src/studio/cell.ts";
import { applyCellEdits, bearingWords } from "../src/studio/celledit.ts";

const start: CellEdit = { edit: "new_cell", name: "Test cell", arm: "UR10e" };

const overlap = (a: StationDef, b: StationDef) =>
  Math.abs(a.center[0] - b.center[0]) < (a.size[0] + b.size[0]) / 2 && Math.abs(a.center[1] - b.center[1]) < (a.size[1] + b.size[1]) / 2;

test("a cell built from new_cell and four add_station edits validates, with each station on its side", () => {
  const edits: CellEdit[] = [
    start,
    { edit: "add_station", id: "conveyor", kind: "conveyor", where: "back" },
    { edit: "add_station", id: "pallet_a", kind: "pallet", where: "left" },
    { edit: "add_station", id: "pallet_b", kind: "pallet", where: "right" },
    { edit: "add_station", id: "reject_bin", kind: "bin", where: "front" },
  ];
  const r = applyCellEdits(DEFAULT_CELL, edits);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(validateCell(r.cell).errors, []);
  assert.equal(r.cell.stations.length, 4);
  assert.ok(r.cell.description.length <= 400);
  const [conveyor, a, b, bin] = r.cell.stations;
  assert.ok(conveyor.center[1] < 0);
  assert.ok(a.center[0] < 0);
  assert.ok(b.center[0] > 0);
  assert.ok(bin.center[1] > 0);
  for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) assert.ok(!overlap(r.cell.stations[i], r.cell.stations[j]), `${i} and ${j} overlap`);
});

test("two pallets both asked for on the left don't overlap", () => {
  const r = applyCellEdits(DEFAULT_CELL, [
    start,
    { edit: "add_station", id: "pallet_a", kind: "pallet", where: "left" },
    { edit: "add_station", id: "pallet_b", kind: "pallet", where: "left" },
  ]);
  assert.deepEqual(r.refused, []);
  assert.equal(r.cell.stations.length, 2);
  assert.ok(!overlap(r.cell.stations[0], r.cell.stations[1]));
});

test("a station far beyond the arm's reach is refused and the cell is unchanged", () => {
  const before = structuredClone(DEFAULT_CELL);
  const r = applyCellEdits(DEFAULT_CELL, [{ edit: "add_station", id: "far", kind: "pallet", where: "right", distance_mm: 2900 }]);
  assert.equal(r.applied.length, 0);
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0], /reach/);
  assert.deepEqual(r.cell, before);
});

test("a defined part goes onto a table that accepts it, from layer 0 with no gaps", () => {
  const r = applyCellEdits(DEFAULT_CELL, [
    start,
    { edit: "define_part", kind: "puck", size_mm: [60, 20, 60], weight_kg: 0.3, color: "orange" },
    { edit: "add_station", id: "bench", kind: "table", where: "right" },
    { edit: "add_objects", kind: "puck", at: "bench", count: 4 },
  ]);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(validateCell(r.cell).errors, []);
  assert.equal(r.cell.parts?.puck.w, 0.06);
  assert.match(r.cell.parts?.puck.tint ?? "", /^#[0-9a-f]{6}$/i);
  assert.deepEqual(r.cell.objects.map((o) => [o.id, o.slot, o.layer]), [["puck_1", 0, 0], ["puck_2", 1, 0], ["puck_3", 2, 0], ["puck_4", 3, 0]]);
});

test("add_objects with more than fit adds only what fits and says so", () => {
  const r = applyCellEdits(DEFAULT_CELL, [
    start,
    { edit: "add_station", id: "pallet_a", kind: "pallet", where: "right" },
    { edit: "add_objects", kind: "box", at: "pallet_a", count: 150 },
  ]);
  const st = r.cell.stations[0];
  const fits = (st.grid?.[0] ?? 1) * (st.grid?.[1] ?? 1) * st.maxLayers;
  assert.equal(r.cell.objects.length, fits);
  assert.ok(fits < 150);
  assert.match(r.applied[r.applied.length - 1], new RegExp(`only ${fits} fit`));
  assert.deepEqual(validateCell(r.cell).errors, []);
});

test("remove_station takes its objects with it", () => {
  const r = applyCellEdits(DEFAULT_CELL, [
    start,
    { edit: "add_station", id: "pallet_a", kind: "pallet", where: "left" },
    { edit: "add_station", id: "pallet_b", kind: "pallet", where: "right" },
    { edit: "add_objects", kind: "box", at: "pallet_a", count: 2 },
    { edit: "add_objects", kind: "box", at: "pallet_b", count: 2 },
    { edit: "remove_station", id: "pallet_a" },
  ]);
  assert.deepEqual(r.refused, []);
  assert.deepEqual(r.cell.stations.map((s) => s.id), ["pallet_b"]);
  assert.ok(r.cell.objects.length === 2 && r.cell.objects.every((o) => o.location === "pallet_b"));
});

test("remove_objects with a colour removes only that colour", () => {
  const r = applyCellEdits(DEFAULT_CELL, [
    start,
    { edit: "add_station", id: "pallet_a", kind: "pallet", where: "right" },
    { edit: "add_objects", kind: "box", at: "pallet_a", count: 3 },
    { edit: "add_objects", kind: "box", at: "pallet_a", count: 1, color: "blue" },
    { edit: "remove_objects", select: { color: "red" } },
  ]);
  assert.deepEqual(r.refused, []);
  assert.equal(r.cell.objects.length, 1);
  assert.equal(r.cell.objects[0].color, "blue");
  assert.deepEqual(validateCell(r.cell).errors, []);
});

test("add_signal takes the lowest free pin per direction and refuses duplicates", () => {
  const { signals: _, ...bare } = DEFAULT_CELL;
  const r = applyCellEdits(bare, [
    { edit: "add_signal", name: "alarm", dir: "out" },
    { edit: "add_signal", name: "lamp", dir: "out" },
    { edit: "add_signal", name: "door", dir: "in" },
    { edit: "add_signal", name: "guard", dir: "in" },
    { edit: "add_signal", name: "alarm", dir: "out" },
  ]);
  assert.deepEqual(r.cell.signals?.map((g) => [g.name, g.dir, g.pin]), [["alarm", "out", 2], ["lamp", "out", 3], ["door", "in", 2], ["guard", "in", 3]]);
  assert.equal(r.refused.length, 1);
  assert.match(r.refused[0], /alarm/);
});

test("set_arm with an unknown model is refused, and the input is never mutated", () => {
  const before = structuredClone(DEFAULT_CELL);
  const r = applyCellEdits(DEFAULT_CELL, [
    { edit: "set_arm", arm: "UR99" },
    { edit: "rename", name: "Renamed" },
    { edit: "add_station", id: "extra", kind: "pallet", where: "front-left" },
    { edit: "remove_objects", select: {} },
  ]);
  assert.ok(r.refused.some((line) => line.includes("UR99") && line.includes("UR10e")));
  assert.deepEqual(DEFAULT_CELL, before);
});

test("bearingWords names the side a point is on", () => {
  assert.equal(bearingWords(0.7, 0), "right");
  assert.equal(bearingWords(-0.5, -0.5), "back-left");
  assert.equal(bearingWords(0, 0.8), "front");
});
