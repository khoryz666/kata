import "./gate.ts";
import "../styles/base.css";
import "../styles/site.css";
import "../styles/studio.css";
import { orbDots } from "../shared/orb.ts";
import { initConsent } from "../site/consent.ts";
import { SPEED_LIMITS, validatePlan, type Plan } from "../shared/plan.ts";
import { checkCommand, type DesktopCommand, type PlayCell } from "../shared/desktop.ts";
import { handleDesktopCommands } from "../app/desktop.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, LOCATION_BY_ID, validateCell, type CellDefinition } from "./cell.ts";
import { APP_SCREENS, LOCKED, isDemo, type LockedFeature } from "./demo.ts";
import { db } from "../app/supabase.ts";
import { userMenu } from "../app/usermenu.ts";
import { BENCH_EXAMPLES, EXAMPLES, SPEECH_LANG, UI } from "./i18n.ts";
import type { Joints, Pose } from "./kinematics.ts";
import { HOME_JOINTS, buildProgram, describeIssue, endOf, stepEnd, type Program } from "./motion.ts";
import { planChecked, plannerMode, type Checked, type PlannerMode } from "./planner.ts";
import { planRows, programNotes } from "./plantext.ts";
import { initPhysics } from "./physics.ts";
import { Player } from "./player.ts";
import { BELT_SPEED, Tally, endlessLoop, feedSources } from "./production.ts";
import { CellScene, type CameraView } from "./scene.ts";
import { listen, speechSupported } from "./speech.ts";
import { UNDO, planUndo } from "./undo.ts";
import { toURScript } from "./urscript.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const els = {
  log: $("log"),
  program: $("program"),
  steps: $("steps"),
  script: $("script"),
  json: $("json"),
  run: $<HTMLButtonElement>("run"),
  approve: $<HTMLButtonElement>("approve"),
  approveHint: $<HTMLElement>("approve-hint"),
  copy: $<HTMLButtonElement>("copy"),
  examples: $("examples"),
  composer: $<HTMLFormElement>("composer"),
  input: $<HTMLTextAreaElement>("instruction"),
  send: $<HTMLButtonElement>("send"),
  mic: $<HTMLButtonElement>("mic"),
  mode: $("mode"),
  play: $<HTMLButtonElement>("play"),
  playIcon: document.getElementById("play-icon")!,
  scrub: $<HTMLInputElement>("scrub"),
  time: $("time"),
  rate: $<HTMLButtonElement>("rate"),
  reset: $<HTMLButtonElement>("reset"),
  statsPanel: $("stats"),
  kpis: $("kpis"),
  kpi: { rate: $("kpi-rate"), done: $("kpi-done"), rejected: $("kpi-rejected"), pallets: $("kpi-pallets") },
  safety: $("safety"),
  io: $("io-chip"),
  follow: $<HTMLButtonElement>("tool-follow"),
  vision: $<HTMLButtonElement>("tool-vision"),
  labels: $<HTMLButtonElement>("tool-labels"),
  person: $<HTMLButtonElement>("tool-person"),
  stats: {
    reach: $("stat-reach"),
    collisions: $("stat-collisions"),
    speed: $("stat-speed"),
    cycle: $("stat-cycle"),
  },
};

const scene = new CellScene($("canvas"));
let state = CellState.initial();
scene.syncObjects(state);
scene.setRobot(HOME_JOINTS, 0.24);

/** Asked once at start-up; requests sent before it answers wait for it. */
const modeReady: Promise<PlannerMode> = plannerMode();
let busy = false;
let player: Player | null = null;
/** The plan step the player is on, for Claude's view of the window. */
let shownStep: number | null = null;
let current: { plan: Plan; program: Program; instruction: string; start: CellState; script: string } | null = null;
let stopListening: (() => void) | null = null;
// The cell as it was before the last plan that ran, for "undo".
let lastBefore: CellState | null = null;
// The cell as it was before the last change made to it by language, for "undo".
let lastCell: { def: CellDefinition; state: CellState; key: string } | null = null;
// The cell on screen: one of the built-in ones, or one built or changed by language.
let cell: CellDefinition = DEFAULT_CELL;
const touch = matchMedia("(pointer: coarse)").matches;
const history: { role: "user" | "assistant"; text: string }[] = [];
// A program that loops for ever, played one pass at a time: the loop, the tally, and where the arm is.
let live: { again: Plan; tally: Tally; at?: { pose: Pose; joints: Joints } } | null = null;
let stopRequested = false;
const STOP = /^\s*(stop|halt|stop production|berhenti|hentikan)\b|^\s*(停止|停)/i;

// Render loop
let last = performance.now();
requestAnimationFrame(function frame(now: number) {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  // Speed-and-separation monitoring scales the arm's speed when a person comes close.
  player?.tick(dt * scene.safety.factor);
  updateTimeline();
  updateForce();
  scene.render(dt);
  updateTcp();
  updateSafety();
  updateSignal();
  requestAnimationFrame(frame);
});

// Lets the clip recorder frame shots during development; stripped from production builds.
if (import.meta.env.DEV) Object.assign(window, { __studio: { scene } });

// Conversation
function addUser(text: string): void {
  const el = document.createElement("div");
  el.className = "msg-user";
  el.textContent = text;
  els.log.append(el);
  scrollLog();
}

