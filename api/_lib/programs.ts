// Saving a program, shared by POST /api/programs and the MCP connector. Only the instruction and
// its plan come in; the plan is re-validated against the cell, simulated, and the URScript written
// here, so what an operator later approves is exactly what the simulator checked.

import { sha256 } from "../../src/shared/approval.js";
import { validatePlan } from "../../src/shared/plan.js";
import { CellState, DEFAULT_CELL, loadCell, validateCell, type CellDefinition } from "../../src/studio/cell.js";
import { buildProgram } from "../../src/studio/motion.js";
import { toURScript } from "../../src/studio/urscript.js";
import { UUID, admin, roleIn } from "./supabase.js";

export interface SaveInput {
  orgId?: unknown;
  cellId?: unknown;
  instruction?: unknown;
  plan?: unknown;
  objects?: unknown;
}

/** Saves a program for userId, who must be an owner or operator of the workspace. Returns the HTTP status and body. */
export async function saveProgram(userId: string, input: SaveInput): Promise<{ status: number; body: Record<string, unknown> }> {
  const { orgId, cellId, instruction, plan: raw, objects } = input;
  const fail = (status: number, error: string, detail?: unknown) => ({ status, body: { error, ...(detail !== undefined ? { detail } : {}) } });
  if (typeof orgId !== "string" || !UUID.test(orgId)) return fail(400, "invalid_input");
  if (typeof instruction !== "string" || !instruction.trim() || instruction.length > 2000) return fail(400, "invalid_input");
  if (cellId !== undefined && cellId !== null && (typeof cellId !== "string" || !UUID.test(cellId))) return fail(400, "invalid_input");

  const role = await roleIn(orgId, userId);
  if (role !== "owner" && role !== "operator") return fail(403, "forbidden");

  // The cell the program is for (the demo cell when none is given), re-validated here.
  let cell: CellDefinition = DEFAULT_CELL;
  if (typeof cellId === "string") {
    const { data: row } = await admin().from("cells").select("org_id, definition").eq("id", cellId).maybeSingle();
    if (!row || row.org_id !== orgId) return fail(404, "not_found");
    const checked = validateCell(row.definition);
    if (!checked.cell) return fail(422, "invalid_cell", checked.errors);
    cell = checked.cell;
  }
  // What's in the cell right now, if the operator has fed or moved things since its
  // starting layout. Checked against the cell like a starting layout would be.
  if (objects !== undefined) {
    const checked = validateCell({ ...cell, objects });
    if (!checked.cell) return fail(422, "invalid_objects", checked.errors);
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
  if (plan.cell_edits?.length) return fail(422, "cell_edits", "Change the cell on the Cells page, then plan the program for it.");
  if (plan.playground) return fail(422, "playground", "Throws and tosses are simulation only and never go to a robot.");
  if (!plan.steps.length) return fail(422, "empty_plan");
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
      created_by: userId,
    })
    .select("id, instruction, script, script_sha256, cycle_seconds, issues, created_at")
    .single();
  if (error) return fail(500, "save_failed");
  return { status: 201, body: { program: data } };
}
