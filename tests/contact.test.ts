// Phase 4: contact and process moves. The simulator models contact kinematically; these check
// what it simulates, what it refuses, and that the export is force-limited and checkable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePlan, type Plan } from "../src/shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, LOCATION_BY_ID, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { buildProgram, endOf, forceCap, type Program } from "../src/studio/motion.ts";
import { maxLinearSpeed, toURScript } from "../src/studio/urscript.ts";

const META = { instruction: "test", generatedAt: new Date(0) };

function run(cell: CellDefinition, steps: unknown[], setup?: (s: CellState) => void, speed = 250): { plan: Plan; program: Program; script: string; start: CellState } {
  loadCell(cell);
  const start = CellState.initial();
  setup?.(start);
  const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: speed, steps }, start.describe(), "ai");
  const program = buildProgram(plan, start);
  const script = toURScript(program, META);
  loadCell(DEFAULT_CELL);
  return { plan, program, script, start };
}

const clean = (p: Program) => assert.deepEqual(p.issues, [], JSON.stringify(p.issues));

test("a move until contact stops where it would touch, and the arm must find that contact", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "move", to: "pallet_a", slot: 0, above_mm: 100 }, { op: "move", by_mm: [0, -300, 0], until_contact_n: 20 }]);
  clean(program);
  const crawl = program.segments.find((s) => s.kind === "touchdown");
  assert.ok(crawl && crawl.kind === "touchdown");
  const surface = LOCATION_BY_ID.get("pallet_a")!.surface;
  assert.ok(Math.abs(crawl.to.y - surface) < 0.004, `stopped at ${crawl.to.y.toFixed(4)}, surface ${surface}`);
  assert.match(script, /if not touch_down\(p\[.*\], 20\):/);
  assert.match(script, /no contact within/);
  assert.ok(program.notes.includes("contact_check"));
});

test("a move until contact through free air treats any contact on the way as a fault", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "move", xyz_mm: [0, 600, 600] }, { op: "move", by_mm: [0, -100, 0], until_contact_n: 15 }]);
  clean(program);
  assert.match(script, /\n {2}if touch_down\(p\[.*\], 15\):/);
  assert.match(script, /touched something where nothing should be/);
});

test("a contact condition reads the result on the arm, with both sides in the script", () => {
  const { program, script } = run(DEFAULT_CELL, [
    { op: "move", to: "pallet_a", slot: 0, above_mm: 100 },
    { op: "move", by_mm: [0, -300, 0], until_contact_n: 20 },
    { op: "if", condition: { type: "contact" }, then: [{ op: "message", text: "found it" }], else: [{ op: "message", text: "nothing there" }] },
  ]);
  clean(program);
  assert.match(script, /global last_contact = False/);
  assert.match(script, /last_contact = touch_down\(/);
  assert.doesNotMatch(script, /ft_fail\("no contact/);
  // The side the simulation found comes first.
  assert.match(script, /if last_contact:[^\n]*\n\s+textmsg\("found it"\)\n\s+else:\n\s+textmsg\("nothing there"\)/);
});

test("a loop can't wait for contact", () => {
  loadCell(DEFAULT_CELL);
  const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: 250, steps: [{ op: "repeat", until: { type: "contact" }, body: [{ op: "move", by_mm: [0, -5, 0], until_contact_n: 10 }] }] }, CellState.initial().describe(), "ai");
  assert.ok(plan.refused?.some((r) => /can't wait for contact/.test(r)), JSON.stringify(plan.refused));
});

test("a push slides a part to another slot, the gripper guarded against it sticking", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "push", object: "billet_4", to_slot: 4 }]);
  clean(program);
  const b4 = program.final.get("billet_4")!;
  assert.deepEqual([b4.location, b4.slot, b4.layer], ["parts_table", 4, 0]);
  assert.ok(program.segments.some((s) => s.kind === "push"));
  assert.match(script, /thread pm_move\(\):/);
  assert.match(script, /if push_to\(p\[.*\], \d+\):/);
  assert.ok(maxLinearSpeed(script) <= 250 + 1e-9);
});

