import "../styles/base.css";
import "../styles/site.css";
import "../styles/app.css";
import "./desktop.ts";
import { errorState, h, skeleton } from "./dom.ts";
import { watch } from "./live.ts";
import { app, chooseOrg, loadOrgs } from "./state.ts";
import { db } from "./supabase.ts";
import { hasAccess, rememberConsent, takeConsent, takeNext } from "./access.ts";
import { createOrgView, noAccessView, setPasswordView, signInView } from "./views/auth.ts";
import { refreshApprovalCount } from "./reviews.ts";
import { userMenu } from "./usermenu.ts";
import { consentView } from "./views/consent.ts";
import { robotsView } from "./views/robots.ts";
import { runsView } from "./views/runs.ts";
import { teamView } from "./views/team.ts";

const view = document.querySelector<HTMLElement>("[data-view]")!;
const tabs = document.querySelector<HTMLElement>("[data-tabs]")!;
const userBox = document.querySelector<HTMLElement>("[data-user]")!;

async function signOut(): Promise<void> {
  await watch(null);
  await db.auth.signOut();
  localStorage.removeItem("sa_org");
  location.hash = "";
  void boot();
}

/** The person's menu: email, a workspace switcher when there is more than one, the Studio, Sign out. */
function renderUserMenu(): void {
  const body: Node[] = [];
  if (app.orgs.length > 1) {
    const select = h(
      "select",
      { "aria-label": "Workspace" },
      ...app.orgs.map((o) => h("option", { value: o.id, selected: o.id === app.org?.id }, `${o.name} · ${o.role}`)),
    );
    select.addEventListener("change", () => {
      chooseOrg(select.value);
      renderUserMenu();
      void route();
    });
    body.push(h("label", { class: "field" }, h("span", { class: "field__label" }, "Workspace"), select));
  }
  userBox.replaceChildren(
    userMenu({
      email: app.user?.email ?? "",
      subtitle: app.org ? app.org.name : undefined,
      body,
      links: [{ label: "Open the Studio", href: "/studio" }, { label: "Sign out", onClick: () => void signOut() }],
    }),
  );
}

async function boot(): Promise<void> {
  // Sign-in links come back with ?code=…; supabase-js exchanges it, then we tidy the URL.
  const { data } = await db.auth.getSession();
  if (location.search.includes("code=")) history.replaceState(null, "", `/app${location.hash}`);
  app.user = data.session?.user ?? null;
  tabs.hidden = userBox.hidden = !app.user;
  const authorization = location.pathname === "/oauth/consent" ? new URLSearchParams(location.search).get("authorization_id") : null;
  if (!app.user) {
    if (authorization) rememberConsent(location.pathname + location.search);
    return signInView(view, () => void boot());
  }
  if (!(await hasAccess())) {
    tabs.hidden = true;
    return noAccessView(view, app.user.email ?? "This email", () => void signOut());
  }
  // Signed in by a code or an invite link without a password of their own yet: choose one first.
  if (app.user.user_metadata?.password_set !== true) {
    tabs.hidden = true;
    return setPasswordView(view, app.user.email ?? "", () => void boot());
  }
  // Connecting an MCP client to Kata (Supabase's OAuth server sends people here): approve or deny it.
  if (authorization) {
    takeConsent();
    tabs.hidden = true;
    return consentView(view, authorization);
  }
  // Signed in to connect an MCP client, and the sign-in came back somewhere else: carry on connecting.
  const consent = takeConsent();
  if (consent) return location.replace(consent);
  // Came from a locked page such as the Studio: go back there.
  const next = takeNext();
  if (next) return location.replace(next);

  try {
    await loadOrgs();
  } catch (e) {
    view.replaceChildren(h("p", { class: "empty" }, `Couldn't load your workspaces: ${(e as Error).message}`));
    return;
  }
  renderUserMenu();
  if (!app.org) {
    tabs.hidden = true;
    return createOrgView(view, () => void boot());
  }
  await route();
}

/** Tidies up the screen being left (live channels, frame hooks). */
let leaveScreen: (() => void) | null = null;

async function route(): Promise<void> {
  if (!app.user || !app.org) return;
  const [, page = "program", arg] = location.hash.split("?")[0].split("/");
  for (const a of tabs.querySelectorAll<HTMLAnchorElement>("[data-tab]")) {
    if (a.dataset.tab === page) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  leaveScreen?.();
  leaveScreen = null;
  void refreshApprovalCount();
  // A placeholder in the shape of what's coming while the screen loads its data.
  const withCell = page === "program" || page === "approvals" || (page === "cells" && arg !== undefined);
  view.replaceChildren(skeleton(withCell ? "workspace" : "page"));
  try {
    // Screens with a 3D cell load three.js with them, so Runs and Team open without it.
    if (page === "approvals") {
      const m = await import("./views/approvals.ts");
      leaveScreen = m.leaveApprovals;
      await m.approvalsView(view, arg);
    } else if (page === "robots") await robotsView(view);
    else if (page === "cells") await (await import("./views/cells.ts")).cellsView(view, arg);
    else if (page === "runs") await runsView(view);
    else if (page === "team") await teamView(view);
    else {
      const m = await import("./views/program.ts");
      leaveScreen = m.leaveProgram;
      await m.programView(view);
    }
  } catch (e) {
    view.replaceChildren(errorState((e as Error).message || "Something went wrong.", () => void route()));
  }
}

window.addEventListener("hashchange", () => void route());
db.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_IN" && !app.user) void boot();
  if (event === "SIGNED_OUT") app.user = null;
});
void boot();
