import { busy, field, h, toast } from "../dom.ts";
import { signInError } from "../access.ts";
import { db } from "../supabase.ts";

/** Passwords: long beats clever. Supabase enforces the same minimum (Auth settings). */
export const MIN_PASSWORD = 12;

/**
 * Sign in with email and password. The first time (or after forgetting it), people
 * prove they own the email with the sign-in email we send (its link, or its code), then choose a password.
 * Only emails on the access list can get a code: Supabase refuses to create anyone else.
 */
export function signInView(root: HTMLElement, done: () => void): void {
  const email = h("input", { type: "email", required: true, autocomplete: "username", placeholder: "you@factory.com.my", maxlength: 200 });
  const panel = h("div", {});

  const passwordStep = () => {
    const password = h("input", { type: "password", required: true, autocomplete: "current-password", maxlength: 200 });
    const button = h("button", { type: "submit", class: "btn btn--primary btn--block" }, "Sign in");
    const firstTime = h("button", { type: "button", class: "linklike" }, "First time here, or forgot your password? Get a code by email");
    firstTime.addEventListener("click", () => codeStep());
    panel.replaceChildren(
      h(
        "form",
        {
          class: "auth__form",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            await busy(button, "Signing in…", async () => {
              const { error } = await db.auth.signInWithPassword({ email: email.value.trim(), password: password.value });
              if (error) {
                throw new Error(/invalid login credentials/i.test(error.message) ? "Wrong email or password. First time here? Get a code to set your password." : signInError(error.message));
              }
              done();
            });
          },
        },
        field("Work email", email),
        field("Password", password),
        button,
        firstTime,
      ),
    );
    (email.value ? password : email).focus();
  };

  const codeStep = () => {
    const button = h("button", { type: "submit", class: "btn btn--primary btn--block" }, "Email me a code");
    const back = h("button", { type: "button", class: "linklike" }, "I have a password: sign in");
    back.addEventListener("click", () => passwordStep());
    panel.replaceChildren(
      h(
        "form",
        {
          class: "auth__form",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            await busy(button, "Sending…", async () => {
              const { error } = await db.auth.signInWithOtp({ email: email.value.trim(), options: { shouldCreateUser: true, emailRedirectTo: `${location.origin}/app` } });
              if (error) throw new Error(signInError(error.message));
              verifyStep();
            });
          },
        },
        h("p", { class: "auth__sent" }, "We'll send you a sign-in email to prove the address is yours. Then you choose a password."),
        field("Work email", email),
        button,
        back,
      ),
    );
    email.focus();
  };

  const verifyStep = () => {
    const code = h("input", { type: "text", required: true, inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9]{6,10}", maxlength: 10, placeholder: "12345678" });
    const button = h("button", { type: "submit", class: "btn btn--primary btn--block" }, "Continue");
    const again = h("button", { type: "button", class: "linklike" }, "Use a different email or send a new code");
    again.addEventListener("click", () => codeStep());
    panel.replaceChildren(
      h(
        "form",
        {
          class: "auth__form",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            await busy(button, "Checking…", async () => {
              const { error } = await db.auth.verifyOtp({ email: email.value.trim(), token: code.value.trim(), type: "email" });
              if (error) throw new Error(/expired|invalid/i.test(error.message) ? "That code is wrong or has expired. Send a new one." : error.message);
              // Signed in: the app asks for a new password before anything else.
              done();
            });
          },
        },
        h("p", { class: "auth__sent" }, `We emailed ${email.value.trim()}. Click the link in it (in this browser), or type the code from it here. Both expire in an hour.`),
        field("Code", code),
        button,
        again,
      ),
    );
    code.focus();
  };

  passwordStep();
  root.replaceChildren(
    h(
      "div",
      { class: "auth-split" },
      h(
        "figure",
        { class: "auth__art" },
        h("img", { src: "/img/hero-1600.webp", srcset: "/img/hero-800.webp 800w, /img/hero-1600.webp 1600w", sizes: "50vw", alt: "" }),
        h("figcaption", {}, "Every program is planned in plain language, checked in a digital twin and signed off by a named person before it runs."),
      ),
      h(
        "section",
        { class: "auth" },
        h("p", { class: "eyebrow" }, "Welcome back"),
        h("h1", {}, "Sign in"),
        h("p", { class: "auth__lede" }, "Plan, simulate, approve and run programs for your robot cells."),
        panel,
        h("p", { class: "auth__note" }, "Kata is invite-only for now. ", h("a", { href: "https://seventh-axis.vercel.app/book" }, "Ask for access"), "."),
      ),
    ),
  );
}

