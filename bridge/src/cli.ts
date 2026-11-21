// Seventh Axis bridge, command line.
//   npm run bridge -- status [host]
//   npm run bridge -- ready [host]
//   npm run bridge -- run <file.script> [host] [--ursim]
//   npm run bridge -- stop [host]
//   npm run bridge -- verify <plan.json> [host] [--ursim]   (e.g. bridge/plans/stack-red.json)
//   npm run bridge -- pair <CODE> [server]    link this bridge to a robot in your workspace
//   npm run bridge -- serve [host]            go online and run approved programs
// The host defaults to $ROBOT_HOST, then the robot's saved host (serve), then 127.0.0.1 (URSim).
// --ursim: the controller is URSim, which has no gripper or force sensor, so the program's part and
// force checks log instead of stopping it (as the bridge does for a robot marked simulated).

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CONFIG_PATH, loadConfig, pair, serve, type Confirm } from "./agent.ts";
import { Robot, type RobotState } from "./robot.ts";
import { verify } from "./verify.ts";

const COMMANDS = ["status", "ready", "run", "stop", "verify", "pair", "serve"];
const argv = process.argv.slice(2);
const ursim = argv.includes("--ursim");
const [cmd, ...args] = argv.filter((a) => a !== "--ursim");
const hostArg = cmd === "run" || cmd === "verify" ? args[1] : cmd === "pair" ? undefined : args[0];
const host = hostArg ?? process.env.ROBOT_HOST ?? "127.0.0.1";
const stamp = () => new Date().toLocaleTimeString("en-GB");

const deg = (r: number) => ((r * 180) / Math.PI).toFixed(1);
const describe = (s: RobotState) =>
  `${s.robotMode} · safety ${s.safetyMode} · ${s.playing ? "program running" : "no program"}\n` +
  `joints  ${s.q.map(deg).join("  ")} deg\n` +
  `tcp     ${s.tcp.slice(0, 3).map((v) => (v * 1000).toFixed(1)).join("  ")} mm\n` +
  `force   ${s.force.slice(0, 3).map((v) => v.toFixed(1)).join("  ")} N · torque ${s.force.slice(3).map((v) => v.toFixed(2)).join("  ")} Nm`;

/**
 * The start confirmation at this PC: the operator types START. Without a console (a service
 * or a redirected input) nobody can answer, so every run is refused.
 */
const confirmAtConsole: Confirm = (question, until, signal) =>
  new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      console.log(`${stamp()} No console to confirm at: refusing. Run the bridge in a terminal at the cell.`);
      return resolve(false);
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const finish = (ok: boolean, why?: string) => {
      clearTimeout(timer);
      rl.close();
      if (why) console.log(`${stamp()} ${why}`);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false, "Approval expired before anyone confirmed."), Math.max(0, until.getTime() - Date.now()));
    signal.addEventListener("abort", () => finish(false, "Cancelled: a stop was sent."), { once: true });
    rl.question(`
${question}
Type START and press Enter to run, anything else to refuse: `, (answer) =>
      finish(answer.trim() === "START", answer.trim() === "START" ? undefined : "Refused at the bridge PC."),
    );
  });

async function main(): Promise<void> {
  if (!cmd || !COMMANDS.includes(cmd)) {
    const usage = readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(0, 9);
    console.log(usage.map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
    process.exit(cmd ? 1 : 0);
  }

  if (cmd === "pair") {
    if (!args[0]) throw new Error("pair needs the 8-character code from the app");
    const config = await pair(args[0], args[1] ?? process.env.SEVENTH_AXIS_URL ?? "https://kata-seventh-axis.vercel.app");
    console.log(`Paired with ${config.robot.name} (${config.robot.model}). Saved to ${CONFIG_PATH}.\nNext: npm run bridge -- serve`);
    return;
  }

  if (cmd === "serve") {
    const shutdown = await serve(loadConfig(), hostArg ?? process.env.ROBOT_HOST, (m) => console.log(`${stamp()} ${m}`), confirmAtConsole);
    const quit = async () => {
      console.log(`${stamp()} Going offline`);
      await shutdown();
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
    return;
  }

  const robot = new Robot(host, { simulator: ursim });
  robot.on("message", (m) => console.log(`[controller] ${m}`));
  await robot.connect();
  console.log(`Connected to ${host}, controller ${robot.version}`);
  try {
    if (cmd === "status") console.log(describe(robot.state!));
    else if (cmd === "ready") {
      await robot.ready();
      console.log(describe(robot.state!));
    } else if (cmd === "stop") {
      await robot.stop();
      console.log("Stopped.");
    } else if (cmd === "run") {
      if (!args[0]) throw new Error("run needs a .script file");
      await robot.ready();
      const { seconds, stopped } = await robot.run(readFileSync(args[0], "utf8"));
      console.log(`${stopped ? "Stopped" : "Finished"} after ${seconds.toFixed(1)} s.\n${describe(robot.state!)}`);
    } else if (cmd === "verify") {
      if (!args[0]) throw new Error("verify needs a plan file, e.g. bridge/plans/stack-red.json");
      const raw = JSON.parse(readFileSync(args[0], "utf8"));
      await robot.ready();
      const ok = await verify(robot, raw);
      process.exitCode = ok ? 0 : 1;
    }
  } finally {
    robot.close();
  }
}

main().catch((e: Error) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
