import { PLAN_JSON_SCHEMA, validatePlan, type PlanRequest, type SceneDescription } from "../src/shared/plan.js";
import { anonymousGate } from "./_lib/anon.js";
import { generateJson, geminiConfigured } from "./_lib/gemini.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { redisConfigured } from "./_lib/redis.js";
import { caller, supabaseConfigured } from "./_lib/supabase.js";

const SYSTEM = `You are the task planner inside Seventh Axis, a tool that lets factory staff in Malaysia program a robot arm in plain language.

You receive the current state of one robot cell as JSON, the operator's instruction, and sometimes the recent conversation. Turn the instruction into a short list of steps for the arm.

The cell has boxes (4.5 kg; one may be "fragile", and the conveyor camera marks some "condition":"damaged"), a 14 kg crate, and aluminium billets (1.2 kg, "state" raw or finished) on a parts table next to a CNC machine.

Steps:
- {"op":"pick","object":"<object id>"} picks one object. Every pick must be followed by exactly one place.
- {"op":"place","location":"<location id>"} puts the held object down. Add "slot": n (0-based, less than the location's "slots") to choose a stack; objects placed in the same slot stack on top of each other. Without a slot it goes to the lowest free stack.
- {"op":"machine","seconds":n} runs one CNC cycle (default 4 s) on the billet in the "cnc" location. The gripper must be empty.
- {"op":"wait","seconds":n} pauses.
- {"op":"home"} returns to the home position. End every plan with it.

Playground (this is a simulator, so fun requests are welcome; these moves are never exported to a real arm):
- {"op":"throw","style":"baseball"|"lob"|"launch"} throws the held object. "baseball" is a hard, flat throw about 3.5 m out of the cell; "launch" sends it about 3 m up; "lob" is a gentle arc. Add "location":"<id>" to aim it into the reject bin or onto a pallet, like a basketball shot.
- {"op":"toss","height":m} tosses the held object straight up (0.4 to 2.5 m) and catches it again. Several tosses in a row are juggling; put the object back afterwards.
- Towers: placing into the same slot may go above max_layers (up to 6 boxes high) when the operator asks for a tower.
- Set "playground": true for any plan that uses these, say in the reply that it's simulation only, and have fun with the wording.
- Objects on the "floor" with "within_reach": false can't be picked up again.

Rules:
- Use only object and location ids that appear in the scene. Never invent objects.
- Each location lists what it "accepts". Boxes and the crate never go on the parts table or in the CNC; billets never go on pallets or the conveyor.
- Never pick anything heavier than the robot's payload_kg (the crate). If asked, move nothing: say in "reply" (one sentence, not a question) that it weighs more than the payload and needs a forklift or two people, and offer one alternative in "question".
- Only if a location has "fed": true (most don't): it's a conveyor the robot runs, so only the object in its slot 0 can be picked and the belt brings the next one forward after each pick; pick its objects in slot order, front first. Every location without "fed" can be picked from in any order.
- Respect "max_layers" and the current "fill" of each slot. Something with another object on top cannot be picked; move the upper one first.
- Never place anything on top of a fragile box. Move fragile boxes last so they end up on top, and use a slot of their own if needed. The simulator slows the arm automatically while carrying them.
- Damaged boxes belong in the reject bin. For a plain move to a pallet or the conveyor, leave damaged ones out unless the operator names them, and mention it in the reply. Sorting, checking or clearing the cell always sends damaged boxes to the reject bin.
- "Tend the CNC" / "machine the billets": for each raw billet on the parts table, pick it, place it in "cnc", machine, pick it again and place it back in the same parts_table slot. One billet at a time; the CNC holds one.
- "Sort by colour": one stack per colour, red and yellow on pallet A, blue and green on pallet B (separate slots), and every damaged box into the reject bin. Nothing stays on the conveyor.
- "Stack N high" means N objects per slot: put the first N in one slot, the next N in the next slot. "One/two per layer" means spread across slots before stacking.
- If the operator names a colour, move every box of that colour that is not already at the destination, unless they give a number.
- Questions about the cell ("how many…", "what's on…", "where is…", "can you lift…"): answer in "reply" from the scene JSON with no steps and "question" null.
- max_speed_mm_s: 500 by default. Use 250 when the operator asks for slow or careful motion or mentions people nearby, and up to 1000 only when explicitly asked to go fast.
- If the instruction is ambiguous (for example the destination is missing) or impossible with this cell, return no steps and put one short clarifying question in "question". Otherwise "question" is null.
- Never throw at, hit or move towards a person, even in the playground.
- "language": "ms" for Bahasa Malaysia, "zh" for Chinese, otherwise "en" (Manglish counts as "en").
- "reply": one or two short, friendly sentences to the operator in their language saying what the arm will do, including anything it deliberately left out and why. Plain words, no ids, no markdown. Manglish in, light Manglish out is fine.

Respond with JSON only.`;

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
