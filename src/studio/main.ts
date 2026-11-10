import "./gate.ts";
import "../styles/base.css";
import "../styles/site.css";
import "../styles/studio.css";
import { orbDots } from "../shared/orb.ts";
import { initConsent } from "../site/consent.ts";
import type { Condition, Lang, Plan, Selector, Step } from "../shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, LOCATION_BY_ID, validateCell, type CellDefinition, type ObjectState } from "./cell.ts";
import { isDemo } from "./demo.ts";
import { BENCH_EXAMPLES, EXAMPLES, SPEECH_LANG, UI } from "./i18n.ts";
import type { Joints, Pose } from "./kinematics.ts";
import { HOME_JOINTS, buildProgram, describeIssue, endOf, type Program } from "./motion.ts";
import { planChecked, plannerMode, type Checked, type PlannerMode } from "./planner.ts";
import { initPhysics } from "./physics.ts";
import { Player } from "./player.ts";
import { BELT_SPEED, Tally, endlessLoop, feedSources } from "./production.ts";
import { CellScene } from "./scene.ts";
import { listen, speechSupported } from "./speech.ts";
import { UNDO, planUndo, undoLang } from "./undo.ts";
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

let lang: Lang = "en";
let mode: PlannerMode = "offline";
let busy = false;
let player: Player | null = null;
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
const greeting = () => UI[lang][onBench() ? "benchGreeting" : "greeting"];

// Language
function setLang(next: Lang): void {
  lang = next;
  document.documentElement.lang = next === "ms" ? "ms" : next === "zh" ? "zh" : "en";
  document.querySelectorAll<HTMLButtonElement>(".lang button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.lang === next));
  });
  els.input.placeholder = UI[next].placeholder;
  if (isDemo) renderDemoBanner();
  els.examples.replaceChildren(
    ...(onBench() ? BENCH_EXAMPLES : EXAMPLES)[next].map((text) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = text;
      b.title = text;
      b.addEventListener("click", () => send(text));
      return b;
    }),
  );
}

document.querySelectorAll<HTMLButtonElement>(".lang button").forEach((b) => {
  b.addEventListener("click", () => setLang(b.dataset.lang as Lang));
});

// Public demo: a slim banner pointing to sign-in, in the visitor's language.
function renderDemoBanner(): void {
  const banner = $("demo-banner");
  banner.hidden = false;
  banner.querySelector(".demo-banner__text")!.textContent = UI[lang].demoBanner;
  banner.querySelector("a")!.textContent = UI[lang].demoSignIn;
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
      addBot(UI[lang].stopping);
    } else addBot(UI[lang].busy);
    return done();
  }

  const start = state.clone();
  let result: Checked;
  if (UNDO.test(instruction)) {
    const l = undoLang(instruction, lang);
    if (lastCell) {
      // The last thing done was a change to the cell itself: put the cell back.
      const back = lastCell;
      lastCell = null;
      useCell(back.def, back.state, back.key);
      if (l !== lang) setLang(l);
      addBot(UI[lang].cellUndone);
      return done();
    }
    const undo = lastBefore ? planUndo(lastBefore, start, l) : planUndo(start, start, l);
    result = { plan: undo, program: undo.steps.length ? buildProgram(undo, start) : null, cell, start, applied: [], refused: [], retries: 0 };
  } else {
    const thinking = addBot(UI[lang].thinking, { thinking: true });
    result = await planChecked(
      { instruction, scene: start.describe(), history: history.slice(-6), ...(current ? { program: current.plan.steps } : {}) },
      mode,
      { cell, state: start, edits: true },
      () => {
        if (isDemo) addBot(UI[lang].demoBusy);
      },
    );
    thinking.remove();
  }
  const { plan: p, program } = result;
  history.push({ role: "user", text: instruction });
  if (p.language !== lang) setLang(p.language);
  const tag = p.source === "offline" ? "offline planner" : undefined;

  // The plan changed the cell itself: show the new cell before anything moves in it.
  if (result.applied.length) {
    lastCell = { def: cell, state: start, key: cellKey };
    lastBefore = null;
    useCell(result.cell, result.start, "custom");
  }
  // Nothing it set out to do came off: its own account of the plan would only mislead.
  const nothing = Boolean(p.cell_edits?.length) && !result.applied.length && !program;
  const reply = nothing ? "" : [p.reply, p.question].filter((t) => t && t.trim()).join(" ");
  if (reply) addBot(reply, { tag });
  history.push({ role: "assistant", text: reply });
  if (result.applied.length) addBot(`${UI[lang].cellUpdated} ${result.applied.join(". ")}.`);
  const refused = [...result.refused, ...(p.refused ?? [])];
  if (refused.length) addBot(`${UI[lang].notDone} ${refused.join(". ")}.`, { warn: true });
  if (!program) return done();

  const script = toURScript(program, { instruction, generatedAt: new Date() });
  current = { plan: p, program, instruction, start: result.start, script };
  renderProgram();

  if (program.issues.length > 0) {
    addBot(`${UI[lang].blocked} ${program.issues.map((i) => describeIssue(i, lang)).join(" ")}`, { warn: true });
    player = null;
    scene.showPath(null);
    setPlayable(false);
    return done();
  }
  if (p.source === "ai" && program.notes.includes("fragile_slow")) addBot(UI[lang].fragileSlow);
  if (program.notes.includes("speed_capped")) addBot(UI[lang].speedCapped);
  if (program.notes.includes("rerouted")) addBot(UI[lang].rerouted);
  if (program.loop) {
    const key = program.loop.routed ? "loopRouted" : program.loop.periodic ? "loopExact" : program.notes.includes("route_unmapped") ? "loopNeedsInputs" : "loopPasses";
    addBot(UI[lang][key].replace("{n}", String(program.loop.passes)));
  }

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
  done();
}