function addBot(text: string, opts: { tag?: string; warn?: boolean; thinking?: boolean } = {}): HTMLElement {
  const el = document.createElement("div");
  el.className = "msg-bot";
  const who = document.createElement("div");
  who.className = "who";
  who.textContent = "Kata";
  if (opts.tag) {
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = opts.tag;
    who.append(tag);
  }
  const body = document.createElement("div");
  body.textContent = text;
  if (opts.warn) body.className = "msg-warn";
  if (opts.thinking) {
    body.className = "thinking-row";
    body.prepend(orbDots());
  }
  el.append(who, body);
  els.log.append(el);
  scrollLog();
  return el;
}

function scrollLog(): void {
  els.log.scrollTop = els.log.scrollHeight;
}

// The open cell ("demo" is cell 1, "bench" the UR3e bench): the greeting, reset text and examples follow it.
let cellKey = "demo";
const onBench = () => cellKey === "bench";
const greeting = () => UI[onBench() ? "benchGreeting" : "greeting"];

// The prompt, the demo banner and the examples for the open cell.
function renderChrome(): void {
  els.input.placeholder = UI.placeholder;
  if (isDemo) renderDemoBanner();
  els.examples.replaceChildren(
    ...(onBench() ? BENCH_EXAMPLES : EXAMPLES).map((text) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.title = text;
      b.addEventListener("click", () => send(text));
      return b;
    }),
  );
}

// Public demo: a slim banner pointing to sign-in.
// Everything the product does, in the Studio. Signed in, the app's screens are links; in the
// demo they, the live robot, saving and approving are shown greyed with a lock, and a click
// says what each does.
const lockNote = document.createElement("div");
lockNote.className = "lock-note";
lockNote.setAttribute("role", "dialog");
lockNote.hidden = true;
document.body.append(lockNote);
let lockAnchor: HTMLElement | null = null;

const LOCK_ICON =
  '<svg class="lock" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="7" width="10" height="8" rx="1.5" fill="currentColor"/><path d="M5 7V5a3 3 0 0 1 6 0v2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';

function explain(feature: LockedFeature, anchor: HTMLElement): void {
  if (!lockNote.hidden && lockAnchor === anchor) return closeNote();
  const { title, text } = LOCKED[feature];
  const heading = document.createElement("strong");
  heading.textContent = title;
  const body = document.createElement("p");
  body.textContent = text;
  const link = document.createElement("a");
  link.href = "/app";
  link.textContent = "Sign in to use it";
  lockNote.replaceChildren(heading, body, link);
  lockNote.setAttribute("aria-label", title);
  lockNote.hidden = false;
  lockAnchor = anchor;
  // Under the control, or above it when there's no room (the footer buttons).
  const r = anchor.getBoundingClientRect();
  const w = lockNote.offsetWidth;
  const hgt = lockNote.offsetHeight;
  const left = Math.max(8, Math.min(r.left, innerWidth - w - 8));
  const top = r.bottom + 8 + hgt < innerHeight ? r.bottom + 8 : Math.max(8, r.top - hgt - 8);
  Object.assign(lockNote.style, { left: `${left}px`, top: `${top}px` });
}

function closeNote(): void {
  lockNote.hidden = true;
  lockAnchor = null;
}
document.addEventListener("click", (e) => {
  if (!lockNote.hidden && !lockNote.contains(e.target as Node) && !(e.target as HTMLElement).closest(".locked")) closeNote();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !lockNote.hidden) {
    lockAnchor?.focus();
    closeNote();
  }
});
addEventListener("resize", closeNote);

/** Marks a control as not in the demo: greyed, a lock, and a note on click. */
function lock(el: HTMLElement, feature: LockedFeature): HTMLElement {
  el.classList.add("locked");
  el.setAttribute("aria-disabled", "true");
  el.title = `${LOCKED[feature].title}: sign in to use it`;
  el.insertAdjacentHTML("beforeend", LOCK_ICON);
  el.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    explain(feature, el);
  });
  return el;
}

function button(text: string, className: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = text;
  return b;
}

function renderFeatures(): void {
  // The same person's menu as the app; the demo has a way in instead.
  const barActions = document.querySelector<HTMLElement>(".bar-actions")!;
  if (isDemo) {
    const signIn = document.createElement("a");
    signIn.className = "btn btn-ink bar-signin";
    signIn.href = "/app";
    signIn.textContent = "Sign in";
    barActions.append(signIn);
  } else {
    void db.auth.getSession().then(({ data }) => {
      const email = data.session?.user.email;
      if (!email) return;
      barActions.append(
        userMenu({
          email,
          links: [
            { label: "Open the app", href: "/app" },
            {
              label: "Sign out",
              onClick: () =>
                void db.auth.signOut().then(() => {
                  location.href = "/app";
                }),
            },
          ],
        }),
      );
    });
  }

  const nav = $("bar-nav");
  for (const screen of APP_SCREENS) {
    if (isDemo) nav.append(lock(button(LOCKED[screen.id].title, "bar-nav__item"), screen.id));
    else {
      const a = document.createElement("a");
      a.className = "bar-nav__item";
      a.href = screen.href;
      a.textContent = LOCKED[screen.id].title;
      nav.append(a);
    }
  }
  if (!isDemo) return;

  // Simulation is what the demo has; the live robot is for your own arm.
  const show = $("show-group");
  const sim = button("Simulation", "view");
  sim.setAttribute("aria-pressed", "true");
  show.append(sim, lock(button("Live robot", "view"), "live"));
  show.hidden = false;

  const own = document.createElement("option");
  own.disabled = true;
  own.textContent = "Your own cells · sign in";
  cellPick.append(own);

  // The demo downloads the script; saving and approving a run are for a workspace.
  els.approve.textContent = "Download URScript";
  els.approve.classList.remove("btn-signal");
  const lockedActions = $("locked-actions");
  lockedActions.append(lock(button("Save program", "btn"), "save"), lock(button("Approve and run", "btn"), "approve"));
  lockedActions.hidden = false;
}

