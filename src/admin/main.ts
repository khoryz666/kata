import "../styles/base.css";
import "../styles/site.css";
import "../styles/app.css";
import { rememberNext } from "../app/access.ts";
import { ago, busy, field, h, toast } from "../app/dom.ts";
import { ApiError, api, db } from "../app/supabase.ts";
import { SAFEGUARDING, type CellDefinition, type Safeguarding } from "../studio/cell.ts";

// Access to Kata, Meridian and Loom, cell sign-offs, and Kata's API keys. Only admins (allowed_emails.admin) get
// past api/admin.ts; everyone else is sent to sign in or told they can't manage it.
// Keys are write-only here: the page shows when a key was set and its last four
// characters, never the key itself.

interface Key {
  name: string;
  product: string;
  use: string;
  checked: boolean;
  stored: { last4: string; updated_by: string; updated_at: string } | null;
}

interface Entry {
  email: string;
  products: string[];
  note: string | null;
  admin: boolean;
  added_at: string | null;
  account: boolean;
  last_sign_in_at: string | null;
}

interface Validation {
  id: string;
  safeguarding: Safeguarding;
  risk_assessment_ref: string;
  integrator: string;
  validated_on: string;
  safety_checksum: string;
  submitted_at: string;
  orgs: { name: string } | null;
  cells: { name: string; definition: CellDefinition } | null;
}

/** Seventh Axis products on the access list (migration 0017). */
const PRODUCTS = [
  { id: "kata", name: "Kata" },
  { id: "meridian", name: "Meridian" },
  { id: "loom", name: "Loom" },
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
  let keys: Key[];
  try {
    ({ me, entries } = await api<{ me: string; entries: Entry[] }>("admin", { action: "list" }));
    ({ keys } = await api<{ keys: Key[] }>("admin", { action: "keys" }));
  } catch (e) {
    // 401: the server couldn't verify the sign-in at all (often its Supabase keys); 403: not an admin.
    const unverified = e instanceof ApiError && e.status === 401;
    const denied = e instanceof ApiError && e.status === 403;
    view.replaceChildren(
      h(
        "section",
        { class: "app-page" },
        h("header", { class: "app-page__head" }, h("h1", {}, "Access")),
        h(
          "p",
          { class: "muted" },
          unverified
            ? "The server couldn't confirm your sign-in. Sign out and in again; if it keeps happening, the server's Supabase settings need checking."
            : denied
              ? "Only Seventh Axis admins can manage access."
              : `Couldn't load the access list: ${(e as Error).message}`,
        ),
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
        h("p", {}, "Who can use Kata, Meridian and Loom. Kata checks this list on every page load. Meridian and Loom don't have sign-in yet, so for them this records who should have access, and nothing is enforced until they do."),
      ),
      await validationsSection(),
      addForm(),
      h("h2", { class: "access__title" }, `On the list (${listed.length})`),
      h("ul", { class: "access" }, ...listed.map((e) => row(e, me))),
      waiting.length ? h("h2", { class: "access__title" }, `Have an account, no access (${waiting.length})`) : null,
      waiting.length ? h("ul", { class: "access" }, ...waiting.map((e) => row(e, me))) : null,
      h("h2", { class: "access__title access__title--keys" }, "API keys"),
      h(
        "p",
        { class: "muted" },
        "Keys set here are encrypted in Supabase Vault and used within five minutes, ahead of each deployment's environment variables. They can be replaced or cleared, never read back.",
      ),
      h("ul", { class: "access keys" }, ...keys.map(keyRow)),
    ),
  );
}

/** Cell validations waiting for review. Approving or rejecting needs an authenticator code. */
async function validationsSection(): Promise<HTMLElement> {
  const title = h("h2", { class: "access__title" }, "Cell validations");
  let validations: Validation[];
  try {
    ({ validations } = await api<{ validations: Validation[] }>("validations", { action: "pending" }));
  } catch (e) {
    return h("section", { class: "validations" }, title, h("p", { class: "muted" }, `Couldn't load the validations: ${(e as Error).message}`));
  }
  return h(
    "section",
    { class: "validations" },
    title,
    h("p", { class: "muted" }, "On-site safety validations submitted by workspaces. A real robot only runs a cell that has an approved one."),
    validations.length ? h("ul", { class: "access validations__list" }, ...validations.map(validationRow)) : h("p", { class: "muted" }, "Nothing waiting for review."),
  );
}

function validationRow(v: Validation): HTMLLIElement {
  const def = v.cells?.definition;
  const facts: [string, string][] = [
    ["Safeguarding", SAFEGUARDING[v.safeguarding]?.label ?? v.safeguarding],
    ["Arm", def?.arm ?? "UR10e"],
    ["Stations", String(def?.stations.length ?? 0)],
    ["Risk assessment", v.risk_assessment_ref],
    ["Validated by", v.integrator],
    ["Validated on", v.validated_on],
    ["Safety checksum", v.safety_checksum],
    ["Submitted", ago(v.submitted_at)],
  ];
  const note = h("input", { type: "text", maxlength: 500, placeholder: "Reason (required to reject)", "aria-label": "Review note" });
  const approve = h("button", { type: "button", class: "btn btn--small btn--signal" }, "Approve");
  const reject = h("button", { type: "button", class: "btn btn--small btn--outline" }, "Reject");
  const panel = h("div", { class: "mfa" });

  const decide = (button: HTMLButtonElement, decision: "approved" | "rejected") => {
    if (decision === "rejected" && note.value.trim().length < 3) {
      toast("Say why you're rejecting it.", "bad");
      return;
    }
    void busy(button, "Confirming…", async () => {
      await secondFactor(panel);
      await api("validations", { action: "review", id: v.id, decision, note: note.value });
      toast(decision === "approved" ? "Validation approved" : "Validation rejected");
      await render();
    });
  };
  approve.addEventListener("click", () => decide(approve, "approved"));
  reject.addEventListener("click", () => decide(reject, "rejected"));

  return h(
    "li",
    { class: "validation-row" },
    h(
      "span",
      { class: "access__who" },
      h("strong", {}, `${v.orgs?.name ?? "Unknown workspace"} · ${v.cells?.name ?? "Deleted cell"}`),
      h("dl", { class: "validation__facts" }, ...facts.flatMap(([k, val]) => [h("dt", {}, k), h("dd", {}, val)])),
    ),
    h("span", { class: "keys__edit" }, note, approve, reject),
    panel,
  );
}

