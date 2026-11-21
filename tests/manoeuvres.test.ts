import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { CellState, DEFAULT_CELL, loadCell } from "../src/studio/cell.ts";
import { axesOf, forward, turnBetween, wrap, type Joints, type Pose } from "../src/studio/kinematics.ts";
import { HOME_JOINTS, buildProgram, endOf, type Program } from "../src/studio/motion.ts";
import { toURScript, urPose } from "../src/studio/urscript.ts";

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;
const deg = (d: number) => (d * Math.PI) / 180;

/** A point well clear over the parts table (its billets stand to about 0), inside reach. */
const OVER_TABLE = [800, 250, -200];
/** A point in front of the robot. */
const FRONT = [600, 100, 200];

const plan = (start: CellState, steps: unknown[]): Plan =>
  validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps }, start.describe(), "ai");

function run(steps: unknown[]): { program: Program; script: string; plan: Plan } {
  loadCell(DEFAULT_CELL);
  const start = CellState.initial();
  const p = plan(start, steps);
  const program = buildProgram(p, start);
  const script = toURScript(program, { instruction: "test", generatedAt: new Date(0) });
  return { program, script, plan: p };
}

const noIssues = (program: Program) => assert.deepEqual(program.issues, [], JSON.stringify(program.issues));

/** Where the tool is at the end of a plan step: the last move that step made. */
function poseAfter(program: Program, step: number): Pose {
  const segs = program.segments.filter((s) => s.step === step && (s.kind === "movel" || s.kind === "movej" || s.kind === "movec"));
  assert.ok(segs.length > 0, `step ${step} made no move`);
  const last = segs[segs.length - 1];
  if (last.kind === "movej") return forward(last.to);
  if (last.kind === "movel" || last.kind === "movec") return last.to;
  throw new Error("unreachable");
}

function jointsAfter(program: Program, step: number): Joints {
  const segs = program.segments.filter((s) => s.step === step && s.kind === "movej");
  assert.ok(segs.length > 0, `step ${step} made no joint move`);
  const last = segs[segs.length - 1];
  assert.equal(last.kind, "movej");
  return (last as Extract<typeof last, { kind: "movej" }>).to;
}

const samePosition = (a: Pose, b: Pose, eps = 1e-6) => near(a.x, b.x, eps) && near(a.y, b.y, eps) && near(a.z, b.z, eps);

test("rotate 90 about the vertical turns the tool where it stands", () => {
  const { program, script } = run([
    { op: "move", xyz_mm: OVER_TABLE },
    { op: "rotate", by_deg: 90 },
    { op: "home" },
  ]);
  noIssues(program);
  const before = poseAfter(program, 0);
  const after = poseAfter(program, 1);
  assert.ok(samePosition(before, after), "the fingertip stays still");
  assert.ok(near(wrap(after.yaw - before.yaw), deg(90), 1e-6), `heading changed by ${wrap(after.yaw - before.yaw)}`);
  assert.ok(script.includes(`movel(${urPose(after)}`), "the export moves in a line to the turned pose");
});

