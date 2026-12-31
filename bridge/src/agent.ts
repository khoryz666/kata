// The bridge agent: links one robot controller to its Seventh Axis workspace.
//
// It signs in as the bridge's own user, streams the robot's state on the private
// channel "robot:<id>", and listens there for two messages:
//   run  { runId }  fetch the signed run, verify it, wait for someone at this PC to
//                   confirm the start, run it, report the result
//   stop {}         stop now (no approval needed: stopping is always allowed); also
//                   cancels a run waiting for confirmation
// It never runs a script whose approval signature, hash or expiry doesn't check out,
// and never starts the arm from a web approval alone: the start is confirmed at the
// bridge PC, which must be at the cell with a view of the robot (SAFETY.md).

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { checkApproval } from "../../src/shared/approval.ts";
import { Robot, type RobotState } from "./robot.ts";
import { protect, unprotect, type StoredToken } from "./secrets.ts";
import { isLoopback } from "../../src/shared/hosts.ts";

export interface BridgeConfig {
  robot: { id: string; name: string; model: string; host: string; orgId: string };
  /** The bridge user's refresh token (rotates on every refresh; saved again each time). */
  session?: StoredToken;
  /** Bridges paired before tokens kept a password; it's swapped for a token on the next start. */
  login?: { email: string; password: string };
  supabaseUrl: string;
  publishableKey: string;
  approvalPublicKey: string;
}

const CONFIG_DIR = join(homedir(), ".seventh-axis");
export const CONFIG_PATH = join(CONFIG_DIR, "bridge.json");

/** Live state rate while someone has the robot open, and the idle heartbeat. */
const WATCHED_HZ = 15;
const IDLE_MS = 5_000;

export async function pair(code: string, server: string): Promise<BridgeConfig> {
  const res = await fetch(new URL("/api/pair", server), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error === "invalid_code" ? "That pairing code is wrong, used or expired" : `Pairing failed (${body.error ?? res.status})`);
  const { refreshToken, ...rest } = body as BridgeConfig & { refreshToken: string };
  const config: BridgeConfig = { ...rest, session: protect(refreshToken) };
  saveConfig(config);
  return config;
}

function saveConfig(config: BridgeConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

export function loadConfig(): BridgeConfig {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as BridgeConfig;
  } catch {
    throw new Error(`Not paired yet. Run: npm run bridge -- pair <CODE>`);
  }
}

/**
 * Asks the person at the bridge PC to confirm an approved run. Resolves true only on an
 * explicit yes before `until`; false when refused, timed out, cancelled (signal) or when
 * nobody can answer (no console).
 */
export type Confirm = (question: string, until: Date, signal: AbortSignal) => Promise<boolean>;

