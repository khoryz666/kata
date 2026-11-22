// POST /api/programs: save a program. The browser sends only the instruction and its
// plan; the server re-validates the plan against the cell, simulates it, and writes
// the URScript itself, so what gets approved is exactly what the simulator checked.

import { saveProgram } from "./_lib/programs.js";
import { json, readJson } from "./_lib/http.js";
import { caller, supabaseConfigured } from "./_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user) return json({ error: "sign_in" }, 401);

  let body: { orgId?: unknown; cellId?: unknown; instruction?: unknown; plan?: unknown; objects?: unknown };
  try {
    body = (await readJson(req, 64_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const { status, body: out } = await saveProgram(user.id, body);
  return json(out, status);
}
