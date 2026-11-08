// POST /api/validations: a cell's safety validation (migration 0011).
//   submit  a workspace owner records the integrator's on-site validation of a cell
//   pending a Seventh Axis admin lists validations waiting for review
//   review  a Seventh Axis admin approves or rejects one; needs a second factor (TOTP)
// Runs on a real robot need an approved validation of the cell as it is now (api/approve.ts).

import { safeguardingOf, validateCell } from "../src/studio/cell.js";
import { cellHash } from "./_lib/cells.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { UUID, admin, assurance, caller, isStaff, roleIn, supabaseConfigured } from "./_lib/supabase.js";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CHECKSUM = /^[0-9A-Za-z]{4,64}$/;
const text = (v: unknown, min: number, max: number) => typeof v === "string" && v.trim().length >= min && v.trim().length <= max;

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user) return json({ error: "sign_in" }, 401);
  if (!(await allow("validations", `${user.id}:${clientIp(req)}`, 30, 600))) return json({ error: "rate_limited" }, 429);

  let body: Record<string, unknown>;
  try {
    body = (await readJson(req, 4_000)) as Record<string, unknown>;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const db = admin();

  if (body.action === "submit") {
    const { cellId, riskAssessmentRef, integrator, validatedOn, safetyChecksum } = body;
    if (typeof cellId !== "string" || !UUID.test(cellId)) return json({ error: "invalid_input" }, 400);
    if (!text(riskAssessmentRef, 3, 200) || !text(integrator, 2, 120)) return json({ error: "invalid_input", detail: "Give the risk assessment's reference and who validated the cell." }, 400);
    if (typeof safetyChecksum !== "string" || !CHECKSUM.test(safetyChecksum.trim())) {
      return json({ error: "invalid_input", detail: "Copy the safety checksum from the teach pendant (letters and digits)." }, 400);
    }
    const day = typeof validatedOn === "string" && DAY.test(validatedOn) ? new Date(`${validatedOn}T00:00:00Z`) : null;
    if (!day || Number.isNaN(day.getTime()) || day.getTime() > Date.now() + 86_400_000) {
      return json({ error: "invalid_input", detail: "The validation date must be a real date, not in the future." }, 400);
    }

    const { data: cell } = await db.from("cells").select("id, org_id, definition").eq("id", cellId).maybeSingle();
    if (!cell) return json({ error: "not_found" }, 404);
    if ((await roleIn(cell.org_id, user.id)) !== "owner") return json({ error: "forbidden", detail: "Only the workspace's owners record a validation." }, 403);
    const checked = validateCell(cell.definition);
    if (!checked.cell) return json({ error: "invalid_cell", detail: checked.errors.join(" ") }, 422);

    const { data, error } = await db
      .from("cell_validations")
      .insert({
        org_id: cell.org_id,
        cell_id: cell.id,
        definition_sha256: cellHash(cell.definition),
        safeguarding: safeguardingOf(checked.cell),
        risk_assessment_ref: (riskAssessmentRef as string).trim(),
        integrator: (integrator as string).trim(),
        validated_on: validatedOn,
        safety_checksum: safetyChecksum.trim(),
        submitted_by: user.id,
      })
      .select("id, status, submitted_at")
      .single();
    if (error) return json({ error: "save_failed" }, 500);
    return json({ validation: data }, 201);
  }

  // Everything below is Seventh Axis's side.
  if (!(await isStaff(user.email))) return json({ error: "forbidden" }, 403);

  if (body.action === "pending") {
    const { data, error } = await db
      .from("cell_validations")
      .select("id, org_id, cell_id, safeguarding, risk_assessment_ref, integrator, validated_on, safety_checksum, submitted_by, submitted_at, orgs(name), cells(name, definition)")
      .eq("status", "submitted")
      .order("submitted_at", { ascending: true })
      .limit(100);
    if (error) return json({ error: "load_failed" }, 500);
    return json({ validations: data });
  }

  if (body.action === "review") {
    // A sign-off that lets a real arm move: password alone isn't enough.
    if (assurance(req) !== "aal2") return json({ error: "second_factor", detail: "Confirm with your authenticator app first." }, 403);
    const { id, decision, note } = body;
    if (typeof id !== "string" || !UUID.test(id) || (decision !== "approved" && decision !== "rejected")) return json({ error: "invalid_input" }, 400);
    if (note !== undefined && note !== null && !text(note, 0, 500)) return json({ error: "invalid_input" }, 400);
    if (decision === "rejected" && !text(note, 3, 500)) return json({ error: "invalid_input", detail: "Say why it's rejected." }, 400);

    const { data: v } = await db.from("cell_validations").select("id, cell_id, definition_sha256, status").eq("id", id).maybeSingle();
    if (!v) return json({ error: "not_found" }, 404);
    if (v.status !== "submitted") return json({ error: "already_reviewed" }, 409);
    // Approving a record for a cell that has since been edited would sign off something nobody validated.
    if (decision === "approved") {
      const { data: cell } = await db.from("cells").select("definition").eq("id", v.cell_id).maybeSingle();
      if (!cell || cellHash(cell.definition) !== v.definition_sha256) {
        return json({ error: "cell_changed", detail: "The cell was edited after this was submitted. Ask for a new validation." }, 409);
      }
    }
    const { data, error } = await db
      .from("cell_validations")
      .update({ status: decision, reviewed_by: user.id, reviewed_at: new Date().toISOString(), review_note: typeof note === "string" ? note.trim() || null : null })
      .eq("id", id)
      .eq("status", "submitted")
      .select("id, status, reviewed_at")
      .maybeSingle();
    if (error || !data) return json({ error: "save_failed" }, 500);
    return json({ validation: data });
  }

  return json({ error: "invalid_input" }, 400);
}