test("a push is refused when something is in the way, or the part is in a stack", () => {
  const blocked = run(DEFAULT_CELL, [{ op: "push", object: "box_r1", to_slot: 1 }], (s) => {
    s.move("box_r1", "pallet_a", 0, 0);
    s.move("box_b1", "pallet_a", 1, 0);
  });
  assert.equal(blocked.program.issues[0]?.kind, "blocked");
  const stacked = run(DEFAULT_CELL, [{ op: "push", object: "box_b1", to_slot: 2 }], (s) => {
    s.move("box_r1", "pallet_a", 0, 0);
    s.move("box_b1", "pallet_a", 0, 1);
  });
  assert.match(stacked.program.issues[0]?.detail ?? "", /stack/);
});

test("an insert presses the part home under force, searching in a spiral", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "pick", object: "billet_1" }, { op: "insert", location: "cnc", depth_mm: 20, force_n: 30, spiral_mm: 3 }]);
  clean(program);
  assert.equal(program.final.get("billet_1")!.location, "cnc");
  assert.match(script, /def insert_part\(goal, force, spiral, name\):/);
  assert.match(script, /insert_part\(p\[.*\], 30\.0, 0\.0030, "billet_1"\)/);
  assert.match(script, /force_mode\(tool_pose\(\), \[0, 0, 1, 0, 0, 0\], \[0, 0, force, 0, 0, 0\], 2, \[0\.1, 0\.1, 0\.010,/);
  assert.equal(maxLinearSpeed(script), 250);
});

test("forces are capped at half the arm's sensor range, and the program says so", () => {
  const { program, script } = run(BENCH_CELL, [{ op: "pick", object: "billet_1" }, { op: "insert", location: "cnc", depth_mm: 10, force_n: 100 }]);
  clean(program);
  loadCell(BENCH_CELL);
  const cap = forceCap();
  loadCell(DEFAULT_CELL);
  assert.equal(cap, 15);
  assert.ok(program.notes.includes("force_capped"));
  assert.match(script, /insert_part\(p\[.*\], 15\.0,/);
});

test("screwing in turns wrist 3 a third of a turn at a time, taking a new grip between them, until tight", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "pick", object: "billet_1" }, { op: "screw", direction: "in", location: "cnc", turns: 3, torque_nm: 2, pitch_mm: 1.5 }]);
  clean(program);
  assert.equal(program.final.get("billet_1")!.location, "cnc");
  assert.equal((script.match(/sc_tight = screw_turn\(/g) ?? []).length, 9);
  assert.equal((script.match(/if not sc_tight:/g) ?? []).length, 8);
  assert.equal(program.segments.filter((s) => s.kind === "regrip").length, 8);
  // Let go and back off straight along the tool, wherever tight came.
  assert.match(script, /movel\(pose_trans\(get_actual_tcp_pose\(\), p\[0, 0, -0\.050, 0, 0, 0\]\), a=a_lin, v=0\.150\)/);
  assert.ok(Number.isFinite(maxLinearSpeed(script)));
});

test("unscrewing takes a part off and holds it, stopping if it is stuck", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "screw", direction: "out", object: "billet_2", turns: 2 }, { op: "place", location: "reject_bin" }]);
  clean(program);
  assert.equal(program.final.get("billet_2")!.location, "reject_bin");
  assert.match(script, /if screw_turn\(p\[.*\], [\d.]+, 2\.00, 0\.0\):  # stuck past 2 N·m/);
  assert.match(script, /part_check\("billet_2"\)/);
  assert.match(script, /billet_2: stuck past 2 N·m/);
});

test("a hand-over needs a collaborative cell, a blocking popup first, and lets go on a pull", () => {
  const fenced = run(DEFAULT_CELL, [{ op: "pick", object: "box_r1" }, { op: "hand_over" }]);
  assert.equal(fenced.program.issues[0]?.kind, "safeguarding");

  const { program, script } = run(BENCH_CELL, [{ op: "pick", object: "billet_1" }, { op: "hand_over", pull_n: 12 }]);
  clean(program);
  assert.equal(program.final.get("billet_1"), undefined, "the part has left the cell");
  const popup = script.indexOf('popup("Hand-over');
  assert.ok(popup > 0 && script.slice(popup, popup + 200).includes("blocking=True"));
  assert.ok(popup < script.indexOf("wait_pull(12"), "the popup comes before the arm waits for the pull");
  assert.match(script, /def wait_pull\(limit, timeout, name\):/);
});

