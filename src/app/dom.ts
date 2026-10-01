// Tiny DOM helpers. Text always goes in as text, never as HTML.

type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;
type Child = Node | string | number | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "class") el.className = String(value);
    else if (value === true) el.setAttribute(key, "");
    else el.setAttribute(key, String(value));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLLabelElement {
  return h("label", { class: "field" }, h("span", { class: "field__label" }, label), control, hint ? h("span", { class: "field__hint" }, hint) : null);
}

let toastTimer = 0;
export function toast(message: string, tone: "ok" | "bad" = "ok"): void {
  const el = document.querySelector<HTMLElement>("[data-toast]")!;
  el.textContent = message;
  el.dataset.tone = tone;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), tone === "bad" ? 7000 : 3500);
}

export function ago(iso: string | null): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function when(iso: string): string {
  return new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** Runs a button's async action with the button disabled and a busy label. */
export async function busy<T>(button: HTMLButtonElement, label: string, action: () => Promise<T>): Promise<T | undefined> {
  const text = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await action();
  } catch (e) {
    toast(errorText(e), "bad");
    return undefined;
  } finally {
    button.disabled = false;
    button.textContent = text;
  }
}

export function errorText(e: unknown): string {
  const err = e as { message?: string; detail?: unknown; code?: string };
  if (Array.isArray(err.detail)) return err.detail.join(" ");
  const friendly: Record<string, string> = {
    forbidden: "Your role doesn't allow that. Ask a workspace owner.",
    sign_in: "Your session ended. Sign in again.",
    busy: "This robot already has a run approved or in progress.",
    no_bridge: "Pair a bridge with this robot first (Robots tab).",
    not_simulated_clean: "The simulator found problems with this program, so it can't be approved.",
    rate_limited: "Too many tries. Wait a few minutes.",
    unconfigured: "The server isn't configured yet.",
  };
  return friendly[err.code ?? ""] ?? (typeof err.detail === "string" ? err.detail : err.message) ?? "Something went wrong.";
}