/**
 * Signed in without a password of their own yet (first code sign-in, an invite link or a
 * reset): choose one before anything else. Marked in user_metadata so it's asked once.
 */
export function setPasswordView(root: HTMLElement, email: string, done: () => void): void {
  const password = h("input", { type: "password", required: true, autocomplete: "new-password", minlength: MIN_PASSWORD, maxlength: 200 });
  const again = h("input", { type: "password", required: true, autocomplete: "new-password", minlength: MIN_PASSWORD, maxlength: 200 });
  const button = h("button", { type: "submit", class: "btn btn--primary btn--block" }, "Save password");
  root.replaceChildren(
    h(
      "section",
      { class: "auth" },
      h("p", { class: "eyebrow" }, "Kata"),
      h("h1", {}, "Choose a password"),
      h("p", { class: "auth__lede" }, `For ${email}. At least ${MIN_PASSWORD} characters; a few unrelated words make a strong one. You'll use it to sign in from now on.`),
      h(
        "form",
        {
          class: "auth__form",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            await busy(button, "Saving…", async () => {
              if (password.value.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
              if (password.value !== again.value) throw new Error("The two passwords don't match.");
              const { error } = await db.auth.updateUser({ password: password.value, data: { password_set: true } });
              if (error) throw new Error(error.message);
              toast("Password saved");
              done();
            });
          },
        },
        h("input", { type: "email", autocomplete: "username", value: email, hidden: true, readonly: true }),
        field("New password", password),
        field("Type it again", again),
        button,
      ),
    ),
  );
  password.focus();
}

export function createOrgView(root: HTMLElement, done: () => void): void {
  const name = h("input", { type: "text", required: true, maxlength: 120, placeholder: "e.g. Syarikat Contoh Sdn Bhd" });
  const button = h("button", { type: "submit", class: "btn btn--primary" }, "Create workspace");
  root.replaceChildren(
    h(
      "section",
      { class: "auth" },
      h("h1", {}, "Create your workspace"),
      h("p", { class: "auth__lede" }, "A workspace holds your robots, cells, programs and team. You'll be its owner."),
      h(
        "form",
        {
          class: "auth__form",
          onsubmit: async (e: Event) => {
            e.preventDefault();
            await busy(button, "Creating…", async () => {
              const { data, error } = await db.rpc("create_org", { org_name: name.value.trim() });
              if (error) throw new Error(error.message);
              localStorage.setItem("sa_org", data as string);
              toast("Workspace created");
              done();
            });
          },
        },
        field("Company or site name", name),
        button,
      ),
      h(
        "div",
        { class: "auth__next" },
        h("h2", {}, "What happens next"),
        h(
          "ol",
          {},
          h("li", {}, "Plan on the demo cell straight away, or lay out your own cell."),
          h("li", {}, "Add your robot and pair a bridge on a PC next to it."),
          h("li", {}, "Save a program and request approval; an owner or operator signs one run."),
          h("li", {}, "Invite your team as operators or viewers."),
        ),
      ),
    ),
  );
  name.focus();
}

/** Signed in, but the email isn't on the access list. */
export function noAccessView(root: HTMLElement, email: string, signOut: () => void): void {
  root.replaceChildren(
    h(
      "section",
      { class: "auth" },
      h("p", { class: "eyebrow" }, "Kata"),
      h("h1", {}, "No access yet"),
      h("p", { class: "auth__lede" }, `${email} isn't on the Kata access list. Kata is invite-only for now; ask Seventh Axis to add you.`),
      h(
        "div",
        { class: "auth__form" },
        h("a", { class: "btn btn--primary btn--block", href: "https://seventh-axis.vercel.app/book" }, "Ask for access"),
        h("button", { type: "button", class: "btn btn--outline btn--block", onclick: signOut }, "Sign out"),
      ),
    ),
  );
}