test("freedrive ends the plan, behind a blocking popup, and the next program doesn't assume where the arm is", () => {
  loadCell(BENCH_CELL);
  const scene = CellState.initial().describe();
  const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: 250, steps: [{ op: "freedrive", seconds: 20 }, { op: "move", to: "cnc" }] }, scene, "ai");
  loadCell(DEFAULT_CELL);
  assert.deepEqual(plan.steps, [{ op: "freedrive", seconds: 20 }], "no home and nothing after it");
  assert.ok(plan.refused?.some((r) => /after freedrive/.test(r)));

  const { program, script } = run(BENCH_CELL, [{ op: "freedrive", seconds: 20 }]);
  clean(program);
  assert.match(script, /popup\("Freedrive for 20 s.*blocking=True\)\n\s+freedrive_mode\(\)\n\s+sleep\(20\.0\)\n\s+end_freedrive_mode\(\)/);
  assert.equal(endOf(program), undefined);
  assert.equal(run(DEFAULT_CELL, [{ op: "freedrive", seconds: 20 }]).program.issues[0]?.kind, "safeguarding");

  loadCell(DEFAULT_CELL);
  const nested = validatePlan({ reply: "", question: null, max_speed_mm_s: 250, steps: [{ op: "repeat", times: 2, body: [{ op: "freedrive", seconds: 10 }] }] }, CellState.initial().describe(), "ai");
  assert.ok(nested.refused?.some((r) => /never inside a loop/.test(r)));
});

test("a trace can follow points or a spiral, lean back from the way it goes, and press on the surface", () => {
  const { program, script } = run(DEFAULT_CELL, [{ op: "trace", station: "pallet_a", shape: "path", points_mm: [[-100, 0], [100, 0], [100, 100]], tilt_deg: 20, press_n: 10 }]);
  clean(program);
  assert.match(script, /force_mode\(p\[0, 0, 0, 0, 0, 0\], \[0, 0, 1, 0, 0, 0\], \[0, 0, -10\.0, 0, 0, 0\], 2, \[0\.1, 0\.1, 0\.020,/);
  assert.match(script, /end_force_mode\(\)/);
  const beads = program.segments.filter((s) => s.kind === "movel" && s.bead);
  assert.equal(beads.length, 2);
  assert.ok(beads.every((s) => s.kind === "movel" && s.to.axes), "tilted, not pointing straight down");

  const spiral = run(DEFAULT_CELL, [{ op: "trace", station: "pallet_a", shape: "spiral", size_mm: [200, 200], turns: 2 }]);
  clean(spiral.program);
  assert.equal(spiral.program.segments.filter((s) => s.kind === "movel" && s.bead).length, 48);
});

test("the approve check reads force mode limits and refuses any move it can't read", () => {
  const base = "def p():\n  movel(p[0, 0, 0.5, 0, 3.14, 0], a=1.2, v=0.250)\n";
  assert.equal(maxLinearSpeed(base), 250);
  assert.equal(maxLinearSpeed(base + "  movel(goal, a=1.2, v=speed)\n"), Infinity);
  assert.equal(maxLinearSpeed(base + "  speedl([0, 0, 0.1, 0, 0, 0], 1.0, 2)\n"), Infinity);
  assert.equal(maxLinearSpeed(base + "  force_mode(tool_pose(), [0, 0, 1, 0, 0, 0], [0, 0, 20, 0, 0, 0], 2, [0.1, 0.1, 2.000, 0.17, 0.17, 0.17])\n"), 2000);
  assert.equal(maxLinearSpeed(base + "  force_mode(tool_pose(), [0, 0, 1, 0, 0, 0], [0, 0, 20, 0, 0, 0], 1, [0.1, 0.1, 0.01, 0.17, 0.17, 0.17])\n"), Infinity);
  // Speeds in comments and text don't count.
  assert.equal(maxLinearSpeed(base + '  textmsg("movel at v=9")  # movel(x, v=9)\n'), 250);
});

test("programs without contact moves carry none of their routines", () => {
  const { script } = run(DEFAULT_CELL, [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }]);
  for (const name of ["push_to", "insert_part", "screw_turn", "wait_pull", "last_contact", "force_mode", "freedrive"]) assert.ok(!script.includes(name), name);
});
