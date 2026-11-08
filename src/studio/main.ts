import "./gate.ts";
import "../styles/base.css";
import "../styles/site.css";
import "../styles/studio.css";
import { orbDots } from "../shared/orb.ts";
import { initConsent } from "../site/consent.ts";
import type { Lang, Plan } from "../shared/plan.ts";
import { BENCH_CELL, CellState, DEFAULT_CELL, LOCATION_BY_ID, type CellDefinition, type ObjectState } from "./cell.ts";
import { isDemo } from "./demo.ts";
import { BENCH_EXAMPLES, EXAMPLES, SPEECH_LANG, UI } from "./i18n.ts";
import { HOME_JOINTS, buildProgram, describeIssue, type Program } from "./motion.ts";
import { plan, plannerMode, type PlannerMode } from "./planner.ts";
import { initPhysics } from "./physics.ts";
import { Player } from "./player.ts";
import { BELT_SPEED, Production, type Cycle } from "./production.ts";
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
const touch = matchMedia("(pointer: coarse)").matches;
const history: { role: "user" | "assistant"; text: string }[] = [];
let production: Production | null = null;
let stopRequested = false;
const PRODUCE = /\b(run|start|begin)\s+(the\s+)?production\b|\bproduction mode\b|\b(jalankan|mulakan|mula)\s+pengeluaran\b|开始生产|运行生产/i;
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

  if (production) {
    if (STOP.test(instruction)) {
      stopRequested = true;
      addBot(UI[lang].stopping);
    } else addBot(UI[lang].busy);
    busy = false;
    els.send.disabled = false;
    return;
  }
  if (PRODUCE.test(instruction)) {
    startProduction(undoLang(instruction, lang));
    busy = false;
    els.send.disabled = false;
    return;
  }

  const start = state.clone();
  let result: Plan;
  if (UNDO.test(instruction)) {
    const l = undoLang(instruction, lang);
    result = lastBefore ? planUndo(lastBefore, start, l) : planUndo(start, start, l);
  } else {
    const thinking = addBot(UI[lang].thinking, { thinking: true });
    result = await plan({ instruction, scene: start.describe(), history: history.slice(-6) }, mode, () => {
      if (isDemo) addBot(UI[lang].demoBusy);
    });
    thinking.remove();
  }
  history.push({ role: "user", text: instruction });
  if (result.language !== lang) setLang(result.language);

  const tag = result.source === "offline" ? "offline planner" : undefined;
  if (result.question || result.steps.length === 0) {
    // Say why as well as what to do next, when the planner gives both.
    const text = [result.reply, result.question].filter((t) => t && t.trim()).join(" ");
    addBot(text, { tag });
    history.push({ role: "assistant", text });
    busy = false;
    els.send.disabled = false;
    return;
  }

  addBot(result.reply, { tag });
  history.push({ role: "assistant", text: result.reply });

  const program = buildProgram(result, start);
  const script = toURScript(program, { instruction, generatedAt: new Date() });
  current = { plan: result, program, instruction, start, script };
  renderProgram();

  if (program.issues.length > 0) {
    addBot(`${UI[lang].blocked} ${program.issues.map((i) => describeIssue(i, lang)).join(" ")}`, { warn: true });
    player = null;
    scene.showPath(null);
    setPlayable(false);
  } else {
    // The simulated result becomes the cell state the next instruction plans against.
    lastBefore = start;
    state = program.final;
    startPlayer();
    if (result.source === "ai" && program.notes.includes("fragile_slow")) addBot(UI[lang].fragileSlow);
    if (program.notes.includes("speed_capped")) addBot(UI[lang].speedCapped);
  }

  busy = false;
  els.send.disabled = false;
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

  els.steps.replaceChildren(
    ...p.steps.map((s, i) => {
      const li = document.createElement("li");
      li.dataset.step = String(i);
      if (issueSteps.has(i)) li.classList.add("issue");
      let op = "";
      let detail = "";
      if (s.op === "home") {
        op = "HOME";
        detail = "home position";
      } else if (s.op === "wait") {
        op = "WAIT";
        detail = `${s.seconds} s`;
      } else if (s.op === "machine") {
        op = "CYCLE";
        detail = `CNC · ${s.seconds} s, hatch shut`;
      } else if (s.op === "pick") {
        const o = start.get(s.object)!;
        op = "PICK";
        held = s.object;
        detail = `${objectName(o)} · ${LOCATION_BY_ID.get(at.get(s.object)!)?.label.toLowerCase() ?? "floor"}`;
      } else if (s.op === "throw") {
        op = "THROW";
        const into = s.location ? LOCATION_BY_ID.get(s.location)?.label.toLowerCase() : null;
        detail = into ? `${s.style} into ${into}` : `${s.style} throw · simulation only`;
        if (held) at.set(held, s.location ?? "floor");
        held = null;
      } else if (s.op === "toss") {
        op = "TOSS";
        detail = `${s.height.toFixed(1)} m up and catch`;
      } else {
        const r = releases.get(i);
        const loc = LOCATION_BY_ID.get(s.location)!;
        op = "PLACE";
        if (held) at.set(held, s.location);
        held = null;
        detail = loc.label.toLowerCase();
        if (r && loc.slots > 1) detail += ` · slot ${r.slot + 1}`;
        if (r && loc.max_layers > 1) detail += ` · layer ${r.layer + 1}`;
      }
      li.innerHTML = `<span class="n">${String(i + 1).padStart(2, "0")}</span><span class="op">${op}</span><span></span>`;
      li.lastElementChild!.textContent = detail;
      return li;
    }),
  );

  els.script.textContent = script;
  els.json.textContent = JSON.stringify(
    { reply: p.reply, language: p.language, steps: p.steps, max_speed_mm_s: p.max_speed_mm_s, planner: p.source },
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
  if (o.kind === "billet") return `billet ${o.id.split("_")[1]}`;
  return `${o.fragile ? "fragile " : o.damaged ? "damaged " : ""}${o.color} box`;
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
  production = null;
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
  addBot(UI[lang][onBench() ? "benchReset" : "reset"]);
});