function renderDemoBanner(): void {
  const banner = $("demo-banner");
  banner.hidden = false;
  banner.querySelector(".demo-banner__text")!.textContent = UI.demoBanner;
  banner.querySelector("a")!.textContent = UI.demoSignIn;
}

// Planning and simulation
async function send(instruction: string): Promise<void> {
  instruction = instruction.trim();
  if (!instruction || busy) return;
  busy = true;
  els.send.disabled = true;
  els.input.value = "";
  autosize();
  addUser(instruction);
  // On phones, drop the keyboard so the simulation is in view.
  if (touch) els.input.blur();
  const done = () => {
    busy = false;
    els.send.disabled = false;
  };

  if (live) {
    if (STOP.test(instruction)) {
      stopRequested = true;
      addBot(UI.stopping);
    } else addBot(UI.busy);
    return done();
  }

  const start = state.clone();
  let result: Checked;
  if (UNDO.test(instruction)) {
    if (lastCell) {
      // The last thing done was a change to the cell itself: put the cell back.
      const back = lastCell;
      lastCell = null;
      useCell(back.def, back.state, back.key);
      addBot(UI.cellUndone);
      return done();
    }
    const undo = lastBefore ? planUndo(lastBefore, start) : planUndo(start, start);
    result = { plan: undo, program: undo.steps.length ? buildProgram(undo, start) : null, cell, start, applied: [], refused: [], retries: 0 };
  } else {
    const thinking = addBot(UI.thinking, { thinking: true });
    result = await planChecked(
      { instruction, scene: start.describe(), history: history.slice(-6), ...(current ? { program: current.plan.steps } : {}) },
      await modeReady,
      { cell, state: start, edits: true },
    );
    thinking.remove();
  }
  present(result, instruction, start);
  done();
}

/** Shows a checked plan: the reply, the program and its problems, then plays it. Typed or sent by Claude. start: the cell's contents before it. */
function present(result: Checked, instruction: string, start: CellState): void {
  const { plan: p, program } = result;
  history.push({ role: "user", text: instruction });
  // Nothing came back from the planner: the reply is why, and it should stand out.
  const warn = p.source === "local" && !p.steps.length && !p.cell_edits?.length;

  // The plan changed the cell itself: show the new cell before anything moves in it.
  if (result.applied.length) {
    lastCell = { def: cell, state: start, key: cellKey };
    lastBefore = null;
    useCell(result.cell, result.start, "custom");
  }
  // Nothing it set out to do came off: its own account of the plan would only mislead.
  const nothing = Boolean(p.cell_edits?.length) && !result.applied.length && !program;
  const reply = nothing ? "" : [p.reply, p.question].filter((t) => t && t.trim()).join(" ");
  if (reply) addBot(reply, { warn });
  history.push({ role: "assistant", text: reply });
  if (result.applied.length) addBot(`${UI.cellUpdated} ${result.applied.join(". ")}.`);
  const refused = [...result.refused, ...(p.refused ?? [])];
  if (refused.length) addBot(`${UI.notDone} ${refused.join(". ")}.`, { warn: true });
  if (!program) return;

  const script = toURScript(program, { instruction, generatedAt: new Date() });
  current = { plan: p, program, instruction, start: result.start, script };
  renderProgram();

  if (program.issues.length > 0) {
    addBot(`${UI.blocked} ${program.issues.map((i) => describeIssue(i)).join(" ")}`, { warn: true });
    player = null;
    scene.showPath(null);
    clearTarget();
    setPlayable(false);
    return;
  }
  for (const note of programNotes(p, program)) addBot(note);

  const loop = endlessLoop(p);
  if (loop) {
    // It never ends, so it is played a pass at a time until someone says stop.
    live = { again: loop.again, tally: new Tally() };
    stopRequested = false;
    lastBefore = null;
    els.statsPanel.hidden = true;
    els.kpis.hidden = false;
    els.approve.disabled = true;
    updateKpis();
    scene.startFollow();
    playPass(loop.first);
  } else {
    // The simulated result becomes the cell state the next instruction plans against.
    if (!result.applied.length) lastCell = null;
    lastBefore = result.start;
    state = program.final;
    startPlayer();
  }
}

