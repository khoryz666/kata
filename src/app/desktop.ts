// The pages' side of Kata for Windows (the kata-desktop repository). Its preload puts
// window.kataDesktop on the page; on the website it isn't there and none of this runs.
//
// - The signed-in session goes to the desktop app, so it can listen on the user's own channel
//   for Claude's commands (src/shared/desktop.ts) while the window is hidden in the tray.
// - A page that can carry out commands (the Studio) registers a handler for them; the desktop
//   app waits for it before passing a command on.

import type { DesktopCommand, DesktopReply } from "../shared/desktop.ts";
import { PUBLISHABLE_KEY, SUPABASE_URL, db } from "./supabase.ts";

interface KataDesktop {
  platform: string;
  session?(info: { url: string; key: string; userId: string; accessToken: string; expiresAt: number } | null): void;
  handle?(handler: (command: DesktopCommand) => Promise<DesktopReply>): void;
}

const desktop = (window as unknown as { kataDesktop?: KataDesktop }).kataDesktop;
export const inDesktop = Boolean(desktop);

if (desktop?.session) {
  const share = (s: { access_token: string; expires_at?: number; user: { id: string } } | null) =>
    desktop.session!(s ? { url: SUPABASE_URL, key: PUBLISHABLE_KEY, userId: s.user.id, accessToken: s.access_token, expiresAt: s.expires_at ?? 0 } : null);
  void db.auth.getSession().then(({ data }) => share(data.session));
  db.auth.onAuthStateChange((event, session) => {
    if (event === "SIGNED_OUT") share(null);
    else if (session) share(session);
  });
}

/** Carries out Claude's commands on this page, when it is in the desktop app. */
export function handleDesktopCommands(handler: (command: DesktopCommand) => Promise<DesktopReply>): void {
  desktop?.handle?.(async (command) => {
    try {
      return await handler(command);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}
