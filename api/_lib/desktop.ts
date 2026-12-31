// Sends MCP display commands to the user's Kata for Windows and waits for its answer
// (src/shared/desktop.ts, supabase/migrations/0019_desktop_control.sql). The command goes out
// on the user's own Realtime channel through the broadcast API; the desktop app writes its
// answer to desktop_replies, which this reads back and deletes.

import { randomUUID } from "node:crypto";
import { desktopTopic, type DesktopCommand, type DesktopReply } from "../../src/shared/desktop.js";
import { admin } from "./supabase.js";

/** A PC counts as listening if it checked in this recently (desktops are seen every 30 s). */
const LISTENING_WITHIN_MS = 90_000;
/** Inside the function's 30 s: a Studio page can take a few seconds to open before it plays. */
const ANSWER_WITHIN_MS = 22_000;
const POLL_MS = 400;

export type DesktopAnswer = DesktopReply | { offline: true };

export async function sendToDesktop(userId: string, command: DesktopCommand): Promise<DesktopAnswer> {
  const db = admin();
  const since = new Date(Date.now() - LISTENING_WITHIN_MS).toISOString();
  const { data: pcs, error } = await db.from("desktops").select("device_id").eq("user_id", userId).gt("seen_at", since);
  if (error) throw error;
  if (!pcs?.length) return { offline: true };

  // Answers nobody waited for (the window took too long) go after a few minutes.
  void db.from("desktop_replies").delete().eq("user_id", userId).lt("created_at", new Date(Date.now() - 5 * 60_000).toISOString()).then(() => {});

  const id = randomUUID();
  const key = process.env.SUPABASE_SECRET_KEY!;
  const res = await fetch(`${process.env.SUPABASE_URL}/realtime/v1/api/broadcast`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: key, ...(key.startsWith("eyJ") ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ messages: [{ topic: desktopTopic(userId), event: "command", private: true, payload: { id, at: Date.now(), command } }] }),
  });
  if (!res.ok) throw new Error(`Realtime broadcast failed (${res.status}): ${await res.text().catch(() => "")}`);

  const until = Date.now() + ANSWER_WITHIN_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const { data } = await db.from("desktop_replies").select("reply").eq("id", id).eq("user_id", userId).maybeSingle();
    if (data) {
      await db.from("desktop_replies").delete().eq("id", id);
      return data.reply as DesktopReply;
    }
  }
  return { ok: false, error: "Kata for Windows didn't answer in time. It may still be opening: look at it, or try again." };
}
