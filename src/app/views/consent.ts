import { busy, h, toast } from "../dom.ts";
import { db } from "../supabase.ts";

/**
 * Connecting Claude (or another MCP client) to Kata: Supabase's OAuth server sends the signed-in
 * user here with ?authorization_id=…, and they approve or deny it. Approving lets the client plan,
 * simulate and save programs in their workspaces; it can never approve or run one.
 */
export async function consentView(root: HTMLElement, authorizationId: string): Promise<void> {
  const { data, error } = await db.auth.oauth.getAuthorizationDetails(authorizationId);
  if (error || !data) {
    root.replaceChildren(
      h("section", { class: "auth" }, h("p", { class: "eyebrow" }, "Kata"), h("h1", {}, "This link has expired"), h("p", { class: "auth__lede" }, "Start connecting again from Claude: sign-in links work once and only for a few minutes.")),
    );
    return;
  }
  // Approved before: straight back to the client.
  if (!("authorization_id" in data)) return location.replace(data.redirect_url);

  const decide = (approve: boolean) => async () => {
    const result = approve
      ? await db.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true })
      : await db.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
    if (result.error || !result.data) throw new Error(result.error?.message ?? "Couldn't record that. Try connecting again.");
    location.replace(result.data.redirect_url);
  };
  const allow = h("button", { type: "button", class: "btn btn--primary btn--block" }, `Allow ${data.client.name}`);
  const deny = h("button", { type: "button", class: "btn btn--outline btn--block" }, "Deny");
  allow.addEventListener("click", () => void busy(allow, "Connecting…", decide(true)).catch((e: Error) => toast(e.message, "bad")));
  deny.addEventListener("click", () => void busy(deny, "Cancelling…", decide(false)).catch((e: Error) => toast(e.message, "bad")));

  let host = data.redirect_uri;
  try {
    host = new URL(data.redirect_uri).host;
  } catch {
    // Shown as given.
  }
  root.replaceChildren(
    h(
      "section",
      { class: "auth" },
      h("p", { class: "eyebrow" }, "Kata"),
      h("h1", {}, `Connect ${data.client.name} to Kata?`),
      h("p", { class: "auth__lede" }, `${data.client.name} will act as ${data.user.email} in your Kata workspaces. It can:`),
      h(
        "ul",
        { class: "auth__note" },
        h("li", {}, "see your cells and saved programs;"),
        h("li", {}, "plan programs and check them in Kata's simulator;"),
        h("li", {}, "save programs for an operator to review."),
      ),
      h("p", { class: "auth__lede" }, "It can't approve a program or move a robot: that always takes an operator in Kata."),
      h("div", { class: "auth__form" }, allow, deny),
      h("p", { class: "auth__note" }, `After you choose, you go back to ${host}. You can disconnect it later from Claude's settings.`),
    ),
  );
}