function startPlayer(): void {
  if (!current) return;
  const { program, start } = current;
  player = new Player(scene, program, start);
  player.onStep = (step) => {
    shownStep = step;
    highlightStep(step);
  };
  player.onEnd = () => {
    scene.stopFollow();
    // Playground stunts stay in simulation: they never become a program for a real arm.
    els.approve.disabled = Boolean(current?.plan.playground);
    els.approveHint.hidden = true;
    addBot(current?.plan.playground ? UI.playground : UI.ready);
  };
  scene.startFollow();
  scene.showPath(program.path);
  setPlayable(true);
  els.approve.disabled = true;
  // Approval waits for the whole run; say so instead of leaving a greyed-out button.
  els.approveHint.textContent = isDemo ? "Watch the full run to download its URScript." : UI.watchToApprove;
  els.approveHint.hidden = Boolean(current.plan.playground);
  player.play();
}

function renderProgram(): void {
  if (!current) return;
  const { plan: p, program, start, script } = current;
  els.program.hidden = false;

  els.steps.replaceChildren(
    ...planRows(p, program, start).map((r) => {
      const li = document.createElement("li");
      li.dataset.step = String(r.step);
      if (r.issue) li.classList.add("issue");
      if (r.depth) li.style.paddingLeft = `${r.depth * 1.1}rem`;
      li.innerHTML = `<span class="n">${r.numbered ? String(r.step + 1).padStart(2, "0") : ""}</span><span class="op">${r.op}</span><span></span>`;
      li.lastElementChild!.textContent = r.detail;
      // Pick a step to see where it ends in the cell.
      li.tabIndex = 0;
      li.addEventListener("click", () => highlightStep(r.step));
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          highlightStep(r.step);
        }
      });
      return li;
    }),
  );

  els.script.textContent = script;
  els.json.textContent = JSON.stringify(
    { reply: p.reply, ...(p.cell_edits ? { cell_edits: p.cell_edits } : {}), steps: p.steps, max_speed_mm_s: p.max_speed_mm_s, planner: p.source },
    null,
    2,
  );

  const reachOk = !program.issues.some((i) => i.kind === "reach");
  setStat(els.stats.reach, reachOk ? "All in reach" : "Out of reach", reachOk);
  setStat(els.stats.collisions, String(program.collisions), program.collisions === 0);
  setStat(els.stats.speed, `${program.speed} mm/s`);
  setStat(els.stats.cycle, `${program.cycleTime.toFixed(1)} s`);
}

function setStat(el: HTMLElement, text: string, ok?: boolean, idle = false): void {
  el.textContent = text;
  el.className = idle ? "idle" : ok === undefined ? "" : ok ? "ok" : "bad";
}

function highlightStep(step: number | null): void {
  let label = "";
  els.steps.querySelectorAll("li").forEach((li) => {
    const active = step !== null && li.dataset.step === String(step);
    li.classList.toggle("active", active);
    if (active) {
      revealInList(li);
      const n = li.querySelector(".n")?.textContent?.trim();
      const op = li.querySelector(".op")?.textContent?.trim();
      label = [n ? `Step ${Number(n)}` : "", op ?? ""].filter(Boolean).join(" · ");
    }
  });
  const at = step === null ? null : stepTarget(step);
  scene.showTarget(at, label);
  stepLabel = at ? label : "";
}

/** Where a step leaves the tool, in the robot base frame. */
function stepTarget(step: number): [number, number, number] | null {
  return current ? stepEnd(current.program, step) : null;
}

function clearTarget(): void {
  scene.showTarget(null);
  stepLabel = "";
}

// The tool tip's position in the base frame, and the step it is on, under the twin.
let stepLabel = "";
let shownTcp = "";
const tcpEl = $("tcp");
function updateTcp(): void {
  const [x, y, z] = scene.tcpBase();
  const text = `TCP  X ${x.toFixed(1)}  Y ${y.toFixed(1)}  Z ${z.toFixed(1)} mm${stepLabel ? `\n${stepLabel}` : ""}`;
  if (text === shownTcp) return;
  shownTcp = text;
  tcpEl.textContent = text;
}

// Keep the active step visible inside the list without ever scrolling the page.
function revealInList(li: HTMLElement): void {
  const list = els.steps;
  const box = list.getBoundingClientRect();
  const row = li.getBoundingClientRect();
  if (row.top < box.top) list.scrollTop -= box.top - row.top;
  else if (row.bottom > box.bottom) list.scrollTop += row.bottom - box.bottom;
}

// Timeline
function setPlayable(on: boolean): void {
  els.play.disabled = !on;
  els.scrub.disabled = !on;
  els.run.disabled = !on;
}

