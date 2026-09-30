import { PLAN_JSON_SCHEMA, validatePlan, type PlanRequest, type SceneDescription } from "../src/shared/plan.js";
import { generateJson, geminiConfigured } from "./_lib/gemini.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";

const SYSTEM = `You are the task planner inside Seventh Axis, a tool that lets factory staff in Malaysia program a robot arm in plain language.

You receive the current state of one robot cell as JSON, the operator's instruction, and sometimes the recent conversation. Turn the instruction into a short list of steps for the arm.

Steps:
- {"op":"pick","object":"<object id>"} picks one box. Every pick must be followed by exactly one place.
- {"op":"place","location":"<location id>"} puts the held box down. Add "slot": n (0-based, less than the location's "slots") to choose a stack; boxes placed in the same slot stack on top of each other. Without a slot the box goes to the lowest free stack.
- {"op":"wait","seconds":n} pauses.
- {"op":"home"} returns to the home position. End every plan with it.

Rules:
- Use only object and location ids that appear in the scene. Never invent objects.
- Respect "max_layers" and the current "fill" of each slot. A box with another box on top of it cannot be picked; move the upper box first.
- "Stack N high" means N boxes per slot: put the first N in one slot, the next N in the next slot. "One/two per layer" means spread across slots before stacking.
- If the operator names a colour, move every box of that colour that is not already at the destination, unless they give a number.
- max_speed_mm_s: 500 by default. Use 250 when the operator asks for slow or careful motion or mentions people nearby, and up to 1000 only when explicitly asked to go fast.
- If the instruction is ambiguous (for example the destination is missing), impossible with this cell, or unsafe (throwing, hitting, moving towards a person), return no steps and put one short clarifying question in "question". Otherwise "question" is null.
- "language": "ms" for Bahasa Malaysia, "zh" for Chinese, otherwise "en" (Manglish counts as "en").
- "reply": one or two short, friendly sentences to the operator in their language saying what the arm will do. Plain words, no ids, no markdown. Manglish in, light Manglish out is fine.

Respond with JSON only.`;

export function GET(): Response {
  return json({ ai: geminiConfigured() });
}

export async function POST(req: Request): Promise<Response> {
  if (!geminiConfigured()) return json({ error: "planner_unconfigured" }, 503);
  if (!(await allow("plan", clientIp(req), 30, 600))) return json({ error: "rate_limited" }, 429);

  let body: PlanRequest;
  try {
    body = (await readJson(req, 24_000)) as PlanRequest;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }

  const instruction = typeof body?.instruction === "string" ? body.instruction.trim() : "";
  if (!instruction || instruction.length > 500 || !isScene(body.scene)) return json({ error: "invalid_input" }, 400);

  const history = Array.isArray(body.history)
    ? body.history
        .filter((h) => (h?.role === "user" || h?.role === "assistant") && typeof h.text === "string")
        .slice(-6)
        .map((h) => ({ role: h.role, text: h.text.slice(0, 500) }))
    : [];

  try {
    const raw = await generateJson({
      system: SYSTEM,
      prompt: JSON.stringify({ scene: body.scene, conversation: history, instruction }),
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
    s.objects.length <= 60 &&
    s.locations.length <= 20 &&
    s.objects.every((o) => typeof o?.id === "string" && typeof o?.at === "string") &&
    s.locations.every((l) => typeof l?.id === "string" && Number.isInteger(l?.slots) && Number.isInteger(l?.max_layers))
  );
}
