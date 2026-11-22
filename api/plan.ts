import { PLAN_JSON_SCHEMA, validatePlan, type PlanRequest, type SceneDescription } from "../src/shared/plan.js";
import { anonymousGate } from "./_lib/anon.js";
import { PLANNER_PROMPT } from "./_lib/planner-prompt.js";
import { generateJson, geminiConfigured } from "./_lib/gemini.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { redisConfigured } from "./_lib/redis.js";
import { caller, supabaseConfigured } from "./_lib/supabase.js";

const SYSTEM = PLANNER_PROMPT;

export async function GET(): Promise<Response> {
  // "anon" tells the public demo whether anonymous planning is switched on (it needs Redis).
  return json({ ai: await geminiConfigured(), anon: redisConfigured() });
}

export async function POST(req: Request): Promise<Response> {
  if (!(await geminiConfigured())) return json({ error: "planner_unconfigured" }, 503);
  const ip = clientIp(req);
  const user = supabaseConfigured() ? await caller(req) : null;
  if (user) {
    // People on the access list get the planner with the usual limit.
    if (!(await allow("plan", ip, 30, 600))) return json({ error: "rate_limited" }, 429);
  } else {
    // Everyone else is the public demo: tighter limits per visitor and per day, and only with Redis to enforce them.
    const verdict = await anonymousGate(redisConfigured(), [
      () => allow("plan-anon", ip, 10, 600),
      () => allow("plan-anon-day", "all", 500, 86400),
    ]);
    if (verdict === "unauthorized") return json({ error: "unauthorized" }, 401);
    if (verdict === "rate_limited") return json({ error: "rate_limited" }, 429);
  }

  let body: PlanRequest;
  try {
    body = (await readJson(req, 96_000)) as PlanRequest;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }

  const instruction = typeof body?.instruction === "string" ? body.instruction.trim() : "";
  if (!instruction || instruction.length > 2000 || !isScene(body.scene)) return json({ error: "invalid_input" }, 400);

  const history = Array.isArray(body.history)
    ? body.history
        .filter((h) => (h?.role === "user" || h?.role === "assistant") && typeof h.text === "string")
        .slice(-6)
        .map((h) => ({ role: h.role, text: h.text.slice(0, 500) }))
    : [];

  // What the simulator said about the last answer, when the Studio asks for another try.
  const issues = Array.isArray(body.issues) ? body.issues.filter((i): i is string => typeof i === "string").slice(0, 8).map((i) => i.slice(0, 300)) : [];

  try {
    const raw = await generateJson({
      system: SYSTEM,
      prompt: JSON.stringify({
        scene: body.scene,
        conversation: history,
        ...(Array.isArray(body.program) && body.program.length ? { program: body.program.slice(0, 60) } : {}),
        ...(issues.length ? { issues } : {}),
        instruction,
      }),
      schema: PLAN_JSON_SCHEMA,
      timeoutMs: 22_000,
    });
    return json(validatePlan(raw, body.scene, "ai"));
  } catch (err) {
    console.error("plan failed", err);
    return json({ error: "planner_failed" }, 502);
  }
}

function isScene(value: unknown): value is SceneDescription {
  const s = value as SceneDescription;
  return (
    !!s &&
    Array.isArray(s.objects) &&
    Array.isArray(s.locations) &&
    s.objects.length <= 200 &&
    s.locations.length <= 24 &&
    s.objects.every((o) => typeof o?.id === "string" && typeof o?.at === "string") &&
    s.locations.every((l) => typeof l?.id === "string" && Number.isInteger(l?.slots) && Number.isInteger(l?.max_layers))
  );
}
