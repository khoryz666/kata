import { busy, field, h, toast } from "../dom.ts";
import { db } from "../supabase.ts";
import { initReeded } from "../../site/reeded.ts";

export function signInView(root: HTMLElement): void {
  const email = h("input", { type: "email", required: true, autocomplete: "email", placeholder: "you@factory.com.my", maxlength: 200 });
  const button = h("button", { type: "submit", class: "btn btn--signal btn--block" }, "Email me a sign-in link");
  const sent = h("p", { class: "auth__sent", hidden: true });
  const form = h(
    "form",
    {
      class: "auth__form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        await busy(button, "Sending…", async () => {
          const { error } = await db.auth.signInWithOtp({
            email: email.value.trim(),
            options: { emailRedirectTo: `${location.origin}/app` },
          });
          if (error) throw new Error(error.message);
          sent.textContent = `Check ${email.value.trim()} for the link. Open it in this browser.`;
          sent.hidden = false;
        });
      },
    },
    field("Work email", email),
    button,
    sent,
  );
  root.replaceChildren(
    h(
      "div",
      { class: "auth-split" },
      h(
        "figure",
        { class: "auth__art", "data-reeded": "left", style: "--reed-w: 58%" },
        h("img", { src: "/img/hero-arm-1920.webp", srcset: "/img/hero-arm-960.webp 960w, /img/hero-arm-1920.webp 1920w", sizes: "50vw", alt: "" }),
        h("figcaption", {}, h("span", { class: "eyebrow" }, "Kata"), h("strong", {}, "Say the word. Watch it move.")),
      ),
      h(
        "section",
        { class: "auth" },
        h("p", { class: "eyebrow" }, "Welcome back"),
        h("h1", {}, "Sign in"),
        h("p", { class: "auth__lede" }, "Plan, simulate, approve and run programs for your robot cells. No password: we email you a link."),
        form,
        h("p", { class: "auth__note" }, "Want to look around first? ", h("a", { href: "/studio" }, "Try the Studio demo"), " without an account."),
      ),
    ),
  );
  initReeded();
  email.focus();
}

export function createOrgView(root: HTMLElement, done: () => void): void {
  const name = h("input", { type: "text", required: true, maxlength: 120, placeholder: "e.g. Syarikat Contoh Sdn Bhd" });
  const button = h("button", { type: "submit", class: "btn btn--signal" }, "Create workspace");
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
    ),
  );
  name.focus();
}
