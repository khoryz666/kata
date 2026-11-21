// End-to-end check: simulate a saved plan in the Studio's demo cell, run the exported
// URScript on the controller, and compare where the arm actually went with what the
// Studio simulated. Plans are JSON files ({ instruction?, steps, max_speed_mm_s? }), such
// as bridge/plans/stack-red.json or the steps of a program saved in the app.

import { validatePlan } from "../../src/shared/plan.ts";
import { CellState } from "../../src/studio/cell.ts";
import { rotationVector, solveIK, wrap, type Joints, type Pose, type V3 } from "../../src/studio/kinematics.ts";
import { HOME_JOINTS, buildProgram } from "../../src/studio/motion.ts";
import { toURScript } from "../../src/studio/urscript.ts";
import type { Robot, RobotState } from "./robot.ts";

/** Joint error allowed at a commanded joint target, rad (about 0.1 degree). */
const JOINT_TOL = 0.002;
/** TCP position error allowed at a straight-line target, m. */
const TCP_TOL = 0.001;
/** A straight-line target must be reached in the same arm configuration as simulated, rad. */
const BRANCH_TOL = 0.01;
/** Tool orientation error allowed at a straight-line target, rad (about 0.1 degree). */
const TURN_TOL = 0.002;

const jointErr = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(wrap(v - b[i]))));
/** Studio (y-up) point to the controller's base frame, as in urscript.ts. */
const toBase = (p: Pose) => [-p.x, p.z, p.y];
const dirToBase = (v: V3): V3 => [-v[0], v[2], v[1]];

/** The angle between two orientations given as rotation vectors, rad. */
function turnBetween(a: number[], b: number[]): number {
  const quat = ([x, y, z]: number[]) => {
    const t = Math.hypot(x, y, z);
    const s = t < 1e-12 ? 0 : Math.sin(t / 2) / t;
    return [x * s, y * s, z * s, Math.cos(t / 2)];
  };
  const [p, q] = [quat(a), quat(b)];
  return 2 * Math.acos(Math.min(1, Math.abs(p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3])));
}

export async function verify(robot: Robot, raw: { instruction?: string }): Promise<boolean> {
  const state = CellState.initial();
  const instruction = typeof raw.instruction === "string" ? raw.instruction : "bridge verify";
  const plan = validatePlan(raw, state.describe(), "local");
  if (!plan.steps.length) throw new Error("The plan file has no steps the demo cell understands");
  const program = buildProgram(plan, state);
  if (program.issues.length) throw new Error(`The Studio rejected this plan: ${JSON.stringify(program.issues)}`);
  if (program.commands.some((c) => c.kind === "cycle")) throw new Error("Pick a task without a CNC cycle: URSim has no machine to answer it");
  const script = toURScript(program, { instruction, generatedAt: new Date() });

  // Targets, in order: the program starts by moving home.
  const targets: ({ kind: "joint"; q: Joints } | { kind: "line"; xyz: number[]; rot: V3; q: Joints })[] = [{ kind: "joint", q: HOME_JOINTS }];
  let last = HOME_JOINTS;
  for (const c of program.commands) {
    if (c.kind === "movej") targets.push({ kind: "joint", q: (last = c.joints) });
    if (c.kind === "movel") targets.push({ kind: "line", xyz: toBase(c.pose), rot: rotationVector(c.pose, dirToBase), q: (last = solveIK(c.pose, last)!) });
  }

  console.log(`Plan: ${plan.steps.length} steps, ${targets.length} moves, simulated cycle ${program.cycleTime.toFixed(1)} s`);
  const trace: RobotState[] = [];
  const { seconds } = await robot.run(script, (s) => trace.push(s));
  console.log(`Ran in ${seconds.toFixed(1)} s on the controller (${trace.length} samples)`);

  // Walk the trace in order: each target must be reached after the previous one.
  let from = 0;
  let worstJ = 0;
  let worstP = 0;
  let worstB = 0;
  let worstR = 0;
  const failures: string[] = [];
  targets.forEach((t, i) => {
    let best = Infinity;
    let at = -1;
    for (let k = from; k < trace.length; k++) {
      const e = t.kind === "joint" ? jointErr(trace[k].q, t.q) : Math.hypot(...t.xyz.map((v, j) => v - trace[k].tcp[j]));
      if (e < best) {
        best = e;
        at = k;
      }
      // Stop at the first close approach so later visits to the same spot don't steal the match.
      if (best < (t.kind === "joint" ? JOINT_TOL : TCP_TOL) && e > best * 4 + 1e-4) break;
    }
    if (at < 0) {
      failures.push(`move ${i + 1}: never reached`);
      return;
    }
    from = at;
    if (t.kind === "joint") {
      worstJ = Math.max(worstJ, best);
      if (best > JOINT_TOL) failures.push(`move ${i + 1} (joint): off by ${((best * 180) / Math.PI).toFixed(3)} deg`);
    } else {
      worstP = Math.max(worstP, best);
      const branch = jointErr(trace[at].q, t.q);
      worstB = Math.max(worstB, branch);
      const turn = turnBetween(trace[at].tcp.slice(3, 6), t.rot);
      worstR = Math.max(worstR, turn);
      if (turn > TURN_TOL) failures.push(`move ${i + 1} (line): tool turned ${((turn * 180) / Math.PI).toFixed(3)} deg off`);
      if (best > TCP_TOL) failures.push(`move ${i + 1} (line): off by ${(best * 1000).toFixed(2)} mm`);
      if (branch > BRANCH_TOL) failures.push(`move ${i + 1} (line): arm configuration differs by ${((branch * 180) / Math.PI).toFixed(2)} deg`);
    }
  });

  console.log(`Worst joint-target error   ${((worstJ * 180) / Math.PI).toFixed(4)} deg`);
  console.log(`Worst line-target error    ${(worstP * 1000).toFixed(3)} mm`);
  console.log(`Worst configuration drift  ${((worstB * 180) / Math.PI).toFixed(4)} deg`);
  console.log(`Worst tool orientation     ${((worstR * 180) / Math.PI).toFixed(4)} deg`);
  if (failures.length) {
    console.log(`FAIL\n  ${failures.join("\n  ")}`);
    return false;
  }
  console.log("PASS: the controller followed the simulated program.");
  return true;
}