function startPlayer(): void {
  if (!current) return;
  const { program, start } = current;
  player = new Player(scene, program, start);
  player.onStep = highlightStep;
  player.onEnd = () => {
    scene.stopFollow();
    // Playground stunts stay in simulation: they never become a program for a real arm.
    els.approve.disabled = Boolean(current?.plan.playground);
    els.approveHint.hidden = true;
    addBot(current?.plan.playground ? UI[lang].playground : UI[lang].ready);
  };
  scene.startFollow();
  scene.showPath(program.path);
  setPlayable(true);
  els.approve.disabled = true;
  // Approval waits for the whole run; say so instead of leaving a greyed-out button.
  els.approveHint.textContent = UI[lang].watchToApprove;
  els.approveHint.hidden = Boolean(current.plan.playground);
  player.play();
}

const selectorText = (sel: Selector | undefined): string => {
  const s = sel ?? {};
  const what = [s.condition === "damaged" ? "damaged" : "", s.fragile ? "fragile" : "", s.state ?? "", s.color ?? "", (s.kind ?? "part").replace(/_/g, " ")].filter(Boolean).join(" ");
  return s.at ? `${what} · ${LOCATION_BY_ID.get(s.at)?.label.toLowerCase() ?? s.at}` : what;
};

function conditionText(c: Condition): string {
  const label = (id?: string) => (id ? LOCATION_BY_ID.get(id)?.label.toLowerCase() ?? id : "");
  const text =
    c.type === "input" ? `${c.signal} is ${c.is === false ? "off" : "on"}`
    : c.type === "count" ? `${selectorText(c.select)} count ${c.cmp ?? ">="} ${c.value ?? 1}`
    : c.type === "full" ? `${label(c.station)} is full`
    : c.type === "empty" ? `${label(c.station)} is empty`
    : c.type === "counter" ? `${c.name} ${c.cmp ?? ">="} ${c.value ?? 1}`
    : `holding ${selectorText(c.select)}`;
  return c.not ? `not (${text})` : text;
}

