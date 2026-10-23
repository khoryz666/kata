// POST /api/admin: the access list behind Kata and Heimdall (allowed_emails), for
// admins only. Actions: "list" everyone on the list and everyone with an account,
// "save" an email's products (optionally emailing a sign-in invitation), "remove"
// an email. Admins can't change their own entry, so nobody locks themselves out.

import { json, readJson } from "./_lib/http.js";
import { admin, caller, supabaseConfigured } from "./_lib/supabase.js";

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

  let body: { action?: unknown; email?: unknown; products?: unknown; note?: unknown; invite?: unknown };
  try {
    body = (await readJson(req, 2_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }

  if (body.action === "list") return json({ me, entries: await list() });

  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 200) return json({ error: "invalid_input", detail: "That isn't an email address." }, 400);
  if (email === me) return json({ error: "forbidden", detail: "You can't change your own access here." }, 403);

  if (body.action === "remove") {
    const { error } = await db.from("allowed_emails").delete().eq("email", email);
    if (error) return json({ error: "save_failed", detail: error.message }, 500);
    return json({ ok: true });
  }

  if (body.action === "save") {
    const products = Array.isArray(body.products) ? PRODUCTS.filter((p) => (body.products as unknown[]).includes(p)) : [];
    if (!products.length) return json({ error: "invalid_input", detail: "Pick Kata, Heimdall or both." }, 400);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) || null : null;
    const { error } = await db.from("allowed_emails").upsert({ email, products, note }, { onConflict: "email" });
    if (error) return json({ error: "save_failed", detail: error.message }, 500);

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
