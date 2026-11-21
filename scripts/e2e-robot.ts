// End-to-end check of the robot path against the real Supabase project and URSim:
// owner signs up -> workspace -> robot -> pairing code -> bridge online -> program built
// by the server -> approval -> run over the live channel -> result in the run log.
// Then the attacks that must fail: replaying an approval and tampering with a program.
// Everything it creates is deleted at the end.
//
//   npm run ursim            (once; wait for it to boot)
//   npm run dev              (serves /api on http://localhost:4317)
//   node --experimental-strip-types scripts/e2e-robot.ts

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { serve, type BridgeConfig } from "../bridge/src/agent.ts";
import { CellState } from "../src/studio/cell.ts";
import { validatePlan } from "../src/shared/plan.ts";

const env = Object.fromEntries(
  readFileSync(".env.local", "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
);
const API = process.env.API ?? "http://localhost:4317";
const admin = createClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY, { auth: { persistSession: false } });
const results: [string, boolean, string?][] = [];
const check = (name: string, ok: boolean, detail?: string) => {
  results.push([name, ok, detail]);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const email = `e2e-owner-${randomBytes(4).toString("hex")}@bridge.seventh-axis.vercel.app`;
const password = randomBytes(24).toString("base64url");
let ownerId = "";
let orgId = "";
let stopBridge: (() => Promise<void>) | null = null;

try {
  const { data: u, error: ue } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (ue) throw ue;
  ownerId = u.user!.id;
  const owner = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
  await owner.auth.signInWithPassword({ email, password });
  const token = (await owner.auth.getSession()).data.session!.access_token;
  await owner.realtime.setAuth(token);
  const api = async (path: string, body: unknown) => {
    const r = await fetch(`${API}/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };

  const org = await owner.rpc("create_org", { org_name: "E2E Factory" });
  orgId = org.data as string;
  check("owner creates a workspace", !org.error && Boolean(orgId), org.error?.message);

  // URSim: no arm to hurt anyone, so runs need no cell safety validation (api/approve.ts).
  const robot = await owner.from("robots").insert({ org_id: orgId, name: "URSim cell", host: "127.0.0.1", simulated: true }).select("id").single();
  const robotId = robot.data!.id as string;
  check("owner adds a robot", !robot.error);

  const code = await owner.rpc("create_pairing_code", { robot: robotId });
  check("owner gets an 8-character pairing code", typeof code.data === "string" && code.data.length === 8);

  const paired = await fetch(`${API}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.data }) });
  const { refreshToken, ...pairedConfig } = (await paired.json()) as BridgeConfig & { refreshToken: string };
  const config: BridgeConfig = { ...pairedConfig, session: { plain: refreshToken } };
  check("bridge pairs with the code", paired.status === 200 && config.robot?.id === robotId);
  check("pairing hands over a refresh token, never a password", typeof refreshToken === "string" && !("login" in pairedConfig));
  const again = await fetch(`${API}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.data }) });
  check("the same code can't pair a second bridge", again.status === 404);

  // This harness stands in for the person at the bridge PC and confirms every run.
  stopBridge = await serve(config, "127.0.0.1", (m) => console.log(`      [bridge] ${m}`), async () => true, { persist: false });
  check("bridge comes online", true);

  // The owner opens the robot: join its channel, which also raises the bridge's rate.
  const states: { q: number[]; playing: boolean }[] = [];
  const runEvents: { runId: string; status: string; detail?: string }[] = [];
  const channel = owner.channel(`robot:${robotId}`, { config: { private: true, presence: { key: "e2e-owner" } } });
  channel.on("broadcast", { event: "state" }, ({ payload }) => states.push(payload));
  channel.on("broadcast", { event: "run" }, ({ payload }) => runEvents.push(payload));
  await new Promise<void>((resolve, reject) =>
    channel.subscribe((s, err) => (s === "SUBSCRIBED" ? resolve() : s === "CHANNEL_ERROR" ? reject(err) : undefined)),
  );
  await channel.track({ role: "viewer" });
  // The bridge speeds up once it sees someone watching; give presence a moment to arrive.
  let rate = 0;
  const watchUntil = Date.now() + 15_000;
  while (Date.now() < watchUntil && rate < 8) {
    const n = states.length;
    await sleep(2000);
    rate = (states.length - n) / 2;
  }
  check("live state streams to the app while someone watches", rate >= 8, `${rate} states/s`);

  const outsiderEmail = `e2e-outsider-${randomBytes(4).toString("hex")}@bridge.seventh-axis.vercel.app`;
  const { data: o } = await admin.auth.admin.createUser({ email: outsiderEmail, password, email_confirm: true });
  const outsider = createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, { auth: { persistSession: false } });
  await outsider.auth.signInWithPassword({ email: outsiderEmail, password });
  await outsider.realtime.setAuth((await outsider.auth.getSession()).data.session!.access_token);
  const spy = outsider.channel(`robot:${robotId}`, { config: { private: true } });
  const spyStatus = await new Promise<string>((resolve) => spy.subscribe((s) => (s !== "SUBSCRIBED" && s !== "CHANNEL_ERROR" && s !== "TIMED_OUT" ? undefined : resolve(s))));
  check("an outsider can't join the robot's channel", spyStatus !== "SUBSCRIBED", spyStatus);
  await outsider.removeAllChannels();
  await admin.auth.admin.deleteUser(o.user!.id);

  const instruction = "Put the yellow box in the reject bin.";
  const start = CellState.initial();
  const steps = [{ op: "pick", object: "box_y1" }, { op: "place", location: "reject_bin" }];
  const plan = validatePlan({ reply: "", question: null, max_speed_mm_s: 250, steps }, start.describe(), "local");
  const saved = await api("programs", { orgId, instruction, plan });
  const program = saved.body.program;
  check("server builds and saves the program", saved.status === 201 && program.issues.length === 0, `cycle ${program?.cycle_seconds} s`);

  const toss = await api("programs", { orgId, instruction: "juggle", plan: { ...plan, playground: true } });
  check("playground plans are refused for robots", toss.status === 422);

  const approved = await api("approve", { programId: program.id, robotId });
  const runId = approved.body.run?.id as string;
  check("operator approves the run", approved.status === 201 && Boolean(runId));
  const twice = await api("approve", { programId: program.id, robotId });
  check("a second approval while one is pending is refused", twice.status === 409);

  await channel.send({ type: "broadcast", event: "run", payload: { runId } });
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !runEvents.some((e) => e.runId === runId && ["finished", "faulted", "refused", "stopped"].includes(e.status))) await sleep(250);
  const end = runEvents.filter((e) => e.runId === runId).at(-1);
  check("the robot runs it and reports finished", end?.status === "finished", end?.detail);
  check("the arm moved while it ran", states.some((s) => s.playing));
  const row = await owner.from("runs").select("status, seconds, approved_by").eq("id", runId).single();
  check("the run log records it", row.data?.status === "finished" && row.data?.approved_by === ownerId, `${row.data?.seconds} s`);

  // Attack 1: replay the same approval.
  const before = runEvents.length;
  await channel.send({ type: "broadcast", event: "run", payload: { runId } });
  await sleep(3000);
  const replay = runEvents.slice(before).find((e) => e.runId === runId);
  check("replaying a used approval is refused", replay?.status === "refused", replay?.detail);

  // Attack 2: someone with database access swaps the script after it was approved.
  const approved2 = await api("approve", { programId: program.id, robotId });
  const run2 = approved2.body.run?.id as string;
  await admin.from("programs").update({ script: "def evil():\n  movej([1, -1, 1, -1, -1, 1])\nend\n" }).eq("id", program.id);
  const before2 = runEvents.length;
  await channel.send({ type: "broadcast", event: "run", payload: { runId: run2 } });
  await sleep(4000);
  const tampered = runEvents.slice(before2).find((e) => e.runId === run2);
  check("a program changed after approval is refused", tampered?.status === "refused", tampered?.detail);
  const row2 = await owner.from("runs").select("status").eq("id", run2).single();
  check("the refusal is recorded in the run log", row2.data?.status === "refused", row2.data?.status);

  await owner.removeAllChannels();
} catch (e) {
  check("unexpected error", false, (e as Error).message);
} finally {
  if (stopBridge) await stopBridge();
  if (orgId) {
    await admin.from("runs").delete().eq("org_id", orgId);
    await admin.from("programs").delete().eq("org_id", orgId);
    const { data: robots } = await admin.from("robots").select("bridge_user").eq("org_id", orgId);
    for (const r of robots ?? []) if (r.bridge_user) await admin.auth.admin.deleteUser(r.bridge_user);
    await admin.from("orgs").delete().eq("id", orgId);
  }
  if (ownerId) await admin.auth.admin.deleteUser(ownerId);
  const failed = results.filter(([, ok]) => !ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed; test data deleted`);
  process.exit(failed ? 1 : 0);
}