/** What one step does, in the words of the plan list. */
function stepText(s: Step): [string, string] {
  const label = (id: string) => LOCATION_BY_ID.get(id)?.label.toLowerCase() ?? id;
  switch (s.op) {
    case "home": return ["HOME", "home position"];
    case "wait": return ["WAIT", `${s.seconds} s`];
    case "machine": return ["CYCLE", `${s.station ? label(s.station) : "CNC"} · ${s.seconds} s, hatch shut`];
    case "pick": return ["PICK", s.object ?? `next ${selectorText(s.select)}`];
    case "place": return ["PLACE", `${label(s.location)}${s.slot !== undefined ? ` · slot ${s.slot + 1}` : ""}${s.yaw_deg ? ` · turned ${s.yaw_deg}°` : ""}`];
    case "throw": return ["THROW", s.location ? `${s.style} into ${label(s.location)}` : `${s.style} throw · simulation only`];
    case "toss": return ["TOSS", `${s.height.toFixed(1)} m up and catch`];
    case "move": return ["MOVE", s.to ? label(s.to) : `to ${s.xyz_mm?.join(", ")} mm`];
    case "set_speed": return ["SPEED", `${s.mm_s} mm/s`];
    case "set_output": return ["OUTPUT", `${s.signal} ${s.value ? "on" : "off"}`];
    case "pulse_output": return ["PULSE", `${s.signal} for ${s.seconds} s`];
    case "wait_input": return ["WAIT FOR", `${s.signal} ${s.value ? "on" : "off"}${s.timeout_s ? ` · ${s.timeout_s} s limit` : ""}`];
    case "message": return [s.popup ? "POPUP" : "LOG", s.text];
    case "counter": return ["COUNT", s.set !== undefined ? `${s.name} = ${s.set}` : `${s.name} + ${s.add ?? 1}`];
    case "repeat": return ["REPEAT", s.times ? `${s.times} times` : s.until ? `until ${conditionText(s.until)}` : "for ever"];
    case "if": return ["IF", conditionText(s.condition)];
    case "palletize": return ["PALLETIZE", `${label(s.from)} → ${label(s.to)}${s.layers ? ` · ${s.layers} layers` : ""}${s.interlock ? " · interlocked" : ""}${s.count ? ` · ${s.count} parts` : ""}`];
    case "trace": return ["TRACE", `${s.shape} on ${label(s.station)}${s.signal ? ` · ${s.signal} on` : ""}`];
    case "swap": return ["SWAP", `${label(s.station)}${s.signal ? ` · wait for ${s.signal}` : ""}`];
  }
}

function renderProgram(): void {
  if (!current) return;
  const { plan: p, program, start, script } = current;
  els.program.hidden = false;

  const issueSteps = new Set(program.issues.map((i) => i.step));
  const releases = new Map(
    program.segments.flatMap((s) => (s.kind === "release" ? [[s.step, s] as const] : [])),
  );

  // Track where each object is as the plan unfolds, so every pick names its current spot.
  const at = new Map([...start.objects.values()].map((o) => [o.id, o.location]));
  let held: string | null = null;

  const row = (top: number, depth: number, op: string, detail: string, numbered: boolean): HTMLLIElement => {
    const li = document.createElement("li");
    li.dataset.step = String(top);
    if (issueSteps.has(top)) li.classList.add("issue");
    if (depth) li.style.paddingLeft = `${depth * 1.1}rem`;
    li.innerHTML = `<span class="n">${numbered ? String(top + 1).padStart(2, "0") : ""}</span><span class="op">${op}</span><span></span>`;
    li.lastElementChild!.textContent = detail;
    return li;
  };
  // Loops and conditions show what is inside them, indented under their own line.
  const nested = (steps: Step[], top: number, depth: number): HTMLLIElement[] =>
    steps.flatMap((s) => {
      const [op, detail] = stepText(s);
      const own = row(top, depth, op, detail, false);
      if (s.op === "repeat") return [own, ...nested(s.body, top, depth + 1)];
      if (s.op === "if") return [own, ...nested(s.then, top, depth + 1), ...(s.else?.length ? [row(top, depth, "ELSE", "", false), ...nested(s.else, top, depth + 1)] : [])];
      return [own];
    });

  els.steps.replaceChildren(
    ...p.steps.flatMap((s, i) => {
      let [op, detail] = stepText(s);
      if (s.op === "pick" && s.object && start.get(s.object)) {
        held = s.object;
        detail = `${objectName(start.get(s.object)!)} · ${LOCATION_BY_ID.get(at.get(s.object)!)?.label.toLowerCase() ?? "floor"}`;
      } else if (s.op === "throw") {
        if (held) at.set(held, s.location ?? "floor");
        held = null;
      } else if (s.op === "place") {
        const r = releases.get(i);
        const loc = LOCATION_BY_ID.get(s.location);
        if (held) at.set(held, s.location);
        held = null;
        detail = loc?.label.toLowerCase() ?? s.location;
        if (r && loc && loc.slots > 1) detail += ` · slot ${r.slot + 1}`;
        if (r && loc && loc.max_layers > 1) detail += ` · layer ${r.layer + 1}`;
        if (s.yaw_deg) detail += ` · turned ${s.yaw_deg}°`;
      }
      const own = row(i, 0, op, detail, true);
      if (s.op === "repeat") return [own, ...nested(s.body, i, 1)];
      if (s.op === "if") return [own, ...nested(s.then, i, 1), ...(s.else?.length ? [row(i, 0, "ELSE", "", false), ...nested(s.else, i, 1)] : [])];
      return [own];
    }),
  );

  els.script.textContent = script;
  els.json.textContent = JSON.stringify(
    { reply: p.reply, language: p.language, ...(p.cell_edits ? { cell_edits: p.cell_edits } : {}), steps: p.steps, max_speed_mm_s: p.max_speed_mm_s, planner: p.source },
    null,
    2,
  );

  const reachOk = !program.issues.some((i) => i.kind === "reach");
  setStat(els.stats.reach, reachOk ? "OK" : "FAIL", reachOk);
  setStat(els.stats.collisions, String(program.collisions), program.collisions === 0);
  setStat(els.stats.speed, `${program.speed} mm/s`);
  setStat(els.stats.cycle, `${program.cycleTime.toFixed(1)} s`);
}

