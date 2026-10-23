// API keys: the value an admin set on /admin (Supabase Vault, migration 0009) wins;
// otherwise the deployment's environment variable. Cached briefly per instance, so a
// change on /admin takes effect within a few minutes without a redeploy.

import { admin, supabaseConfigured } from "./supabase.js";

const TTL_MS = 5 * 60_000;
const cache = new Map<string, { value: string | undefined; at: number }>();

export async function secret(name: string): Promise<string | undefined> {
  const hit = cache.get(name);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  let value: string | undefined;
  if (supabaseConfigured()) {
    const { data } = await admin().rpc("get_app_secret", { secret_name: name });
    if (typeof data === "string" && data) value = data;
  }
  value ??= process.env[name] || undefined;
  cache.set(name, { value, at: Date.now() });
  return value;
}

/** Forget cached keys, after an admin changes one. */
export function forgetSecrets(): void {
  cache.clear();
}
