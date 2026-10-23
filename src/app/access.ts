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
    return next?.startsWith("/") ? next : null;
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
