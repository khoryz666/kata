// Approvals: where a named person reviews a saved program and approves one run of it on
// one robot. The queue on the left; the simulation in the middle, which has to be watched
// to the end; on the right what the program does, what changed since the version that last
// ran, and the approval itself. The server signs the approval (api/approve.ts) and the
// bridge refuses it if the program changed, if it was used before, or after five minutes.

import type { Plan } from "../../shared/plan.ts";
import { APPROVAL_TTL_MS } from "../../shared/approval-window.ts";
import { CellState, DEFAULT_CELL, type CellDefinition, type ObjectState } from "../../studio/cell.ts";
import { buildProgram, describeIssue, stepEnd, type Program } from "../../studio/motion.ts";
import { planRows, programNotes } from "../../studio/plantext.ts";
import { Player } from "../../studio/player.ts";
import { busy, errorText, h, toast, when } from "../dom.ts";
import { listen, sendRun, watch, type RunEvent } from "../live.ts";
import { app, canOperate, emailOf, loadCells, loadMembers, loadRobots, online } from "../state.ts";
import { api, db } from "../supabase.ts";
import { refreshApprovalCount, returnProgram, reviewsAvailable, withReview, type Review } from "../reviews.ts";
import { animate, showCell, stage, viewBar } from "../stage.ts";

interface ProgramRow extends Review {
  id: string;
  instruction: string;
  plan: Plan;
  issues: { step: number; kind: string; detail: string }[];
  cycle_seconds: number;
  created_at: string;
  created_by: string | null;
  cell_id: string | null;
  /** What was in the cell when the program was saved (null for older programs). */
  start_objects: ObjectState[] | null;
}

interface RunRow {
  program_id: string;
  status: string;
  approved_at: string;
  approved_by: string;
}

const PLAY_ICON = '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2 L12 7 L3 12 Z" fill="currentColor"/></svg>';
const PAUSE_ICON = '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2 H6 V12 H3 Z M8 2 H11 V12 H8 Z" fill="currentColor"/></svg>';
const RATES = [1.5, 3, 0.5, 1];

let teardown: (() => void) | null = null;

/** Called when leaving the Approvals screen. */
export function leaveApprovals(): void {
  teardown?.();
  teardown = null;
}

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

/** The plan as lines a person reads, for comparing two versions. */
function rowsOf(plan: Plan, program: Program, start: CellState): string[] {
  return planRows(plan, program, start).map((r) => `${r.op} ${r.detail}`.trim());
}

