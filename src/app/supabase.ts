import { createClient } from "@supabase/supabase-js";

// Public values: the publishable key only grants what row-level security allows.
export const SUPABASE_URL = "https://jrlfewgpepxpktflptju.supabase.co";
export const PUBLISHABLE_KEY = "sb_publishable_prBxh58GwaEv8Q7IipkeYA_2QLfGrz4";

export const db = createClient(SUPABASE_URL, PUBLISHABLE_KEY, {
  // PKCE puts the sign-in code in the query string, leaving the hash to the app's router.
  auth: { flowType: "pkce", persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

// Keep Realtime's private channels authorised with the latest access token.
db.auth.onAuthStateChange((_event, session) => {
  if (session) void db.realtime.setAuth(session.access_token);
});

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: unknown;
  constructor(status: number, code: string, detail: unknown) {
    super(typeof detail === "string" ? detail : code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** POST to one of our /api endpoints as the signed-in user. */
export async function api<T>(path: string, body: unknown): Promise<T> {
  const token = (await db.auth.getSession()).data.session?.access_token;
  const res = await fetch(`/api/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? String(res.status), data.detail ?? data.error);
  return data as T;
}
