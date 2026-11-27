// Robots: each UR controller in the workspace, its bridge, and pairing a new bridge as
// three guided steps that end when the bridge checks in.

import { ARM_MODELS, ARMS } from "../../studio/arms.ts";
import { ago, busy, emptyState, field, h, toast, when } from "../dom.ts";
import { animate } from "../frame.ts";
import { app, isOwner, loadRobots, online, type RobotRow } from "../state.ts";
import { db } from "../supabase.ts";

interface LastRun {
  robot_id: string;
  status: string;
  approved_at: string;
}

let poll = 0;

export async function robotsView(root: HTMLElement): Promise<void> {
  animate(null);
  clearInterval(poll);
  await loadRobots();
  const { data } = await db.from("runs").select("robot_id, status, approved_at").eq("org_id", app.org!.id).order("approved_at", { ascending: false }).limit(200);
  const lastRuns = (data ?? []) as LastRun[];
  const lastRun = (id: string) => lastRuns.find((r) => r.robot_id === id);

  /** Which robot's details are open, kept across refreshes. */
  let open: string | null = null;
  const list = h("div", { class: "rows" });
  const addPanel = h("div", { class: "add-panel", hidden: true });
  const addBtn = isOwner() ? h("button", { type: "button", class: "btn btn-ink" }, "Add robot") : null;

  const render = () => {
    if (!app.robots.length) {
      list.replaceChildren(
        emptyState(
          "No robots yet",
          "Add your Universal Robots controller, then pair a bridge on a PC next to it. No robot? Start URSim with npm run ursim and add it at 127.0.0.1.",
          addBtn ? openAddButton() : null,
        ),
      );
      return;
    }
    list.replaceChildren(...app.robots.map((r) => robotRow(r)));
  };

  const openAddButton = () => {
    const b = h("button", { type: "button", class: "btn btn-ink" }, "Add robot");
    b.addEventListener("click", showAdd);
    return b;
  };
  const showAdd = () => {
    addPanel.hidden = false;
    addPanel.replaceChildren(
      addRobotForm(async () => {
        addPanel.hidden = true;
        await loadRobots();
        open = app.robots[app.robots.length - 1]?.id ?? null;
        render();
      }),
    );
    addPanel.querySelector("input")?.focus();
  };
  addBtn?.addEventListener("click", showAdd);

  function robotRow(r: RobotRow): HTMLElement {
    const on = online(r);
    const [tone, state] = !r.bridge_user ? ["status--note", "No bridge"] : on ? ["status--twin", "Online"] : ["", `Offline · seen ${ago(r.last_seen)}`];
    const last = lastRun(r.id);
    const expanded = open === r.id;
    const summary = h(
      "button",
      { type: "button", class: "row-item__summary", "aria-expanded": String(expanded) },
      h("span", { class: `status ${tone}` }, state),
      h("span", { class: "row-item__name" }, r.name),
      h("span", { class: "row-item__meta" }, `${r.model}${r.simulated ? " · URSim" : ""}`),
      h("span", { class: "row-item__meta mono" }, r.host),
      h("span", { class: "row-item__meta" }, last ? `Last run ${when(last.approved_at)}` : "No runs yet"),
      h("span", { class: "row-item__chevron", "aria-hidden": "true" }),
    );
    summary.addEventListener("click", () => {
      open = expanded ? null : r.id;
      render();
    });
    const item = h("article", { class: `row-item${expanded ? " row-item--open" : ""}` }, summary);
    if (expanded) item.append(details(r));
    return item;
  }

  function details(r: RobotRow): HTMLElement {
    const parts: Node[] = [];
    if (isOwner()) parts.push(pairing(r));
    else parts.push(h("p", { class: "muted" }, r.bridge_user ? "Paired with a bridge. Owners pair and unpair bridges." : "No bridge yet. A workspace owner pairs one."));

    if (isOwner()) {
      const host = h("input", { type: "text", value: r.host, maxlength: 100, "aria-label": `Controller address for ${r.name}` });
      const save = h("button", { type: "button", class: "btn" }, "Save address");
      save.addEventListener("click", () =>
        busy(save, "Saving…", async () => {
          const { error } = await db.from("robots").update({ host: host.value.trim() }).eq("id", r.id);
          if (error) throw new Error(error.message);
          r.host = host.value.trim();
          toast("Saved. Restart the bridge to use the new address.");
        }),
      );
      // Unpairing deletes the bridge's sign-in (migration 0013), so a copied token stops working.
      const unpair = h("button", { type: "button", class: "btn btn-quiet danger", hidden: !r.bridge_user }, "Unpair bridge");
      unpair.addEventListener("click", async () => {
        if (!confirm(`Unpair the bridge from ${r.name}? Its sign-in is revoked at once; pair again to reconnect.`)) return;
        const { error } = await db.from("robots").update({ bridge_user: null }).eq("id", r.id);
        if (error) return toast(error.message, "bad");
        toast("Bridge unpaired and its sign-in revoked.");
        await loadRobots();
        render();
      });
      const remove = h("button", { type: "button", class: "btn btn-quiet danger" }, "Remove robot");
      remove.addEventListener("click", async () => {
        if (!confirm(`Remove ${r.name}? Its bridge stops working. Past runs stay in the log.`)) return;
        const { error } = await db.from("robots").delete().eq("id", r.id);
        if (error) toast(error.message.includes("foreign key") ? "This robot has runs in the log, so it can't be removed." : error.message, "bad");
        else {
          open = null;
          await loadRobots();
          render();
        }
      });
      parts.push(
        h(
          "div",
          { class: "row-item__settings" },
          h("label", { class: "field" }, h("span", { class: "field__label" }, "Controller address"), h("span", { class: "inline" }, host, save)),
          h("div", { class: "row" }, unpair, remove),
        ),
      );
    }
    return h("div", { class: "row-item__details" }, ...parts);
  }

  /** Pairing as three steps; the last one waits for the bridge to check in. */
  function pairing(r: RobotRow): HTMLElement {
    const codeBox = h("div", { class: "pair", hidden: true });
    const waiting = h("p", { class: "status" }, r.bridge_user && online(r) ? "Connected" : "Waiting for the bridge to check in…");
    const make = h("button", { type: "button", class: "btn btn-ink" }, r.bridge_user ? "Create a new pairing code" : "Create a pairing code");
    make.addEventListener("click", () =>
      busy(make, "Creating…", async () => {
        const { data: code, error } = await db.rpc("create_pairing_code", { robot: r.id });
        if (error) throw new Error(error.message);
        const command = `npm run bridge -- pair ${code as string} ${location.origin}`;
        const copy = h("button", { type: "button", class: "btn" }, "Copy command");
        copy.addEventListener("click", () => void navigator.clipboard.writeText(command).then(() => toast("Copied")));
        codeBox.replaceChildren(
          h("div", { class: "pair__row" }, h("span", { class: "pair__code" }, code as string), h("span", { class: "muted" }, "Works once, for 15 minutes.")),
          h("code", { class: "pair__cmd" }, command),
          copy,
        );
        codeBox.hidden = false;
        // Watch for the bridge: it checks in within a few seconds of starting.
        clearInterval(poll);
        const since = Date.now();
        poll = window.setInterval(async () => {
          if (!root.isConnected || Date.now() - since > 15 * 60_000) return clearInterval(poll);
          await loadRobots();
          const now = app.robots.find((x) => x.id === r.id);
          if (now?.bridge_user && online(now)) {
            clearInterval(poll);
            waiting.textContent = "Connected";
            waiting.className = "status status--twin";
            toast(`${r.name}'s bridge is connected.`);
          }
        }, 5000);
      }),
    );
    if (r.bridge_user && online(r)) waiting.className = "status status--twin";
    return h(
      "ol",
      { class: "guide" },
      h(
        "li",
        {},
        h("strong", {}, "Put the bridge on a PC next to the robot"),
        h("p", {}, "Node.js 20 or newer, the Seventh Axis folder, and the same network as the controller. The bridge only connects outwards, so no firewall ports need opening."),
      ),
      h("li", {}, h("strong", {}, "Pair it"), h("p", {}, "Create a code and run the command on the bridge PC, in the Seventh Axis folder."), make, codeBox),
      h(
        "li",
        {},
        h("strong", {}, "Start it"),
        h("p", {}, "Run ", h("code", {}, "npm run bridge -- serve"), " and leave it running. It runs a program only when an approval for that exact program checks out."),
        waiting,
      ),
    );
  }

  root.replaceChildren(
    h(
      "section",
      { class: "app-page" },
      h(
        "header",
        { class: "app-page__head app-page__head--split" },
        h("div", {}, h("h1", {}, "Robots"), h("p", {}, "Each robot is a UR controller on your network, linked by a bridge running on a PC next to it.")),
        app.robots.length ? addBtn : null,
      ),
      addPanel,
      list,
      isOwner() ? null : h("p", { class: "muted" }, "Only workspace owners can add robots and pair bridges."),
    ),
  );
  render();
}

