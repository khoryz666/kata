import { validatePlan, type Plan, type PlanRequest, type Step } from "../shared/plan.ts";
import { db } from "../app/supabase.ts";
import { CellState, loadCell, type CellDefinition } from "./cell.ts";
import { applyCellEdits } from "./celledit.ts";
import { isDemo } from "./demo.ts";
import { buildProgram, describeIssue, type Program } from "./motion.ts";
export type PlannerMode = "ai" | "unavailable";

/** Anything else that can answer a request with a raw plan: the evaluation harness, recorded test plans. */
export type Planner = (request: PlanRequest) => unknown;

export async function plannerMode(): Promise<PlannerMode> {
  try {
    const res = await fetch("/api/plan", { method: "GET" });
    if (!res.ok) return "unavailable";
    const body = (await res.json()) as { ai?: boolean; anon?: boolean };
    // Visitors without an account get the AI planner only where the server can limit them.
    if (isDemo && !body.anon) return "unavailable";
    return body.ai ? "ai" : "unavailable";
  } catch {
    return "unavailable";
  }
}

const SORRY = {
  unavailable: "The AI planner isn't available here, so I can't plan that. Nothing was changed.",
  busy: "The AI planner is busy right now. Nothing was planned; try again in a minute.",
  failed: "The AI planner didn't answer, so nothing was planned. Try again.",
};

/** No plan: the planner couldn't be asked. The reply says why; nothing moves and nothing changes. */
function noPlan(why: keyof typeof SORRY, request: PlanRequest): Plan {
  return validatePlan({ reply: SORRY[why], question: null, steps: [] }, request.scene, "local");
}

/** `onBusy` is called when the server turned the request away for rate limiting. */
export async function plan(request: PlanRequest, mode: PlannerMode | Planner, onBusy?: () => void): Promise<Plan> {
  if (typeof mode === "function") return validatePlan(await mode(request), request.scene, "local");
  if (mode !== "ai") return noPlan("unavailable", request);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const token = (await db.auth.getSession()).data.session?.access_token;
    const res = await fetch("/api/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(request),
      signal: controller.signal,
    });
    if (res.ok) return validatePlan(await res.json(), request.scene, "ai");
    if (res.status === 429) {
      onBusy?.();
      return noPlan("busy", request);
    }
    return noPlan("failed", request);
  } catch {
    return noPlan("failed", request);
  } finally {
    clearTimeout(timer);
  }
}

/** A plan, the cell it applies to (after any edits it made), and its simulation. */
export interface Checked {
  plan: Plan;
  /** Null when the plan has no steps. */
  program: Program | null;
  cell: CellDefinition;
  /** The cell's contents before the program runs. */
  start: CellState;
  /** What the plan's cell edits did, in plain words. */
  applied: string[];
  refused: string[];
  /** How many times the planner was asked again after the simulator found problems. */
  retries: number;
  /** The plan asked to change the cell where that isn't allowed; those changes were left out. */
  wantsCell?: boolean;
}

/** How many times the planner gets to fix what the simulator found. */
const RETRIES = 2;

/**
 * Plans an instruction, applies any changes it makes to the cell, and simulates it. When
 * the simulator finds problems with an AI plan, they go back to the planner for another
 * try before the operator sees anything. On return the cell given back is the one loaded.
 */
export async function planChecked(
  request: PlanRequest,
  mode: PlannerMode | Planner,
  at: { cell: CellDefinition; state: CellState; edits: boolean },
  onBusy?: () => void,
): Promise<Checked> {
  let issues: string[] = [];
  for (let retries = 0; ; retries++) {
    loadCell(at.cell);
    const raw = await plan(issues.length ? { ...request, issues } : request, mode, onBusy);
    const checked = check(raw, at);
    const problems = [
      ...checked.refused,
      ...(checked.plan.refused ?? []).map((r) => `Refused: ${r}`),
      ...(checked.program?.issues ?? []).map((i) => `${describeIssue(i)} (${i.detail}; step ${i.step + 1} is ${brief(checked.plan.steps[i.step])})`),
    ];
    if (!problems.length || raw.source !== "ai" || raw.playground || retries >= RETRIES) return { ...checked, retries };
    issues = problems.slice(0, 8);
  }
}

/** Applies a plan's cell edits and simulates its steps in the resulting cell. */
function check(raw: Plan, at: { cell: CellDefinition; state: CellState; edits: boolean }): Omit<Checked, "retries"> {
  let cell = at.cell;
  let start = at.state.clone();
  let applied: string[] = [];
  let refused: string[] = [];
  if (raw.cell_edits?.length) {
    if (at.edits) {
      const result = applyCellEdits(cell, raw.cell_edits, [...start.objects.values()]);
      ({ applied, refused } = result);
      if (applied.length) {
        cell = result.cell;
        loadCell(cell);
        start = new CellState(cell.objects);
      }
    }
  }
  // Where the cell can't be changed from here, the plan is just its steps: nothing downstream
  // (saving, approving) should see edits that were never made.
  const wantsCell = Boolean(raw.cell_edits?.length) && !at.edits;
  // Against the cell as it now is: steps for a station that could not be built are refused here.
  const { cell_edits, refused: dropped, ...steps } = raw;
  const again = validatePlan(steps, start.describe(), raw.source);
  const all = [...(dropped ?? []), ...(again.refused ?? [])];
  const plan: Plan = { ...again, ...(cell_edits && at.edits ? { cell_edits } : {}), ...(all.length ? { refused: all } : {}) };
  const program = plan.steps.length ? buildProgram(plan, start) : null;
  return { plan, program, cell, start, applied, refused, ...(wantsCell ? { wantsCell } : {}) };
}

function brief(step: Step | undefined): string {
  return step ? JSON.stringify(step).slice(0, 160) : "missing";
}