function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, "0")}:${s.toFixed(1).padStart(4, "0")}`;
}

function updateTimeline(): void {
  if (!player) {
    els.time.textContent = "00:00.0 / 00:00.0";
    els.scrub.value = "0";
    return;
  }
  els.time.textContent = `${fmtTime(player.time)} / ${fmtTime(player.duration)}`;
  if (document.activeElement !== els.scrub) els.scrub.value = String(player.duration > 0 ? Math.round((player.time / player.duration) * 1000) : 1000);
  els.playIcon.setAttribute("d", player.playing ? "M3 2 H6 V12 H3 Z M8 2 H11 V12 H8 Z" : "M3 2 L12 7 L3 12 Z");
  els.play.setAttribute("aria-label", player.playing ? "Pause simulation" : "Play simulation");
}

els.play.addEventListener("click", () => {
  if (!player) return;
  if (player.playing) player.pause();
  else player.play();
});

els.scrub.addEventListener("input", () => {
  if (!player) return;
  player.pause();
  player.seek((Number(els.scrub.value) / 1000) * player.duration);
});

const RATES = [1, 2, 4, 0.5];
els.rate.addEventListener("click", () => {
  const next = RATES[(RATES.indexOf(player?.rate ?? 1) + 1) % RATES.length];
  if (player) player.rate = next;
  els.rate.textContent = `${next}×`;
});

els.run.addEventListener("click", () => {
  if (!player) return;
  player.seek(0);
  player.play();
});

// Program panel
document.querySelectorAll<HTMLButtonElement>(".tabs [role=tab]").forEach((tab) => {
  tab.addEventListener("click", () => showTab(tab.dataset.tab!));
});

function showTab(name: string): void {
  document.querySelectorAll<HTMLButtonElement>(".tabs [role=tab]").forEach((t) => {
    t.setAttribute("aria-selected", String(t.dataset.tab === name));
  });
  els.steps.hidden = name !== "plan";
  els.script.hidden = name !== "script";
  els.json.hidden = name !== "json";
}

els.copy.addEventListener("click", async () => {
  const visible = [els.steps, els.script, els.json].find((el) => !el.hidden);
  if (!visible) return;
  try {
    await navigator.clipboard.writeText(visible.innerText);
    els.copy.textContent = "Copied";
    setTimeout(() => (els.copy.textContent = "Copy"), 1400);
  } catch {
    els.copy.textContent = "Copy failed";
  }
});

els.approve.addEventListener("click", () => {
  if (!current || current.plan.playground) return;
  const blob = new Blob([current.script], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `seventh-axis-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.script`;
  a.click();
  URL.revokeObjectURL(a.href);
  showTab("script");
  addBot(UI.exported);
});

els.reset.addEventListener("click", () => {
  live = null;
  els.kpis.hidden = true;
  els.statsPanel.hidden = false;
  scene.setBelt(0);
  player = null;
  current = null;
  state = CellState.initial();
  lastBefore = null;
  scene.syncObjects(state);
  scene.setMachine(1, 0, 0);
  scene.setRobot(HOME_JOINTS, 0.24);
  scene.showPath(null);
  clearTarget();
  els.program.hidden = true;
  setPlayable(false);
  for (const el of Object.values(els.stats)) setStat(el, "Not run", undefined, true);
  history.length = 0;
  scene.showTrace(null);
  addBot(UI[onBench() ? "benchReset" : cellKey === "custom" ? "customReset" : "reset"]);
});

// Cell and arm: the UR10e palletising cell, the UR3e bench, or a cell built or changed by
// language ("custom", kept in this browser). The choice is kept in the link (?cell=bench).
const CELLS: Record<string, CellDefinition> = { demo: DEFAULT_CELL, bench: BENCH_CELL };
const CUSTOM_KEY = "kata.cell";
const cellPick = document.querySelector<HTMLSelectElement>("#cell-pick")!;

/** The cell this browser last built by language, if it is still a valid one. */
function storedCell(): CellDefinition | null {
  try {
    return validateCell(JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? "null")).cell;
  } catch {
    return null;
  }
}

function listCustom(def: CellDefinition): void {
  let option = cellPick.querySelector<HTMLOptionElement>('option[value="custom"]');
  if (!option) {
    option = document.createElement("option");
    option.value = "custom";
    cellPick.append(option);
  }
  option.textContent = `${def.name} · ${def.arm ?? "UR10e"} · yours`;
}

/** Puts a cell on screen with these contents, and clears what belonged to the last one. */
function useCell(def: CellDefinition, contents: CellState, key: string): void {
  cell = def;
  cellKey = key;
  if (key === "custom") {
    listCustom(def);
    try {
      localStorage.setItem(CUSTOM_KEY, JSON.stringify(def));
    } catch {
      // Storage blocked: the cell lasts until the page reloads.
    }
  }
  cellPick.value = key;
  state = contents.clone();
  scene.setCell(def, state);
  scene.setRobot(HOME_JOINTS, 0.24);
  scene.showPath(null);
  clearTarget();
  scene.showTrace(null);
  player = null;
  current = null;
  els.program.hidden = true;
  setPlayable(false);
  renderChrome();
  document.querySelector("#arm-chip")!.textContent = `Digital twin · ${def.arm ?? "UR10e"} · simulated`;
  const url = new URL(location.href);
  if (key === "demo") url.searchParams.delete("cell");
  else url.searchParams.set("cell", key);
  window.history.replaceState(null, "", url); // "history" here is the chat
}

function chooseCell(key: string): void {
  const def = key === "custom" ? storedCell() : CELLS[key];
  if (!def) return chooseCell("demo");
  useCell(def, new CellState(def.objects), key);
  lastCell = null;
  els.reset.click();
}
cellPick.addEventListener("change", () => {
  chooseCell(cellPick.value);
  addBot(cellKey === "custom" ? cell.description : greeting());
});
const mine = storedCell();
if (mine) listCustom(mine);
const askedCell = new URLSearchParams(location.search).get("cell");
if (askedCell && askedCell !== "demo") chooseCell(askedCell);

// Flange force readout: the simulated sensor while a program plays, with the last 8 s as a trace.
const ftBox = document.querySelector<HTMLElement>("#ft")!;
const ftValue = document.querySelector<HTMLElement>("#ft-value")!;
const ftNote = document.querySelector<HTMLElement>("#ft-note")!;
const ftTrace = document.querySelector<HTMLCanvasElement>("#ft-trace")!;
const FT_WINDOW = 8;
function updateForce(): void {
  ftBox.hidden = !player;
  if (!player) return;
  const now = player.wrenchAt(player.time);
  ftValue.textContent = `${now.force.toFixed(1)} N`;
  ftNote.textContent = now.note ?? (now.force > 2 ? "Holding" : "Free");
  const g = ftTrace.getContext("2d");
  if (!g) return;
  const { width: w, height: h } = ftTrace;
  const samples = Array.from({ length: 100 }, (_, i) => player!.wrenchAt(Math.max(0, player!.time - FT_WINDOW + (i / 99) * FT_WINDOW)).force);
  const top = Math.max(20, ...samples.map(Math.abs)) * 1.15;
  g.clearRect(0, 0, w, h);
  g.strokeStyle = "rgba(255,255,255,0.12)";
  g.beginPath();
  g.moveTo(0, h - 1);
  g.lineTo(w, h - 1);
  g.stroke();
  g.strokeStyle = "#e6e7e9";
  g.lineWidth = 1.5;
  g.beginPath();
  samples.forEach((f, i) => {
    const x = (i / (samples.length - 1)) * w;
    const y = h - 2 - (Math.max(0, f) / top) * (h - 4);
    if (i) g.lineTo(x, y);
    else g.moveTo(x, y);
  });
  g.stroke();
}

// Composer
function autosize(): void {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(140, els.input.scrollHeight + 2)}px`;
}