/** persist: save rotated tokens to the config file (off for test harnesses with their own config). */
export async function serve(config: BridgeConfig, hostOverride: string | undefined, log: (m: string) => void, confirm: Confirm, { persist = true } = {}): Promise<() => Promise<void>> {
  const robotId = config.robot.id;
  const db: SupabaseClient = createClient(config.supabaseUrl, config.publishableKey, {
    auth: { persistSession: false, autoRefreshToken: true },
  });
  // Sign in with the saved refresh token; an old config's password is used once, then dropped.
  const signedIn = config.session
    ? await db.auth.refreshSession({ refresh_token: unprotect(config.session) })
    : config.login
      ? await db.auth.signInWithPassword(config.login)
      : null;
  if (!signedIn || signedIn.error || !signedIn.data.session) {
    throw new Error(`Sign-in failed (${signedIn?.error?.message ?? "no saved sign-in"}). Pair the bridge again.`);
  }
  // Every refresh rotates the token: keep the newest, encrypted, and never the password.
  let savedToken = "";
  const keep = (refreshToken: string) => {
    if (refreshToken === savedToken || !persist) return;
    savedToken = refreshToken;
    const { login: _old, ...rest } = config;
    saveConfig({ ...rest, session: protect(refreshToken) });
  };
  keep(signedIn.data.session.refresh_token);
  await db.realtime.setAuth(signedIn.data.session.access_token);
  db.auth.onAuthStateChange((_e, s) => {
    if (!s) return;
    void db.realtime.setAuth(s.access_token);
    keep(s.refresh_token);
  });

  // The address set in the app wins over the one saved at pairing.
  const { data: row } = await db.from("robots").select("host, name, simulated").eq("id", robotId).maybeSingle();
  if (!row) throw new Error("This robot was removed from the workspace. Pair the bridge with another robot.");
  const host = hostOverride ?? row.host ?? config.robot.host;
  // A robot marked URSim skips the cell sign-off and only logs its force checks, so it must really be URSim.
  if (row.simulated && !isLoopback(host)) {
    throw new Error(`This robot is marked as URSim but its address is ${host}. URSim runs on this PC (127.0.0.1); unmark it in the app if it's a real arm.`);
  }
  const robot = new Robot(host, { simulator: Boolean(row.simulated) });
  await robot.connect();
  log(`Robot ${config.robot.name} at ${host}, controller ${robot.version}${row.simulated ? " (URSim: force checks log only)" : ""}`);

  let busy: string | null = null;
  /** Cancels the confirmation prompt of a run waiting to start. */
  let waiting: AbortController | null = null;
  let online = false;
  let viewers = 0;
  let lastSent = 0;

  const channel: RealtimeChannel = db.channel(`robot:${robotId}`, {
    config: { private: true, broadcast: { self: false }, presence: { key: "bridge" } },
  });
  const send = (event: string, payload: Record<string, unknown>) => {
    if (online) void channel.send({ type: "broadcast", event, payload });
  };

  const snapshot = (s: RobotState) => ({
    q: s.q.map((v) => Number(v.toFixed(5))),
    tcp: s.tcp.map((v) => Number(v.toFixed(5))),
    mode: s.robotMode,
    safety: s.safetyMode,
    playing: s.playing,
    speed: Number(s.speedScaling.toFixed(3)),
    outputs: s.outputs,
    ft: s.force.map((v) => Number(v.toFixed(2))),
    run: busy,
  });

  robot.on("state", (s) => {
    const now = Date.now();
    const gap = viewers > 0 ? 1000 / WATCHED_HZ : IDLE_MS;
    if (now - lastSent < gap) return;
    lastSent = now;
    send("state", snapshot(s));
  });
  robot.on("message", (m) => send("log", { text: m }));

  const run = async (runId: string) => {
    if (busy) {
      log(`Run ${runId} refused: already running ${busy}`);
      return;
    }
    busy = runId;
    try {
      const { data: r, error } = await db
        .from("runs")
        .select("id, program_id, robot_id, status, signature, expires_at, programs(instruction, script, script_sha256)")
        .eq("id", runId)
        .single();
      if (error || !r) throw new Error("run not found");
      const program = r.programs as unknown as { instruction: string; script: string; script_sha256: string };
      // Signed for another robot: not ours to record, just refuse.
      if (r.robot_id !== robotId) throw new Error("run is for another robot");
      if (r.status !== "approved") throw new Error(`run is already ${r.status}`);
      const check = checkApproval(
        { runId: r.id, programId: r.program_id, robotId: r.robot_id, scriptSha256: program.script_sha256, expiresAt: r.expires_at },
        r.signature,
        program.script,
        config.approvalPublicKey,
      );
      if (!check.ok) {
        const status = check.reason === "the approval has expired" ? "expired" : "refused";
        await db.rpc("report_run", { run: runId, new_status: status, run_detail: check.reason });
        throw new Error(check.reason);
      }
      // Nothing moves until someone here confirms: the approval may have come from anywhere.
      send("run", { runId, status: "waiting" });
      log(`Run ${runId} approved: waiting for confirmation at this PC`);
      waiting = new AbortController();
      const ok = await confirm(
        `Approved run for ${config.robot.name}: "${program.instruction.slice(0, 120)}"
` +
          `Check the cell is clear and its safeguards are in place. Start it now?`,
        new Date(r.expires_at),
        waiting.signal,
      );
      waiting = null;
      if (!ok) throw new Error("not confirmed at the bridge PC");
      if (Date.now() > new Date(r.expires_at).getTime()) {
        await db.rpc("report_run", { run: runId, new_status: "expired", run_detail: "the approval has expired" });
        throw new Error("the approval has expired");
      }
      // Claim the run: the database allows approved -> running exactly once.
      const claim = await db.rpc("report_run", { run: runId, new_status: "running" });
      if (claim.error) throw new Error(claim.error.message);
      log(`Run ${runId}: approved and verified, starting`);
      send("run", { runId, status: "running" });
      try {
        await robot.ready();
        const result = await robot.run(program.script);
        const status = result.stopped ? "stopped" : "finished";
        await db.rpc("report_run", { run: runId, new_status: status, run_seconds: Number(result.seconds.toFixed(2)) });
        log(`Run ${runId}: ${status} after ${result.seconds.toFixed(1)} s`);
        send("run", { runId, status, seconds: result.seconds });
      } catch (e) {
        const detail = (e as Error).message;
        await db.rpc("report_run", { run: runId, new_status: "faulted", run_detail: detail });
        log(`Run ${runId}: faulted: ${detail}`);
        send("run", { runId, status: "faulted", detail });
      }
    } catch (e) {
      log(`Run ${runId} refused: ${(e as Error).message}`);
      send("run", { runId, status: "refused", detail: (e as Error).message });
    } finally {
      busy = null;
    }
  };

  channel
    .on("broadcast", { event: "run" }, ({ payload }) => {
      if (typeof payload?.runId === "string" && payload.status === undefined) void run(payload.runId);
    })
    .on("broadcast", { event: "stop" }, () => {
      log("Stop requested");
      waiting?.abort();
      void robot.stop();
    })
    .on("presence", { event: "sync" }, () => {
      viewers = Object.keys(channel.presenceState()).filter((k) => k !== "bridge").length;
    });

  await new Promise<void>((resolve, reject) => {
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") resolve();
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") reject(new Error(`Channel ${status}: ${err?.message ?? "check the bridge's access"}`));
    });
  });
  online = true;
  await channel.track({ role: "bridge", at: new Date().toISOString() });
  await db.rpc("bridge_seen", { robot: robotId });
  // Supabase queries only run when awaited or then'd, so a bare call would never be sent.
  const beat = async () => {
    const { error } = await db.rpc("bridge_seen", { robot: robotId });
    if (error) log(`Heartbeat failed: ${error.message}`);
  };
  const heartbeat = setInterval(() => void beat(), 30_000);
  log(`Online in workspace as ${config.robot.name}; waiting for approved runs`);

  return async () => {
    clearInterval(heartbeat);
    if (busy) await robot.stop();
    await channel.unsubscribe();
    robot.close();
    await db.auth.signOut();
  };
}
