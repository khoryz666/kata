import "../styles/base.css";
import "../styles/site.css";
import "../styles/app.css";
import { rememberNext } from "../app/access.ts";
import { ago, busy, field, h, toast } from "../app/dom.ts";
import { ApiError, api, db } from "../app/supabase.ts";

// The access list behind Kata and Heimdall. Only admins (allowed_emails.admin) get
// past api/admin.ts; everyone else is sent to sign in or told they can't manage it.

interface Entry {
  email: string;
  products: string[];
  note: string | null;
  admin: boolean;
  added_at: string | null;
  account: boolean;
  last_sign_in_at: string | null;
}

const PRODUCTS = [
  { id: "kata", name: "Kata" },
  { id: "heimdall", name: "Heimdall" },
] as const;

const view = document.querySelector<HTMLElement>("[data-view]")!;

async function boot(): Promise<void> {
  const { data } = await db.auth.getSession();
  if (!data.session) {
    rememberNext("/admin");
    return location.replace("/app");
  }
  document.querySelector("[data-email]")!.textContent = data.session.user.email ?? "";
  document.querySelector<HTMLElement>("[data-user]")!.hidden = false;
  await render();
}

async function render(): Promise<void> {
  let me: string;
  let entries: Entry[];
  try {
    ({ me, entries } = await api<{ me: string; entries: Entry[] }>("admin", { action: "list" }));
  } catch (e) {
    const denied = e instanceof ApiError && (e.status === 403 || e.status === 401);
    view.replaceChildren(
      h(
        "section",
        { class: "app-page" },
        h("header", { class: "app-page__head" }, h("h1", {}, "Access")),
        h("p", { class: "muted" }, denied ? "Only Seventh Axis admins can manage access." : `Couldn't load the access list: ${(e as Error).message}`),
      ),
    );
    return;
  }

  const listed = entries.filter((e) => e.products.length);
  const waiting = entries.filter((e) => !e.products.length);

  view.replaceChildren(
    h(
      "section",
      { class: "app-page" },
      h(
        "header",
        { class: "app-page__head" },
        h("h1", {}, "Access"),
        h("p", {}, "Who can sign in to Kata and Heimdall. Changes apply on their next page load."),
      ),
      addForm(),
      h("h2", { class: "access__title" }, `On the list (${listed.length})`),
      h("ul", { class: "access" }, ...listed.map((e) => row(e, me))),
      waiting.length ? h("h2", { class: "access__title" }, `Have an account, no access (${waiting.length})`) : null,
      waiting.length ? h("ul", { class: "access" }, ...waiting.map((e) => row(e, me))) : null,
    ),
  );
}

function checks(selected: string[], disabled = false): { el: HTMLElement; value: () => string[] } {
  const boxes = PRODUCTS.map((p) => {
    const input = h("input", { type: "checkbox", value: p.id, checked: selected.includes(p.id), disabled });
    return { input, label: h("label", { class: "access__check" }, input, p.name) };
  });
  return {
    el: h("span", { class: "access__checks" }, ...boxes.map((b) => b.label)),
    value: () => boxes.filter((b) => b.input.checked).map((b) => b.input.value),
  };
}

function addForm(): HTMLFormElement {
  const email = h("input", { type: "email", required: true, maxlength: 200, placeholder: "name@company.com", autocomplete: "off" });
  const note = h("input", { type: "text", maxlength: 200, placeholder: "e.g. MMEA pilot, Saanvi (design)" });
  const products = checks(["kata", "heimdall"]);
  const invite = h("input", { type: "checkbox", checked: true });
  const button = h("button", { type: "submit", class: "btn btn--small btn--signal" }, "Give access");
  return h(
    "form",
    {
      class: "inline-form access__add",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        await busy(button, "Saving…", async () => {
          const address = email.value.trim();
          const res = await api<{ invited: boolean }>("admin", { action: "save", email: address, products: products.value(), note: note.value, invite: invite.checked });
          toast(res.invited ? `${address} added and invited by email` : `${address} added`);
          await render();
        });
      },
    },
    h("h2", {}, "Give someone access"),
    field("Email", email),
    field("Note", note),
    h("div", { class: "field" }, h("span", { class: "field__label" }, "Products"), products.el),
    h("label", { class: "access__check" }, invite, "Email them a sign-in invitation"),
    button,
  );
}

function row(e: Entry, me: string): HTMLLIElement {
  const self = e.email === me;
  const products = checks(e.products, self);
  const save = h("button", { type: "button", class: "btn btn--small btn--outline" }, e.products.length ? "Save" : "Give access");
  save.addEventListener("click", () =>
    busy(save, "Saving…", async () => {
      await api("admin", { action: "save", email: e.email, products: products.value(), note: e.note ?? "" });
      toast(`${e.email} updated`);
      await render();
    }),
  );
  const remove = e.products.length && !self ? h("button", { type: "button", class: "linklike danger" }, "Remove") : null;
  remove?.addEventListener("click", async () => {
    if (!confirm(`Remove ${e.email}'s access to Kata and Heimdall?`)) return;
    await busy(remove as HTMLButtonElement, "Removing…", async () => {
      await api("admin", { action: "remove", email: e.email });
      toast(`${e.email} removed`);
      await render();
    });
  });

  const meta = [
    e.admin ? "admin" : null,
    e.note,
    e.account ? `last signed in ${ago(e.last_sign_in_at)}` : "hasn't signed in yet",
  ].filter(Boolean);
  return h(
    "li",
    {},
    h("span", { class: "access__who" }, h("strong", {}, e.email, self ? " (you)" : ""), h("small", { class: "muted" }, meta.join(" · "))),
    products.el,
    self ? h("small", { class: "muted" }, "Your own access is set in Supabase") : save,
    remove,
  );
}

void boot();