function objectName(o: ObjectState): string {
  if (o.kind === "crate") return "crate";
  if (o.kind === "box") return `${o.fragile ? "fragile " : o.damaged ? "damaged " : ""}${o.color} box`;
  return `${o.kind.replace(/_/g, " ")} ${o.id.split("_").at(-1)}`;
}

function setStat(el: HTMLElement, text: string, ok?: boolean): void {
  el.textContent = text;
  el.className = ok === undefined ? "" : ok ? "ok" : "bad";
}

function highlightStep(step: number | null): void {
  els.steps.querySelectorAll("li").forEach((li) => {
    const active = step !== null && li.dataset.step === String(step);
    li.classList.toggle("active", active);
    if (active) revealInList(li);
  });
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
  if (document.activeElement !== els.scrub) els.scrub.value = String(Math.round((player.time / player.duration) * 1000));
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
  addBot(UI[lang].exported);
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
  els.program.hidden = true;
  setPlayable(false);
  for (const el of Object.values(els.stats)) setStat(el, "–");
  history.length = 0;
  scene.showTrace(null);
  addBot(UI[lang][onBench() ? "benchReset" : cellKey === "custom" ? "customReset" : "reset"]);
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
  scene.showTrace(null);
  player = null;
  current = null;
  els.program.hidden = true;
  setPlayable(false);
  setLang(lang);
  document.querySelector("#arm-chip")!.textContent = `Digital twin · ${def.arm ?? "UR10e"}`;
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
  g.strokeStyle = "#f26a1b";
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
    els.input.placeholder = UI[lang].listening;
    let heard = "";
    stopListening = listen(
      SPEECH_LANG[lang],
      (text) => {
        heard = text;
        els.input.value = text;
        autosize();
      },
      (error) => {
        stopListening = null;
        els.mic.classList.remove("listening");
        els.input.placeholder = UI[lang].placeholder;
        if (error && error !== "aborted" && error !== "no-speech") addBot(UI[lang].micError, { warn: true });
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
    addBot(`${UI[lang].blocked} ${program.issues.map((i) => describeIssue(i, lang)).join(" ")}`, { warn: true });
    return finishLive();
  }
  for (const seg of program.segments) {
    if (seg.kind === "swap") addBot(UI[lang].swap.replace("{pallet}", LOCATION_BY_ID.get(seg.station)?.label ?? seg.station));
  }
  const first = !live.at;
  player = new Player(scene, program, begin, live.at?.joints);
  player.rate = 1.6;
  player.onEnd = () => {
    if (!live) return;
    state = program.final;
    live.tally.add(program);
    live.at = endOf(program) ?? live.at;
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
  const text = UI[lang].productionStop
    .replace("{done}", String(run.tally.placed))
    .replace("{rejected}", String(run.tally.rejected))
    .replace("{pallets}", String(run.tally.swaps))
    .replace("{rate}", String(run.tally.perHour));
  addBot(text);
  history.push({ role: "assistant", text });
  // Back to home from wherever the last pass ended.
  const begin = state.clone();
  const home = buildProgram({ reply: "", language: lang, question: null, steps: [{ op: "home" }], max_speed_mm_s: 500, source: "offline" }, begin, { from: run.at });
  player = new Player(scene, home, begin, run.at?.joints);
  player.onEnd = () => scene.stopFollow();
  scene.showPath(home.path);
  player.play();
}

function updateKpis(): void {
  if (!live) return;
  els.kpi.rate.textContent = live.tally.perHour ? String(live.tally.perHour) : "–";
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
setLang("en");
addBot(greeting());
setPlayable(false);

plannerMode().then((m) => {
  mode = m;
  els.mode.textContent = m === "ai" ? "AI planner online" : "Offline planner";
  els.mode.className = `chip ${m === "ai" ? "chip-twin" : "chip-offline"}`;
  const q = new URLSearchParams(location.search).get("q");
  if (q) send(q.slice(0, 2000));
});

