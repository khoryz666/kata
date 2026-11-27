// Team: who is in the workspace and what each role can do, with inviting for owners.

import { busy, field, h, initials, toast } from "../dom.ts";
import { animate } from "../frame.ts";
import { app, isOwner, loadMembers, type Role } from "../state.ts";
import { api, db } from "../supabase.ts";

/** What each role can and can't do, as the API and row-level security enforce it. */
const ROLES: { role: Role; title: string; can: string[]; cant?: string }[] = [
  { role: "owner", title: "Owner", can: ["Everything operators can do", "Add robots and pair or unpair bridges", "Add people and change roles"] },
  { role: "operator", title: "Operator", can: ["Plan, save and request approval", "Approve and run programs", "Lay out and edit cells"] },
  { role: "viewer", title: "Viewer", can: ["Watch robots and simulations", "Read the run log"], cant: "Can't save, approve or edit" },
];

export async function teamView(root: HTMLElement): Promise<void> {
  animate(null);
  await loadMembers();
  const people = app.members.filter((m) => m.role !== "bridge");

  const body = h(
    "tbody",
    {},
    ...people.map((m) => {
      const me = m.user_id === app.user!.id;
      const roleCell = isOwner() && !me
        ? (() => {
            const select = h("select", { "aria-label": `Role for ${m.email ?? "member"}` }, ...(["owner", "operator", "viewer"] as Role[]).map((r) => h("option", { value: r, selected: r === m.role }, ROLES.find((x) => x.role === r)!.title)));
            select.addEventListener("change", async () => {
              const { error } = await db.from("members").update({ role: select.value }).eq("org_id", app.org!.id).eq("user_id", m.user_id);
              if (error) toast(error.message, "bad");
              else toast(`${m.email ?? "Their"} role is now ${select.value}.`);
            });
            return select;
          })()
        : h("span", {}, ROLES.find((x) => x.role === m.role)?.title ?? m.role);
      const remove = isOwner() && !me ? h("button", { type: "button", class: "btn btn-quiet danger" }, "Remove") : null;
      remove?.addEventListener("click", async () => {
        if (!confirm(`Remove ${m.email} from ${app.org!.name}?`)) return;
        const { error } = await db.from("members").delete().eq("org_id", app.org!.id).eq("user_id", m.user_id);
        if (error) toast(error.message, "bad");
        else void teamView(root);
      });
      return h(
        "tr",
        {},
        h("td", {}, h("span", { class: "person" }, h("span", { class: "user-menu__mark", "aria-hidden": "true" }, initials(m.email)), h("span", {}, m.email ?? "Unknown", me ? h("span", { class: "muted" }, " (you)") : null))),
        h("td", {}, roleCell),
        h("td", { class: "table__actions" }, remove),
      );
    }),
  );
  const table = h(
    "table",
    { class: "table" },
    h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Person"), h("th", { scope: "col" }, "Role"), h("th", { scope: "col" }, h("span", { class: "visually-hidden" }, "Actions")))),
    body,
  );

  const roles = h(
    "section",
    { class: "role-cards", "aria-label": "Roles" },
    ...ROLES.map((r) =>
      h(
        "div",
        { class: "role-card" },
        h("h2", {}, r.title),
        h("ul", {}, ...r.can.map((t) => h("li", {}, t)), r.cant ? h("li", { class: "role-card__cant" }, r.cant) : null),
      ),
    ),
  );

  const email = h("input", { type: "email", required: true, maxlength: 200, placeholder: "name@company.com" });
  const role = h("select", {}, ...(["operator", "viewer", "owner"] as Role[]).map((r) => h("option", { value: r }, ROLES.find((x) => x.role === r)!.title)));
  const invite = h("button", { type: "submit", class: "btn btn-ink" }, "Add to workspace");
  const form = h(
    "form",
    {
      class: "inline-form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        await busy(invite, "Adding…", async () => {
          const res = await api<{ invited: boolean }>("invite", { orgId: app.org!.id, email: email.value.trim(), role: role.value });
          toast(res.invited ? `Invitation emailed to ${email.value.trim()}` : `${email.value.trim()} added`);
          void teamView(root);
        });
      },
    },
    h("h2", {}, "Add a teammate"),
    h("p", { class: "muted" }, "New people get an email to choose a password. People with an account join straight away."),
    h("div", { class: "form-grid" }, field("Email", email), field("Role", role)),
    invite,
  );

  root.replaceChildren(
    h(
      "section",
      { class: "app-page app-page--wide" },
      h("header", { class: "app-page__head" }, h("h1", {}, "Team"), h("p", {}, `${app.org!.name} · ${people.length} ${people.length === 1 ? "person" : "people"}`)),
      h(
        "div",
        { class: "team" },
        h("div", { class: "table-wrap" }, table),
        h("div", { class: "team__side" }, roles, isOwner() ? form : h("p", { class: "muted" }, "Only owners can add people and change roles.")),
      ),
    ),
  );
}
