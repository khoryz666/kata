import { h, when } from "../dom.ts";
import { animate } from "../stage.ts";
import { app, emailOf, loadMembers, loadRobots } from "../state.ts";
import { db } from "../supabase.ts";

interface RunRow {
  id: string;
  status: string;
  approved_by: string;
  approved_at: string;
  started_at: string | null;
  seconds: number | null;
  detail: string | null;
  robot_id: string;
  programs: { instruction: string; cycle_seconds: number } | null;
}

const STATUS: Record<string, string> = {
  approved: "Approved, waiting",
  running: "Running",
  finished: "Finished",
  stopped: "Stopped",
  faulted: "Faulted",
  refused: "Refused by bridge",
  expired: "Approval expired",
};

let poll = 0;

export async function runsView(root: HTMLElement): Promise<void> {
  animate(null);
  clearInterval(poll);
  await Promise.all([loadMembers(), loadRobots()]);
  const body = h("tbody");
  const table = h(
    "table",
    { class: "table" },
    h("thead", {}, h("tr", {}, ...["When", "Program", "Robot", "Approved by", "Status", "Time"].map((t) => h("th", { scope: "col" }, t)))),
    body,
  );
  root.replaceChildren(
    h(
      "section",
      { class: "app-page app-page--wide" },
      h("header", { class: "app-page__head" }, h("h1", {}, "Runs"), h("p", {}, "Every approval and what the robot did with it. This log can't be edited.")),
      h("div", { class: "table-wrap" }, table),
    ),
  );

  const load = async () => {
    if (!root.isConnected) return clearInterval(poll);
    const { data } = await db
      .from("runs")
      .select("id, status, approved_by, approved_at, started_at, seconds, detail, robot_id, programs(instruction, cycle_seconds)")
      .eq("org_id", app.org!.id)
      .order("approved_at", { ascending: false })
      .limit(100);
    const rows = (data ?? []) as unknown as RunRow[];
    body.replaceChildren(
      ...(rows.length
        ? rows.map((r) => {
            const robot = app.robots.find((x) => x.id === r.robot_id)?.name ?? "Removed robot";
            // A run still "approved" after its window has passed never started.
            const status = r.status === "approved" && Date.now() - new Date(r.approved_at).getTime() > 5 * 60_000 ? "expired" : r.status;
            return h(
              "tr",
              {},
              h("td", {}, when(r.approved_at)),
              h("td", {}, r.programs?.instruction ?? "—"),
              h("td", {}, robot),
              h("td", {}, emailOf(r.approved_by)),
              h("td", {}, h("span", { class: `status status--${status}` }, STATUS[status] ?? status), r.detail ? h("span", { class: "muted status__detail" }, r.detail) : null),
              h("td", {}, r.seconds !== null ? `${Number(r.seconds).toFixed(1)} s` : "—"),
            );
          })
        : [h("tr", {}, h("td", { colspan: 6, class: "empty" }, "No runs yet. Approve a program on the Program tab."))]),
    );
  };
  await load();
  poll = window.setInterval(load, 8000);
}