function addRobotForm(done: () => Promise<void>): HTMLElement {
  const name = h("input", { type: "text", required: true, maxlength: 80, placeholder: "e.g. Palletiser line 2" });
  const host = h("input", { type: "text", required: true, maxlength: 100, value: "127.0.0.1" });
  const model = h("select", {}, ...ARM_MODELS.map((m) => h("option", { value: m, selected: m === "UR10e" }, `${m} · ${ARMS[m].reach * 1000} mm reach, ${ARMS[m].ratedPayload} kg payload`)));
  const simulated = h("input", { type: "checkbox" });
  const button = h("button", { type: "submit", class: "btn btn-ink" }, "Add robot");
  return h(
    "form",
    {
      class: "inline-form",
      onsubmit: async (e: Event) => {
        e.preventDefault();
        await busy(button, "Adding…", async () => {
          const { error } = await db.from("robots").insert({ org_id: app.org!.id, name: name.value.trim(), host: host.value.trim(), model: model.value, simulated: simulated.checked });
          if (error) throw new Error(error.message);
          toast("Robot added. Now pair a bridge with it.");
          await done();
        });
      },
    },
    h("h2", {}, "Add a robot"),
    h("div", { class: "form-grid" }, field("Name", name), field("Model", model, "Programs run only on robots of the arm their cell was laid out for.")),
    field("Controller address", host, "The robot's IP on the factory network, as the bridge PC sees it. 127.0.0.1 for URSim on the same PC."),
    h("label", { class: "check" }, simulated, " This is URSim, Universal Robots' simulator. It has no force/torque sensor, so weighing and touchdown checks only log."),
    button,
  );
}
