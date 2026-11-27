// Program: say what the robot should do, watch the simulation, save it, and an
// operator approves it to run on a robot. The 3D view switches to the live robot
// once it's running, and Stop is always one click away.
//
// Laid out like the Studio: the cell with its view toolbar, transport and checks on
// the left; the program, its script and recent programs on the right, the instruction
// under them and saving or approving at the foot.

import type { Plan } from "../../shared/plan.ts";
import { CellState, DEFAULT_CELL, feedConveyor, type CellDefinition } from "../../studio/cell.ts";
import type { Color } from "../../shared/plan.ts";
import { HOME_JOINTS, buildProgram, describeIssue, stepEnd, type Program } from "../../studio/motion.ts";
import { planChecked, plannerMode, type PlannerMode } from "../../studio/planner.ts";
import { planRows, programNotes } from "../../studio/plantext.ts";
import { Player } from "../../studio/player.ts";
import { toURScript } from "../../studio/urscript.ts";
import type { Joints } from "../../studio/kinematics.ts";
import { busy, errorText, h, toast, when } from "../dom.ts";
import { fresh, listen, live, sendStop, watch, type RunEvent } from "../live.ts";
import { app, canOperate, emailOf, loadCells, loadMembers, loadRobots, online } from "../state.ts";
import { requestReview, reviewsAvailable, withReview, type Review } from "../reviews.ts";
import { api, db } from "../supabase.ts";
import { animate, showCell, stage, viewBar } from "../stage.ts";

interface SavedProgram extends Review {
  id: string;
  instruction: string;
  plan: Plan;
  issues: { step: number; kind: string; detail: string }[];
  cycle_seconds: number;
  created_at: string;
  cell_id: string | null;
}

let mode: PlannerMode | null = null;
let teardown: (() => void) | null = null;

const PLAY_ICON = '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2 L12 7 L3 12 Z" fill="currentColor"/></svg>';
const PAUSE_ICON = '<svg width="12" height="12" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 2 H6 V12 H3 Z M8 2 H11 V12 H8 Z" fill="currentColor"/></svg>';
const RATES = [1.5, 3, 0.5, 1];

/** mm:ss.t */
function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

/** Called when leaving the Program screen. */
export function leaveProgram(): void {
  teardown?.();
  teardown = null;
}

