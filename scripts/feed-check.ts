// URSim check for robot-run conveyors: runs a two-pick program on a fed belt whose
// sensor is simulated by the bridge, and records the belt output toggling.
//   npm run ursim, then: node --experimental-strip-types scripts/feed-check.ts
import { Robot } from "../bridge/src/robot.ts";
import { validatePlan } from "../src/shared/plan.ts";
import { CellState, loadCell, type CellDefinition } from "../src/studio/cell.ts";
import { buildProgram } from "../src/studio/motion.ts";
import { toURScript } from "../src/studio/urscript.ts";

const cell: CellDefinition = {
  v: 1,
  name: "Fed line",
  description: "",
  stations: [
    { id: "belt", kind: "conveyor", label: "Belt", center: [0.35, -0.72], size: [1.4, 0.46], surface: 0.15, grid: [4, 1], maxLayers: 1, accepts: ["box"], io: { belt: 2, sensor: "bridge" } },
    { id: "pallet_1", kind: "pallet", label: "Pallet 1", center: [-0.7, 0.3], size: [0.62, 0.5], surface: -0.45, grid: [2, 2], maxLayers: 3, accepts: ["box"] },
  ],
  objects: [
    { id: "belt_1", kind: "box", color: "red", location: "belt", slot: 1, layer: 0 },
    { id: "belt_2", kind: "box", color: "blue", location: "belt", slot: 3, layer: 0 },
  ],
};
loadCell(cell);
const start = CellState.initial();
const plan = validatePlan(
  { reply: "", language: "en", question: null, max_speed_mm_s: 500, steps: [{ op: "pick", object: "belt_1" }, { op: "place", location: "pallet_1" }, { op: "pick", object: "belt_2" }, { op: "place", location: "pallet_1" }, { op: "home" }] },
  start.describe(),
  "ai",
);
const program = buildProgram(plan, start);
if (program.issues.length) throw new Error(JSON.stringify(program.issues));
const script = toURScript(program, { instruction: "fed belt check", generatedAt: new Date() });

const robot = new Robot(process.argv[2] ?? "127.0.0.1");
await robot.connect();
await robot.ready();
let beltOn = 0;
let last = false;
const result = await robot.run(script, (s) => {
  const on = Boolean(s.outputs & (1 << 2));
  if (on && !last) beltOn++;
  last = on;
});
robot.close();
console.log(`finished=${!result.stopped} in ${result.seconds.toFixed(1)} s (simulated ${program.cycleTime.toFixed(1)} s); belt switched on ${beltOn} times`);
process.exit(!result.stopped && beltOn === 2 ? 0 : 1);
