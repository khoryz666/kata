import { SAFEGUARDING, currentCell, safeguardingOf } from "./cell.ts";
import { ARM, currentArm, rotationVector } from "./kinematics.ts";
import type { Joints, Pose, V3 } from "./kinematics.ts";

/** A Studio direction in the controller's base frame. */
const toBase = (v: V3): V3 => [-v[0], v[2], v[1]];
import { HOME_JOINTS, TOUCH_OVERSHOOT, WEIGH_TOLERANCE, payloadCommand, type Command, type Program } from "./motion.ts";
import { JOINT_ACCEL, JOINT_SPEED, LIN_ACCEL, TOUCH_SPEED } from "./profile.ts";

/**
 * The bridge sets this input register before a run when the controller is URSim, which
 * has no force/torque sensor: weighing and touchdown checks then log instead of stopping.
 * Unset (a real arm, or no bridge) means strict.
 */
export const FT_LOG_ONLY_REGISTER = 65;

// URScript poses are in the controller's base frame: UR's base_link turned half
// a revolution about z. The Studio is y-up with base_link's x forward, so a
// Studio point (x, y, z) is (-x, z, y) there. The tool points straight down:
// a half turn about a horizontal axis at angle phi/2, where phi is the angle of
// the gripper's finger axis in the base frame.
// Any other orientation is written as the rotation vector of the tool frame in the base frame.
export function urPose(p: Pose): string {
  if (p.axes) return `p[${[-p.x, p.z, p.y, ...rotationVector(p, toBase)].map(fmt).join(", ")}]`;
  const phi = p.yaw + Math.PI / 2;
  const rx = Math.PI * Math.cos(phi / 2);
  const ry = Math.PI * Math.sin(phi / 2);
  return `p[${[-p.x, p.z, p.y, rx, ry, 0].map(fmt).join(", ")}]`;
}

/** Joint angles in radians, base to wrist 3: the same convention as the controller. */
function urJoints(q: Joints): string {
  return `[${q.map(fmt).join(", ")}]`;
}

function fmt(n: number): string {
  const v = Math.abs(n) < 5e-5 ? 0 : n;
  return v.toFixed(4);
}

export interface ScriptMeta {
  instruction: string;
  generatedAt: Date;
}

function payloadLine(c: Extract<Command, { kind: "payload" }>): string {
  return `set_payload(${c.kg.toFixed(2)}, [${c.cog.map((v) => v.toFixed(3)).join(", ")}])`;
}

/** The object named by the PICK comment just before command i, or a generic name. */
function pickedObject(commands: Command[], i: number): string {
  for (let j = i - 1; j >= 0; j--) {
    const c = commands[j];
    if (c.kind !== "comment") continue;
    return /^\d+ PICK (\S+)/.exec(c.text)?.[1] ?? "part";
  }
  return "part";
}

/**
 * The fastest tool speed in a script's straight and circular moves, mm/s (0 if it has none): the
 * approve API's speed check. A move given a time (t=) only ever takes longer than its speed allows.
 */
