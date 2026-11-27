import { busy, field, h, toast } from "../dom.ts";
import { animate } from "../stage.ts";
import { app, isOwner, loadMembers, type Role } from "../state.ts";
import { api, db } from "../supabase.ts";

const ROLE_TEXT: Record<Role, string> = {
  owner: "Owner: everything, including robots, pairing and the team",
  operator: "Operator: plan, save, approve and run programs; edit cells",
  viewer: "Viewer: watch robots and read the log",
};

export async function teamView(root: HTMLElement): Promise<void> {
  animate(null);
  await loadMembers();
  const people = app.members.filter((m) => m.role !== "bridge");
  const list = h(
    "ul",
    { class: "members" },
    ...people.map((m) => {
      const me = m.user_id === app.user!.id;
      const role = h("select", { disabled: !isOwner() || me, "aria-label": `Role for ${m.email ?? "member"}` }, ...(["owner", "operator", "viewer"] as Role[]).map((r) => h("option", { value: r, selected: r === m.role }, r)));
      role.addEventListener("change", async () => {
        const { error } = await db.from("members").update({ role: role.value }).eq("org_id", app.org!.id).eq("user_id", m.user_id);
        if (error) toast(error.message, "bad");
        else toast("Role changed");
      });
      const remove = isOwner() && !me ? h("button", { type: "button", class: "linklike danger" }, "Remove") : null;
      remove?.addEventListener("click", async () => {
        if (!confirm(`Remove ${m.email} from ${app.org!.name}?`)) return;
        const { error } = await db.from("members").delete().eq("org_id", app.org!.id).eq("user_id", m.user_id);
        if (error) toast(error.message, "bad");
        else void teamView(root);
      });
      return h("li", {}, h("span", { class: "members__email" }, m.email ?? "Unknown", me ? " (you)" : ""), role, remove);
    }),
  );

  const email = h("input", { type: "email", required: true, maxlength: 200, placeholder: "name@company.com" });
  const role = h("select", {}, h("option", { value: "operator" }, "operator"), h("option", { value: "viewer" }, "viewer"), h("option", { value: "owner" }, "owner"));
  const invite = h("button", { type: "submit", class: "btn btn--small btn--primary" }, "Add to workspace");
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
    field("Email", email),
    field("Role", role),
    invite,
  );

  root.replaceChildren(
    h(
      "section",
      { class: "app-page" },
      h("header", { class: "app-page__head" }, h("h1", {}, "Team"), h("p", {}, app.org!.name)),
      list,
      h("ul", { class: "roles muted" }, ...Object.values(ROLE_TEXT).map((t) => h("li", {}, t))),
      isOwner() ? form : h("p", { class: "muted" }, "Only owners can add people."),
    ),
  );
}
