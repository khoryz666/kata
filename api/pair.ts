// POST /api/pair: a bridge trades a one-time pairing code for its own sign-in.
// Each bridge signs in as a dedicated user with the "bridge" role in one workspace,
// so row-level security limits it to that workspace like any other member.

import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { clientIp, json, readJson } from "./_lib/http.js";
import { allow } from "./_lib/ratelimit.js";
import { admin, supabaseConfigured } from "./_lib/supabase.js";

export async function POST(req: Request): Promise<Response> {
  if (!supabaseConfigured() || !process.env.APPROVAL_PUBLIC_KEY) return json({ error: "unconfigured" }, 503);
  // Codes are 8 characters from 31 symbols; 10 tries per 10 minutes makes guessing hopeless.
  if (!(await allow("pair", clientIp(req), 10, 600))) return json({ error: "rate_limited" }, 429);

  let body: { code?: unknown };
  try {
    body = (await readJson(req, 1_000)) as typeof body;
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  const code = typeof body.code === "string" ? body.code.toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
  if (code.length !== 8) return json({ error: "invalid_code" }, 400);

  const db = admin();
  // Claim the code atomically so two bridges can't both use it.
  const { data: claimed } = await db
    .from("pairing_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("code", code)
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("robot_id")
    .maybeSingle();
  if (!claimed) return json({ error: "invalid_code" }, 404);

  const { data: robot } = await db.from("robots").select("id, org_id, name, model, host, bridge_user").eq("id", claimed.robot_id).single();
  if (!robot) return json({ error: "invalid_code" }, 404);

  // A robot has one bridge: pairing again replaces the old one.
  if (robot.bridge_user) await db.auth.admin.deleteUser(robot.bridge_user);

  const email = `bridge-${robot.id}-${randomBytes(4).toString("hex")}@bridge.seventh-axis.vercel.app`;
  const password = randomBytes(32).toString("base64url");
  const { data: created, error } = await db.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: { bridge: true, robot_id: robot.id },
  });
  if (error || !created.user) return json({ error: "pair_failed" }, 500);
  await db.from("members").insert({ org_id: robot.org_id, user_id: created.user.id, role: "bridge" });
  await db.from("robots").update({ bridge_user: created.user.id, last_seen: new Date().toISOString() }).eq("id", robot.id);

  // The bridge gets a refresh token, never the password, which is forgotten here: nothing
  // on the bridge PC can sign in as this user once the token is revoked (unpairing deletes the user).
  const signIn = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: session, error: signInError } = await signIn.auth.signInWithPassword({ email, password });
  if (signInError || !session.session) return json({ error: "pair_failed" }, 500);

  return json({
    robot: { id: robot.id, name: robot.name, model: robot.model, host: robot.host, orgId: robot.org_id },
    refreshToken: session.session.refresh_token,
    supabaseUrl: process.env.SUPABASE_URL,
    publishableKey: process.env.SUPABASE_PUBLISHABLE_KEY,
    approvalPublicKey: process.env.APPROVAL_PUBLIC_KEY,
  });
}
