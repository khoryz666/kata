import { ARM, currentArm } from "./kinematics.ts";
import type { Joints, Pose } from "./kinematics.ts";
import { HOME_JOINTS, TOUCH_OVERSHOOT, WEIGH_TOLERANCE, type Program } from "./motion.ts";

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
function urPose(p: Pose): string {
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

export function toURScript(program: Program, meta: ScriptMeta): string {
  const v = (program.speed / 1000).toFixed(3);
  const lines = [
    "# Seventh Axis program",
    `# Generated ${meta.generatedAt.toISOString()} from:`,
    `#   "${meta.instruction.replace(/\s+/g, " ").slice(0, 200)}"`,
    `# Simulated cycle time ${program.cycleTime.toFixed(1)} s, TCP speed capped at ${program.speed} mm/s.`,
    "# Review in simulation on the teach pendant before running on the arm.",
    "",
    "def seventh_axis_program():",
    `  set_tcp(p[0, 0, ${fmt(ARM.tool)}, 0, 0, 0])`,
    "  set_payload(0.0)",
    `  home = ${urJoints(HOME_JOINTS)}`,
    `  v_move = ${v}  # m/s`,
    "  v_slow = 0.150  # m/s, approach and retreat",
    "  a_lin = 0.8",
    "  a_joint = 1.2",
    "  v_joint = 1.05",
    "  v_joint_slow = 0.5  # rad/s, carrying something fragile",
    "",
    "",
    `  # Force/torque: the ${currentArm().model}'s built-in flange sensor. Strict on a real arm; on URSim`,
    `  # (no sensor) the bridge sets input register ${FT_LOG_ONLY_REGISTER} and the checks only log.`,
    `  ft_strict = not read_input_boolean_register(${FT_LOG_ONLY_REGISTER})`,
    "  global td_goal = p[0, 0, 0, 0, 0, 0]",
    "  global td_done = False",
    "  thread td_move():",
    "    movel(td_goal, a=0.5, v=0.02)",
    "    td_done = True",
    "  end",
    "  def ft_fail(msg):",
    "    textmsg(msg)",
    "    if ft_strict:",
    "      popup(msg, title=\"Seventh Axis\", error=True, blocking=False)",
    "      halt",
    "    end",
    "  end",
    "  # Move towards goal at 20 mm/s and stop at the first contact over limit newtons, measured",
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
    "  # Mass in the gripper from the force since the sensor was zeroed at the grip.",
    "  def weighed_kg():",
    "    sleep(0.3)",
    "    f = get_tcp_force()",
    "    return norm([f[0], f[1], f[2]]) / 9.81",
    "  end",
    "",
    "  set_digital_out(0, False)  # gripper open",
    "  movej(home, a=a_joint, v=v_joint)",
  ];

  for (const c of program.commands) {
    switch (c.kind) {
      case "comment":
        lines.push("", `  # ${c.text}`);
        break;
      case "movej":
        lines.push(`  movej(${urJoints(c.joints)}, a=a_joint, v=${c.slow ? "v_joint_slow" : "v_joint"})`);
        break;
      case "movel":
        lines.push(`  movel(${urPose(c.pose)}, a=a_lin, v=${c.slow ? "v_slow" : "v_move"})`);
        break;
      case "gripper":
        lines.push(`  set_digital_out(0, ${c.close ? "True" : "False"})  # gripper ${c.close ? "close" : "open"}`);
        break;
      case "sleep":
        lines.push(`  sleep(${c.seconds.toFixed(2)})`);
        break;
      case "payload":
        lines.push(`  set_payload(${c.kg.toFixed(1)})`);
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
          "  set_digital_out(1, True)  # CNC cycle start",
          "  sleep(0.20)",
          "  set_digital_out(1, False)",
          `  while not get_digital_in(1):  # wait for cycle complete, about ${c.seconds.toFixed(0)} s in simulation`,
          "    sync()",
          "  end",
        );
        break;
    }
  }

  lines.push("end", "", "seventh_axis_program()", "");
  return lines.join("\n");
}
