// POST /api/admin: for admins only. The access list behind Kata and Heimdall
// (allowed_emails): "list" everyone on the list and everyone with an account, "save"
// an email's products (optionally emailing a sign-in invitation), "remove" an email.
// Admins can't change their own entry, so nobody locks themselves out.
// API keys (Supabase Vault): "keys" lists them (never their values), "set_key"
// checks a key with its provider and stores it, "clear_key" removes it.

import { json, readJson } from "./_lib/http.js";
import { audit } from "./_lib/audit.js";
import { forgetSecrets } from "./_lib/secrets.js";
import { admin, caller, supabaseConfigured } from "./_lib/supabase.js";

/** The keys an admin can set, what uses them, and how to check one is valid. */
const KEYS: { name: string; product: string; use: string; check?: (key: string) => Promise<Response> }[] = [
  {
    name: "GROQ_API_KEY",
    product: "Heimdall",
    use: "Analyst query parsing",
    check: (key) => fetch("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${key}` } }),
  },
  {
    name: "GFW_API_TOKEN",
    product: "Heimdall",
    use: "SAR detections, AIS gaps and encounters (Global Fishing Watch)",
    check: (key) => fetch("https://gateway.api.globalfishingwatch.org/v3/datasets/public-eez-areas/context-layers", { headers: { Authorization: `Bearer ${key}` } }),
  },
  { name: "AISSTREAM_API_KEY", product: "Heimdall", use: "Live AIS feed (aisstream.io)" },
  {
    name: "GEMINI_API_KEY",
    product: "Kata",
    use: "Task planner",
    check: (key) => fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": key } }),
  },
];

const PRODUCTS = ["kata", "heimdall"] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Where an invitation lands: Kata if they have it, otherwise Heimdall. */
const HEIMDALL_URL = "https://heimdall-seventh-axis.vercel.app/";

interface Entry {
  email: string;
  products: string[];
  note: string | null;
  admin: boolean;
  added_at: string | null;
  account: boolean;
  last_sign_in_at: string | null;
}

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user?.email) return json({ error: "sign_in" }, 401);
  const db = admin();
  const me = user.email.toLowerCase();
  const { data: self } = await db.from("allowed_emails").select("admin").eq("email", me).maybeSingle();
  if (!self?.admin) return json({ error: "forbidden" }, 403);

  let body: { action?: unknown; email?: unknown; products?: unknown; note?: unknown; invite?: unknown; name?: unknown; value?: unknown };
  try {
    body = (await readJson(req, 2_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }

  if (body.action === "list") return json({ me, entries: await list() });

  if (body.action === "keys") {
    const { data } = await db.from("app_secret_meta").select("name, last4, updated_by, updated_at");
    const meta = new Map((data ?? []).map((m) => [m.name, m]));
    return json({ keys: KEYS.map(({ name, product, use, check }) => ({ name, product, use, checked: Boolean(check), stored: meta.get(name) ?? null })) });
  }

  if (body.action === "set_key" || body.action === "clear_key") {
    const key = KEYS.find((k) => k.name === body.name);
    if (!key) return json({ error: "invalid_input", detail: "Unknown key." }, 400);
    if (body.action === "clear_key") {
      const { error } = await db.rpc("clear_app_secret", { secret_name: key.name });
      if (error) return json({ error: "save_failed", detail: error.message }, 500);
      forgetSecrets();
      await audit({ actor: user.id, actorEmail: me, action: "admin.key_cleared", target: key.name });
      return json({ ok: true });
    }
    const value = typeof body.value === "string" ? body.value.trim() : "";
    if (value.length < 8 || value.length > 500 || /\s/.test(value)) return json({ error: "invalid_input", detail: "That doesn't look like an API key." }, 400);
    if (key.check) {
      const res = await key.check(value).catch(() => null);
      if (res && (res.status === 401 || res.status === 403 || res.status === 400)) {
        return json({ error: "invalid_key", detail: `${key.product} couldn't use that key: the provider rejected it (${res.status}).` }, 400);
      }
    }
    const { error } = await db.rpc("set_app_secret", { secret_name: key.name, secret_value: value, changed_by: me });
    if (error) return json({ error: "save_failed", detail: error.message }, 500);
    forgetSecrets();
    await audit({ actor: user.id, actorEmail: me, action: "admin.key_set", target: key.name });
    return json({ ok: true });
  }

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 200) return json({ error: "invalid_input", detail: "That isn't an email address." }, 400);
  if (email === me) return json({ error: "forbidden", detail: "You can't change your own access here." }, 403);

  if (body.action === "remove") {
    const { error } = await db.from("allowed_emails").delete().eq("email", email);
    if (error) return json({ error: "save_failed", detail: error.message }, 500);
    await audit({ actor: user.id, actorEmail: me, action: "admin.access_removed", target: email });
    return json({ ok: true });
  }

  if (body.action === "save") {
    const products = Array.isArray(body.products) ? PRODUCTS.filter((p) => (body.products as unknown[]).includes(p)) : [];
    if (!products.length) return json({ error: "invalid_input", detail: "Pick Kata, Heimdall or both." }, 400);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) || null : null;
    const { error } = await db.from("allowed_emails").upsert({ email, products, note }, { onConflict: "email" });
    if (error) return json({ error: "save_failed", detail: error.message }, 500);
    await audit({ actor: user.id, actorEmail: me, action: "admin.access_saved", target: email, detail: { products } });

    let invited = false;
    if (body.invite === true && !(await hasAccount(email))) {
      const redirectTo = products.includes("kata") ? `${new URL(req.url).origin}/app` : HEIMDALL_URL;
      const { error: inviteError } = await db.auth.admin.inviteUserByEmail(email, { redirectTo });
      if (inviteError) return json({ error: "invite_failed", detail: inviteError.message }, 502);
      invited = true;
    }
    return json({ ok: true, invited });
  }

  return json({ error: "invalid_input" }, 400);
}

async function accounts(): Promise<Map<string, string | null>> {
  const seen = new Map<string, string | null>();
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await admin().auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    for (const u of data.users) if (u.email) seen.set(u.email.toLowerCase(), u.last_sign_in_at ?? null);
    if (data.users.length < 200) break;
  }
  return seen;
}

async function hasAccount(email: string): Promise<boolean> {
  return (await accounts()).has(email);
}

/** The list, plus anyone with an account who isn't on it (they have no access). */
async function list(): Promise<Entry[]> {
  const [{ data: rows, error }, seen] = await Promise.all([
    admin().from("allowed_emails").select("email, products, note, admin, added_at").order("added_at"),
    accounts(),
  ]);
  if (error) throw error;
  const entries: Entry[] = (rows ?? []).map((r) => ({ ...r, account: seen.has(r.email), last_sign_in_at: seen.get(r.email) ?? null }));
  const listed = new Set(entries.map((e) => e.email));
  for (const [email, last] of seen) {
    if (!listed.has(email)) entries.push({ email, products: [], note: null, admin: false, added_at: null, account: true, last_sign_in_at: last });
  }
  return entries;
}
