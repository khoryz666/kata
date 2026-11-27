import { ARM_MODELS, ARMS } from "../../studio/arms.ts";
import { ago, busy, field, h, toast } from "../dom.ts";
import { app, isOwner, loadRobots, online, type RobotRow } from "../state.ts";
import { db } from "../supabase.ts";

export async function robotsView(root: HTMLElement): Promise<void> {
  await loadRobots();
  const list = h("div", { class: "cards" });
  const render = () => {
    list.replaceChildren(
      ...(app.robots.length ? app.robots.map((r) => robotCard(r, render)) : [h("p", { class: "empty" }, "No robots yet. Add one, then pair a bridge with it.")]),
    );
  };
  render();

  root.replaceChildren(
    h(
      "section",
      { class: "app-page" },
      h("header", { class: "app-page__head" }, h("h1", {}, "Robots"), h("p", {}, "Each robot is a UR controller on your network, linked by a bridge running on a PC next to it.")),
      list,
      isOwner() ? addRobotForm(render) : h("p", { class: "muted" }, "Only workspace owners can add robots and pair bridges."),
      bridgeHelp(),
    ),
  );
}

function robotCard(r: RobotRow, refresh: () => void): HTMLElement {
  const on = online(r);
  const status = r.bridge_user ? (on ? "Online" : `Offline · last seen ${ago(r.last_seen)}`) : "No bridge paired";
  const pairBox = h("div", { class: "pair", hidden: true });
  const actions = h("div", { class: "card__actions" });
  if (isOwner()) {
    const pair = h("button", { type: "button", class: "btn btn--small btn--light" }, r.bridge_user ? "Pair a new bridge" : "Pair a bridge");
    pair.addEventListener("click", () =>
      busy(pair, "Creating code…", async () => {
        const { data, error } = await db.rpc("create_pairing_code", { robot: r.id });
        if (error) throw new Error(error.message);
        const code = data as string;
        const command = `npm run bridge -- pair ${code} ${location.origin}`;
        const copy = h("button", { type: "button", class: "btn btn--small btn--outline" }, "Copy command");
        copy.addEventListener("click", () => void navigator.clipboard.writeText(command).then(() => toast("Copied")));
        pairBox.replaceChildren(
          h("p", {}, "On the bridge PC, in the Seventh Axis folder, run:"),
          h("code", { class: "pair__cmd" }, command),
          h("div", { class: "pair__row" }, h("span", { class: "pair__code" }, code), copy),
          h("p", { class: "muted" }, "Then start it with ", h("code", {}, "npm run bridge -- serve"), ". The code works once and expires in 15 minutes."),
        );
        pairBox.hidden = false;
      }),
    );
    const host = h("input", { type: "text", value: r.host, maxlength: 100, "aria-label": `Controller address for ${r.name}` });
    const save = h("button", { type: "button", class: "btn btn--small btn--outline" }, "Save address");
    save.addEventListener("click", () =>
      busy(save, "Saving…", async () => {
        const { error } = await db.from("robots").update({ host: host.value.trim() }).eq("id", r.id);
        if (error) throw new Error(error.message);
        r.host = host.value.trim();
        toast("Saved. Restart the bridge to use the new address.");
      }),
    );
    const remove = h("button", { type: "button", class: "linklike danger" }, "Remove");
    remove.addEventListener("click", async () => {
      if (!confirm(`Remove ${r.name}? Its bridge stops working. Past runs stay in the log.`)) return;
      const { error } = await db.from("robots").delete().eq("id", r.id);
      if (error) toast(error.message.includes("foreign key") ? "This robot has runs in the log, so it can't be removed." : error.message, "bad");
      else {
        await loadRobots();
        refresh();
      }
    });
    // Unpairing deletes the bridge's sign-in (migration 0013), so a copied token stops working.
    const unpair = h("button", { type: "button", class: "linklike danger", hidden: !r.bridge_user }, "Unpair bridge");
    unpair.addEventListener("click", async () => {
      if (!confirm(`Unpair the bridge from ${r.name}? Its sign-in is revoked at once; pair again to reconnect.`)) return;
      const { error } = await db.from("robots").update({ bridge_user: null }).eq("id", r.id);
      if (error) return toast(error.message, "bad");
      toast("Bridge unpaired and its sign-in revoked.");
      await loadRobots();
      refresh();
    });
    actions.append(pair, h("span", { class: "card__inline" }, host, save), unpair, remove);
  }
  return h(
    "article",
    { class: "card" },
    h(
      "div",
      { class: "card__head" },
      h("span", { class: `dot ${on ? "dot--on" : ""}`, "aria-hidden": "true" }),
      h("h2", {}, r.name),
      h("span", { class: "card__meta" }, `${r.model}${r.simulated ? " · URSim" : ""} · ${r.host}`),
    ),
    h("p", { class: "card__status" }, status),
    actions,
    pairBox,
  );
}

function addRobotForm(refresh: () => void): HTMLElement {
  const name = h("input", { type: "text", required: true, maxlength: 80, placeholder: "e.g. Palletiser line 2" });
  const host = h("input", { type: "text", required: true, maxlength: 100, value: "127.0.0.1" });
  const model = h("select", {}, ...ARM_MODELS.map((m) => h("option", { value: m, selected: m === "UR10e" }, `${m} · ${ARMS[m].reach * 1000} mm reach, ${ARMS[m].ratedPayload} kg payload`)));
  const simulated = h("input", { type: "checkbox" });
  const button = h("button", { type: "submit", class: "btn btn--small btn--primary" }, "Add robot");
  return h(
    "form",
    {
      class: "inline-form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        await busy(button, "Adding…", async () => {
          const { error } = await db.from("robots").insert({ org_id: app.org!.id, name: name.value.trim(), host: host.value.trim(), model: model.value, simulated: simulated.checked });
          if (error) throw new Error(error.message);
          name.value = "";
          await loadRobots();
          refresh();
          toast("Robot added. Now pair a bridge with it.");
        });
      },
    },
    h("h2", {}, "Add a robot"),
    field("Name", name),
    field("Model", model, "Programs run only on robots of the arm their cell was laid out for."),
    h("label", { class: "check" }, simulated, " This is URSim, Universal Robots' simulator. It has no force/torque sensor, so weighing and touchdown checks only log."),
    field("Controller address", host, "The robot's IP on the factory network, as the bridge PC sees it. 127.0.0.1 for URSim on the same PC."),
    button,
  );
}

function bridgeHelp(): HTMLElement {
  return h(
    "details",
    { class: "help" },
    h("summary", {}, "How the bridge works"),
    h(
      "ol",
      {},
      h("li", {}, "Install Node.js 20+ on a PC on the same network as the robot, and copy the Seventh Axis folder to it."),
      h("li", {}, "Pair it once with the code from this page, then leave ", h("code", {}, "npm run bridge -- serve"), " running."),
      h("li", {}, "The bridge only connects outwards, so no firewall ports need opening. It runs a program only when an operator's approval for that exact program checks out."),
      h("li", {}, "No robot yet? Run ", h("code", {}, "npm run ursim"), " to start Universal Robots' official simulator in Docker and use 127.0.0.1."),
    ),
  );
}
