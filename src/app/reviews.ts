// A program's review (migration 0018): requested, or sent back with a note. Approval itself
// is a signed run; approving clears the request. Shared by the Program and Approvals screens.

import { app } from "./state.ts";
import { api, db } from "./supabase.ts";

export interface Review {
  review_status?: "requested" | "returned" | null;
  review_note?: string | null;
  requested_by?: string | null;
  requested_at?: string | null;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
}

const REVIEW_COLUMNS = "review_status, review_note, requested_by, requested_at, reviewed_by, reviewed_at";

/** Whether this workspace's database has review columns (false until migration 0018 runs). */
export let reviewsAvailable = true;

/**
 * Runs a programs query with the review columns added, or without them where the database
 * doesn't have them yet, so the screens keep working between a deploy and the migration.
 */
export async function withReview<T>(base: string, run: (columns: string) => PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  if (reviewsAvailable) {
    const first = await run(`${base}, ${REVIEW_COLUMNS}`);
    if (!first.error) return (first.data ?? []) as T[];
    reviewsAvailable = false;
  }
  const { data } = await run(base);
  return (data ?? []) as T[];
}

export async function requestReview(programId: string): Promise<Review> {
  const { program } = await api<{ program: Review }>("reviews", { programId, action: "request" });
  void refreshApprovalCount();
  return program;
}

export async function returnProgram(programId: string, note: string): Promise<Review> {
  const { program } = await api<{ program: Review }>("reviews", { programId, action: "return", note });
  void refreshApprovalCount();
  return program;
}

/** The number on the Approvals tab: programs waiting for someone to approve them. */
export async function refreshApprovalCount(): Promise<void> {
  const tab = document.querySelector<HTMLAnchorElement>('[data-tab="approvals"]');
  if (!tab || !app.org || !reviewsAvailable) return;
  const { count, error } = await db.from("programs").select("id", { count: "exact", head: true }).eq("org_id", app.org.id).eq("review_status", "requested");
  let badge = tab.querySelector<HTMLElement>(".tab-count");
  if (error || !count) {
    badge?.remove();
    return;
  }
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "tab-count";
    tab.append(badge);
  }
  badge.textContent = String(count);
  badge.setAttribute("aria-label", `${count} waiting`);
}