// Cell and arm: the UR10e palletising cell or the UR3e bench, kept in the link (?cell=bench).
const CELLS: Record<string, CellDefinition> = { demo: DEFAULT_CELL, bench: BENCH_CELL };
const cellPick = document.querySelector<HTMLSelectElement>("#cell-pick")!;
function chooseCell(key: string): void {
  const def = CELLS[key] ?? DEFAULT_CELL;
  cellPick.value = CELLS[key] ? key : "demo";
  cellKey = cellPick.value;
  setLang(lang);
  scene.setCell(def, new CellState(def.objects));
  document.querySelector("#arm-chip")!.textContent = `Digital twin · ${def.arm ?? "UR10e"}`;
  els.reset.click();
}
cellPick.addEventListener("change", () => {
  chooseCell(cellPick.value);
  addBot(greeting());
  const url = new URL(location.href);
  if (cellPick.value === "demo") url.searchParams.delete("cell");
  else url.searchParams.set("cell", cellPick.value);
  window.history.replaceState(null, "", url); // "history" here is the chat
});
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

function startProduction(l: Lang): void {
  if (l !== lang) setLang(l);
  production = new Production();
  stopRequested = false;
  lastBefore = null;
  els.statsPanel.hidden = true;
  els.kpis.hidden = false;
  els.approve.disabled = true;
  updateKpis();
  addBot(UI[lang].productionStart);
  history.push({ role: "assistant", text: UI[lang].productionStart });
  scene.startFollow();
  nextCycle();
}

function nextCycle(): void {
  if (!production) return;
  if (stopRequested) return finishProduction();
  const rides = production.feed(state);
  if (rides.length) {
    scene.arrive(
      rides.map((r) => ({ ...r, toX: state.centre(r.id)[0] })),
      BELT_SPEED,
    );
  }
  const cycle: Cycle | null = production.next(state);
  if (!cycle || cycle.program.issues.length > 0) return finishProduction();
  if (cycle.event) {
    const names: Record<string, string> = { pallet_a: "Pallet A", pallet_b: "Pallet B" };
    addBot(cycle.event === "reject_bin" ? UI[lang].binEmptied : UI[lang].swap.replace("{pallet}", names[cycle.event]));
  }
  const start = state.clone();
  current = {
    plan: cycle.plan,
    program: cycle.program,
    instruction: "production cycle",
    start,
    script: toURScript(cycle.program, { instruction: "production cycle", generatedAt: new Date() }),
  };
  renderProgram();
  player = new Player(scene, cycle.program, start);
  player.rate = 1.6;
  player.onStep = highlightStep;
  player.onEnd = () => {
    state = cycle.program.final;
    production?.record(cycle);
    updateKpis();
    nextCycle();
  };
  scene.showPath(cycle.program.path);
  setPlayable(true);
  player.play();
}

function finishProduction(): void {
  const p = production;
  production = null;
  scene.stopFollow();
  if (!p) return;
  const text = UI[lang].productionStop
    .replace("{done}", String(p.stats.palletised))
    .replace("{rejected}", String(p.stats.rejected))
    .replace("{pallets}", String(p.stats.pallets))
    .replace("{rate}", String(p.perHour));
  addBot(text);
  history.push({ role: "assistant", text });
}

function updateKpis(): void {
  if (!production) return;
  els.kpi.rate.textContent = production.perHour ? String(production.perHour) : "–";
  els.kpi.done.textContent = String(production.stats.palletised);
  els.kpi.rejected.textContent = String(production.stats.rejected);
  els.kpi.pallets.textContent = String(production.stats.pallets);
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
  if (q) send(q.slice(0, 500));
});

