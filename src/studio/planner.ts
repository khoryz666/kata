import { validatePlan, type Plan, type PlanRequest } from "../shared/plan.ts";
import { db } from "../app/supabase.ts";
import { planOffline } from "./offline-planner.ts";

export type PlannerMode = "ai" | "offline";

export async function plannerMode(): Promise<PlannerMode> {
  try {
    const res = await fetch("/api/plan", { method: "GET" });
    if (!res.ok) return "offline";
    const body = (await res.json()) as { ai?: boolean };
    return body.ai ? "ai" : "offline";
  } catch {
    return "offline";
  }
}

export async function plan(request: PlanRequest, mode: PlannerMode): Promise<Plan> {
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
    } catch {
      // fall through to the offline planner
    } finally {
      clearTimeout(timer);
    }
  }
  return validatePlan(planOffline(request.instruction, request.scene), request.scene, "offline");
}
