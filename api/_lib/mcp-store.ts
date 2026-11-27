// The MCP connector's reads and writes, through the admin client but only ever for the
// workspaces the caller is a member of; and how a connector caller is recognised.

import { UUID, admin, caller } from "./supabase.js";
import { saveProgram } from "./programs.js";
import { sendToDesktop } from "./desktop.js";
import type { Caller, CellRow, ProgramRow, Store, Workspace } from "./mcp.js";

/** The claims of a bearer token that caller() has already verified with Supabase. */
function claims(req: Request): Record<string, unknown> {
  const payload = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1]?.split(".")[1];
  if (!payload) return {};
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * A Kata user signed in through an OAuth client of this project's authorization server (Supabase's
 * OAuth 2.1 server): the token is verified with Supabase and its user must be on the access list.
 * Tokens from the Kata app's own sign-in carry no client_id and aren't accepted here, so a token
 * meant for the app can't be replayed against the connector. MCP_CLIENT_IDS (comma-separated)
 * narrows it to named OAuth clients.
 */
export async function connectorCaller(req: Request): Promise<Caller | null> {
  const user = await caller(req);
  if (!user) return null;
  const clientId = claims(req).client_id;
  if (typeof clientId !== "string" || !clientId) return null;
  const only = (process.env.MCP_CLIENT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (only.length && !only.includes(clientId)) return null;
  return { userId: user.id, email: user.email ?? "", clientId };
}

async function memberships(userId: string): Promise<Workspace[]> {
  const { data, error } = await admin().from("members").select("org_id, role, orgs(name)").eq("user_id", userId);
  if (error) throw error;
  return (data ?? []).map((m) => ({ id: m.org_id as string, role: m.role as string, name: ((m.orgs as { name?: string } | null)?.name ?? "Workspace") }));
}

export const supabaseStore: Store = {
  workspaces: memberships,
  async cells(userId) {
    const ids = (await memberships(userId)).map((w) => w.id);
    if (!ids.length) return [];
    const { data, error } = await admin().from("cells").select("id, org_id, name, definition").in("org_id", ids).order("name");
    if (error) throw error;
    return (data ?? []).map((c): CellRow => ({ id: c.id, orgId: c.org_id, name: c.name, definition: c.definition }));
  },
  async programs(userId, cellId) {
    const ids = (await memberships(userId)).map((w) => w.id);
    if (!ids.length) return [];
    let q = admin().from("programs").select("id, org_id, cell_id, instruction, cycle_seconds, issues, created_at").in("org_id", ids).order("created_at", { ascending: false }).limit(25);
    if (cellId && UUID.test(cellId)) q = q.eq("cell_id", cellId);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []).map(toProgram);
  },
  async program(userId, id) {
    if (!UUID.test(id)) return null;
    const ids = (await memberships(userId)).map((w) => w.id);
    if (!ids.length) return null;
    const { data, error } = await admin().from("programs").select("id, org_id, cell_id, instruction, plan, script, cycle_seconds, issues, created_at").eq("id", id).in("org_id", ids).maybeSingle();
    if (error) throw error;
    return data ? toProgram(data) : null;
  },
  save: (userId, input) => saveProgram(userId, input),
  desktop: sendToDesktop,
};

function toProgram(p: Record<string, unknown>): ProgramRow {
  return {
    id: p.id as string,
    orgId: p.org_id as string,
    cellId: (p.cell_id as string | null) ?? null,
    instruction: p.instruction as string,
    ...(p.plan !== undefined ? { plan: p.plan } : {}),
    ...(typeof p.script === "string" ? { script: p.script } : {}),
    cycleSeconds: Number(p.cycle_seconds ?? 0),
    issues: (p.issues as unknown[]) ?? [],
    createdAt: p.created_at as string,
  };
}