/** Lines removed from `a` and added in `b`, in order (longest common subsequence). */
function diff(a: string[], b: string[]): { kind: "add" | "del"; text: string }[] {
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: { kind: "add" | "del"; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: "del", text: a[i++] });
    else out.push({ kind: "add", text: b[j++] });
  }
  while (i < n) out.push({ kind: "del", text: a[i++] });
  while (j < m) out.push({ kind: "add", text: b[j++] });
  return out;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export async function approvalsView(root: HTMLElement, selectedId?: string): Promise<void> {
  leaveApprovals();
  await Promise.all([loadCells(), loadRobots(), loadMembers()]);

  const [programs, { data: runRows }] = await Promise.all([
    withReview<ProgramRow>("id, instruction, plan, issues, cycle_seconds, created_at, created_by, cell_id, start_objects", (columns) =>
      db.from("programs").select(columns).eq("org_id", app.org!.id).order("created_at", { ascending: false }).limit(60),
    ),
    db.from("runs").select("program_id, status, approved_at, approved_by").eq("org_id", app.org!.id).order("approved_at", { ascending: false }).limit(300),
  ]);
  const runs = (runRows ?? []) as RunRow[];
  const runsOf = (id: string) => runs.filter((r) => r.program_id === id);
  const clean = (p: ProgramRow) => !p.issues.length;
  // Before migration 0018 nothing is requested: every clean program that never ran waits.
  const waiting = programs.filter((p) => clean(p) && (reviewsAvailable ? p.review_status === "requested" : !runsOf(p.id).length));
  const returned = programs.filter((p) => p.review_status === "returned");
  const unrequested = reviewsAvailable ? programs.filter((p) => clean(p) && !p.review_status && !runsOf(p.id).length) : [];
  const ranBefore = programs.filter((p) => runsOf(p.id).length && !waiting.includes(p) && !returned.includes(p));
  const cellOf = (p: ProgramRow): CellDefinition => app.cells.find((c) => c.id === p.cell_id)?.definition ?? DEFAULT_CELL;
  const cellName = (p: ProgramRow) => app.cells.find((c) => c.id === p.cell_id)?.name ?? "Demo cell";

  // ---- Queue ------------------------------------------------------------------------
  const item = (p: ProgramRow) => {
    const last = runsOf(p.id)[0];
    const [tone, state] = p.issues.length
      ? ["status--faulted", "Has problems"]
      : p.review_status === "returned"
        ? ["status--note", `Sent back by ${emailOf(p.reviewed_by ?? null)}`]
        : p.review_status === "requested"
          ? ["status--finished", `Requested by ${emailOf(p.requested_by ?? null)}${p.requested_at ? ` · ${when(p.requested_at)}` : ""}`]
          : last
            ? ["", `Last run ${when(last.approved_at)}`]
            : reviewsAvailable
              ? ["", "Saved, not requested"]
              : ["status--finished", "All clear"];
    const a = h(
      "a",
      { class: "queue__item", href: `#/approvals/${p.id}` },
      h("span", { class: "queue__title" }, p.instruction),
      h("span", { class: "muted" }, `${cellName(p)} · ${emailOf(p.created_by)} · ${when(p.created_at)}`),
      h("span", { class: `status ${tone}` }, state),
    );
    if (p.id === selectedId) a.setAttribute("aria-current", "true");
    return a;
  };
  const queue = h(
    "aside",
    { class: "queue", "aria-label": "Programs to approve" },
    h("h2", {}, "Waiting for approval", h("span", { class: "queue__count" }, String(waiting.length))),
    ...(waiting.length
      ? waiting.map(item)
      : [h("p", { class: "muted queue__empty" }, reviewsAvailable ? "Nothing waiting. Programs appear here when someone requests approval from the Program screen." : "Nothing waiting. Saved programs with a clean simulation appear here.")]),
    returned.length ? h("h2", {}, "Sent back") : null,
    ...returned.slice(0, 20).map(item),
    unrequested.length ? h("h2", {}, "Saved, not requested") : null,
    ...unrequested.slice(0, 20).map(item),
    ranBefore.length ? h("h2", {}, "Run before") : null,
    ...ranBefore.slice(0, 20).map(item),
  );

  const chosen = programs.find((p) => p.id === selectedId) ?? waiting[0] ?? null;
  if (!chosen) {
    root.replaceChildren(
      h(
        "section",
        { class: "approvals" },
        queue,
        h("div", { class: "approvals__empty" }, h("h1", {}, "Approvals"), h("p", {}, "When someone saves a program from the Program screen, it waits here until a named owner or operator reviews the simulation and approves one run on one robot.")),
      ),
    );
    return;
  }
  if (!selectedId) queue.querySelector(`a[href="#/approvals/${chosen.id}"]`)?.setAttribute("aria-current", "true");

  // ---- The program, simulated in its cell -------------------------------------------
  const def = cellOf(chosen);
  const stageBox = h("div", { class: "stage" });
  const scene = stage(stageBox);
  // Replay from the cell exactly as it was when the program was saved.
  const initial = showCell(def);
  const startOf = (p: ProgramRow) => (p.start_objects?.length ? new CellState(p.start_objects) : initial.clone());
  const start = startOf(chosen);
  scene.syncObjects(start);
  let program: Program;
  try {
    program = buildProgram(chosen.plan, start);
  } catch (e) {
    toast(errorText(e), "bad");
    return;
  }
  const tcp = h("p", { class: "tcp", "aria-label": "Tool position" });
  stageBox.append(tcp);

  const playBtn = h("button", { type: "button", class: "play", "aria-label": "Play simulation" });
  playBtn.innerHTML = PLAY_ICON;
  const scrub = h("input", { type: "range", class: "scrub", min: 0, max: 1000, value: 0, "aria-label": "Simulation time" });
  const time = h("span", { class: "time" }, "00:00.0 / 00:00.0");
  const rateBtn = h("button", { type: "button", class: "rate", "aria-label": "Playback speed" }, "1.5×");
  const readout = (label: string, text: string, ok?: boolean) =>
    h("div", {}, h("dt", {}, label), h("dd", { class: ok === undefined ? "" : ok ? "ok" : "bad" }, text));
  const reachOk = !program.issues.some((i) => i.kind === "reach");
  const dock = h(
    "div",
    { class: "dock" },
    h("div", { class: "timeline" }, playBtn, scrub, time, rateBtn),
    h(
      "dl",
      { class: "readouts", "aria-label": "Simulation checks" },
      readout("Reach", reachOk ? "All in reach" : "Out of reach", reachOk),
      readout("Collisions", String(program.collisions), program.collisions === 0),
      readout("Peak TCP speed", `${program.speed} mm/s`),
      readout("Cycle (est.)", `${program.cycleTime.toFixed(1)} s`),
    ),
  );
  const watchedStatus = h("span", { class: "status" }, "Not watched yet");
  const middle = h("section", { class: "viewport", "aria-label": "Simulation" }, viewBar([], [watchedStatus]), stageBox, dock);

  // ---- Review panel -----------------------------------------------------------------------
  const steps = h("ol", { class: "steps review__steps" });
  let stepLabel = "";
  const markStep = (step: number | null) => {
    let label = "";
    steps.querySelectorAll<HTMLElement>("li").forEach((li) => {
      const active = step !== null && li.dataset.step === String(step);
      li.classList.toggle("active", active);
      if (active) {
        const n = li.querySelector(".n")?.textContent?.trim();
        const op = li.querySelector(".op")?.textContent?.trim();
        label = [n ? `Step ${Number(n)}` : "", op ?? ""].filter(Boolean).join(" · ");
      }
    });
    const at = step === null ? null : stepEnd(program, step);
    scene.showTarget(at, label);
    stepLabel = at ? label : "";
  };
  steps.append(
    ...planRows(chosen.plan, program, start).map((r) => {
      const li = h("li", { class: r.issue ? "issue" : "", tabindex: 0 }, h("span", { class: "n" }, r.numbered ? String(r.step + 1).padStart(2, "0") : ""), h("span", { class: "op" }, r.op), h("span", {}, r.detail));
      li.dataset.step = String(r.step);
      if (r.depth) li.style.paddingLeft = `${r.depth * 1.1}rem`;
      li.addEventListener("click", () => markStep(r.step));
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          markStep(r.step);
        }
      });
      return li;
    }),
  );

  // What it does, by the simulator
  const checks: Node[] = chosen.issues.length
    ? [h("div", { class: "issues" }, h("strong", {}, "The simulator found problems:"), h("ul", {}, ...chosen.issues.map((i) => h("li", {}, describeIssue(i as never)))))]
    : [h("p", { class: "ok" }, `Simulation passed: ${chosen.plan.steps.length} steps, ${program.cycleTime.toFixed(1)} s, no collisions.`), ...programNotes(chosen.plan, program).map((t) => h("p", { class: "muted" }, t))];

  // What changed since the version of this instruction that last ran, in this cell
  const previous = ranBefore.find((p) => p.id !== chosen.id && p.cell_id === chosen.cell_id && same(p.instruction, chosen.instruction) && p.created_at < chosen.created_at);
  let changes: Node;
  if (!previous) changes = h("p", { class: "muted" }, "No earlier version of this instruction has run in this cell, so review every step.");
  else {
    let lines: { kind: "add" | "del"; text: string }[] = [];
    try {
      const before = startOf(previous);
      lines = diff(rowsOf(previous.plan, buildProgram(previous.plan, before), before), rowsOf(chosen.plan, program, start));
    } catch {
      // The earlier plan no longer builds in this cell: say so rather than guess.
    }
    const lastRun = runsOf(previous.id)[0];
    changes = h(
      "div",
      { class: "review__changes" },
      h("p", { class: "muted" }, `Compared with the version saved ${when(previous.created_at)}, last run ${when(lastRun.approved_at)} (approved by ${emailOf(lastRun.approved_by)}).`),
      lines.length
        ? h("ul", { class: "diff" }, ...lines.slice(0, 24).map((l) => h("li", { class: `diff__${l.kind}` }, h("span", { "aria-hidden": "true" }, l.kind === "add" ? "+" : "−"), h("span", { class: "visually-hidden" }, l.kind === "add" ? "Added: " : "Removed: "), l.text)))
        : h("p", {}, "The steps are the same as that version."),
      lines.length > 24 ? h("p", { class: "muted" }, `And ${lines.length - 24} more changes.`) : null,
    );
  }

  // The approval
  const approveBox = h("section", { class: "approve-box", "aria-label": "Approve one run" });
  const runStatus = h("p", { class: "result__note", hidden: true });
  let watched = false;
  let activeRun: string | null = null;
  const arm = def.arm ?? "UR10e";
  const robotSelect = h(
    "select",
    { "aria-label": "Robot" },
    ...(app.robots.length
      ? app.robots.map((r) => {
          const fits = r.model === arm;
          return h("option", { value: r.id, disabled: !fits || !r.bridge_user }, `${r.name} · ${r.model}${!fits ? ` (cell needs a ${arm})` : !r.bridge_user ? " (no bridge)" : online(r) ? " · bridge online" : " · bridge offline"}`);
        })
      : [h("option", { value: "" }, "No robots yet")]),
  );
  const firstFit = app.robots.find((r) => r.model === arm && r.bridge_user);
  robotSelect.value = firstFit?.id ?? "";
  const clear = h("input", { type: "checkbox", id: "cell-clear" });
  const approveBtn = h("button", { type: "button", class: "btn btn-signal" }, "Approve and sign");
  const gate = h("p", { class: "muted" });
  const refresh = () => {
    const blocked = !canOperate()
      ? "Only owners and operators can approve runs."
      : chosen.issues.length
        ? "This program has simulation problems and can't be approved."
        : chosen.plan.playground
          ? "Playground moves are simulation only and can't run on a robot."
          : !robotSelect.value
            ? `Add a ${arm} with a paired bridge to run this.`
            : !watched
              ? "Watch the simulation to the end to approve it."
              : !clear.checked
                ? "Confirm the cell is clear to approve it."
                : activeRun
                  ? "This run is approved."
                  : "";
    approveBtn.disabled = Boolean(blocked);
    gate.textContent = blocked || `Signed as ${app.user!.email ?? "you"}, ${app.org!.role}. Recorded in Runs.`;
    watchedStatus.textContent = watched ? "Watched in full" : "Not watched yet";
    watchedStatus.className = `status ${watched ? "status--finished" : ""}`;
  };
  clear.addEventListener("change", refresh);
  robotSelect.addEventListener("change", refresh);
  approveBox.append(
    h("h2", {}, "Approve one run"),
    h("label", { class: "field" }, h("span", { class: "field__label" }, "Robot"), robotSelect),
    h("p", {}, `The bridge runs this program once on that robot. It refuses the run if the program changes, if the approval is used again, or if it isn't started within ${Math.round(APPROVAL_TTL_MS / 60_000)} minutes. Someone at the cell still confirms the start at the bridge PC.`),
    h("label", { class: "approve-box__check" }, clear, h("span", {}, "I've watched the simulation and checked the cell is clear of people and loose parts.")),
    approveBtn,
    gate,
    runStatus,
  );

  // Sending it back: a reason the author sees on the Program screen, and it leaves the queue.
  if (canOperate() && reviewsAvailable && chosen.review_status !== "returned") {
    const note = h("textarea", { rows: 3, maxlength: 1000, placeholder: "What needs changing, e.g. keep 60 mm from the guard", "aria-label": "Why it's going back" });
    const send = h("button", { type: "button", class: "btn" }, "Send back");
    const form = h("div", { class: "send-back", hidden: true }, note, send);
    const open = h("button", { type: "button", class: "btn btn-quiet" }, "Send back with a note…");
    open.addEventListener("click", () => {
      open.hidden = true;
      form.hidden = false;
      note.focus();
    });
    send.addEventListener("click", () => {
      if (note.value.trim().length < 3) {
        note.focus();
        return toast("Say what needs changing.", "bad");
      }
      void busy(send, "Sending…", async () => {
        try {
          await returnProgram(chosen.id, note.value.trim());
          toast(`Sent back. ${emailOf(chosen.requested_by ?? chosen.created_by)} sees your note with the program.`);
          await approvalsView(root, chosen.id);
        } catch (e) {
          toast(errorText(e), "bad");
        }
      });
    });
    approveBox.append(open, form);
  }

  approveBtn.addEventListener("click", () => {
    const robotId = robotSelect.value;
    if (!robotId) return;
    void busy(approveBtn, "Signing…", async () => {
      try {
        await watch(robotId);
        const { run } = await api<{ run: { id: string } }>("approve", { programId: chosen.id, robotId });
        activeRun = run.id;
        await sendRun(run.id);
        void refreshApprovalCount();
        runStatus.hidden = false;
        runStatus.textContent = "Approved and sent. Waiting for someone at the bridge PC to check the cell and confirm the start.";
        toast("Approved. Confirm the start at the bridge PC.");
      } catch (e) {
        toast(errorText(e), "bad");
      }
      refresh();
    });
  });

  const unlisten = listen({
    run: (e: RunEvent) => {
      if (e.runId !== activeRun) return;
      const text: Record<RunEvent["status"], string> = {
        waiting: "Approved. Waiting for someone at the bridge PC to check the cell and confirm the start.",
        running: "Running on the robot…",
        finished: `Finished in ${e.seconds?.toFixed(1)} s.`,
        stopped: `Stopped after ${e.seconds?.toFixed(1)} s.`,
        faulted: `The robot stopped: ${e.detail ?? "fault"}.`,
        refused: `The bridge refused the run: ${e.detail}.`,
      };
      runStatus.hidden = false;
      runStatus.textContent = text[e.status];
      if (e.status === "faulted" || e.status === "refused") toast(text[e.status], "bad");
    },
  });

  const cellInfo = app.cells.find((c) => c.id === chosen.cell_id);
  const review = h(
    "aside",
    { class: "panel review", "aria-label": "Review" },
    h(
      "header",
      { class: "review__head" },
      h("span", { class: "muted" }, `${cellInfo?.name ?? "Demo cell"} · ${arm} · saved by ${emailOf(chosen.created_by)} ${when(chosen.created_at)}`),
      h("h1", {}, chosen.instruction),
      h("span", { class: "review__meta" }, `${chosen.plan.steps.length} steps · ${program.cycleTime.toFixed(1)} s`),
      chosen.review_status === "requested"
        ? h("p", { class: "muted" }, `Approval requested by ${emailOf(chosen.requested_by ?? null)}${chosen.requested_at ? ` ${when(chosen.requested_at)}` : ""}.`)
        : null,
      chosen.review_status === "returned"
        ? h("div", { class: "warn" }, h("strong", {}, `Sent back by ${emailOf(chosen.reviewed_by ?? null)}${chosen.reviewed_at ? ` ${when(chosen.reviewed_at)}` : ""}: `), chosen.review_note ?? "")
        : null,
    ),
    h("section", { class: "review__section" }, h("h2", {}, "Checks"), ...checks),
    h("section", { class: "review__section" }, h("h2", {}, "Changes"), changes),
    h("section", { class: "review__section review__section--steps" }, h("h2", {}, "Steps"), steps),
    approveBox,
  );

  root.replaceChildren(h("section", { class: "approvals" }, queue, middle, review));

  // ---- Playback: it has to reach the end once before the approval opens -----------------
  const player = new Player(scene, program, start);
  player.rate = 1.5;
  player.onStep = markStep;
  // Watched means played through: about all of it, not a scrub to the end and a click on play.
  let covered = 0;
  let lastTime = 0;
  player.onEnd = () => {
    if (covered >= player.duration * 0.95) watched = true;
    refresh();
  };
  scene.showPath(program.path);
  player.play();

  let shownTcp = "";
  animate((dt) => {
    player.tick(dt);
    const step = player.time - lastTime;
    if (player.playing && step > 0 && step < 1) covered += step;
    lastTime = player.time;
    time.textContent = `${fmtTime(player.time)} / ${fmtTime(player.duration)}`;
    if (document.activeElement !== scrub) scrub.value = String(Math.round((player.time / Math.max(0.001, player.duration)) * 1000));
    const icon = player.playing ? PAUSE_ICON : PLAY_ICON;
    if (playBtn.innerHTML !== icon) playBtn.innerHTML = icon;
    playBtn.setAttribute("aria-label", player.playing ? "Pause simulation" : "Play simulation");
    const [x, y, z] = scene.tcpBase();
    const text = `TCP  X ${x.toFixed(1)}  Y ${y.toFixed(1)}  Z ${z.toFixed(1)} mm${stepLabel ? `\n${stepLabel}` : ""}`;
    if (text !== shownTcp) {
      shownTcp = text;
      tcp.textContent = text;
    }
  });
  playBtn.addEventListener("click", () => (player.playing ? player.pause() : player.play()));
  // Scrubbing is for looking closer; only playing through to the end counts as watched.
  scrub.addEventListener("input", () => {
    player.pause();
    player.seek((Number(scrub.value) / 1000) * player.duration);
  });
  rateBtn.addEventListener("click", () => {
    const next = RATES[(RATES.indexOf(player.rate) + 1) % RATES.length];
    player.rate = next;
    rateBtn.textContent = `${next}×`;
  });

  refresh();
  teardown = () => {
    unlisten();
    animate(null);
    player.pause();
    scene.showPath(null);
    scene.showTarget(null);
  };
}