/**
 * Makes sure the session is at aal2 before a review. Enrols an authenticator app if the admin
 * has none, otherwise asks for a code. Resolves once verified; rejects if cancelled.
 */
async function secondFactor(panel: HTMLElement): Promise<void> {
  const { data: level } = await db.auth.mfa.getAuthenticatorAssuranceLevel();
  if (level?.currentLevel === "aal2") return;
  const { data: factors, error } = await db.auth.mfa.listFactors();
  if (error) throw error;

  let factorId = factors.totp[0]?.id;
  let setup: HTMLElement | null = null;
  if (!factorId) {
    // An enrolment that was never finished would block a new one.
    for (const f of factors.all) if (f.factor_type === "totp" && f.status === "unverified") await db.auth.mfa.unenroll({ factorId: f.id });
    const { data, error: enrolError } = await db.auth.mfa.enroll({ factorType: "totp" });
    if (enrolError) throw enrolError;
    factorId = data.id;
    setup = h(
      "div",
      { class: "mfa__setup" },
      h("p", {}, "Scan this with an authenticator app, or type in the secret, then enter the 6-digit code it shows."),
      h("img", { src: data.totp.qr_code, alt: "QR code to add Seventh Axis to your authenticator app", width: 180, height: 180 }),
      h("p", {}, "Secret: ", h("code", {}, data.totp.secret)),
    );
  }
  await askCode(panel, factorId, setup);
  panel.replaceChildren();
}

function askCode(panel: HTMLElement, factorId: string, setup: HTMLElement | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const code = h("input", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6}", maxlength: 6, required: true, "aria-label": "6-digit code", placeholder: "123456" });
    const problem = h("p", { class: "issues", hidden: true });
    const verify = h("button", { type: "submit", class: "btn btn--small btn--primary" }, "Verify");
    const cancel = h("button", { type: "button", class: "linklike" }, "Cancel");
    cancel.addEventListener("click", () => {
      panel.replaceChildren();
      reject(new Error("Cancelled."));
    });
    const form = h(
      "form",
      {
        class: "mfa__form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          problem.hidden = true;
          await busy(verify, "Checking…", async () => {
            const { data: challenge, error: challengeError } = await db.auth.mfa.challenge({ factorId });
            if (challengeError) throw challengeError;
            const { error: verifyError } = await db.auth.mfa.verify({ factorId, challengeId: challenge.id, code: code.value.trim() });
            if (verifyError) {
              problem.textContent = verifyError.message;
              problem.hidden = false;
              code.select();
              return;
            }
            resolve();
          });
        },
      },
      h("p", {}, setup ? "Set up your second factor" : "Confirm with your authenticator app"),
      setup,
      field("Code", code),
      problem,
      h("div", { class: "row" }, verify, cancel),
    );
    panel.replaceChildren(form);
    code.focus();
  });
}

function keyRow(k: Key): HTMLLIElement {
  const input = h("input", { type: "password", autocomplete: "off", spellcheck: "false", maxlength: 500, placeholder: k.stored ? "Paste a new key to replace it" : "Paste the key" });
  const save = h("button", { type: "button", class: "btn btn--small btn--outline" }, k.stored ? "Replace" : "Save");
  save.addEventListener("click", () =>
    busy(save, k.checked ? "Checking…" : "Saving…", async () => {
      await api("admin", { action: "set_key", name: k.name, value: input.value });
      input.value = "";
      toast(`${k.name} saved`);
      await render();
    }),
  );
  const clear = k.stored ? h("button", { type: "button", class: "linklike danger" }, "Clear") : null;
  clear?.addEventListener("click", async () => {
    if (!confirm(`Clear ${k.name}? ${k.product} falls back to its deployment's environment variable.`)) return;
    await busy(clear as HTMLButtonElement, "Clearing…", async () => {
      await api("admin", { action: "clear_key", name: k.name });
      toast(`${k.name} cleared`);
      await render();
    });
  });
  const status = k.stored
    ? `Set here · ends ${k.stored.last4} · by ${k.stored.updated_by}, ${ago(k.stored.updated_at)}`
    : "Not set here: uses the deployment's environment variable, if any";
  return h(
    "li",
    {},
    h("span", { class: "access__who" }, h("strong", {}, k.name), h("small", { class: "muted" }, `${k.product} · ${k.use}`), h("small", { class: k.stored ? "keys__set" : "muted" }, status)),
    h("span", { class: "keys__edit" }, input, save, clear),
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
  const note = h("input", { type: "text", maxlength: 200, placeholder: "e.g. pilot customer, Saanvi (design)" });
  const products = checks(["kata"]);
  const invite = h("input", { type: "checkbox", checked: true });
  const button = h("button", { type: "submit", class: "btn btn--small btn--primary" }, "Give access");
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
    h("label", { class: "access__check" }, invite, "Email them a Kata sign-in invitation"),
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
    if (!confirm(`Remove ${e.email} from the access list (Kata, Meridian and Loom)?`)) return;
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
