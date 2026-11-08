import { test } from "node:test";
import assert from "node:assert/strict";
import { ARMS } from "../src/studio/arms.ts";
import { DEFAULT_CELL, validateCell } from "../src/studio/cell.ts";
import { separation } from "../src/studio/safety.ts";

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test("ISO 13855 for a scanner: S = 1600 mm/s × T + (1200 − 0.4 H), from the arm's reach and tool", () => {
  // Assumed figures: 500 ms stop + 80 ms scanner = 0.58 s; plane at 300 mm gives C = 1080 mm.
  const sep = separation(DEFAULT_CELL, ARMS.UR10e);
  assert.ok(near(sep.T, 0.58));
  assert.ok(near(sep.C, 1.08));
  assert.ok(near(sep.S, 1.6 * 0.58 + 1.08)); // 2.008 m
  assert.ok(near(sep.hazard, 1.3 + 0.16));
  assert.ok(near(sep.stop, 1.46 + 2.008));
  assert.ok(near(sep.slow, sep.stop + 0.8));
  assert.equal(sep.assumed, true);
});

test("the cell's own figures replace the assumptions, and C never drops below 850 mm", () => {
  const cell = { ...DEFAULT_CELL, scanner: { stopTimeMs: 300, responseMs: 60, planeHeightMm: 1000, slowMarginMm: 500 } };
  const sep = separation(cell, ARMS.UR3e);
  assert.equal(sep.assumed, false);
  assert.ok(near(sep.C, 0.85)); // 1200 − 400 = 800, raised to the 850 minimum
  assert.ok(near(sep.S, 1.6 * 0.36 + 0.85));
  assert.ok(near(sep.stop, 0.5 + 0.16 + sep.S));
});

test("scanner figures outside their ranges are refused", () => {
  assert.ok(validateCell({ ...DEFAULT_CELL, scanner: { stopTimeMs: 5 } }).errors.some((e) => /stopTimeMs/.test(e)));
  assert.ok(validateCell({ ...DEFAULT_CELL, scanner: { planeHeightMm: 1500 } }).errors.some((e) => /planeHeightMm/.test(e)));
  assert.deepEqual(validateCell({ ...DEFAULT_CELL, scanner: { stopTimeMs: 400, responseMs: 80 } }).errors, []);
});
