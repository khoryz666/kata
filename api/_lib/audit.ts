// Writes to the append-only audit log (migration 0012) for actions only the API performs.
// Database triggers log runs, cells, robots and validations themselves.

import { admin } from "./supabase.js";

export async function audit(entry: { actor: string | null; actorEmail: string | null; action: string; target?: string; orgId?: string | null; detail?: Record<string, unknown> }): Promise<void> {
  const { error } = await admin().from("audit_events").insert({
    org_id: entry.orgId ?? null,
    actor: entry.actor,
    actor_email: entry.actorEmail,
    action: entry.action,
    target_id: entry.target ?? null,
    detail: entry.detail ?? {},
  });
  // The action has already happened; a missing log line is reported, not hidden.
  if (error) console.error(`audit: couldn't record ${entry.action}: ${error.message}`);
}
