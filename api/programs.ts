// POST /api/programs: save a program. The browser sends only the instruction and its
// plan; the server re-validates the plan against the cell, simulates it, and writes
// the URScript itself, so what gets approved is exactly what the simulator checked.

import { sha256 } from "../src/shared/approval.js";
import { validatePlan } from "../src/shared/plan.js";
import { CellState, DEFAULT_CELL, loadCell, validateCell, type CellDefinition } from "../src/studio/cell.js";
import { buildProgram } from "../src/studio/motion.js";
import { toURScript } from "../src/studio/urscript.js";
import { json, readJson } from "./_lib/http.js";
import { UUID, admin, caller, roleIn, supabaseConfigured } from "./_lib/supabase.js";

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
  const { orgId, cellId, instruction, plan: raw, objects } = body;
  if (typeof orgId !== "string" || !UUID.test(orgId)) return json({ error: "invalid_input" }, 400);
  if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 2000) return json({ error: "invalid_input" }, 400);
  if (cellId !== undefined && cellId !== null && (typeof cellId !== "string" || !UUID.test(cellId))) return json({ error: "invalid_input" }, 400);

  const role = await roleIn(orgId, user.id);
  if (role !== "owner" && role !== "operator") return json({ error: "forbidden" }, 403);

  // The cell the program is for (the demo cell when none is given), re-validated here.
  let cell: CellDefinition = DEFAULT_CELL;
  if (typeof cellId === "string") {
    const { data: row } = await admin().from("cells").select("org_id, definition").eq("id", cellId).maybeSingle();
    if (!row || row.org_id !== orgId) return json({ error: "not_found" }, 404);
    const checked = validateCell(row.definition);
    if (!checked.cell) return json({ error: "invalid_cell", detail: checked.errors }, 422);
    cell = checked.cell;
  }
  // What's in the cell right now, if the operator has fed or moved things since its
  // starting layout. Checked against the cell like a starting layout would be.
  if (objects !== undefined) {
    const checked = validateCell({ ...cell, objects });
    if (!checked.cell) return json({ error: "invalid_objects", detail: checked.errors }, 422);
    cell = { ...cell, objects: checked.cell.objects };
  }

  // Planning and simulation read the current cell; this block is synchronous, so no
  // other request can switch cells halfway through.
  loadCell(cell);
  let plan, program, script;
  try {
    const start = CellState.initial();
    plan = validatePlan(raw, start.describe(), "ai");
    program = buildProgram(plan, start);
    script = toURScript(program, { instruction, generatedAt: new Date() });
  } finally {
    loadCell(DEFAULT_CELL);
  }
  // A program is saved for the cell as it stands; a plan that also redraws the cell is for the Studio.
  if (plan.cell_edits?.length) return json({ error: "cell_edits", detail: "Change the cell on the Cells page, then plan the program for it." }, 422);
  if (plan.playground) return json({ error: "playground", detail: "Throws and tosses are simulation only and never go to a robot." }, 422);
  if (!plan.steps.length) return json({ error: "empty_plan" }, 422);
  const { data, error } = await admin()
    .from("programs")
    .insert({
      org_id: orgId,
      cell_id: typeof cellId === "string" ? cellId : null,
      instruction: instruction.trim(),
      plan,
      script,
      script_sha256: sha256(script),
      cycle_seconds: Number(program.cycleTime.toFixed(2)),
      issues: program.issues,
      start_objects: cell.objects,
      created_by: user.id,
    })
    .select("id, instruction, script, script_sha256, cycle_seconds, issues, created_at")
    .single();
  if (error) return json({ error: "save_failed" }, 500);
  return json({ program: data }, 201);
}
