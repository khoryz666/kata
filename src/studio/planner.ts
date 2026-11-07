import { validatePlan, type Plan, type PlanRequest } from "../shared/plan.ts";
import { db } from "../app/supabase.ts";
import { isDemo } from "./demo.ts";
import { planOffline } from "./offline-planner.ts";

export type PlannerMode = "ai" | "offline";

export async function plannerMode(): Promise<PlannerMode> {
  try {
    const res = await fetch("/api/plan", { method: "GET" });
    if (!res.ok) return "offline";
    const body = (await res.json()) as { ai?: boolean; anon?: boolean };
    // Visitors without an account get the AI planner only where the server can limit them.
    if (isDemo && !body.anon) return "offline";
    return body.ai ? "ai" : "offline";
  } catch {
    return "offline";
  }
}

/** `onBusy` is called when the server turned the request away for rate limiting, before the offline planner takes over. */
export async function plan(request: PlanRequest, mode: PlannerMode, onBusy?: () => void): Promise<Plan> {
  if (mode === "ai") {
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
      if (res.status === 429) onBusy?.();
    } catch {
      // fall through to the offline planner
    } finally {
      clearTimeout(timer);
    }
  }
  return validatePlan(planOffline(request.instruction, request.scene), request.scene, "offline");
}
