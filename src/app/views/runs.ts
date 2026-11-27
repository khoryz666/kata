// Runs: every approval and what the robot did with it, as a log that can't be edited.
// Filter by robot, status and who approved; pick a run to see its timeline and the
// program it ran.

import { emptyState, h, when } from "../dom.ts";
import { animate } from "../frame.ts";
import { app, emailOf, loadMembers, loadRobots } from "../state.ts";
import { db } from "../supabase.ts";

interface RunRow {
  id: string;
  status: string;
  approved_by: string;
  approved_at: string;
  expires_at: string;
  started_at: string | null;
  ended_at: string | null;
  seconds: number | null;
  detail: string | null;
  robot_id: string;
  program_id: string;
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

/** A run still "approved" after its window has passed never started. */
const statusOf = (r: RunRow) => (r.status === "approved" && Date.now() > new Date(r.expires_at).getTime() ? "expired" : r.status);

export async function runsView(root: HTMLElement): Promise<void> {
  animate(null);
  clearInterval(poll);
  await Promise.all([loadMembers(), loadRobots()]);

  let rows: RunRow[] = [];
  let selected: string | null = null;
  const robotName = (id: string) => app.robots.find((x) => x.id === id)?.name ?? "Removed robot";

  // ---- Filters ---------------------------------------------------------------------------
  const robotFilter = h("select", { "aria-label": "Robot" }, h("option", { value: "" }, "All robots"), ...app.robots.map((r) => h("option", { value: r.id }, r.name)));
  const statusFilter = h("select", { "aria-label": "Status" }, h("option", { value: "" }, "Any status"), ...Object.entries(STATUS).map(([k, v]) => h("option", { value: k }, v)));
  const personFilter = h("select", { "aria-label": "Approved by" }, h("option", { value: "" }, "Anyone"));
  const search = h("input", { type: "search", placeholder: "Search programs", "aria-label": "Search programs" });
  for (const el of [robotFilter, statusFilter, personFilter]) el.addEventListener("change", () => render());
  search.addEventListener("input", () => render());
  const count = h("span", { class: "muted" });
  const filters = h("div", { class: "filters" }, search, robotFilter, statusFilter, personFilter, count);

  const body = h("tbody");
  const table = h(
    "table",
    { class: "table table--select" },
    h("thead", {}, h("tr", {}, ...["When", "Program", "Robot", "Approved by", "Status", "Time"].map((t) => h("th", { scope: "col" }, t)))),
    body,
  );
  const listBox = h("div", { class: "table-wrap" }, table);
  const detail = h("aside", { class: "run-detail", "aria-label": "Run", hidden: true });

  function render() {
    const people = [...new Set(rows.map((r) => r.approved_by))];
    if (personFilter.options.length - 1 !== people.length) {
      const keep = personFilter.value;
      personFilter.replaceChildren(h("option", { value: "" }, "Anyone"), ...people.map((p) => h("option", { value: p }, emailOf(p))));
      personFilter.value = keep;
    }
    const q = search.value.trim().toLowerCase();
    const shown = rows.filter(
      (r) =>
        (!robotFilter.value || r.robot_id === robotFilter.value) &&
        (!statusFilter.value || statusOf(r) === statusFilter.value) &&
        (!personFilter.value || r.approved_by === personFilter.value) &&
        (!q || (r.programs?.instruction ?? "").toLowerCase().includes(q)),
    );
    count.textContent = rows.length ? `${shown.length} of ${rows.length} runs` : "";
    if (!rows.length) {
      listBox.replaceChildren(emptyState("No runs yet", "Runs appear here when someone approves a program and the bridge starts it.", h("a", { class: "btn", href: "#/approvals" }, "Open Approvals")));
      filters.hidden = true;
      return;
    }
    filters.hidden = false;
    if (!listBox.contains(table)) listBox.replaceChildren(table);
    body.replaceChildren(
      ...(shown.length
        ? shown.map((r) => {
            const s = statusOf(r);
            const tr = h(
              "tr",
              { tabindex: 0, "aria-selected": String(r.id === selected) },
              h("td", { class: "mono" }, when(r.approved_at)),
              h("td", {}, r.programs?.instruction ?? "—"),
              h("td", {}, robotName(r.robot_id)),
              h("td", {}, emailOf(r.approved_by)),
              h("td", {}, h("span", { class: `status status--${s}` }, STATUS[s] ?? s)),
              h("td", { class: "mono" }, r.seconds !== null ? `${Number(r.seconds).toFixed(1)} s` : "—"),
            );
            const pick = () => {
              selected = r.id;
              render();
            };
            tr.addEventListener("click", pick);
            tr.addEventListener("keydown", (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                pick();
              }
            });
            return tr;
          })
        : [h("tr", {}, h("td", { colspan: 6, class: "empty" }, "No runs match these filters."))]),
    );
    renderDetail();
  }

