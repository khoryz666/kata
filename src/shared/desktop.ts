// An MCP client driving Kata for Windows, live, where the user can watch. A command reaches the desktop
// app one of two ways: from the Kata connector (api/_lib/desktop.ts) over the user's own private
// Realtime channel, or from the MCP server the desktop app runs on 127.0.0.1. Either way the
// desktop app shows its window, opens the page and, for a plan, plays it in the Studio's
// simulator. Commands only show things: none of them approves, runs or changes anything, and
// nothing here ever reaches a robot.

/** The user's channel to their desktop apps. Row-level security lets only that user (and the server) on it. */
export const desktopTopic = (userId: string) => `desktop:${userId}`;

/** Pages an MCP client can open. */
export const DESKTOP_PAGES = ["studio", "program", "approvals", "runs", "robots", "cells", "team"] as const;
export type DesktopPage = (typeof DESKTOP_PAGES)[number];

export const PLAYBACK = ["play", "pause", "restart", "step"] as const;
export type PlaybackAction = (typeof PLAYBACK)[number];
export const RATES = [0.5, 1, 2, 4] as const;

export type DesktopCommand =
  | { kind: "open"; page: DesktopPage; id?: string }
  /**
   * Plays a plan in the Studio: steps in a cell, or a saved program. The cell comes whole from the
   * connector, which has checked it; from the PC's own MCP server it is named ("demo", "bench" or a
   * workspace cell's id) and the page reads it as the signed-in user.
   */
  | { kind: "play"; cell?: PlayCell; steps?: unknown[]; program_id?: string; max_speed_mm_s?: number; instruction: string }
  | { kind: "playback"; action: PlaybackAction; step?: number; rate?: number }
  | { kind: "view"; screenshot?: boolean };

export type PlayCell = { key: string; name: string; definition: unknown } | { id: string };

export interface DesktopReply {
  ok: boolean;
  /** What the window shows now, or what the command did. */
  result?: Record<string, unknown>;
  /** Why it couldn't, in plain words for the MCP client to pass on. */
  error?: string;
  /** A picture of the window, base64 JPEG. */
  image?: string;
}

/** The address inside the app for a page (the site's routes; /app pages are hash routes). */
export function pagePath(page: DesktopPage, id?: string): string {
  const safeId = id && ID.test(id) ? id : undefined;
  if (page === "studio") return "/studio";
  if ((page === "approvals" || page === "cells") && safeId) return `/app#/${page}/${safeId}`;
  return `/app#/${page}`;
}

const MAX_STEPS = 400;
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** The command if it is one Kata knows, in the shape it expects; otherwise why not. Both ends check. */
export function checkCommand(raw: unknown): DesktopCommand | string {
  const c = (raw ?? {}) as Record<string, unknown>;
  switch (c.kind) {
    case "open":
      if (!DESKTOP_PAGES.includes(c.page as DesktopPage)) return `page must be one of ${DESKTOP_PAGES.join(", ")}.`;
      if (c.id !== undefined && (typeof c.id !== "string" || !ID.test(c.id))) return "id must be a cell or program id.";
      return { kind: "open", page: c.page as DesktopPage, ...(typeof c.id === "string" ? { id: c.id } : {}) };
    case "play": {
      const instruction = typeof c.instruction === "string" ? c.instruction.trim().slice(0, 2000) : "";
      const speed = typeof c.max_speed_mm_s === "number" ? { max_speed_mm_s: c.max_speed_mm_s } : {};
      if (c.program_id !== undefined) {
        if (typeof c.program_id !== "string" || !ID.test(c.program_id)) return "program_id must be a saved program's id.";
        return { kind: "play", program_id: c.program_id, instruction };
      }
      const cell = c.cell as Record<string, unknown> | undefined;
      let named: PlayCell;
      if (cell && typeof cell.id === "string" && ID.test(cell.id)) named = { id: cell.id };
      else if (cell && typeof cell.key === "string" && typeof cell.name === "string" && typeof cell.definition === "object" && cell.definition)
        named = { key: cell.key.slice(0, 64), name: cell.name.slice(0, 200), definition: cell.definition };
      else return "play needs the cell, or a saved program's id.";
      if (!Array.isArray(c.steps) || !c.steps.length) return "play needs the plan's steps.";
      if (c.steps.length > MAX_STEPS) return `A plan to show has at most ${MAX_STEPS} steps.`;
      return { kind: "play", cell: named, steps: c.steps, ...speed, instruction: instruction || "Planned with MCP" };
    }
    case "playback": {
      if (!PLAYBACK.includes(c.action as PlaybackAction)) return `action must be one of ${PLAYBACK.join(", ")}.`;
      if (c.action === "step" && !(Number.isInteger(c.step) && (c.step as number) >= 1)) return "step needs a step number, counting from 1.";
      if (c.rate !== undefined && !RATES.includes(c.rate as (typeof RATES)[number])) return `rate must be one of ${RATES.join(", ")}.`;
      return { kind: "playback", action: c.action as PlaybackAction, ...(c.action === "step" ? { step: c.step as number } : {}), ...(c.rate !== undefined ? { rate: c.rate as number } : {}) };
    }
    case "view":
      return { kind: "view", screenshot: c.screenshot === true };
    default:
      return "Unknown command.";
  }
}

/** What a command does, in a few words, for the notice the user sees during live MCP control. */
export function describeCommand(c: DesktopCommand): string {
  switch (c.kind) {
    case "open":
      return `Opening ${c.page[0].toUpperCase()}${c.page.slice(1)}`;
    case "play":
      if (!c.instruction) return "Playing a saved program";
      return `Playing “${c.instruction.length > 60 ? `${c.instruction.slice(0, 57)}…` : c.instruction}”`;
    case "playback":
      return c.action === "step" ? `Showing step ${c.step}` : `${c.action[0].toUpperCase()}${c.action.slice(1)}`;
    case "view":
      return "Looking at the window";
  }
}