els.input.addEventListener("input", autosize);
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(els.input.value);
  }
});
els.composer.addEventListener("submit", (e) => {
  e.preventDefault();
  send(els.input.value);
});

if (speechSupported()) {
  els.mic.hidden = false;
  els.mic.addEventListener("click", () => {
    if (stopListening) {
      stopListening();
      return;
    }
    els.mic.classList.add("listening");
    els.input.placeholder = UI.listening;
    let heard = "";
    stopListening = listen(
      SPEECH_LANG,
      (text) => {
        heard = text;
        els.input.value = text;
        autosize();
      },
      (error) => {
        stopListening = null;
        els.mic.classList.remove("listening");
        els.input.placeholder = UI.placeholder;
        if (error && error !== "aborted" && error !== "no-speech") addBot(UI.micError, { warn: true });
        else if (heard) send(heard);
      },
    );
  });
}

// Production ---------------------------------------------------------------

/** Plays one pass of an endless program from the cell as it is, then the next, until told to stop. */
function playPass(pass: Plan): void {
  if (!live) return;
  const rides = feedSources(state);
  if (rides.length) {
    scene.arrive(
      rides.map((r) => ({ ...r, toX: state.centre(r.id)[0] })),
      BELT_SPEED,
    );
  }
  const begin = state.clone();
  const program = buildProgram(pass, begin, { passes: 1, from: live.at });
  if (program.issues.length > 0) {
    addBot(`${UI.blocked} ${program.issues.map((i) => describeIssue(i)).join(" ")}`, { warn: true });
    return finishLive();
  }
  for (const seg of program.segments) {
    if (seg.kind === "swap") addBot(UI.swap.replace("{pallet}", LOCATION_BY_ID.get(seg.station)?.label ?? seg.station));
  }
  const first = !live.at;
  player = new Player(scene, program, begin, live.at?.joints);
  player.rate = 1.6;
  player.onEnd = () => {
    if (!live) return;
    state = program.final;
    live.tally.add(program);
    live.at = endOf(program, live.at?.joints) ?? live.at;
    updateKpis();
    // The export is the whole checked program; one pass watched is enough to approve it.
    if (first && current) els.approve.disabled = Boolean(current.plan.playground || current.program.issues.length);
    if (stopRequested) finishLive();
    else playPass(live.again);
  };
  scene.showPath(program.path);
  setPlayable(true);
  player.play();
}

function finishLive(): void {
  const run = live;
  live = null;
  if (!run) return;
  const text = UI.productionStop
    .replace("{done}", String(run.tally.placed))
    .replace("{rejected}", String(run.tally.rejected))
    .replace("{pallets}", String(run.tally.swaps))
    .replace("{rate}", String(run.tally.perHour));
  addBot(text);
  history.push({ role: "assistant", text });
  // Back to home from wherever the last pass ended.
  const begin = state.clone();
  const home = buildProgram({ reply: "", question: null, steps: [{ op: "home" }], max_speed_mm_s: 500, source: "local" }, begin, { from: run.at });
  player = new Player(scene, home, begin, run.at?.joints);
  player.onEnd = () => scene.stopFollow();
  scene.showPath(home.path);
  player.play();
}

