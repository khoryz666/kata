// The person's menu at the right of the top bar, the same in the Studio and the app: their
// mark, the workspace, and a panel with their email, a workspace switcher, a link across
// to the other half of the product, and Sign out.

import { h, initials } from "./dom.ts";

export interface MenuLink {
  label: string;
  href?: string;
  onClick?: () => void;
}

export function userMenu(opts: { email: string; subtitle?: string; body?: Node[]; links: MenuLink[] }): HTMLElement {
  const panelId = `user-menu-${Math.random().toString(36).slice(2, 8)}`;
  const button = h(
    "button",
    { type: "button", class: "user-menu__button", "aria-haspopup": "true", "aria-expanded": "false", "aria-controls": panelId },
    h("span", { class: "user-menu__mark", "aria-hidden": "true" }, initials(opts.email)),
    opts.subtitle ? h("span", { class: "user-menu__subtitle" }, opts.subtitle) : null,
    h("span", { class: "visually-hidden" }, `Account menu for ${opts.email}`),
  );
  const links = opts.links.map((l) => {
    const el = l.href ? h("a", { class: "user-menu__item", href: l.href }, l.label) : h("button", { type: "button", class: "user-menu__item" }, l.label);
    if (l.onClick) el.addEventListener("click", l.onClick);
    return el;
  });
  const panel = h(
    "div",
    { class: "user-menu__panel", id: panelId, hidden: true },
    h("p", { class: "user-menu__email" }, opts.email),
    ...(opts.body ?? []),
    h("div", { class: "user-menu__items" }, ...links),
  );
  const wrap = h("div", { class: "user-menu" }, button, panel);

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };
  button.addEventListener("click", () => setOpen(panel.hidden === true));
  document.addEventListener("click", (e) => {
    if (!panel.hidden && !wrap.contains(e.target as Node)) setOpen(false);
  });
  wrap.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) {
      setOpen(false);
      button.focus();
    }
  });
  return wrap;
}