export function maxLinearSpeed(script: string): number {
  let max = 0;
  for (const m of script.matchAll(/^\s*move[lc]\(.*?\bv=([0-9.]+)/gm)) max = Math.max(max, Number(m[1]) * 1000);
  return max;
}

/** Whether the next thing the program does after command i is another move, so a blend into it can round the corner. */
function movesNext(commands: Command[], i: number): boolean {
  for (let j = i + 1; j < commands.length; j++) {
    const k = commands[j].kind;
    if (k === "comment") continue;
    return k === "movel" || k === "movej" || k === "movec";
  }
  return false;
}

/** A digital input compared with the value that is being waited or tested for. */
const reads = (pin: number, value: boolean) => `get_standard_digital_in(${pin}) == ${value ? "True" : "False"}`;

export function toURScript(program: Program, meta: ScriptMeta): string {
  const { kind, partInput } = currentArm().gripper;
  const vacuum = kind === "vacuum";
  const counters = [...new Set(program.commands.flatMap((c) => (c.kind === "counter" ? [c.name] : [])))];
  const looping = program.commands.some((c) => c.kind === "loop");
  const lines = [
    "# Seventh Axis program",
    `# Generated ${meta.generatedAt.toISOString()} from:`,
    `#   "${meta.instruction.replace(/\s+/g, " ").slice(0, 200)}"`,
    `# Simulated cycle time ${program.cycleTime.toFixed(1)} s, TCP speed capped at ${program.speed} mm/s.`,
    `# Safeguarding: ${SAFEGUARDING[safeguardingOf(currentCell())].label}.`,
    "# Review in simulation on the teach pendant before running on the arm.",
    ...(looping && !program.loop?.routed ? ["# The loop below is one full round of the cell, every move of it checked; it repeats exactly."] : []),
    ...(program.loop?.routed
      ? [
          "# The loop below decides where each part goes from the cell's inputs, and counts what it has put where.",
          "# Every place it can make was checked with the other stations full.",
        ]
      : []),
    ...(program.notes.includes("loop_unrolled")
      ? ["# NOTE: the loop never came back to a state it had been in, so this holds only the passes that were simulated."]
      : []),
    ...(program.notes.includes("branch_unchecked")
      ? ["# NOTE: one side of an input condition moves parts; the moves after it were checked for the other side only."]
      : []),
    ...(program.notes.includes("sim_decided")
      ? ["# NOTE: some decisions (counts, full or empty stations, what a part is) were made in simulation, not read from sensors."]
      : []),
    "",
    "def seventh_axis_program():",
    `  set_tcp(p[0, 0, ${fmt(ARM.tool)}, 0, 0, 0])`,
    `  ${payloadLine(payloadCommand(null))}  # the gripper alone`,
    `  home = ${urJoints(HOME_JOINTS)}`,
    `  a_lin = ${LIN_ACCEL}  # m/s^2`,
    `  a_joint = ${JOINT_ACCEL}  # rad/s^2`,
    `  v_joint = ${JOINT_SPEED}  # rad/s`,
    ...counters.map((name) => `  global c_${name} = 0`),
    "",
    "",
    `  # Force/torque: the ${currentArm().model}'s built-in flange sensor. Strict on a real arm; on URSim`,
    `  # (no sensor) the bridge sets input register ${FT_LOG_ONLY_REGISTER} and the checks only log.`,
    `  ft_strict = not read_input_boolean_register(${FT_LOG_ONLY_REGISTER})`,
    "  global td_goal = p[0, 0, 0, 0, 0, 0]",
    "  global td_done = False",
    "  thread td_move():",
    `    movel(td_goal, a=a_lin, v=${TOUCH_SPEED.toFixed(3)})`,
    "    td_done = True",
    "  end",
    "  def ft_fail(msg):",
    "    textmsg(msg)",
    "    if ft_strict:",
    "      popup(msg, title=\"Seventh Axis\", error=True, blocking=False)",
    "      halt",
    "    end",
    "  end",
    `  # Stop if the gripper closed on nothing: input ${partInput} reads true with a part held.`,
    "  def part_check(name):",
    `    if not get_standard_digital_in(${partInput}):`,
    "      ft_fail(str_cat(name, \": no part sensed after the grip. Missed pick?\"))",
    "    end",
    "  end",
    `  # Move towards goal at ${TOUCH_SPEED * 1000} mm/s and stop at the first contact over limit newtons, measured`,
    "  # as a change from the force before the descent. False if nothing was touched.",
    "  def touch_down(goal, limit):",
    "    td_goal = goal",
    "    td_done = False",
    "    f0 = get_tcp_force()",
    "    t = run td_move()",
    "    while not td_done:",
    "      f = get_tcp_force()",
    "      if norm([f[0] - f0[0], f[1] - f0[1], f[2] - f0[2]]) > limit:",
    "        kill t",
    "        stopl(2.0)",
    "        return True",
    "      end",
    "      sync()",
    "    end",
    "    return False",
    "  end",
    "  # Wait for an input; with a limit, stop the program if it never comes.",
    "  def wait_in(n, value, limit, name):",
    "    waited = 0",
    "    while get_standard_digital_in(n) != value:",
    "      sync()",
    "      waited = waited + get_steptime()",
    "      if limit > 0 and waited > limit:",
    "        textmsg(str_cat(name, \": no signal in time\"))",
    "        popup(str_cat(name, \": no signal in time\"), title=\"Seventh Axis\", error=True, blocking=False)",
    "        halt",
    "      end",
    "    end",
    "  end",
    "  # Mass in the gripper from the force since the sensor was zeroed at the grip.",
    "  def weighed_kg():",
    "    sleep(0.3)",
    "    f = get_tcp_force()",
    "    return norm([f[0], f[1], f[2]]) / 9.81",
    "  end",
    "",
    `  set_digital_out(0, False)  # ${vacuum ? "vacuum off" : "gripper open"}`,
    "  movej(home, a=a_joint, v=v_joint)",
  ];

  // Loops and conditions indent what is inside them.
  let depth = 0;
  // What each open block is, so its end knows whether it needs a filler line.
  const open: string[] = [];
  const out = lines;
  const flush = (block: string[]) => {
    out.push(...block.splice(0).map((l) => (l ? "  ".repeat(depth) + l : l)));
  };
  for (let i = 0; i < program.commands.length; i++) {
    const c = program.commands[i];
    const lines: string[] = [];
    switch (c.kind) {
      case "loop":
        open.push("loop");
        lines.push("", c.until ? `  while not (${reads(c.until.pin, c.until.value)}):  # until ${c.until.name}` : "  while (True):");
        flush(lines);
        depth++;
        break;
      case "def":
        open.push("def");
        lines.push("", `  def ${c.name}():`);
        flush(lines);
        depth++;
        break;
      case "when":
        open.push("when");
        lines.push(`  if ${c.expr}:${c.note ? `  # ${c.note}` : ""}`);
        flush(lines);
        depth++;
        break;
      case "raw":
        lines.push(`  ${c.text}`);
        break;
      case "if":
        open.push("if");
        lines.push(`  if ${reads(c.pin, c.value)}:  # ${c.name}`);
        flush(lines);
        depth++;
        break;
      case "else":
        depth--;
        lines.push("  else:");
        flush(lines);
        depth++;
        break;
      case "end": {
        // A loop must let the controller breathe, and an input condition may have an empty side.
        const block = open.pop();
        if (block === "loop" || block === "if") lines.push("  sync()");
        flush(lines);
        depth--;
        lines.push("  end");
        break;
      }
      case "set_out":
        lines.push(`  set_standard_digital_out(${c.pin}, ${c.value ? "True" : "False"})  # ${c.name} ${c.value ? "on" : "off"}`);
        break;
      case "wait_in":
        lines.push(`  wait_in(${c.pin}, ${c.value ? "True" : "False"}, ${c.timeout ?? 0}, "${c.name}")`);
        break;
      case "popup":
        lines.push(c.blocking ? `  popup("${c.text}", title="Seventh Axis", blocking=True)` : `  textmsg("${c.text}")`);
        break;
      case "counter":
        lines.push(c.set !== undefined ? `  c_${c.name} = ${c.set}` : `  c_${c.name} = c_${c.name} + ${c.add}`, `  textmsg("${c.name}: ", c_${c.name})`);
        break;
      case "comment":
        lines.push("", `  # ${c.text}`);
        break;
      case "movej": {
        // A blend only rounds a corner into another move; before anything else the arm stops.
        const r = c.r && movesNext(program.commands, i) ? `, r=${c.r.toFixed(3)}` : "";
        lines.push(`  movej(${urJoints(c.joints)}, a=a_joint, v=${c.v.toFixed(3)}${r})`);
        break;
      }
      case "movel": {
        const t = c.t ? `, t=${c.t.toFixed(2)}` : "";
        const r = c.r && movesNext(program.commands, i) ? `, r=${c.r.toFixed(3)}` : "";
        lines.push(`  movel(${urPose(c.pose)}, a=a_lin, v=${c.v.toFixed(3)}${t}${r})${c.t ? "  # turning the tool sets the time" : ""}`);
        break;
      }
      case "movec":
        lines.push(`  movec(${urPose(c.via)}, ${urPose(c.pose)}, a=a_lin, v=${c.v.toFixed(3)}, r=0, mode=0)`);
        break;
      case "gripper": {
        const what = vacuum ? (c.close ? "vacuum on" : "vacuum off") : c.close ? "gripper close" : "gripper open";
        lines.push(`  set_digital_out(0, ${c.close ? "True" : "False"})  # ${what}${c.empty ? ", on nothing" : ""}`);
        if (!c.close || c.empty) {
          // Closing on nothing on purpose: no part to check for.
          if (c.empty && program.commands[i + 1]?.kind === "sleep") lines.push(`  sleep(${(program.commands[++i] as Extract<Command, { kind: "sleep" }>).seconds.toFixed(2)})`);
          break;
        }
        // Give the grip its time to settle, then check something is in it.
        const next = program.commands[i + 1];
        if (next?.kind === "sleep") {
          lines.push(`  sleep(${next.seconds.toFixed(2)})`);
          i++;
        }
        lines.push(`  part_check("${pickedObject(program.commands, i)}")`);
        break;
      }
      case "sleep":
        lines.push(`  sleep(${c.seconds.toFixed(2)})`);
        break;
      case "payload":
        lines.push(`  ${payloadLine(c)}`);
        break;
      case "ft_zero":
        lines.push("  sleep(0.1)", "  zero_ftsensor()  # fingers around the part, nothing lifted yet");
        break;
      case "weigh": {
        const lo = c.kg * (1 - WEIGH_TOLERANCE);
        const hi = c.kg * (1 + WEIGH_TOLERANCE);
        lines.push(
          "  kg = weighed_kg()",
          `  if kg < ${lo.toFixed(2)} or kg > ${hi.toFixed(2)}:  # ${c.object}: ${c.kg} kg expected`,
          `    ft_fail(str_cat("${c.object}: weighed ", str_cat(kg, " kg, expected ${c.kg} kg. Missed pick or wrong part?")))`,
          "  end",
        );
        break;
      }
      case "touchdown": {
        // Aim a little past the expected surface; contact force decides where it stops.
        const goal = { ...c.pose, y: c.pose.y - TOUCH_OVERSHOOT };
        lines.push(
          `  if not touch_down(${urPose(goal)}, ${c.limit}):  # ${c.object}: stop at ${c.limit} N of contact`,
          `    ft_fail("${c.object}: no surface within ${TOUCH_OVERSHOOT * 1000} mm of where it should be")`,
          "  end",
        );
        break;
      }
      case "feed": {
        // Run the belt until the sensor sees a box at the pick position; give up after 30 s.
        const seen = c.io.sensor === "bridge" ? "read_input_boolean_register(64)" : `get_digital_in(${c.io.sensor})`;
        lines.push(
          `  set_digital_out(${c.io.belt}, True)  # ${c.station}: belt on`,
          ...(c.io.sensor === "bridge" ? ["  write_output_boolean_register(64, True)  # ask the bridge's simulated sensor"] : []),
          "  waited = 0",
          `  while not ${seen}:`,
          "    sync()",
          "    waited = waited + get_steptime()",
          "    if waited > 30:",
          `      set_digital_out(${c.io.belt}, False)`,
          `      textmsg("${c.station}: no box reached the pick position in 30 s")`,
          "      halt",
          "    end",
          "  end",
          `  set_digital_out(${c.io.belt}, False)  # ${c.station}: belt off, box in position`,
          ...(c.io.sensor === "bridge" ? ["  write_output_boolean_register(64, False)"] : []),
        );
        break;
      }
      case "cycle":
        lines.push(
          `  set_digital_out(${c.start}, True)  # ${c.station === "cnc" ? "CNC" : c.station} cycle start`,
          "  sleep(0.20)",
          `  set_digital_out(${c.start}, False)`,
          `  while not get_digital_in(${c.done}):  # wait for cycle complete, about ${c.seconds.toFixed(0)} s in simulation`,
          "    sync()",
          "  end",
        );
        break;
    }
    flush(lines);
  }

  lines.push("end", "", "seventh_axis_program()", "");
  return lines.join("\n");
}