function updateKpis(): void {
  if (!live) return;
  els.kpi.rate.textContent = live.tally.perHour ? String(live.tally.perHour) : "0";
  els.kpi.done.textContent = String(live.tally.placed);
  els.kpi.rejected.textContent = String(live.tally.rejected);
  els.kpi.pallets.textContent = String(live.tally.swaps);
}

// Safety and view tools ----------------------------------------------------

let shownSafety = "";
function updateSafety(): void {
  const s = scene.safety;
  const text = !s.present
    ? ""
    : s.zone === "stop"
      ? `Protective stop · person ${s.distance.toFixed(1)} m`
      : s.zone === "slow"
        ? `Reduced speed 35% · person ${s.distance.toFixed(1)} m`
        : `Full speed · person ${s.distance.toFixed(1)} m away`;
  if (text === shownSafety) return;
  shownSafety = text;
  els.safety.hidden = !text;
  els.safety.textContent = text;
  els.safety.dataset.zone = s.zone;
}

// The signal the program is driving or waiting on, as it plays.
let shownSignal = "";
function updateSignal(): void {
  const g = player?.playing ? player.signal : null;
  const text = !g ? "" : g.wait ? `Waiting for ${g.name}` : `${g.name} ${g.value ? "on" : "off"}`;
  if (text === shownSignal) return;
  shownSignal = text;
  els.io.hidden = !text;
  els.io.textContent = text;
}

const toggle = (button: HTMLButtonElement, apply: (on: boolean) => void) => {
  button.addEventListener("click", () => {
    const on = button.getAttribute("aria-pressed") !== "true";
    button.setAttribute("aria-pressed", String(on));
    apply(on);
  });
};
toggle(els.follow, (on) => {
  scene.follow = on;
  if (on && player?.playing) scene.startFollow();
  else if (!on) scene.stopFollow();
});
toggle(els.vision, (on) => scene.setVision(on));
toggle($<HTMLButtonElement>("tool-reach"), (on) => scene.setReach(on));

// Effects (ambient occlusion, soft shadows, shaded grid): on by default unless the browser
// draws in software; the choice is kept in this browser.
const effectsButton = $<HTMLButtonElement>("tool-effects");
effectsButton.setAttribute("aria-pressed", String(scene.effects));
toggle(effectsButton, (on) => scene.setEffects(on));

// Standard camera views: Iso, Top, Front, Side.
const viewButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-view]")];
for (const button of viewButtons) {
  button.addEventListener("click", () => {
    scene.view(button.dataset.view as CameraView);
    for (const b of viewButtons) b.setAttribute("aria-pressed", String(b === button));
  });
}

// Station names on or off, remembered in this browser; status tags always show.
const LABELS_KEY = "kata.labels";
const showLabels = (on: boolean) => {
  els.labels.setAttribute("aria-pressed", String(on));
  document.querySelector(".cell-labels")?.classList.toggle("no-names", !on);
};
toggle(els.labels, (on) => {
  showLabels(on);
  try {
    localStorage.setItem(LABELS_KEY, on ? "1" : "0");
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
});
try {
  if (localStorage.getItem(LABELS_KEY) === "0") showLabels(false);
} catch {
  // Storage blocked: labels start on.
}
toggle(els.person, (on) => {
  scene.setPerson(on);
  els.person.textContent = on ? "Remove person" : "Add a person";
});

// Keep the composer above the on-screen keyboard where the browser doesn't resize the page for it.
const viewport = window.visualViewport;
if (viewport) {
  const fitKeyboard = () => {
    const covered = Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop);
    document.documentElement.style.setProperty("--keyboard", `${Math.round(covered)}px`);
  };
  viewport.addEventListener("resize", fitKeyboard);
  viewport.addEventListener("scroll", fitKeyboard);
}

// Boot
initConsent();
// Real rigid-body physics for throws; plans fall back to ideal arcs until it has loaded.
void initPhysics();
renderChrome();
renderFeatures();
addBot(greeting());
setPlayable(false);

void modeReady.then((m) => {
  els.mode.textContent = m === "ai" ? "AI planner online" : "AI planner unavailable";
  els.mode.className = `status ${m === "ai" ? "status--twin" : "status--note"}`;
  if (m !== "ai") addBot(isDemo ? UI.demoNoPlanner : UI.noPlanner, { warn: true });
  const q = new URLSearchParams(location.search).get("q");
  if (q) send(q.slice(0, 2000));
});


// Claude driving the Studio from Kata for Windows ----------------------------------------
// The desktop app passes on commands from Claude (src/shared/desktop.ts). They only show:
// a plan plays in the simulator as if typed here, never on a robot, and approving stays a
// person's job in Kata.

const CLAUDE_CELL = "claude";

/** Lists a cell Claude opened (one from the user's workspace) in the cell picker. */
function listClaudeCell(def: CellDefinition): void {
  let option = cellPick.querySelector<HTMLOptionElement>(`option[value="${CLAUDE_CELL}"]`);
  if (!option) {
    option = document.createElement("option");
    option.value = CLAUDE_CELL;
    cellPick.append(option);
  }
  option.textContent = `${def.name} · ${def.arm ?? "UR10e"} · workspace`;
}