  function renderDetail() {
    const r = rows.find((x) => x.id === selected);
    detail.hidden = !r;
    if (!r) return;
    const s = statusOf(r);
    const ended = r.ended_at ?? (r.started_at && r.seconds !== null ? new Date(new Date(r.started_at).getTime() + Number(r.seconds) * 1000).toISOString() : null);
    const step = (label: string, at: string | null, done: boolean) =>
      h("li", { class: done ? "done" : "" }, h("span", { class: "run-timeline__label" }, label), h("span", { class: "mono muted" }, at ? when(at) : "—"));
    const close = h("button", { type: "button", class: "btn btn-quiet", "aria-label": "Close" }, "Close");
    close.addEventListener("click", () => {
      selected = null;
      render();
    });
    detail.replaceChildren(
      h("div", { class: "run-detail__head" }, h("span", { class: `status status--${s}` }, STATUS[s] ?? s), close),
      h("h2", {}, r.programs?.instruction ?? "Program"),
      h(
        "ol",
        { class: "run-timeline" },
        step("Approved", r.approved_at, true),
        step("Started at the cell", r.started_at, Boolean(r.started_at)),
        step(s === "finished" ? "Finished" : s === "stopped" ? "Stopped" : s === "faulted" ? "Faulted" : s === "expired" ? "Approval expired" : "Ended", s === "expired" ? r.expires_at : ended, Boolean(ended) || s === "expired"),
      ),
      ...(r.detail ? [h("p", { class: s === "faulted" || s === "refused" ? "issues" : "result__note" }, r.detail)] : []),
      h(
        "dl",
        { class: "facts" },
        h("dt", {}, "Robot"),
        h("dd", {}, robotName(r.robot_id)),
        h("dt", {}, "Approved by"),
        h("dd", {}, emailOf(r.approved_by)),
        h("dt", {}, "Took"),
        h("dd", { class: "mono" }, r.seconds !== null ? `${Number(r.seconds).toFixed(1)} s` : "—"),
        h("dt", {}, "Simulated cycle"),
        h("dd", { class: "mono" }, r.programs ? `${Number(r.programs.cycle_seconds).toFixed(1)} s` : "—"),
        h("dt", {}, "Approval valid until"),
        h("dd", { class: "mono" }, when(r.expires_at)),
        h("dt", {}, "Run"),
        h("dd", { class: "mono" }, r.id.slice(0, 8)),
      ),
      h("a", { class: "btn", href: `#/approvals/${r.program_id}` }, "See the program's simulation"),
    );
  }

  root.replaceChildren(
    h(
      "section",
      { class: "app-page app-page--wide" },
      h("header", { class: "app-page__head" }, h("h1", {}, "Runs"), h("p", {}, "Every approval and what the robot did with it. This log can't be edited.")),
      filters,
      h("div", { class: "split" }, listBox, detail),
    ),
  );

  const load = async () => {
    if (!root.isConnected) return clearInterval(poll);
    const { data } = await db
      .from("runs")
      .select("id, status, approved_by, approved_at, expires_at, started_at, ended_at, seconds, detail, robot_id, program_id, programs(instruction, cycle_seconds)")
      .eq("org_id", app.org!.id)
      .order("approved_at", { ascending: false })
      .limit(200);
    rows = (data ?? []) as unknown as RunRow[];
    render();
  };
  await load();
  poll = window.setInterval(load, 8000);
}
