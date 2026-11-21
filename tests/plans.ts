// Plans the tests simulate, recorded once from the rule-based planner Kata used to ship.
// They stand in for a planner's output: what the tests check is the simulation, the export
// and the app around them, given a plan.
import { readFileSync } from "node:fs";
import type { PlanRequest } from "../src/shared/plan.ts";

type Scene = PlanRequest["scene"];

const FILE = new URL("./fixtures/plans.json", import.meta.url);
const PLANS: Record<string, unknown> = JSON.parse(readFileSync(FILE, "utf8"));

/** A stable key for an instruction in a given scene. */
export function planKey(text: string, scene: Scene): string {
  // Recorded before scenes said how the cell is safeguarded.
  const { safeguarding: _, ...rest } = scene;
  const s = JSON.stringify(rest);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return `${text}\u0000${h.toString(36)}`;
}

/** The recorded raw plan (before validation) for this instruction in this scene. */
export function recorded(text: string, scene: Scene): unknown {
  const key = planKey(text, scene);
  if (!(key in PLANS)) throw new Error(`No recorded plan for ${JSON.stringify(text)} in this scene`);
  return structuredClone(PLANS[key]);
}

/** A planner for planChecked that answers from the recordings. */
export const recordedPlanner = (r: PlanRequest) => recorded(r.instruction, r.scene);