test("rotate while holding a box keeps it in the gripper, and the plan still goes home", () => {
  const { program, script } = run([
    { op: "pick", object: "box_r1" },
    { op: "rotate", by_deg: -45 },
    { op: "home" },
  ]);
  noIssues(program);
  // A held part keeps its last spot in the cell state until it is set down; it never is here.
  assert.ok(!program.segments.some((s) => (s.kind === "release" || s.kind === "throw") && s.object === "box_r1"), "box_r1 is never let go");
  assert.ok(program.notes.includes("ends_holding"));
  const motions = program.commands.filter((c) => c.kind === "movel" || c.kind === "movej");
  const last = motions[motions.length - 1];
  assert.equal(last.kind, "movej");
  assert.ok(last.kind === "movej" && last.joints.every((v, i) => near(v, HOME_JOINTS[i], 1e-6)), "the last move is home");
  assert.match(script, /movej\(\[/);
});

test("rotate about pitch tips the tool, and back again", () => {
  const { program } = run([
    { op: "move", xyz_mm: FRONT },
    { op: "rotate", about: "pitch", by_deg: 30 },
    { op: "rotate", about: "pitch", by_deg: -30 },
    { op: "home" },
  ]);
  noIssues(program);
  const tilt = (p: Pose) => Math.acos(Math.min(1, Math.max(-1, -axesOf(p).a[1])));
  const tilted = poseAfter(program, 1);
  assert.ok(near(tilt(tilted), deg(30), 1e-4), `tilted ${tilt(tilted)}`);
  const level = poseAfter(program, 2);
  assert.ok(near(tilt(level), 0, 1e-4), `tilted ${tilt(level)}`);
  assert.ok(samePosition(tilted, level));
});

test("a 360 degree rotate is split into several moves, and the turn sets the move time", () => {
  const { program, script } = run([
    { op: "move", xyz_mm: OVER_TABLE },
    { op: "rotate", by_deg: 360 },
    { op: "home" },
  ]);
  noIssues(program);
  const turns = program.segments.filter((s) => s.step === 1 && s.kind === "movel");
  assert.ok(turns.length > 1, `${turns.length} moves`);
  assert.ok(turns.length >= 4, "no move turns more than 90 degrees");
  assert.match(script, /movel\(p\[[^\]]*\], a=a_lin, v=[0-9.]+, t=[0-9.]+\)/);
});

test("move by an offset keeps the orientation, in the base frame or along the tool", () => {
  const { program } = run([
    { op: "move", xyz_mm: OVER_TABLE },
    { op: "move", by_mm: [0, 50, 0] },
    { op: "move", by_mm: [0, 0, 10], frame: "tool" },
    { op: "home" },
  ]);
  noIssues(program);
  const a = poseAfter(program, 0);
  const b = poseAfter(program, 1);
  assert.ok(near(b.y - a.y, 0.05, 1e-6), "50 mm higher");
  assert.ok(near(b.x, a.x) && near(b.z, a.z), "same x and z");
  assert.ok(turnBetween(a, b) < 1e-6, "same orientation");
  const c = poseAfter(program, 2);
  assert.ok(near(c.y - b.y, -0.01, 1e-6), "10 mm along a tool pointing down is 10 mm down");
  assert.ok(near(c.x, b.x) && near(c.z, b.z));
});

test("move with face front points the tool at the operator", () => {
  const { program } = run([
    { op: "move", xyz_mm: [400, 200, 300], face: "front" },
    { op: "home" },
  ]);
  noIssues(program);
  const a = axesOf(poseAfter(program, 0)).a;
  assert.ok(near(a[0], 0, 1e-6) && near(a[1], 0, 1e-6) && near(a[2], 1, 1e-6), JSON.stringify(a));
});

test("joint steps turn one joint, clamp to the limits, and refuse a turn past them", () => {
  const { program, script } = run([{ op: "joint", joint: "base", by_deg: 30 }, { op: "home" }]);
  noIssues(program);
  const q = jointsAfter(program, 0);
  q.forEach((v, i) => {
    const want = i === 0 ? HOME_JOINTS[0] + deg(30) : HOME_JOINTS[i];
    assert.ok(near(v, want, 1e-6), `joint ${i}: ${v} not ${want}`);
  });
  const lines = script.split("\n").filter((l) => /movej\(\[/.test(l));
  const wanted = lines.some((l) => {
    const v = l.match(/movej\(\[([^\]]*)\]/)![1].split(",").map(Number);
    return v.length === 6 && v.every((x, i) => near(x, q[i], 1e-3));
  });
  assert.ok(wanted, "the script has a movej to those joint values");

  loadCell(DEFAULT_CELL);
  const clamped = plan(CellState.initial(), [{ op: "joint", joint: "wrist3", to_deg: 400 }]);
  const step = clamped.steps[0];
  assert.ok(step.op === "joint" && step.to_deg === 360, JSON.stringify(step));

  const over = run([
    { op: "joint", joint: "wrist3", by_deg: 720 },
    { op: "joint", joint: "wrist3", by_deg: 720 },
    { op: "home" },
  ]);
  assert.ok(over.program.issues.some((i) => i.kind === "limit"), JSON.stringify(over.program.issues));
});

test("grip on nothing closes without a part check, and a pick then release is fine", () => {
  const { program, script } = run([
    { op: "move", xyz_mm: FRONT },
    { op: "grip" },
    { op: "release" },
    { op: "home" },
  ]);
  noIssues(program);
  assert.ok(script.includes("set_digital_out(0, True)"));
  assert.doesNotMatch(script, /part_check\("/);

  const again = run([{ op: "pick", object: "box_r1" }, { op: "release" }, { op: "home" }]);
  noIssues(again.program);
});

test("turn_part turns a part where it lies", () => {
  const { program } = run([{ op: "turn_part", object: "box_r1", by_deg: 90 }, { op: "home" }]);
  noIssues(program);
  const box = program.final.get("box_r1")!;
  assert.equal(box.location, "conveyor");
  assert.equal(box.slot, 0);
  assert.ok(near(wrap(box.yaw ?? 0), deg(90), 1e-6), `yaw ${box.yaw}`);
});

test("a saved waypoint takes the tool back exactly, tilted or not", () => {
  for (const orientation of [{}, { tilt_deg: 30, tilt_toward: "front" }]) {
    const { program } = run([
      { op: "move", xyz_mm: FRONT, ...orientation },
      { op: "save_waypoint", name: "here" },
      { op: "move", xyz_mm: [500, 200, 100] },
      { op: "move", to: "here" },
      { op: "home" },
    ]);
    noIssues(program);
    const saved = poseAfter(program, 0);
    const back = poseAfter(program, 3);
    assert.ok(samePosition(saved, back), JSON.stringify([saved, back]));
    assert.ok(turnBetween(saved, back) < 1e-6, `${JSON.stringify(orientation)}: turned ${turnBetween(saved, back)}`);
  }
});

test("an arc goes through a point to another, and three points in a line are refused", () => {
  const { program, script } = run([
    { op: "move", xyz_mm: [500, 300, 0] },
    { op: "arc", via_mm: [600, 300, 200], to_mm: [400, 300, 400] },
    { op: "home" },
  ]);
  noIssues(program);
  assert.match(script, /movec\(p\[[\s\S]*?mode=0\)/);
  const end = poseAfter(program, 1);
  assert.ok(near(end.x, 0.4, 1e-6) && near(end.y, 0.3, 1e-6) && near(end.z, 0.4, 1e-6), JSON.stringify(end));

  const line = run([
    { op: "move", xyz_mm: [500, 300, 0] },
    { op: "arc", via_mm: [500, 300, 100], to_mm: [500, 300, 200] },
    { op: "home" },
  ]);
  assert.ok(line.program.issues.some((i) => i.kind === "reach"), JSON.stringify(line.program.issues));
});

test("a blend rounds the corner into the next move, but not before a gripper command", () => {
  const motionLines = (script: string) => script.split("\n").filter((l) => /^\s*mov[el][lj]?\(/.test(l) || /movel\(|movej\(/.test(l));
  const blended = run([
    { op: "move", xyz_mm: FRONT, blend_mm: 20 },
    { op: "move", xyz_mm: [700, 100, 100] },
    { op: "home" },
  ]);
  noIssues(blended.program);
  assert.ok(motionLines(blended.script).some((l) => /r=0\.020\)\s*$/.test(l)), "a corner is rounded");

  const before = run([
    { op: "move", xyz_mm: FRONT },
    { op: "move", xyz_mm: [700, 100, 100], blend_mm: 20 },
    { op: "grip" },
    { op: "release" },
    { op: "home" },
  ]);
  noIssues(before.program);
  assert.ok(!motionLines(before.script).some((l) => /r=0\.020/.test(l)), "no blend before a gripper command");
});

test("a plan that ends in a pick keeps it and ends with home", () => {
  loadCell(DEFAULT_CELL);
  const p = plan(CellState.initial(), [{ op: "pick", object: "box_r1" }]);
  assert.deepEqual(p.steps.map((s) => s.op), ["pick", "home"]);
  const program = buildProgram(p, CellState.initial());
  noIssues(program);
  assert.ok(endOf(program));
});
