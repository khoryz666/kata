// How far through a segment the player is (src/studio/profile.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { segmentFraction } from "../src/studio/profile.ts";

test("a segment's fraction runs from 0 to 1 over its duration", () => {
  assert.equal(segmentFraction(2, 2, 4), 0);
  assert.equal(segmentFraction(4, 2, 4), 0.5);
  assert.equal(segmentFraction(9, 2, 4), 1);
});

test("a segment that takes no time (home, from home) is done at once, never NaN", () => {
  assert.equal(segmentFraction(0, 0, 0), 1);
  assert.equal(segmentFraction(3, 3, 0), 1);
  assert.equal(segmentFraction(2, 3, 0), 0);
});
