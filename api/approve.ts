// POST /api/approve: an operator approves one run of a saved program on one robot.
// Creates the run and signs it; the paired bridge verifies the signature before
// it moves the arm, and can use the approval only once.

import { randomUUID } from "node:crypto";
import { APPROVAL_TTL_MS, sha256, signApproval } from "../src/shared/approval.js";
import { SAFEGUARDING, safeguardingOf, type CellDefinition } from "../src/studio/cell.js";
import { maxLinearSpeed } from "../src/studio/urscript.js";
import { isLoopback } from "../src/shared/hosts.js";
import { cellHash } from "./_lib/cells.js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { UUID, admin, caller, roleIn, supabaseConfigured } from "./_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured() || !process.env.APPROVAL_SIGNING_KEY) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user) return json({ error: "sign_in" }, 401);
  if (!(await allow("approve", `${user.id}:${clientIp(req)}`, 20, 600))) return json({ error: "rate_limited" }, 429);

  let body: { programId?: unknown; robotId?: unknown };
  try {
    body = (await readJson(req, 2_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const { programId, robotId } = body;
  if (typeof programId !== "string" || !UUID.test(programId) || typeof robotId !== "string" || !UUID.test(robotId)) {
    return json({ error: "invalid_input" }, 400);
  }

  const db = admin();
  const { data: program } = await db.from("programs").select("id, org_id, cell_id, script, script_sha256, issues").eq("id", programId).maybeSingle();
  if (!program) return json({ error: "not_found" }, 404);
  const role = await roleIn(program.org_id, user.id);
  if (role !== "owner" && role !== "operator") return json({ error: "forbidden" }, 403);
  if ((program.issues as unknown[]).length) return json({ error: "not_simulated_clean", detail: "The simulator found problems with this program." }, 422);
  if (sha256(program.script) !== program.script_sha256) return json({ error: "integrity" }, 500);

  const { data: robot } = await db.from("robots").select("id, org_id, model, bridge_user, simulated, host").eq("id", robotId).maybeSingle();
  if (!robot || robot.org_id !== program.org_id) return json({ error: "not_found" }, 404);
  if (!robot.bridge_user) return json({ error: "no_bridge", detail: "Pair a bridge with this robot first." }, 409);
  // The program's reach and payload were checked for its cell's arm (cell 1 when it has none).
  const { data: cell } = program.cell_id ? await db.from("cells").select("definition").eq("id", program.cell_id).maybeSingle() : { data: null };
  const arm = (cell?.definition as { arm?: string } | null)?.arm ?? "UR10e";
  if (robot.model !== arm) return json({ error: "wrong_arm", detail: `This program was planned for a ${arm}; the robot is a ${robot.model}.` }, 409);
  // A real arm only runs in a cell whose safety validation Seventh Axis has signed off, for
  // the cell exactly as it is now. URSim has no arm to hurt anyone, so it needs none.
  if (!(robot.simulated && isLoopback(robot.host))) {
    if (!program.cell_id || !cell) {
      return json({ error: "not_validated", detail: "Programs for a real robot need a saved cell with an approved safety validation." }, 409);
    }
    const { data: signedOff } = await db
      .from("cell_validations")
      .select("id")
      .eq("cell_id", program.cell_id)
      .eq("status", "approved")
      .eq("definition_sha256", cellHash(cell.definition))
      .limit(1)
      .maybeSingle();
    if (!signedOff) {
      return json({ error: "not_validated", detail: "This cell has no approved safety validation for its current layout. Record one and wait for Seventh Axis to sign it off." }, 409);
    }
  }
  // Belt and braces: the script itself must keep to the cell's safeguarding speed limit.
  const guarding = SAFEGUARDING[safeguardingOf((cell?.definition ?? {}) as CellDefinition)];
  if (maxLinearSpeed(program.script) > guarding.maxSpeed + 0.5) {
    return json({ error: "over_speed", detail: `This program moves faster than ${guarding.maxSpeed} mm/s, the limit for this cell's safeguarding.` }, 422);
  }

  const { count } = await db
    .from("runs")
    .select("id", { count: "exact", head: true })
    .eq("robot_id", robotId)
    .or(`status.eq.running,and(status.eq.approved,expires_at.gt.${new Date().toISOString()})`);
  if (count) return json({ error: "busy", detail: "This robot already has a run approved or in progress." }, 409);

  const runId = randomUUID();
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  const signature = signApproval(
    { runId, programId, robotId, scriptSha256: program.script_sha256, expiresAt },
    process.env.APPROVAL_SIGNING_KEY,
  );
  const { data: run, error } = await db
    .from("runs")
    .insert({ id: runId, org_id: program.org_id, program_id: programId, robot_id: robotId, approved_by: user.id, signature, expires_at: expiresAt })
    .select("id, status, approved_at, expires_at")
    .single();
  if (error) return json({ error: "save_failed" }, 500);
  // Approved: the request (migration 0018) is done. The run is what counts; a failure here
  // only leaves the program in the queue.
  const { error: reviewError } = await db
    .from("programs")
    .update({ review_status: null, reviewed_by: user.id, reviewed_at: new Date().toISOString() })
    .eq("id", programId)
    .eq("review_status", "requested");
  if (reviewError) console.error(`approve: couldn't clear the review request on ${programId}: ${reviewError.message}`);
  return json({ run }, 201);
}
