// Server-side Supabase access. The admin client uses the secret key and bypasses
// row-level security, so every endpoint checks the caller's role itself first.

import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";

export type Role = "owner" | "operator" | "viewer" | "bridge";

let adminClient: SupabaseClient | null = null;

export function supabaseConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY);
}

export function admin(): SupabaseClient {
  if (!adminClient) {
    adminClient = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SECRET_KEY!, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return adminClient;
}

/**
 * The signed-in user behind the request's bearer token, or null. Users whose email
 * isn't on the Kata access list (allowed_emails) count as signed out.
 */
export async function caller(req: Request): Promise<User | null> {
  const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return null;
  const { data, error } = await admin().auth.getUser(token);
  if (error || !data.user.email) return null;
  const { data: row } = await admin().from("allowed_emails").select("products").eq("email", data.user.email.toLowerCase()).maybeSingle();
  return (row?.products as string[] | undefined)?.includes("kata") ? data.user : null;
}

/** The caller's role in a workspace, or null if they aren't a member. */
export async function roleIn(orgId: string, userId: string): Promise<Role | null> {
  const { data } = await admin().from("members").select("role").eq("org_id", orgId).eq("user_id", userId).maybeSingle();
  return (data?.role as Role | undefined) ?? null;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