export async function programView(root: HTMLElement): Promise<void> {
  teardown?.();
  await Promise.all([loadCells(), loadRobots(), loadMembers()]);
  mode ??= await plannerMode();
  // For the first-run checklist: has this workspace saved a program, or run one, yet?
  const [{ count: programCount }, { count: runCount }] = await Promise.all([
    db.from("programs").select("id", { count: "exact", head: true }).eq("org_id", app.org!.id),
    db.from("runs").select("id", { count: "exact", head: true }).eq("org_id", app.org!.id),
  ]);

  // Selection, remembered per browser.
  let cellId: string | null = localStorage.getItem("sa_cell") || null;
  if (cellId && !app.cells.some((c) => c.id === cellId)) cellId = null;
  let robotId: string | null = localStorage.getItem("sa_robot") || app.robots[0]?.id || null;
  if (robotId && !app.robots.some((r) => r.id === robotId)) robotId = app.robots[0]?.id ?? null;
  const cellDef = (): CellDefinition => app.cells.find((c) => c.id === cellId)?.definition ?? DEFAULT_CELL;

  /** What's in the cell now: starts as its layout, changes as runs finish and boxes are fed. */
  let cellNow: CellState = CellState.initial();
  /** The state the current program was planned from. */
  let start: CellState = cellNow.clone();
  let current: { plan: Plan; program: Program; instruction: string; start: CellState; left?: string[] } | null = null;
  let saved: SavedProgram | null = null;
  let player: Player | null = null;
  let view: "sim" | "live" = "sim";
  let activeRun: string | null = null;
  /** The step marked in the list and the cell, for the tool readout. */
  let stepLabel = "";

  // ---- Left: view toolbar, the cell, transport and checks ---------------------------
  const simBtn = h("button", { type: "button", class: "view", "aria-pressed": "true" }, "Simulation");
  const liveBtn = h("button", { type: "button", class: "view", "aria-pressed": "false" }, "Live robot");
  const showGroup = h("div", { class: "views", role: "group", "aria-label": "Show" }, simBtn, liveBtn);
  const status = h("span", { class: "status" });

  const stageBox = h("div", { class: "stage" });
  const scene = stage(stageBox);
  const tcp = h("p", { class: "tcp", "aria-label": "Tool position" });
  // Stops the program over the network. Not an emergency stop: that's the hardware e-stop at the cell.
  const stopBtn = h(
    "button",
    { type: "button", class: "stop", "aria-label": "Stop the program. Not an emergency stop." },
    h("span", { class: "stop__label" }, "Stop program"),
    h("span", { class: "stop__note" }, "Not an emergency stop"),
  );
  stageBox.append(tcp, stopBtn);

  const playBtn = h("button", { type: "button", class: "play", "aria-label": "Play simulation", disabled: true });
  playBtn.innerHTML = PLAY_ICON;
  const scrub = h("input", { type: "range", class: "scrub", min: 0, max: 1000, value: 0, "aria-label": "Simulation time", disabled: true });
  const time = h("span", { class: "time" }, "00:00.0 / 00:00.0");
  const rateBtn = h("button", { type: "button", class: "rate", "aria-label": "Playback speed" }, "1.5×");
  const readout = (label: string) => {
    const dd = h("dd", { class: "idle" }, "Not run");
    return { row: h("div", {}, h("dt", {}, label), dd), dd };
  };
  const reachOut = readout("Reach");
  const collisionsOut = readout("Collisions");
  const speedOut = readout("Peak TCP speed");
  const cycleOut = readout("Cycle (est.)");
  const dock = h(
    "div",
    { class: "dock" },
    h("div", { class: "timeline" }, playBtn, scrub, time, rateBtn),
    h("dl", { class: "readouts", "aria-label": "Simulation checks" }, reachOut.row, collisionsOut.row, speedOut.row, cycleOut.row),
  );
  const left = h("section", { class: "viewport", "aria-label": "Cell" }, viewBar([showGroup], [status]), stageBox, dock);

  // ---- Right: pickers, the program, the instruction, saving and approving ---------------
  const cellSelect = h("select", { "aria-label": "Cell" });
  const robotSelect = h("select", { "aria-label": "Robot" });
  const cellBar = h("div", { class: "cellbar" });
  const tabButton = (name: string, label: string) => h("button", { type: "button", role: "tab", "aria-selected": name === "program" ? "true" : "false", "data-tab": name }, label);
  const tabs = h("div", { class: "tabs", role: "tablist" }, tabButton("program", "Program"), tabButton("script", "URScript"), tabButton("recent", "Recent"));
  const notes = h("div", { class: "program-notes" });
  const steps = h("ol", { class: "steps", role: "tabpanel" });
  const programTab = h("div", { class: "program-tab" }, notes, steps);
  const script = h("pre", { class: "code mono", role: "tabpanel", hidden: true });
  const recent = h("div", { class: "recent recent--tab", role: "tabpanel", hidden: true });
  const input = h("textarea", {
    id: "instruction",
    rows: 1,
    maxlength: 2000,
    placeholder: mode === "ai" ? "Tell the robot what to do…" : "The AI planner isn't available right now",
  });
  const planBtn = h("button", { type: "submit", class: "btn btn-ink" }, "Plan");
  const composer = h(
    "form",
    {
      class: "composer",
      onsubmit: (e: Event) => {
        e.preventDefault();
        void runPlanner();
      },
    },
    h("label", { class: "visually-hidden", for: "instruction" }, "Instruction"),
    input,
    planBtn,
  );
  const actions = h("div", { class: "actions" });
  const hint = h("p", { class: "actions__hint", hidden: true });
  const approval = h("div", { class: "approval", hidden: true }, actions, hint);

  const side = h(
    "aside",
    { class: "panel", "aria-label": "Program" },
    h("div", { class: "panel__head" }, h("div", { class: "pickers" }, h("label", {}, h("span", {}, "Cell"), cellSelect), h("label", {}, h("span", {}, "Robot"), robotSelect)), cellBar),
    h("div", { class: "program" }, tabs, programTab, script, recent),
    composer,
    approval,
  );
  root.replaceChildren(h("section", { class: "workspace" }, left, side));

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void runPlanner();
    }
  });

  // ---- Tabs ---------------------------------------------------------------------------
  let tab: "program" | "script" | "recent" = "program";
  const showTab = (name: typeof tab) => {
    tab = name;
    tabs.querySelectorAll<HTMLButtonElement>("[role=tab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
    programTab.hidden = name !== "program";
    script.hidden = name !== "script";
    recent.hidden = name !== "recent";
    // Written only when someone looks: a long loop's script is a lot of text.
    if (name === "script") {
      script.textContent = !current
        ? "Plan something to see the program the controller would get."
        : current.plan.playground
          ? "This plan uses playground moves (throws, juggling, towers). It's simulation only and has no URScript."
          : `${toURScript(current.program, { instruction: current.instruction, generatedAt: new Date() })}\n\n# A preview. The script that gets approved is written by the server from this same plan.`;
    }
  };
  tabs.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-tab]");
    if (b) showTab(b.dataset.tab as typeof tab);
  });

  // ---- Pickers ----------------------------------------------------------------
  cellSelect.replaceChildren(
    h("option", { value: "" }, "Demo cell (Studio)"),
    ...app.cells.map((c) => h("option", { value: c.id }, c.name)),
  );
  cellSelect.value = cellId ?? "";
  cellSelect.addEventListener("change", () => {
    cellId = cellSelect.value || null;
    localStorage.setItem("sa_cell", cellId ?? "");
    resetCell();
    void loadRecent();
  });

  const robotOptions = () =>
    robotSelect.replaceChildren(
      ...(app.robots.length
        ? app.robots.map((r) => h("option", { value: r.id }, `${r.name} · ${r.model}${online(r) ? "" : " (offline)"}`))
        : [h("option", { value: "" }, "No robots yet")]),
    );
  robotOptions();
  robotSelect.value = robotId ?? "";
  robotSelect.addEventListener("change", () => {
    robotId = robotSelect.value || null;
    localStorage.setItem("sa_robot", robotId ?? "");
    void watch(robotId);
    renderResult();
  });
  void watch(robotId);

  // ---- 3D view: simulation player or the live robot ------------------------------
  const setView = (v: "sim" | "live") => {
    view = v;
    if (v === "live") {
      player?.pause();
      scene.syncObjects(cellNow);
      scene.showPath(null);
      clearTarget();
    }
    renderChrome();
  };
  simBtn.addEventListener("click", () => setView("sim"));
  liveBtn.addEventListener("click", () => setView("live"));

  let shownTcp = "";
  const updateTcp = () => {
    const [x, y, z] = scene.tcpBase();
    const text = `TCP  X ${x.toFixed(1)}  Y ${y.toFixed(1)}  Z ${z.toFixed(1)} mm${stepLabel ? `\n${stepLabel}` : ""}`;
    if (text === shownTcp) return;
    shownTcp = text;
    tcp.textContent = text;
  };

  const updateTimeline = () => {
    const on = Boolean(player) && view === "sim";
    playBtn.disabled = !on;
    scrub.disabled = !on;
    if (!player || !on) {
      time.textContent = "00:00.0 / 00:00.0";
      scrub.value = "0";
      return;
    }
    time.textContent = `${fmtTime(player.time)} / ${fmtTime(player.duration)}`;
    if (document.activeElement !== scrub) scrub.value = String(Math.round((player.time / Math.max(0.001, player.duration)) * 1000));
    const icon = player.playing ? PAUSE_ICON : PLAY_ICON;
    if (playBtn.innerHTML !== icon) playBtn.innerHTML = icon;
    playBtn.setAttribute("aria-label", player.playing ? "Pause simulation" : "Play simulation");
  };
  playBtn.addEventListener("click", () => {
    if (!player) return;
    if (player.playing) player.pause();
    else player.play();
  });
  scrub.addEventListener("input", () => {
    if (!player) return;
    player.pause();
    player.seek((Number(scrub.value) / 1000) * player.duration);
  });
  rateBtn.addEventListener("click", () => {
    const next = RATES[(RATES.indexOf(player?.rate ?? 1.5) + 1) % RATES.length];
    if (player) player.rate = next;
    rateBtn.textContent = `${next}×`;
  });

  animate((dt) => {
    if (view === "live") {
      if (fresh() && live.state) scene.setRobot(live.state.q as Joints, live.state.outputs & 1 ? 0.2 : 0.24);
    } else player?.tick(dt);
    updateTimeline();
    updateTcp();
  });

  /** Status beside the view toolbar, as a mark and a word. */
  const setStatus = (text: string, tone: "sim" | "on" | "run" | "bad" | "off") => {
    status.textContent = text;
    status.className = `status ${tone === "on" ? "status--twin" : tone === "run" ? "status--running" : tone === "bad" ? "status--safety" : ""}`;
    if (tone === "bad") status.dataset.zone = "stop";
    else delete status.dataset.zone;
  };

  const renderChrome = () => {
    const r = app.robots.find((x) => x.id === robotId);
    const s = live.state;
    if (view === "live") {
      let text: string;
      if (!r) text = "No robot selected";
      else if (!fresh() || !s) text = `${r.name} · waiting for the bridge`;
      else {
        // UR calls a powered arm with brakes released "RUNNING"; say what it means.
        const modes: Record<string, string> = { RUNNING: "ready", IDLE: "powered, brakes on", POWER_OFF: "powered off", POWER_ON: "powering on", BOOTING: "booting" };
        const safety = s.safety === "NORMAL" || s.safety === "REDUCED" ? null : s.safety.replace(/_/g, " ").toLowerCase();
        const ft = s.ft && !r.simulated ? ` · ${Math.hypot(s.ft[0], s.ft[1], s.ft[2]).toFixed(0)} N at the flange` : "";
        text = `${r.name} · ${safety ?? (s.playing ? "running a program" : (modes[s.mode] ?? s.mode.toLowerCase()))}${ft}`;
      }
      setStatus(text, !fresh() ? "off" : s?.safety !== "NORMAL" ? "bad" : s?.playing ? "run" : "on");
    } else {
      setStatus(current ? `Digital twin · simulated · ${current.program.cycleTime.toFixed(1)} s cycle` : "Digital twin · simulated", "on");
    }
    simBtn.setAttribute("aria-pressed", String(view === "sim"));
    liveBtn.setAttribute("aria-pressed", String(view === "live"));
    liveBtn.disabled = !robotId;
    stopBtn.hidden = !robotId;
    stopBtn.disabled = !fresh();
  };
  const unlisten = listen({
    state: () => renderChrome(),
    presence: () => renderChrome(),
    run: (e) => onRunEvent(e),
    log: (t) => {
      if (/protective|emergency|fault|violation/i.test(t)) toast(`Robot: ${t}`, "bad");
    },
  });
  const chromeTimer = window.setInterval(renderChrome, 1000);
  teardown = () => {
    unlisten();
    clearInterval(chromeTimer);
    animate(null);
    scene.showTarget(null);
  };

  stopBtn.addEventListener("click", async () => {
    await sendStop();
    toast("Program stop sent. In an emergency, use the e-stop at the cell.");
  });

  // ---- The cell now: feeding conveyors and resetting ------------------------------
  function renderCellBar() {
    const def = cellDef();
    const moved = [...cellNow.objects.values()].some((o) => {
      const s0 = def.objects.find((x) => x.id === o.id);
      return !s0 || s0.location !== o.location || s0.slot !== o.slot || s0.layer !== o.layer;
    }) || cellNow.objects.size !== def.objects.length;
    const parts: Node[] = [];
    for (const st of def.stations.filter((x) => x.kind === "conveyor")) {
      const count = h("select", { "aria-label": `How many to feed onto ${st.label}` }, ...[1, 2, 3, 4, 6].map((n) => h("option", { value: n }, String(n))));
      const colour = h("select", { "aria-label": "Box colour" }, ...["mixed", "red", "blue", "yellow", "green"].map((c) => h("option", { value: c }, c)));
      // Colours are for boxes; a belt of anything else is fed its own part.
      const carries = st.source?.kind ?? (st.accepts.includes("box") ? "box" : st.accepts[0]);
      colour.hidden = carries !== "box";
      const feed = h("button", { type: "button", class: "btn btn--small btn--outline" }, `Feed ${st.label}`);
      feed.addEventListener("click", () => {
        if (player?.playing || activeRun) return toast("Wait for the simulation or run to finish first.", "bad");
        setView("sim");
        const rides = feedConveyor(cellNow, st.id, Number(count.value), colour.value as Color | "mixed");
        if (!rides.length) return toast(`${st.label} is full.`, "bad");
        current = null;
        saved = null;
        player = null;
        scene.showPath(null);
        clearTarget();
        scene.arrive(rides.map((r) => ({ ...r, toX: cellNow.centre(r.id)[0] })), 0.45);
        scene.syncObjects(cellNow);
        renderCellBar();
        renderResult(st.io ? `Fed ${st.label}. On the robot, the belt runs until its sensor sees the next part.` : `Fed ${st.label}.`);
      });
      parts.push(h("div", { class: "cellbar__row" }, count, colour, feed));
    }
    const reset = h("button", { type: "button", class: "linklike" }, "Reset cell");
    reset.addEventListener("click", resetCell);
    parts.push(h("p", { class: "muted cellbar__state" }, moved ? "Planning from the cell as it is now. " : "Planning from the cell's starting layout. ", moved ? reset : null));
    cellBar.replaceChildren(...parts);
  }

  function keepResult() {
    if (!current) return;
    cellNow = current.program.final.clone();
    start = cellNow.clone();
    renderCellBar();
  }

  function resetCell() {
    cellNow = showCell(cellDef());
    start = cellNow.clone();
    current = null;
    saved = null;
    player = null;
    clearTarget();
    scene.setRobot(HOME_JOINTS, 0.24);
    renderCellBar();
    renderResult();
    renderChrome();
  }

  async function runPlanner() {
    const instruction = input.value.trim();
    if (!instruction) return;
    await busy(planBtn, "Planning…", async () => {
      start = cellNow.clone();
      scene.syncObjects(cellNow);
      // The simulator's findings go back to the planner before anything is shown; cells are edited on their own page.
      const checked = await planChecked(
        { instruction, scene: start.describe(), ...(current ? { program: current.plan.steps } : {}) },
        mode ?? "unavailable",
        { cell: cellDef(), state: start, edits: false },
      );
      const { plan, program } = checked;
      saved = null;
      // What it asked for and didn't get: steps the plan had to drop, and changes to the cell.
      const left = [...checked.refused, ...(plan.refused ?? [])];
      if (!program) {
        current = null;
        player = null;
        if (checked.wantsCell) return renderResult(undefined, cellHint());
        renderResult([plan.question ?? plan.reply, ...left].filter(Boolean).join(" "));
        return;
      }
      current = { plan, program, instruction, start: start.clone(), left };
      simulate();
      if (checked.wantsCell) renderResult(undefined, cellHint());
    });
  }

  /** A request that changes the cell belongs on the Cells page, where it is saved and validated. */
  function cellHint(): HTMLElement {
    const href = cellId ? `#/cells/${cellId}` : "#/cells/new?from=demo";
    return h(
      "p",
      { class: "result__note" },
      "That changes the cell itself. ",
      h("a", { href }, cellId ? "Open this cell" : "Make a cell of your own"),
      " and describe the change there: it is saved with the cell, and programs are planned for the cell as saved.",
    );
  }

  /** Marks a step in the list and where it ends in the cell. */
  function markStep(step: number | null) {
    let label = "";
    steps.querySelectorAll<HTMLElement>("li").forEach((li) => {
      const active = step !== null && li.dataset.step === String(step);
      li.classList.toggle("active", active);
      if (active) {
        // Keep it in view inside the list without scrolling the page.
        const box = steps.getBoundingClientRect();
        const row = li.getBoundingClientRect();
        if (row.top < box.top) steps.scrollTop -= box.top - row.top;
        else if (row.bottom > box.bottom) steps.scrollTop += row.bottom - box.bottom;
        const n = li.querySelector(".n")?.textContent?.trim();
        const op = li.querySelector(".op")?.textContent?.trim();
        label = [n ? `Step ${Number(n)}` : "", op ?? ""].filter(Boolean).join(" · ");
      }
    });
    const at = step !== null && current && view === "sim" ? stepEnd(current.program, step) : null;
    scene.showTarget(at, label);
    stepLabel = at ? label : "";
  }

  function clearTarget() {
    scene.showTarget(null);
    stepLabel = "";
  }

  function simulate() {
    if (!current) return;
    setView("sim");
    player = new Player(scene, current.program, current.start);
    player.onStep = markStep;
    player.rate = Number.parseFloat(rateBtn.textContent ?? "") || 1.5;
    scene.showPath(current.program.path);
    player.play();
    renderResult();
  }

  // ---- Save, approve, run ------------------------------------------------------------
  async function save(button: HTMLButtonElement) {
    if (!current) return;
    await busy(button, "Saving…", async () => {
      const { program } = await api<{ program: SavedProgram }>("programs", {
        orgId: app.org!.id,
        cellId,
        instruction: current!.instruction,
        plan: current!.plan,
        objects: [...current!.start.objects.values()],
      });
      saved = { ...program, plan: current!.plan, cell_id: cellId };
      toast(program.issues.length ? "Saved, but the server's simulation found problems" : "Saved. Ready for approval.");
      renderResult();
      void loadRecent();
    });
  }

  function onRunEvent(e: RunEvent) {
    if (e.runId !== activeRun) return;
    const text: Record<RunEvent["status"], string> = {
      waiting: "Approved. Waiting for someone at the bridge PC to check the cell and confirm the start.",
      running: "Running on the robot…",
      finished: `Finished in ${e.seconds?.toFixed(1)} s.`,
      stopped: `Stopped after ${e.seconds?.toFixed(1)} s.`,
      faulted: `The robot stopped: ${e.detail ?? "fault"}.`,
      refused: `The bridge refused the run: ${e.detail}.`,
    };
    if (e.status !== "running" && e.status !== "waiting") activeRun = null;
    // The robot did the whole program: the cell now looks like its end state.
    if (e.status === "finished") keepResult();
    if (e.status === "stopped" || e.status === "faulted") text[e.status] += " Check the cell, then Reset or feed as needed.";
    if (e.status === "faulted" || e.status === "refused") toast(text[e.status], "bad");
    else if (e.status !== "running" && e.status !== "waiting") toast(text[e.status]);
    renderResult(text[e.status]);
  }

  // ---- Checks, program and actions ----------------------------------------------------
  const setReadout = (dd: HTMLElement, text: string, ok?: boolean) => {
    dd.textContent = text;
    dd.className = ok === undefined ? "" : ok ? "ok" : "bad";
  };

  function renderReadouts() {
    if (!current) {
      for (const r of [reachOut, collisionsOut, speedOut, cycleOut]) {
        r.dd.textContent = "Not run";
        r.dd.className = "idle";
      }
      return;
    }
    const { program } = current;
    const reachOk = !program.issues.some((i) => i.kind === "reach");
    setReadout(reachOut.dd, reachOk ? "All in reach" : "Out of reach", reachOk);
    setReadout(collisionsOut.dd, String(program.collisions), program.collisions === 0);
    setReadout(speedOut.dd, `${program.speed} mm/s`);
    setReadout(cycleOut.dd, `${program.cycleTime.toFixed(1)} s`);
  }

  function renderResult(note?: string, extra?: Node) {
    const parts: Node[] = [];
    if (note) parts.push(h("p", { class: "result__note" }, note));
    if (extra) parts.push(extra);
    if (mode !== "ai" && !current) parts.push(h("p", { class: "warn" }, "The AI planner isn't available right now, so nothing can be planned."));
    renderReadouts();
    steps.replaceChildren();
    if (tab === "script") showTab("script");

    if (!current) {
      if (!note && !extra) {
        const list = checklist();
        if (list) parts.push(list);
        parts.push(h("p", { class: "muted" }, "Describe a task for this cell below. The planner turns it into steps, the simulator checks every move, and nothing reaches a robot until someone approves it."));
      }
      notes.replaceChildren(...parts);
      approval.hidden = true;
      return;
    }

    const { plan, program } = current;
    if (saved?.review_status === "returned") {
      parts.push(
        h(
          "div",
          { class: "warn" },
          h("strong", {}, `Sent back by ${emailOf(saved.reviewed_by ?? null)}${saved.reviewed_at ? ` ${when(saved.reviewed_at)}` : ""}: `),
          saved.review_note ?? "",
        ),
      );
    }
    parts.push(h("p", { class: "result__reply" }, plan.reply));
    if (current.left?.length) parts.push(h("div", { class: "warn" }, h("strong", {}, "Part of that I couldn't do:"), h("ul", {}, ...current.left.map((t) => h("li", {}, t)))));
    const issues = saved ? saved.issues : program.issues;
    if (issues.length) {
      parts.push(h("div", { class: "issues" }, h("strong", {}, "The simulator found problems:"), h("ul", {}, ...issues.map((i) => h("li", {}, describeIssue(i as never))))));
    } else {
      parts.push(h("p", { class: "ok" }, `Simulation passed: ${plan.steps.length} steps, ${program.cycleTime.toFixed(1)} s, no collisions.`));
      // Slowed moves, detours, and how a loop will be written for the controller.
      for (const text of programNotes(plan, program)) parts.push(h("p", { class: "muted" }, text));
    }
    if (plan.playground) parts.push(h("p", { class: "muted" }, "This plan uses playground moves (throws, juggling, towers). It's simulation only and can't run on a robot."));
    notes.replaceChildren(...parts);

    // The plan, step by step: pick one to see where it ends in the cell.
    steps.replaceChildren(
      ...planRows(plan, program, current.start).map((r) => {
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

    // Footer: replay and keep on the left, then save, then approve (the one orange action).
    const replay = h("button", { type: "button", class: "btn" }, "Replay");
    replay.addEventListener("click", simulate);
    const keep = h("button", { type: "button", class: "btn btn-quiet", title: "Plan the next task from the end of this one" }, "Keep result");
    keep.addEventListener("click", () => {
      keepResult();
      toast("The next plan starts from the end of this one");
    });
    const buttons: Node[] = [replay];
    if (!program.issues.length) buttons.push(keep);
    let hintText = "";
    if (!canOperate()) hintText = "Viewers can't save or run programs.";
    else if (!saved) {
      const saveBtn = h("button", { type: "button", class: "btn btn-ink" }, "Save program");
      saveBtn.disabled = Boolean(program.issues.length || plan.playground);
      saveBtn.addEventListener("click", () => void save(saveBtn));
      buttons.push(saveBtn);
      hintText = "Saved programs need a named person's approval before they run.";
    } else {
      // Approving happens on its own screen: asked for here, then the whole simulation
      // watched there, and one signed run.
      const done = saved;
      if (done.issues.length) hintText = "The server's simulation found problems, so this can't be approved.";
      else if (reviewsAvailable && done.review_status !== "requested") {
        const ask = h("button", { type: "button", class: "btn btn-ink" }, done.review_status === "returned" ? "Request approval again" : "Request approval");
        ask.addEventListener("click", () =>
          void busy(ask, "Requesting…", async () => {
            try {
              Object.assign(done, await requestReview(done.id));
              toast("Approval requested. It's in the Approvals queue.");
            } catch (e) {
              toast(errorText(e), "bad");
            }
            renderResult();
          }),
        );
        buttons.push(ask);
        hintText =
          done.review_status === "returned"
            ? "Sent back: see the note above. Replan and save a new version, or ask again as it is."
            : "Saved. Request approval to put it in the Approvals queue.";
      } else {
        buttons.push(h("a", { class: "btn btn-signal", href: `#/approvals/${done.id}` }, "Review and approve"));
        hintText = reviewsAvailable
          ? `Approval requested${done.requested_at ? ` ${when(done.requested_at)}` : ""}. An owner or operator reviews it and approves one run.`
          : "Saved. A named owner or operator reviews it and approves one run.";
      }
    }
    actions.replaceChildren(...buttons);
    hint.textContent = hintText;
    hint.hidden = !hintText;
    approval.hidden = false;
  }

  /** Getting a workspace going, step by step, ticked from what it already has. Hidden per workspace. */
  function checklist(): HTMLElement | null {
    const key = `kata.checklist.${app.org!.id}`;
    try {
      if (localStorage.getItem(key) === "hidden") return null;
    } catch {
      // Storage blocked: show it.
    }
    const steps: { done: boolean; title: string; text: string; action: HTMLElement }[] = [
      { done: app.cells.length > 0, title: "Lay out your cell", text: "Where the robot's stations are. Until then, plans use the demo cell.", action: h("a", { href: "#/cells" }, "Cells") },
      { done: app.robots.some((r) => r.bridge_user), title: "Add your robot and pair its bridge", text: "A PC next to the controller runs the bridge.", action: h("a", { href: "#/robots" }, "Robots") },
      { done: Boolean(programCount), title: "Plan and save a program", text: "Describe a task below, watch it simulate, then save it.", action: h("a", { href: "#instruction" }, "Plan") },
      { done: Boolean(runCount), title: "Get a run approved", text: "Request approval; an owner or operator reviews and signs one run.", action: h("a", { href: "#/approvals" }, "Approvals") },
      { done: app.members.filter((m) => m.role !== "bridge").length > 1, title: "Invite your team", text: "Operators approve runs; viewers watch.", action: h("a", { href: "#/team" }, "Team") },
    ];
    const left = steps.filter((s) => !s.done).length;
    if (!left) return null;
    const plan = steps[2].action;
    plan.addEventListener("click", (e) => {
      e.preventDefault();
      input.focus();
    });
    const hide = h("button", { type: "button", class: "btn btn-quiet" }, "Hide");
    const box = h(
      "section",
      { class: "checklist", "aria-label": "Getting started" },
      h("div", { class: "checklist__head" }, h("h2", {}, "Getting started"), h("span", { class: "muted" }, `${steps.length - left} of ${steps.length} done`), hide),
      h(
        "ol",
        {},
        ...steps.map((s) =>
          h(
            "li",
            { class: s.done ? "done" : "" },
            h("span", { class: "checklist__mark", "aria-label": s.done ? "Done" : "To do" }),
            h("span", { class: "checklist__text" }, h("strong", {}, s.title), h("span", { class: "muted" }, s.text)),
            s.done ? null : s.action,
          ),
        ),
      ),
    );
    hide.addEventListener("click", () => {
      try {
        localStorage.setItem(key, "hidden");
      } catch {
        // Storage blocked: hidden until the page reloads.
      }
      box.remove();
    });
    return box;
  }

  async function loadRecent() {
    const rows = await withReview<SavedProgram>("id, instruction, plan, issues, cycle_seconds, created_at, cell_id", (columns) => {
      const q = db.from("programs").select(columns).eq("org_id", app.org!.id).order("created_at", { ascending: false }).limit(12);
      return cellId ? q.eq("cell_id", cellId) : q.is("cell_id", null);
    });
    recent.replaceChildren(
      ...(rows.length
        ? rows.map((p) =>
            h(
              "button",
              {
                type: "button",
                class: "recent__item",
                onclick: () => {
                  start = cellNow.clone();
                  try {
                    current = { plan: p.plan, program: buildProgram(p.plan, start), instruction: p.instruction, start: start.clone() };
                    saved = p;
                    input.value = p.instruction;
                    showTab("program");
                    simulate();
                  } catch (e) {
                    toast(errorText(e), "bad");
                  }
                },
              },
              h("span", {}, p.instruction),
              h(
                "span",
                { class: "muted" },
                `${when(p.created_at)} · ${Number(p.cycle_seconds).toFixed(0)} s${p.issues.length ? " · has problems" : p.review_status === "requested" ? " · waiting for approval" : p.review_status === "returned" ? " · sent back" : ""}`,
              ),
            ),
          )
        : [h("p", { class: "muted" }, "Saved programs for this cell appear here.")]),
    );
  }

  resetCell();
  void loadRecent();
}
