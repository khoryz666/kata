// POST /api/reviews: ask for a saved program to be approved, or send it back with a reason.
// { programId, action: "request" }            owners and operators, clean programs only
// { programId, action: "return", note }       owners and operators; the note is required
// The review is a record on the program (migration 0018); approval itself is still a
// signed run from /api/approve, which clears the request.

import { audit } from "./_lib/audit.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { UUID, admin, caller, roleIn, supabaseConfigured } from "./_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user) return json({ error: "sign_in" }, 401);
  if (!(await allow("reviews", `${user.id}:${clientIp(req)}`, 30, 600))) return json({ error: "rate_limited" }, 429);

  let body: { programId?: unknown; action?: unknown; note?: unknown };
  try {
    body = (await readJson(req, 4_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const { programId, action } = body;
  if (typeof programId !== "string" || !UUID.test(programId) || (action !== "request" && action !== "return")) {
    return json({ error: "invalid_input" }, 400);
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (action === "return" && (note.length < 3 || note.length > 1000)) {
    return json({ error: "invalid_input", detail: "Say why it's going back (3 to 1000 characters)." }, 400);
  }

  const db = admin();
  const { data: program } = await db.from("programs").select("id, org_id, issues, review_status").eq("id", programId).maybeSingle();
  if (!program) return json({ error: "not_found" }, 404);
  const role = await roleIn(program.org_id, user.id);
  if (role !== "owner" && role !== "operator") return json({ error: "forbidden" }, 403);

  const now = new Date().toISOString();
  let update: Record<string, unknown>;
  if (action === "request") {
    if ((program.issues as unknown[]).length) return json({ error: "not_simulated_clean", detail: "The simulator found problems with this program." }, 422);
    update = { review_status: "requested", review_note: null, requested_by: user.id, requested_at: now, reviewed_by: null, reviewed_at: null };
  } else {
    update = { review_status: "returned", review_note: note, reviewed_by: user.id, reviewed_at: now };
  }
  const { data, error } = await db
    .from("programs")
    .update(update)
    .eq("id", programId)
    .select("id, review_status, review_note, requested_by, requested_at, reviewed_by, reviewed_at")
    .single();
  if (error) return json({ error: "save_failed" }, 500);

  await audit({
    actor: user.id,
    actorEmail: user.email ?? null,
    action: action === "request" ? "program.review_requested" : "program.returned",
    target: programId,
    orgId: program.org_id,
    detail: action === "return" ? { note } : {},
  });
  return json({ program: data });
}
