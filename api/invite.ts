// POST /api/invite: an owner adds a teammate by email with a role. The email is added to the
// Seventh Axis access list for Kata if it isn't there yet. Someone without an account gets
// Supabase's invitation email; an existing account is added directly.

import { json, readJson } from "./_lib/http.js";
import { audit } from "./_lib/audit.js";
import { UUID, admin, caller, roleIn, supabaseConfigured } from "./_lib/supabase.js";

const ROLES = ["owner", "operator", "viewer"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured()) return json({ error: "unconfigured" }, 503);
  const user = await caller(req);
  if (!user) return json({ error: "sign_in" }, 401);

  let body: { orgId?: unknown; email?: unknown; role?: unknown };
  try {
    body = (await readJson(req, 2_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const { orgId, role } = body;
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (typeof orgId !== "string" || !UUID.test(orgId) || !EMAIL.test(email) || email.length > 200 || typeof role !== "string" || !ROLES.includes(role)) {
    return json({ error: "invalid_input" }, 400);
  }
  if ((await roleIn(orgId, user.id)) !== "owner") return json({ error: "forbidden" }, 403);

  const db = admin();

  // Kata is open only to emails on the access list (migration 0007), and Supabase refuses to
  // create an account for anyone else ("Database error saving new user"). An owner adding a
  // teammate lets that person into Kata: add Kata to their entry, keeping any other products.
  const { data: entry, error: readError } = await db.from("allowed_emails").select("products").eq("email", email).maybeSingle();
  if (readError) return json({ error: "save_failed" }, 500);
  const products = (entry?.products as string[] | undefined) ?? [];
  if (!products.includes("kata")) {
    const { error: listError } = entry
      ? await db.from("allowed_emails").update({ products: [...products, "kata"] }).eq("email", email)
      : await db.from("allowed_emails").insert({ email, products: ["kata"], note: `Invited to a workspace by ${user.email}` });
    if (listError) return json({ error: "save_failed" }, 500);
    await audit({ actor: user.id, actorEmail: user.email ?? null, action: "team.access_added", target: email, orgId, detail: { products: ["kata"] } });
  }

  let userId = (await db.rpc("user_id_by_email", { address: email })).data as string | null;
  let invited = false;
  if (!userId) {
    const origin = new URL(req.url).origin;
    const { data, error } = await db.auth.admin.inviteUserByEmail(email, { redirectTo: `${origin}/app` });
    if (error || !data.user) return json({ error: "invite_failed", detail: error?.message }, 502);
    userId = data.user.id;
    invited = true;
  }
  const { error } = await db.from("members").upsert({ org_id: orgId, user_id: userId, role, email }, { onConflict: "org_id,user_id" });
  if (error) return json({ error: "save_failed" }, 500);
  return json({ member: { user_id: userId, email, role }, invited }, 201);
}
