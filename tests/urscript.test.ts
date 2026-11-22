import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, KINDS, loadCell } from "../src/studio/cell.ts";
import { currentArm } from "../src/studio/kinematics.ts";
import { buildProgram, payloadCommand, type Command } from "../src/studio/motion.ts";
import { JOINT_ACCEL, LIN_ACCEL, TOUCH_SPEED } from "../src/studio/profile.ts";
import { toURScript } from "../src/studio/urscript.ts";

const plan = (start: CellState, steps: unknown[]): Plan =>
  validatePlan({ reply: "", language: "en", question: null, max_speed_mm_s: 500, steps }, start.describe(), "ai");

/** The URScript for a pick and place on whatever cell is loaded. */
function scriptFor(object: string, location: string): { script: string; commands: Command[] } {
  const start = CellState.initial();
  const program = buildProgram(plan(start, [{ op: "pick", object }, { op: "place", location }, { op: "home" }]), start);
  assert.deepEqual(program.issues, []);
  return { script: toURScript(program, { instruction: "test", generatedAt: new Date(0) }), commands: program.commands };
}

const payloadLine = (c: Extract<Command, { kind: "payload" }>) => `set_payload(${c.kg.toFixed(2)}, [${c.cog.map((v) => v.toFixed(3)).join(", ")}])`;

test("moves print their own speed, and the header accelerations come from the profile", () => {
  const { script, commands } = scriptFor("box_r1", "pallet_a");
  assert.ok(script.includes(`a_lin = ${LIN_ACCEL}`));
  assert.ok(script.includes(`a_joint = ${JOINT_ACCEL}`));
  const movel = commands.find((c): c is Extract<Command, { kind: "movel" }> => c.kind === "movel")!;
  const movej = commands.find((c): c is Extract<Command, { kind: "movej" }> => c.kind === "movej")!;
  // A move may round its corner into the next (r=).
  assert.ok(script.includes(`, a=a_lin, v=${movel.v.toFixed(3)}`));
  assert.ok(script.includes(`, a=a_joint, v=${movej.v.toFixed(3)}`));
});

test("the program starts with the gripper alone as payload, and a pick adds the part", () => {
  const { script, commands } = scriptFor("box_r1", "pallet_a");
  const gripperOnly = payloadCommand(null);
  assert.equal(gripperOnly.kg, currentArm().gripper.kg);
  const lines = script.split("\n").filter((l) => l.includes("set_payload("));
  assert.ok(lines[0].includes(payloadLine(gripperOnly)));
  const held = commands.find((c): c is Extract<Command, { kind: "payload" }> => c.kind === "payload" && c.part > 0)!;
  assert.ok(Math.abs(held.kg - (currentArm().gripper.kg + KINDS.box.kg)) < 1e-9);
  assert.ok(script.includes(payloadLine(held)));
});

test("the vacuum cell prints vacuum on and checks for a part; the bench's fingers close", () => {
  const cell1 = scriptFor("box_r1", "pallet_a").script;
  assert.match(cell1, /vacuum on/);
  assert.match(cell1, /part_check\(/);
  loadCell(BENCH_CELL);
  try {
    const bench = scriptFor("billet_1", "done_tray").script;
    assert.match(bench, /close/);
    assert.doesNotMatch(bench, /vacuum on/);
    assert.match(bench, /part_check\(/);
  } finally {
    loadCell(DEFAULT_CELL);
  }
});

test("the part check follows the grip's sleep, names the picked object, and stops only when strict", () => {
  const { script } = scriptFor("box_r1", "pallet_a");
  assert.match(script, /vacuum on\n\s+sleep\(0\.40\)\n\s+part_check\("box_r1"\)/);
  assert.ok(script.includes(`get_standard_digital_in(${currentArm().gripper.partInput})`));
  assert.match(script, /def part_check\(name\):\n[\s\S]*?ft_fail\(/);
});

test("the touchdown moves at the touchdown speed", () => {
  const { script } = scriptFor("box_r1", "pallet_a");
  assert.ok(script.includes(`movel(td_goal, a=a_lin, v=${TOUCH_SPEED.toFixed(3)})`));
});
