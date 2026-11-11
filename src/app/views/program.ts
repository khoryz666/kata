// Program: say what the robot should do, watch the simulation, save it, and an
// operator approves it to run on a robot. The 3D view switches to the live robot
// once it's running, and Stop is always one click away.

import type { Plan } from "../../shared/plan.ts";
import { CellState, DEFAULT_CELL, feedConveyor, type CellDefinition } from "../../studio/cell.ts";
import type { Color } from "../../shared/plan.ts";
import { HOME_JOINTS, buildProgram, describeIssue, type Program } from "../../studio/motion.ts";
import { planChecked, plannerMode, type PlannerMode } from "../../studio/planner.ts";
import { planRows, programNotes } from "../../studio/plantext.ts";
import { Player } from "../../studio/player.ts";
import { toURScript } from "../../studio/urscript.ts";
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

  /** What's in the cell now: starts as its layout, changes as runs finish and boxes are fed. */
  let cellNow: CellState = CellState.initial();
  /** The state the current program was planned from. */
  let start: CellState = cellNow.clone();
  let current: { plan: Plan; program: Program; instruction: string; start: CellState; left?: string[] } | null = null;
  /** The plan list on screen, so the step being simulated can be marked in it. */
  let stepList: HTMLElement | null = null;
  let saved: SavedProgram | null = null;
  let player: Player | null = null;
  let view: "sim" | "live" = "sim";
  let activeRun: string | null = null;

  // ---- Layout ---------------------------------------------------------------
  const canvasBox = h("div", { class: "workspace__stage" });
  const scene = stage(canvasBox);
  const chip = h("span", { class: "chip" });
  const viewToggle = h("button", { type: "button", class: "chip chip--button" });
  // Stops the program over the network. Not an emergency stop: that's the hardware e-stop at the cell.
  const stopBtn = h(
    "button",
    { type: "button", class: "stop", "aria-label": "Stop the program. Not an emergency stop." },
    h("span", { class: "stop__label" }, "Stop program"),
    h("span", { class: "stop__note" }, "Not an emergency stop"),
  );
  canvasBox.append(h("div", { class: "workspace__overlay" }, chip, viewToggle), stopBtn);

  const cellSelect = h("select", { "aria-label": "Cell" });
  const robotSelect = h("select", { "aria-label": "Robot" });
  const input = h("textarea", { rows: 3, maxlength: 2000, placeholder: 'e.g. "Stack the red boxes on pallet A, three high" or "Susun kotak merah atas palet A"' });
  const planBtn = h("button", { type: "submit", class: "btn btn--small btn--signal" }, "Plan it");
  const result = h("div", { class: "result" });
  const cellBar = h("div", { class: "cellbar" });
  const recent = h("div", { class: "recent" });

  const side = h(
    "aside",
    { class: "workspace__side" },
    h("div", { class: "pickers" }, h("label", {}, h("span", {}, "Cell"), cellSelect), h("label", {}, h("span", {}, "Robot"), robotSelect)),
    cellBar,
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
        const ft = s.ft && !r.simulated ? ` · ${Math.hypot(s.ft[0], s.ft[1], s.ft[2]).toFixed(0)} N at the flange` : "";
        chip.textContent = `${r.name} · ${safety ?? (s.playing ? "running a program" : (modes[s.mode] ?? s.mode.toLowerCase()))}${ft}`;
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
    toast("Program stop sent. In an emergency, use the e-stop at the cell.");
  });

  // ---- Planning and simulation ---------------------------------------------------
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
        mode ?? "offline",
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

  function markStep(step: number | null) {
    stepList?.querySelectorAll("li").forEach((li) => {
      const active = step !== null && li.dataset.step === String(step);
      li.classList.toggle("active", active);
      // Keep it in view inside the list without scrolling the page.
      if (active && stepList) {
        const top = li.offsetTop - stepList.offsetTop;
        if (top < stepList.scrollTop || top + li.offsetHeight > stepList.scrollTop + stepList.clientHeight) stepList.scrollTop = top - stepList.clientHeight / 2;
      }
    });
  }

  function simulate() {
    if (!current) return;
    setView("sim");
    player = new Player(scene, current.program, current.start);
    player.onStep = markStep;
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
        objects: [...current!.start.objects.values()],
      });
      saved = { ...program, plan: current!.plan, cell_id: cellId };
      toast(program.issues.length ? "Saved, but the server's simulation found problems" : "Saved. Ready for approval.");
      renderResult();
      void loadRecent();
    });
  }

  /** Whether the bridge has said anything about the active run yet. */
  let answered = false;

  async function approveAndRun(button: HTMLButtonElement) {
    const r = app.robots.find((x) => x.id === robotId);
    if (!saved || !r) return;
    const ok = confirm(
      `Run "${saved.instruction}" on ${r.name}?\n\nYou are approving this exact program, as simulated. It starts only when someone at the bridge PC, at the cell, confirms it there.`,
    );
    if (!ok) return;
    await busy(button, "Approving…", async () => {
      const { run } = await api<{ run: { id: string } }>("approve", { programId: saved!.id, robotId });
      activeRun = run.id;
      answered = false;
      await sendRun(run.id);
      setView("live");
      toast("Approved. Confirm the start at the bridge PC.");
      renderResult("Waiting for the bridge…");
      // If the bridge never answers (not even to say it's waiting for confirmation), say so.
      setTimeout(() => {
        if (activeRun === run.id && !answered && !live.state?.playing) renderResult("The bridge hasn't answered. Is it online? The approval expires after 5 minutes.");
      }, 12_000);
    });
  }

  function onRunEvent(e: RunEvent) {
    if (e.runId !== activeRun) return;
    answered = true;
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

  // ---- Result panel ---------------------------------------------------------------------
  function renderResult(note?: string, extra?: Node) {
    const parts: Node[] = [];
    stepList = null;
    if (note) parts.push(h("p", { class: "result__note" }, note));
    if (extra) parts.push(extra);
    if (current) {
      const { plan, program } = current;
      parts.push(h("p", { class: "result__reply" }, plan.reply));
      if (current.left?.length) parts.push(h("div", { class: "warn" }, h("strong", {}, "Part of that I couldn't do:"), h("ul", {}, ...current.left.map((t) => h("li", {}, t)))));
      const issues = saved ? saved.issues : program.issues;
      if (issues.length) {
        parts.push(
          h("div", { class: "issues" }, h("strong", {}, "The simulator found problems:"), h("ul", {}, ...issues.map((i) => h("li", {}, describeIssue(i as never, plan.language))))),
        );
      } else {
        parts.push(h("p", { class: "ok" }, `Simulation passed: ${plan.steps.length} steps, ${program.cycleTime.toFixed(1)} s, no collisions.`));
        // Slowed moves, detours, and how a loop will be written for the controller.
        for (const text of programNotes(plan, program, plan.language)) parts.push(h("p", { class: "muted" }, text));
      }

      // The plan, step by step, and the program the controller would get.
      stepList = h(
        "ol",
        { class: "steps mono plan-steps" },
        ...planRows(plan, program, current.start).map((r) => {
          const li = h("li", { class: r.issue ? "issue" : "" }, h("span", { class: "n" }, r.numbered ? String(r.step + 1).padStart(2, "0") : ""), h("span", { class: "op" }, r.op), h("span", {}, r.detail));
          li.dataset.step = String(r.step);
          if (r.depth) li.style.paddingLeft = `${r.depth * 1.1}rem`;
          return li;
        }),
      );
      parts.push(stepList);
      if (!plan.playground) {
        const script = h("pre", { class: "code mono plan-script" });
        const box = h("details", { class: "plan-details" }, h("summary", {}, "URScript"), script, h("p", { class: "muted" }, "A preview. The script that gets approved is written by the server from this same plan."));
        // Written only when someone looks: a long loop's script is a lot of text.
        box.addEventListener("toggle", () => {
          if (box.open && !script.textContent) script.textContent = toURScript(program, { instruction: current!.instruction, generatedAt: new Date() });
        });
        parts.push(box);
      }
      if (plan.playground) parts.push(h("p", { class: "muted" }, "This plan uses playground moves (throws, juggling, towers). It's simulation only and can't run on a robot."));

      const replay = h("button", { type: "button", class: "btn btn--small btn--outline" }, "Replay");
      replay.addEventListener("click", simulate);
      const keep = h("button", { type: "button", class: "btn btn--small btn--outline", title: "Plan the next task from the end of this one" }, "Keep this result");
      keep.addEventListener("click", () => {
        keepResult();
        toast("The next plan starts from the end of this one");
      });
      const actions = h("div", { class: "result__actions" }, replay, program.issues.length ? null : keep);
      if (!canOperate()) actions.append(h("span", { class: "muted" }, "Viewers can't save or run programs."));
      else if (!saved) {
        const saveBtn = h("button", { type: "button", class: "btn btn--small btn--light" }, "Save program");
        saveBtn.disabled = Boolean(program.issues.length || plan.playground);
        saveBtn.addEventListener("click", () => void save(saveBtn));
        actions.append(saveBtn);
      } else {
        const r = app.robots.find((x) => x.id === robotId);
        const cellArm = cellDef().arm ?? "UR10e";
        const wrongArm = Boolean(r && r.model !== cellArm);
        const run = h("button", { type: "button", class: "btn btn--small btn--signal" }, r ? `Approve and run on ${r.name}` : "Add a robot to run this");
        run.disabled = Boolean(!r || !r.bridge_user || saved.issues.length || activeRun || wrongArm);
        run.addEventListener("click", () => void approveAndRun(run));
        actions.append(run);
        if (wrongArm) actions.append(h("span", { class: "muted" }, `This cell is laid out for a ${cellArm}; ${r!.name} is a ${r!.model}.`));
        else if (r && !r.bridge_user) actions.append(h("span", { class: "muted" }, "Pair a bridge with this robot first."));
      }
      parts.push(actions);
    } else if (!note && !extra) {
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
                  start = cellNow.clone();
                  try {
                    current = { plan: p.plan, program: buildProgram(p.plan, start), instruction: p.instruction, start: start.clone() };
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
