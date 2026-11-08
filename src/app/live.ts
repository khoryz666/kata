// The live link to one robot: its private channel "robot:<id>", where the bridge
// streams state and reports runs, and where the app sends Run and Stop.

import type { RealtimeChannel } from "@supabase/supabase-js";
import { db } from "./supabase.ts";

export interface LiveState {
  q: number[];
  tcp: number[];
  mode: string;
  safety: string;
  playing: boolean;
  speed: number;
  outputs: number;
  /** Flange wrench: Fx, Fy, Fz in N, Tx, Ty, Tz in Nm (bridges before force support omit it). */
  ft?: number[];
  run: string | null;
}

export interface RunEvent {
  runId: string;
  /** waiting: approved and verified, held until someone at the bridge PC confirms the start. */
  status: "waiting" | "running" | "finished" | "stopped" | "faulted" | "refused";
  seconds?: number;
  detail?: string;
}

type Listener = {
  state?: (s: LiveState) => void;
  run?: (e: RunEvent) => void;
  log?: (text: string) => void;
  presence?: (bridgeHere: boolean) => void;
};

let channel: RealtimeChannel | null = null;
let robotId: string | null = null;
const listeners = new Set<Listener>();
export const live = { state: null as LiveState | null, at: 0, bridge: false };

/** Joins one robot's channel (leaving the previous one). */
export async function watch(id: string | null): Promise<void> {
  if (id === robotId) return;
  if (channel) await db.removeChannel(channel);
  channel = null;
  robotId = id;
  live.state = null;
  live.bridge = false;
  if (!id) return;
  const session = (await db.auth.getSession()).data.session;
  if (session) await db.realtime.setAuth(session.access_token);
  const ch = db.channel(`robot:${id}`, { config: { private: true, presence: { key: `viewer-${crypto.randomUUID()}` } } });
  ch.on("broadcast", { event: "state" }, ({ payload }) => {
    live.state = payload as LiveState;
    live.at = Date.now();
    live.bridge = true;
    for (const l of listeners) l.state?.(live.state);
  })
    .on("broadcast", { event: "run" }, ({ payload }) => {
      // The app's own Run request carries no status; only the bridge's reports do.
      if ((payload as RunEvent).status) for (const l of listeners) l.run?.(payload as RunEvent);
    })
    .on("broadcast", { event: "log" }, ({ payload }) => {
      for (const l of listeners) l.log?.(String(payload?.text ?? ""));
    })
    .on("presence", { event: "sync" }, () => {
      live.bridge = "bridge" in ch.presenceState();
      for (const l of listeners) l.presence?.(live.bridge);
    });
  channel = ch;
  await new Promise<void>((resolve) =>
    ch.subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        await ch.track({ role: "viewer" });
        resolve();
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") resolve();
    }),
  );
}

export function listen(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Live data counts as current if a state arrived in the last few seconds. */
export const fresh = () => Boolean(live.state && Date.now() - live.at < 7_000);

export function sendRun(runId: string): Promise<unknown> {
  return channel?.send({ type: "broadcast", event: "run", payload: { runId } }) ?? Promise.resolve();
}

export function sendStop(): Promise<unknown> {
  return channel?.send({ type: "broadcast", event: "stop", payload: {} }) ?? Promise.resolve();
}
