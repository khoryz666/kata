import { test } from "node:test";
import assert from "node:assert/strict";
import { allSteps, validatePlan, type Plan, type Step } from "../src/shared/plan.ts";
import { CellState } from "../src/studio/cell.ts";
import { EXAMPLES } from "../src/studio/i18n.ts";
import { planOffline } from "../src/studio/offline-planner.ts";

const offline = (text: string): Plan => {
  const scene = CellState.initial().describe();
  return validatePlan(planOffline(text, scene), scene, "offline");
};

/** The steps without the home the planner ends an empty-handed plan with. */
const body = (text: string): Step[] => offline(text).steps.filter((s) => s.op !== "home");

test("rotate in place: clockwise is negative, no angle means 90, spin means 180", () => {
  assert.deepEqual(body("rotate it 90 degrees"), [{ op: "rotate", by_deg: 90 }]);
  assert.deepEqual(body("turn the gripper 45° clockwise"), [{ op: "rotate", by_deg: -45 }]);
  assert.deepEqual(body("turn it 30 degrees anticlockwise"), [{ op: "rotate", by_deg: 30 }]);
  assert.deepEqual(body("spin it around"), [{ op: "rotate", by_deg: 180 }]);
  assert.deepEqual(body("rotate in place"), [{ op: "rotate", by_deg: 90 }]);
  assert.deepEqual(body("putar 90 darjah"), [{ op: "rotate", by_deg: 90 }]);
  assert.equal(offline("putar 90 darjah").language, "ms");
  assert.deepEqual(body("旋转90度"), [{ op: "rotate", by_deg: 90 }]);
  assert.deepEqual(body("顺时针转45度"), [{ op: "rotate", by_deg: -45 }]);
  assert.equal(offline("rotate it 90 degrees").steps.at(-1)?.op, "home");
});

test("tilt, twist and face", () => {
  assert.deepEqual(body("Tilt it forward 30°"), [{ op: "rotate", about: "pitch", by_deg: 30 }]);
  assert.deepEqual(body("tip it to the left 20 degrees"), [{ op: "rotate", about: "roll", by_deg: -20 }]);
  assert.deepEqual(body("condongkan ke depan 30 darjah"), [{ op: "rotate", about: "pitch", by_deg: 30 }]);
  assert.deepEqual(body("向前倾斜30度"), [{ op: "rotate", about: "pitch", by_deg: 30 }]);
  assert.deepEqual(body("Twist the tool 30°"), [{ op: "rotate", about: "tool", by_deg: 30 }]);
  assert.deepEqual(body("Face the front"), [{ op: "move", by_mm: [0, 0, 0], face: "front" }]);
  assert.deepEqual(body("point the tool left"), [{ op: "move", by_mm: [0, 0, 0], face: "left" }]);
  assert.deepEqual(body("hadap depan"), [{ op: "move", by_mm: [0, 0, 0], face: "front" }]);
  assert.deepEqual(body("朝前"), [{ op: "move", by_mm: [0, 0, 0], face: "front" }]);
});

test("relative moves: units, several directions, along the tool", () => {
  assert.deepEqual(body("move up 50 mm"), [{ op: "move", by_mm: [0, 50, 0] }]);
  assert.deepEqual(body("go left 10 cm"), [{ op: "move", by_mm: [-100, 0, 0] }]);
  assert.deepEqual(body("a bit forward"), [{ op: "move", by_mm: [0, 0, 20] }]);
  assert.deepEqual(body("down 5mm"), [{ op: "move", by_mm: [0, -5, 0] }]);
  assert.deepEqual(body("move up 50 mm and left 10 mm"), [{ op: "move", by_mm: [-10, 50, 0] }]);
  assert.deepEqual(body("push in 10 mm"), [{ op: "move", by_mm: [0, 0, 10], frame: "tool" }]);
  assert.deepEqual(body("along the tool 10 mm"), [{ op: "move", by_mm: [0, 0, 10], frame: "tool" }]);
  assert.deepEqual(body("naik 50 mm"), [{ op: "move", by_mm: [0, 50, 0] }]);
  assert.deepEqual(body("ke kiri 10 cm"), [{ op: "move", by_mm: [-100, 0, 0] }]);
  assert.deepEqual(body("向上50毫米"), [{ op: "move", by_mm: [0, 50, 0] }]);
  assert.deepEqual(body("向左10厘米"), [{ op: "move", by_mm: [-100, 0, 0] }]);
});

