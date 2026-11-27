import "../styles/base.css";
import "../styles/site.css";
import "../styles/app.css";
import { h, toast } from "./dom.ts";
import { watch } from "./live.ts";
import { app, chooseOrg, loadOrgs } from "./state.ts";
import { db } from "./supabase.ts";
import { hasAccess, rememberConsent, takeConsent, takeNext } from "./access.ts";
import { createOrgView, noAccessView, setPasswordView, signInView } from "./views/auth.ts";
import { approvalsView, leaveApprovals } from "./views/approvals.ts";
import { cellsView } from "./views/cells.ts";
import { consentView } from "./views/consent.ts";
import { leaveProgram, programView } from "./views/program.ts";
import { robotsView } from "./views/robots.ts";
import { runsView } from "./views/runs.ts";
import { teamView } from "./views/team.ts";

const view = document.querySelector<HTMLElement>("[data-view]")!;
const tabs = document.querySelector<HTMLElement>("[data-tabs]")!;
const userBox = document.querySelector<HTMLElement>("[data-user]")!;
const orgSelect = document.querySelector<HTMLSelectElement>("[data-org]")!;

async function signOut(): Promise<void> {
  await watch(null);
  await db.auth.signOut();
  localStorage.removeItem("sa_org");
  location.hash = "";
  void boot();
}
document.querySelector("[data-signout]")!.addEventListener("click", () => void signOut());

orgSelect.addEventListener("change", () => {
  chooseOrg(orgSelect.value);
  void route();
});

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
  // Connecting Claude to Kata (Supabase's OAuth server sends people here): approve or deny it.
  if (authorization) {
    takeConsent();
    tabs.hidden = true;
    return consentView(view, authorization);
  }
  // Signed in to connect Claude, and the sign-in came back somewhere else: carry on connecting.
  const consent = takeConsent();
  if (consent) return location.replace(consent);
  // Came from a locked page such as the Studio: go back there.
  const next = takeNext();
  if (next) return location.replace(next);

  document.querySelector("[data-email]")!.textContent = app.user.email ?? "";
  try {
    await loadOrgs();
  } catch (e) {
    view.replaceChildren(h("p", { class: "empty" }, `Couldn't load your workspaces: ${(e as Error).message}`));
    return;
  }
  orgSelect.hidden = !app.org;
  if (!app.org) {
    tabs.hidden = true;
    return createOrgView(view, () => void boot());
  }
  orgSelect.replaceChildren(...app.orgs.map((o) => h("option", { value: o.id, selected: o.id === app.org!.id }, `${o.name} · ${o.role}`)));
  await route();
}

async function route(): Promise<void> {
  if (!app.user || !app.org) return;
  const [, page = "program", arg] = location.hash.split("?")[0].split("/");
  for (const a of tabs.querySelectorAll<HTMLAnchorElement>("[data-tab]")) {
    if (a.dataset.tab === page) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  leaveProgram();
  leaveApprovals();
  try {
    if (page === "approvals") await approvalsView(view, arg);
    else if (page === "robots") await robotsView(view);
    else if (page === "cells") await cellsView(view, arg);
    else if (page === "runs") await runsView(view);
    else if (page === "team") await teamView(view);
    else await programView(view);
  } catch (e) {
    toast((e as Error).message || "Something went wrong", "bad");
  }
}

window.addEventListener("hashchange", () => void route());
db.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_IN" && !app.user) void boot();
  if (event === "SIGNED_OUT") app.user = null;
});
void boot();
