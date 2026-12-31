import { db } from "./supabase.ts";

// Kata is open only to emails on the Seventh Axis access list (allowed_emails in
// Supabase). The APIs check it too; this keeps people who aren't on it out of the UI.

/** Is the signed-in user on the access list for Kata? */
export async function hasAccess(): Promise<boolean> {
  const { data, error } = await db.rpc("is_allowed", { product: "kata" });
  return !error && data === true;
}

const NEXT_KEY = "sa_next";

/** Where to send someone after they sign in, when they came from a locked page. */
export function rememberNext(path: string): void {
  try {
    sessionStorage.setItem(NEXT_KEY, path);
  } catch {
    // they'll land on /app instead
  }
}

export function takeNext(): string | null {
  try {
    const next = sessionStorage.getItem(NEXT_KEY);
    sessionStorage.removeItem(NEXT_KEY);
    return next && next.startsWith("/") && !next.startsWith("//") ? next : null;
  } catch {
    return null;
  }
}

/** Supabase refuses sign-ups from emails that aren't on the list; say so plainly. */
export function signInError(message: string): string {
  return /database error|not_on_access_list/i.test(message)
    ? "That email isn't on the Kata access list. Ask Seventh Axis to add it."
    : message;
}

const CONSENT_KEY = "sa_consent";
/** An OAuth authorization lasts 10 minutes (Supabase), so a remembered one is kept no longer. */
const CONSENT_TTL_MS = 10 * 60 * 1000;

/**
 * Connecting an MCP client: remember the consent page across a sign-in, which may come back in
 * another tab (the emailed link), where sessionStorage is empty.
 */
export function rememberConsent(url: string): void {
  try {
    localStorage.setItem(CONSENT_KEY, JSON.stringify({ url, at: Date.now() }));
  } catch {
    // they start connecting again from their MCP client
  }
}

export function takeConsent(): string | null {
  try {
    const raw = localStorage.getItem(CONSENT_KEY);
    localStorage.removeItem(CONSENT_KEY);
    const { url, at } = JSON.parse(raw ?? "null") ?? {};
    return typeof url === "string" && url.startsWith("/oauth/consent?") && Date.now() - at < CONSENT_TTL_MS ? url : null;
  } catch {
    return null;
  }
}