test("joint moves: by an angle or to one", () => {
  assert.deepEqual(body("turn the base 90 degrees"), [{ op: "joint", joint: "base", by_deg: 90 }]);
  assert.deepEqual(body("set wrist 3 to 0"), [{ op: "joint", joint: "wrist3", to_deg: 0 }]);
  assert.deepEqual(body("wrist 3 to 0 degrees"), [{ op: "joint", joint: "wrist3", to_deg: 0 }]);
  assert.deepEqual(body("rotate the elbow -20°"), [{ op: "joint", joint: "elbow", by_deg: -20 }]);
  assert.deepEqual(body("putar tapak 90 darjah"), [{ op: "joint", joint: "base", by_deg: 90 }]);
  assert.deepEqual(body("底座转90度"), [{ op: "joint", joint: "base", by_deg: 90 }]);
});

test("the gripper closes and opens", () => {
  assert.deepEqual(body("close the gripper"), [{ op: "grip" }]);
  assert.deepEqual(body("grab it"), [{ op: "grip" }]);
  assert.deepEqual(body("open the gripper"), [{ op: "release" }]);
  assert.deepEqual(body("let go"), [{ op: "release" }]);
  assert.deepEqual(body("drop it"), [{ op: "release" }]);
  assert.deepEqual(body("tutup pencengkam"), [{ op: "grip" }]);
  assert.deepEqual(body("buka pencengkam"), [{ op: "release" }]);
  assert.deepEqual(body("闭合夹爪"), [{ op: "grip" }]);
  assert.deepEqual(body("松开"), [{ op: "release" }]);
});

test("a named part is turned where it lies", () => {
  assert.deepEqual(body("turn the yellow box 90 degrees"), [{ op: "turn_part", object: "box_y1", by_deg: 90 }]);
  assert.deepEqual(body("rotate box_r1 by 45°"), [{ op: "turn_part", object: "box_r1", by_deg: 45 }]);
  assert.deepEqual(body("putar kotak merah 90 darjah"), [{ op: "turn_part", select: { kind: "box", color: "red" }, by_deg: 90 }]);
  assert.deepEqual(body("把红色箱子转90度"), [{ op: "turn_part", select: { kind: "box", color: "red" }, by_deg: 90 }]);
});

test("pick up and turn or hold: the plan ends holding, with no place and no home", () => {
  const raw = (text: string) => planOffline(text, CellState.initial().describe());
  const turned = raw("pick up the yellow box and rotate it 90 degrees");
  assert.deepEqual(turned.steps, [{ op: "pick", object: "box_y1" }, { op: "rotate", by_deg: 90 }]);
  const held = raw("pick up the red box and hold it");
  assert.deepEqual(held.steps, [{ op: "pick", select: { kind: "box", color: "red" } }]);
  assert.deepEqual(raw("拿起黄色箱子并旋转90度").steps, [{ op: "pick", object: "box_y1" }, { op: "rotate", by_deg: 90 }]);
  assert.ok(!offline("pick up the red box and hold it").steps.some((s) => s.op === "place"));
});

test("waypoints are saved and gone back to", () => {
  assert.deepEqual(body("Remember this position as spot1"), [{ op: "save_waypoint", name: "spot1" }]);
  assert.deepEqual(body("save this position"), [{ op: "save_waypoint", name: "here" }]);
  assert.deepEqual(body("记住这个位置为spot1"), [{ op: "save_waypoint", name: "spot1" }]);
  assert.deepEqual(body("Remember this position as spot1, then go back to spot1"), [
    { op: "save_waypoint", name: "spot1" },
    { op: "move", to: "spot1" },
  ]);
  // A waypoint nobody saved is not one to go back to.
  assert.ok(!offline("go back to spot9").steps.some((s) => s.op === "move" && s.to === "spot9"));
});

test("an arc through one point to another", () => {
  assert.deepEqual(body("Do an arc through 600,300,0 to 400,300,300"), [{ op: "arc", via_mm: [600, 300, 0], to_mm: [400, 300, 300] }]);
  assert.deepEqual(body("走圆弧，经过600,300,0到400,300,300"), [{ op: "arc", via_mm: [600, 300, 0], to_mm: [400, 300, 300] }]);
});

test("slowly lowers the speed for the new steps too", () => {
  for (const text of ["rotate it 90 degrees slowly", "move up 50 mm slowly", "close the gripper slowly", "putar 90 darjah perlahan"]) {
    assert.equal(offline(text).max_speed_mm_s, 250, text);
  }
});

test("signals and the example chips are never read as a turn, a joint or the gripper", () => {
  const banned = ["rotate", "joint", "grip", "release", "turn_part"];
  const texts = ["turn on the lamp", "turn off the lamp", "switch the lamp on", "turn every other layer", "palletize the conveyor onto pallet A, interlocked"];
  for (const lang of ["en", "ms", "zh"] as const) texts.push(...EXAMPLES[lang]);
  for (const text of texts) {
    const found = allSteps(offline(text).steps).filter((s) => banned.includes(s.op));
    assert.deepEqual(found, [], text);
  }
});
