// Seventh Axis bridge, command line.
//   node bridge/src/cli.ts status [host]
//   node bridge/src/cli.ts ready [host]
//   node bridge/src/cli.ts run <file.script> [host]
//   node bridge/src/cli.ts stop [host]
//   node bridge/src/cli.ts verify "<instruction>" [host]
// The host defaults to $ROBOT_HOST, then 127.0.0.1 (URSim in Docker).

import { readFileSync } from "node:fs";
import { Robot, type RobotState } from "./robot.ts";
import { verify } from "./verify.ts";

const [cmd, ...args] = process.argv.slice(2);
const hostArg = cmd === "run" || cmd === "verify" ? args[1] : args[0];
const host = hostArg ?? process.env.ROBOT_HOST ?? "127.0.0.1";

const deg = (r: number) => ((r * 180) / Math.PI).toFixed(1);
const describe = (s: RobotState) =>
  `${s.robotMode} · safety ${s.safetyMode} · ${s.playing ? "program running" : "no program"}\n` +
  `joints  ${s.q.map(deg).join("  ")} deg\n` +
  `tcp     ${s.tcp.slice(0, 3).map((v) => (v * 1000).toFixed(1)).join("  ")} mm`;

async function main(): Promise<void> {
  if (!cmd || !["status", "ready", "run", "stop", "verify"].includes(cmd)) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 8).join("\n").replace(/^\/\/ ?/gm, ""));
    process.exit(cmd ? 1 : 0);
  }
  const robot = new Robot(host);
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
      if (!args[0]) throw new Error('verify needs an instruction, e.g. "Stack the red boxes on pallet A, three high."');
      await robot.ready();
      const ok = await verify(robot, args[0]);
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
