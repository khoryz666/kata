// Program: say what the robot should do, watch the simulation, save it, and an
// operator approves it to run on a robot. The 3D view switches to the live robot
// once it's running, and Stop is always one click away.

import type { Plan } from "../../shared/plan.ts";
import { CellState, DEFAULT_CELL, type CellDefinition } from "../../studio/cell.ts";
import { HOME_JOINTS, buildProgram, describeIssue, type Program } from "../../studio/motion.ts";
import { plan as makePlan, plannerMode, type PlannerMode } from "../../studio/planner.ts";
import { Player } from "../../studio/player.ts";
import type { Joints } from "../../studio/kinematics.ts";
import { busy, errorText, h, toast, when } from "../dom.ts";
import { fresh, listen, live, sendRun, sendStop, watch, type RunEvent } from "../live.ts";
import { app, canOperate, loadCells, loadRobots, online } from "../state.ts";
import { api, db } from "../supabase.ts";
import { animate, showCell, stage } from "../stage.ts";

interface SavedProgram {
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

/** Called when leaving the Program screen. */
export function leaveProgram(): void {
  teardown?.();
  teardown = null;
}

export async function programView(root: HTMLElement): Promise<void> {
  teardown?.();
  await Promise.all([loadCells(), loadRobots()]);
  mode ??= await plannerMode();

  // Selection, remembered per browser.
  let cellId: string | null = localStorage.getItem("sa_cell") || null;
  if (cellId && !app.cells.some((c) => c.id === cellId)) cellId = null;
  let robotId: string | null = localStorage.getItem("sa_robot") || app.robots[0]?.id || null;
  if (robotId && !app.robots.some((r) => r.id === robotId)) robotId = app.robots[0]?.id ?? null;
  const cellDef = (): CellDefinition => app.cells.find((c) => c.id === cellId)?.definition ?? DEFAULT_CELL;

  let start: CellState = CellState.initial();
  let current: { plan: Plan; program: Program; instruction: string } | null = null;
  let saved: SavedProgram | null = null;
  let player: Player | null = null;
  let view: "sim" | "live" = "sim";
  let activeRun: string | null = null;

  // ---- Layout ---------------------------------------------------------------
  const canvasBox = h("div", { class: "workspace__stage" });
  const scene = stage(canvasBox);
  const chip = h("span", { class: "chip" });
  const viewToggle = h("button", { type: "button", class: "chip chip--button" });
  const stopBtn = h("button", { type: "button", class: "stop", "aria-label": "Stop the robot" }, "STOP");
  canvasBox.append(h("div", { class: "workspace__overlay" }, chip, viewToggle), stopBtn);

  const cellSelect = h("select", { "aria-label": "Cell" });
  const robotSelect = h("select", { "aria-label": "Robot" });
  const input = h("textarea", { rows: 3, maxlength: 600, placeholder: 'e.g. "Stack the red boxes on pallet A, three high" or "Susun kotak merah atas palet A"' });
  const planBtn = h("button", { type: "submit", class: "btn btn--small btn--signal" }, "Plan it");
  const result = h("div", { class: "result" });
  const recent = h("div", { class: "recent" });

  const side = h(
    "aside",
    { class: "workspace__side" },
    h("div", { class: "pickers" }, h("label", {}, h("span", {}, "Cell"), cellSelect), h("label", {}, h("span", {}, "Robot"), robotSelect)),
    h(
      "form",
      {
        class: "ask-form",
        onsubmit: (e: Event) => {
          e.preventDefault();
          void runPlanner();
        },
      },
      h("label", { class: "visually-hidden", for: "instruction" }, "Instruction"),
      Object.assign(input, { id: "instruction" }),
      h("div", { class: "ask-form__row" }, h("span", { class: "muted" }, mode === "ai" ? "AI planner · EN · BM · 中文" : "Offline planner (AI unavailable)"), planBtn),
    ),
    result,
    h("h2", { class: "side-title" }, "Recent programs"),
    recent,
  );
  root.replaceChildren(h("section", { class: "workspace" }, canvasBox, side));

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void runPlanner();
    }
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
        ? app.robots.map((r) => h("option", { value: r.id }, `${r.name}${online(r) ? "" : " (offline)"}`))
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
      scene.syncObjects(start);
      scene.showPath(null);
    }
    renderChrome();
  };
  viewToggle.addEventListener("click", () => setView(view === "sim" ? "live" : "sim"));

  animate((dt) => {
    if (view === "live") {
      if (fresh() && live.state) scene.setRobot(live.state.q as Joints, live.state.outputs & 1 ? 0.2 : 0.24);
    } else player?.tick(dt);
  });

  const renderChrome = () => {
    const r = app.robots.find((x) => x.id === robotId);
    const s = live.state;
    if (view === "live") {
      if (!r) chip.textContent = "No robot selected";
      else if (!fresh() || !s) chip.textContent = `${r.name} · waiting for the bridge`;
      else {
        // UR calls a powered arm with brakes released "RUNNING"; say what it means.
        const modes: Record<string, string> = { RUNNING: "ready", IDLE: "powered, brakes on", POWER_OFF: "powered off", POWER_ON: "powering on", BOOTING: "booting" };
        const safety = s.safety === "NORMAL" || s.safety === "REDUCED" ? null : s.safety.replace(/_/g, " ").toLowerCase();
        chip.textContent = `${r.name} · ${safety ?? (s.playing ? "running a program" : (modes[s.mode] ?? s.mode.toLowerCase()))}`;
      }
      chip.dataset.tone = !fresh() ? "off" : s?.safety !== "NORMAL" ? "bad" : s?.playing ? "run" : "on";
    } else {
      chip.textContent = current ? `Simulation · ${current.program.cycleTime.toFixed(1)} s cycle` : "Simulation";
      chip.dataset.tone = "sim";
    }
    viewToggle.textContent = view === "sim" ? "Show live robot" : "Show simulation";
    viewToggle.hidden = !robotId;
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
  };

  stopBtn.addEventListener("click", async () => {
    await sendStop();
    toast("Stop sent to the robot");
  });

  // ---- Planning and simulation ---------------------------------------------------
  function resetCell() {
    start = showCell(cellDef());
    current = null;
    saved = null;
    player = null;
    scene.setRobot(HOME_JOINTS, 0.24);
    renderResult();
    renderChrome();
  }

  async function runPlanner() {
    const instruction = input.value.trim();
    if (!instruction) return;
    await busy(planBtn, "Planning…", async () => {
      start = showCell(cellDef());
      const plan = await makePlan({ instruction, scene: start.describe() }, mode ?? "offline");
      saved = null;
      if (!plan.steps.length) {
        current = null;
        player = null;
        renderResult(plan.question ?? plan.reply);
        return;
      }
      const program = buildProgram(plan, start);
      current = { plan, program, instruction };
      simulate();
    });
  }

  function simulate() {
    if (!current) return;
    setView("sim");
    player = new Player(scene, current.program, start);
    player.rate = 1.5;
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
      });
      saved = { ...program, plan: current!.plan, cell_id: cellId };
      toast(program.issues.length ? "Saved, but the server's simulation found problems" : "Saved. Ready for approval.");
      renderResult();
      void loadRecent();
    });
  }

  async function approveAndRun(button: HTMLButtonElement) {
    const r = app.robots.find((x) => x.id === robotId);
    if (!saved || !r) return;
    const ok = confirm(
      `Run "${saved.instruction}" on ${r.name}?\n\nYou are approving this exact program, as simulated. Check the cell is clear of people and the e-stop is in reach.`,
    );
    if (!ok) return;
    await busy(button, "Approving…", async () => {
      const { run } = await api<{ run: { id: string } }>("approve", { programId: saved!.id, robotId });
      activeRun = run.id;
      await sendRun(run.id);
      setView("live");
      toast("Approved and sent to the robot");
      renderResult("Waiting for the bridge to start the run…");
      // If the bridge never answers, say so instead of waiting forever.
      setTimeout(() => {
        if (activeRun === run.id && !live.state?.playing) renderResult("The bridge hasn't started the run. Is it online? The approval expires after 5 minutes.");
      }, 12_000);
    });
  }

  function onRunEvent(e: RunEvent) {
    if (e.runId !== activeRun) return;
    const text: Record<RunEvent["status"], string> = {
      running: "Running on the robot…",
      finished: `Finished in ${e.seconds?.toFixed(1)} s.`,
      stopped: `Stopped after ${e.seconds?.toFixed(1)} s.`,
      faulted: `The robot stopped: ${e.detail ?? "fault"}.`,
      refused: `The bridge refused the run: ${e.detail}.`,
    };
    if (e.status !== "running") activeRun = null;
    if (e.status === "faulted" || e.status === "refused") toast(text[e.status], "bad");
    else if (e.status !== "running") toast(text[e.status]);
    renderResult(text[e.status]);
  }

  // ---- Result panel ---------------------------------------------------------------------
  function renderResult(note?: string) {
    const parts: Node[] = [];
    if (note) parts.push(h("p", { class: "result__note" }, note));
    if (current) {
      const { plan, program } = current;
      parts.push(h("p", { class: "result__reply" }, plan.reply));
      const issues = saved ? saved.issues : program.issues;
      if (issues.length) {
        parts.push(
          h("div", { class: "issues" }, h("strong", {}, "The simulator found problems:"), h("ul", {}, ...issues.map((i) => h("li", {}, describeIssue(i as never, plan.language))))),
        );
      } else {
        parts.push(h("p", { class: "ok" }, `Simulation passed: ${plan.steps.length} steps, ${program.cycleTime.toFixed(1)} s, no collisions.`));
      }
      if (plan.playground) parts.push(h("p", { class: "muted" }, "This plan uses playground moves (throws, juggling, towers). It's simulation only and can't run on a robot."));

      const replay = h("button", { type: "button", class: "btn btn--small btn--outline" }, "Replay");
      replay.addEventListener("click", simulate);
      const actions = h("div", { class: "result__actions" }, replay);
      if (!canOperate()) actions.append(h("span", { class: "muted" }, "Viewers can't save or run programs."));
      else if (!saved) {
        const saveBtn = h("button", { type: "button", class: "btn btn--small btn--light" }, "Save program");
        saveBtn.disabled = Boolean(program.issues.length || plan.playground);
        saveBtn.addEventListener("click", () => void save(saveBtn));
        actions.append(saveBtn);
      } else {
        const r = app.robots.find((x) => x.id === robotId);
        const run = h("button", { type: "button", class: "btn btn--small btn--signal" }, r ? `Approve and run on ${r.name}` : "Add a robot to run this");
        run.disabled = Boolean(!r || !r.bridge_user || saved.issues.length || activeRun);
        run.addEventListener("click", () => void approveAndRun(run));
        actions.append(run);
        if (r && !r.bridge_user) actions.append(h("span", { class: "muted" }, "Pair a bridge with this robot first."));
      }
      parts.push(actions);
    } else if (!note) {
      parts.push(h("p", { class: "muted" }, "Describe a task for this cell. The planner turns it into steps, the simulator checks every move, and nothing reaches a robot until someone approves it."));
    }
    result.replaceChildren(...parts);
  }

  async function loadRecent() {
    let q = db.from("programs").select("id, instruction, plan, issues, cycle_seconds, created_at, cell_id").eq("org_id", app.org!.id).order("created_at", { ascending: false }).limit(8);
    q = cellId ? q.eq("cell_id", cellId) : q.is("cell_id", null);
    const { data } = await q;
    const rows = (data ?? []) as SavedProgram[];
    recent.replaceChildren(
      ...(rows.length
        ? rows.map((p) =>
            h(
              "button",
              {
                type: "button",
                class: "recent__item",
                onclick: () => {
                  start = showCell(cellDef());
                  try {
                    current = { plan: p.plan, program: buildProgram(p.plan, start), instruction: p.instruction };
                    saved = p;
                    input.value = p.instruction;
                    simulate();
                  } catch (e) {
                    toast(errorText(e), "bad");
                  }
                },
              },
              h("span", {}, p.instruction),
              h("span", { class: "muted" }, `${when(p.created_at)} · ${Number(p.cycle_seconds).toFixed(0)} s${p.issues.length ? " · has problems" : ""}`),
            ),
          )
        : [h("p", { class: "muted" }, "Saved programs for this cell appear here.")]),
    );
  }

  resetCell();
  void loadRecent();
}