/** The cell a command names: built in, sent whole by the connector, or read from the workspace. */
async function cellFor(named: PlayCell): Promise<{ def: CellDefinition; key: string }> {
  if ("definition" in named) {
    if (CELLS[named.key]) return { def: CELLS[named.key], key: named.key };
    const checked = validateCell(named.definition);
    if (!checked.cell) throw new Error(`That cell isn't valid: ${checked.errors.slice(0, 3).join("; ")}.`);
    return { def: { ...checked.cell, name: named.name || checked.cell.name }, key: CLAUDE_CELL };
  }
  if (CELLS[named.id]) return { def: CELLS[named.id], key: named.id };
  const { data, error } = await db.from("cells").select("name, definition").eq("id", named.id).maybeSingle();
  if (error || !data) throw new Error(`No cell ${named.id} in your workspaces.`);
  const checked = validateCell(data.definition);
  if (!checked.cell) throw new Error(`Cell ${data.name} isn't valid any more: fix it in Kata first.`);
  return { def: { ...checked.cell, name: data.name }, key: CLAUDE_CELL };
}

/** Where step n (from 1) begins on the timeline, in seconds. */
function stepTime(program: Program, n: number): number | null {
  let t = 0;
  for (const seg of program.segments) {
    if (seg.step === n - 1) return t;
    t += seg.duration;
  }
  return null;
}

/** What the Studio shows now, for Claude. */
function studioStatus(): Record<string, unknown> {
  const steps = current ? planRows(current.plan, current.program, current.start).filter((r) => r.numbered).length : 0;
  return {
    page: "studio",
    cell: { key: cellKey, name: cell.name, arm: cell.arm ?? "UR10e" },
    plan: current
      ? {
          instruction: current.instruction,
          steps,
          clean: !current.program.issues.length,
          problems: current.program.issues.map((i) => describeIssue(i)),
          cycle_time_s: Number(current.program.cycleTime.toFixed(1)),
        }
      : null,
    playing: Boolean(player?.playing),
    time_s: player ? Number(player.time.toFixed(1)) : 0,
    duration_s: player ? Number(player.duration.toFixed(1)) : 0,
    step: shownStep === null ? null : shownStep + 1,
    rate: player?.rate ?? 1,
    production: live ? { placed: live.tally.placed, rejected: live.tally.rejected, per_hour: live.tally.perHour } : null,
    busy,
  };
}

async function playFromClaude(c: Extract<DesktopCommand, { kind: "play" }>): Promise<Record<string, unknown>> {
  if (busy) throw new Error("The Studio is planning something the user typed; try again in a moment.");
  let named = c.cell;
  let steps = c.steps;
  let speed = c.max_speed_mm_s;
  let instruction = c.instruction;
  if (c.program_id) {
    const { data, error } = await db.from("programs").select("instruction, plan, cell_id").eq("id", c.program_id).maybeSingle();
    if (error || !data) throw new Error(`No program ${c.program_id} in your workspaces.`);
    const plan = (data.plan ?? {}) as { steps?: unknown[]; max_speed_mm_s?: number };
    named = { id: (data.cell_id as string | null) ?? "demo" };
    steps = plan.steps ?? [];
    speed = plan.max_speed_mm_s;
    instruction = instruction || (data.instruction as string);
  }
  if (!named || !steps?.length) throw new Error("Nothing to play: the plan has no steps.");
  const { def, key } = await cellFor(named);

  // A fresh cell for the plan, as the Studio's reset leaves it.
  live = null;
  stopRequested = false;
  els.kpis.hidden = true;
  els.statsPanel.hidden = false;
  scene.setBelt(0);
  scene.setMachine(1, 0, 0);
  if (key === CLAUDE_CELL) listClaudeCell(def);
  useCell(def, new CellState(def.objects), key);
  lastBefore = null;
  lastCell = null;
  history.length = 0;
  shownStep = null;

  addBot(`From your conversation with Claude: ${instruction}`, { tag: "Claude" });
  const start = state.clone();
  const plan = validatePlan({ reply: "", question: null, steps, max_speed_mm_s: speed ?? SPEED_LIMITS.default }, start.describe(), "ai");
  const program = plan.steps.length ? buildProgram(plan, start) : null;
  present({ plan, program, cell: def, start, applied: [], refused: [], retries: 0 }, instruction, start);
  return studioStatus();
}

handleDesktopCommands(async (raw) => {
  const c = checkCommand(raw);
  if (typeof c === "string") return { ok: false, error: c };
  if (c.kind === "play") return { ok: true, result: await playFromClaude(c) };
  if (c.kind === "playback") {
    if (!player || !current) return { ok: false, error: "Nothing is loaded in the Studio: play a plan first." };
    if (c.rate !== undefined) {
      player.rate = c.rate;
      els.rate.textContent = `${c.rate}×`;
    }
    if (c.action === "play") player.play();
    else if (c.action === "pause") player.pause();
    else if (c.action === "restart") {
      player.seek(0);
      player.play();
    } else {
      const t = stepTime(current.program, c.step!);
      if (t === null) return { ok: false, error: `The plan has no step ${c.step}.` };
      player.pause();
      player.seek(t + 0.01);
    }
    return { ok: true, result: studioStatus() };
  }
  return { ok: true, result: studioStatus() };
});
