import {
  ID,
  MACHINE_SECONDS,
  type CellEdit,
  type Color,
  type Facing,
  type JointName,
  type ObjectKind,
  type SceneDescription,
  type SceneObject,
  type Selector,
  type StationKind,
  type Step,
  type TraceShape,
} from "../shared/plan.ts";

// A rule-based planner for when the AI planner is unreachable. It understands
// moving, stacking and sorting boxes, rejecting damaged ones, tending the CNC,
// questions about the cell, and the payload and fragile rules. It reads the
// stations, parts, payload and signals of the cell it is given, repeats tasks,
// palletizes, runs production, traces paths and edits the cell by description.
// A small simulation keeps every pick on top of its stack.

type Result = {
  reply: string;
  question: string | null;
  steps: Step[];
  max_speed_mm_s: number;
  playground?: boolean;
  cell_edits?: CellEdit[];
};

const COLORS: [Color, RegExp][] = [
  ["red", /\bred\b/i],
  ["blue", /\bblue\b/i],
  ["yellow", /\byellow\b/i],
  ["green", /\bgreen\b/i],
];

const KIND_WORDS: [ObjectKind, RegExp][] = [
  ["billet", /\b(billets?|parts?|blanks?)\b/i],
  ["crate", /\bcrates?\b/i],
  ["box", /\b(box(es)?|cartons?)\b/i],
];

const PLACES: [string, RegExp][] = [
  ["pallet_a", /\bpallet\s*a\b/gi],
  ["pallet_b", /\bpallet\s*b\b/gi],
  ["reject_bin", /\b(reject|bin|scrap|trash)\b/gi],
  ["parts_table", /\b(parts?\s+table|table)\b/gi],
  ["cnc", /\b(cnc|machine)\b/gi],
  ["conveyor", /\bconveyor\b/gi],
];
const FROM = /\b(from|off)\s*(the\s+)?$/i;

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
};
const NUM = "(\\d+|one|two|three|four|five|six)";
const STACK_HEIGHT = new RegExp(`${NUM}\\s*(high|tall|layers?|levels?)`, "i");
const STACK_WORD = /\bstack\b/i;
const COUNT = new RegExp(`${NUM}\\s*(red|blue|yellow|green|raw)?\\s*(boxes|box|billets?|parts?)`, "i");
const SINGLE = /\b(a|an|one)\s+(red|blue|yellow|green|box|billet|part|crate)\b/i;
const ALL = /\b(all|every|everything)\b/i;
const SLOW = /\b(slow|slowly|careful|carefully|gently)\b/i;
const FAST = /\b(fast|quick|quickly|faster)\b/i;
const PEOPLE = /\b(people|person|worker|operator)\b/i;

const HELP = /\b(help|what can you do)\b/i;
const HOW_MANY = /\b(how many|count)\b/i;
const WHERE = /\bwhere\b/i;
const WHATS_ON = /\b(what'?s|what is|what are)\b/i;
const CAN_LIFT = /\b(can you|could you|are you able)\b.*\b(lift|carry|move|pick|handle)/i;
const TEND = /\b(tend|machine|machining|mill|process|cut)\b/i;
const SORT = /\b(sort|organi[sz]e|by colou?r)\b/i;
const DAMAGED = /\b(damaged?|broken|defect(ive|s)?|faulty|qc)\b/i;
const FRAGILE = /\bfragile\b/i;
const CLEAR = /\b(clear|empty|unload)\b/i;

// Programs: loops, palletizing, production, signals and paths
const TIMES = new RegExp(`\\b${NUM}\\s*times\\b`, "i");
const REPEAT_WORD = /\brepeat\b/gi;
const PALLETIZE = /\bpalleti[sz](e|ing)\b/i;
const INTERLOCK = /\b(interlock(ed|ing)?|alternate|alternating|brick)\b/i;
const PRODUCTION = /\b(run|start|begin)\s+(the\s+)?production\b|\bproduction mode\b/i;
const CONTINUOUS = /\bkeep\b.*\bgoing\b|\bcontinuous(ly)?\b|\bnon-?stop\b|\bforever\b/i;
const THEN = /\bthen\b/i;
const WAIT = /\bwait\b/i;
const TURN_OFF = /\b(turn|switch|set)\b[^.]*?\boff\b/i;
const TURN_ON = /\b(turn|switch|set)\b[^.]*?\bon\b/i;
const TRACE = /\b(trace|glue|dispense|seal|inspect)\b/i;
const TRACE_SHAPE_WORDS: [TraceShape, RegExp][] = [
  ["circle", /\b(circle|circular|round)\b/i],
  ["zigzag", /\bzig-?zag\b/i],
  ["line", /\bline\b/i],
  ["rectangle", /\b(rectangle|rectangular|square)\b/i],
];

// Cell edits by description
const ADD_WORD = /\b(add|insert|new)\b/i;
const REMOVE_WORD = /\b(remove|delete|get rid of|take away)\b/i;
const MOVE_WORD = /\b(move|shift|nudge|slide)\b/i;
const STATION_WORDS: [StationKind, RegExp][] = [
  ["conveyor", /\bconveyor\b/i],
  ["pallet", /\bpallets?\b/i],
  ["bin", /\bbin\b/i],
  ["table", /\b(table|tray)\b/i],
  ["machine", /\b(machine|cnc)\b/i],
];
const NAMED = /\b(?:called|named)\s+["“']?([^\s"”',.]+(?:\s+(?!(?:on|at|to|in)\b|\d)[^\s"”',.]+)*)/i;
const DIRECTION = /\b(front|forward|back|rear|behind|left|right)\b/gi;
const DISTANCE = /(-?\d+(?:\.\d+)?)\s*(mm|cm|millimet\w*|centimet\w*)/i;
const ARM = /\bUR\s?(3e|5e|10e|16e|20|30)\b/i;
const USE_ARM = /\b(use|switch to|change to)\b/i;
const VACUUM = /\b(vacuum|suction)\b/i;
const FINGERS = /\b(fingers?|two-finger)\b/i;
/** "a table", "two pallets", "another bin": a station to build, as opposed to "the table" already there. */
const NEW_STATION = new RegExp(
  `\\b(?:(a|an|another|one more)|${NUM})\\s+(?:(?:new|more|extra|second|third|big|small|empty)\\s+)*(conveyor|belt|pallets?|bins?|tables?|trays?|machines?|cnc)\\b`,
  "gi",
);
/** "with 4 red billets", "holding six boxes": what a new station starts with. */
const LOADED_WITH = new RegExp(`\\b(?:with|holding|carrying|of)\\s+${NUM}\\s+(?:(red|blue|yellow|green)\\s+)?[a-z_ ]+`, "i");
/** "them", "those": whatever the last sentence was about, which here is whatever is not where it should go. */
const THEM = /\b(them|those|these|the lot|the rest)\b/i;
const IT = /\b(it|that one|this one)\b/i;
const NEW_CELL = /\b(new|blank|empty|fresh)\s+cell\b/i;

// Playground: simulation-only stunts
const THROW = /\b(throw|chuck|fling|pitch|hurl|yeet)\b/i;
const AT_PERSON = /\b(at|towards?|to)\s+(the\s+|a\s+|my\s+)?(operator|person|people|someone|somebody|worker|workers|him|her|them|me|us|man|woman|guy|boss|colleague|visitor)\b/i;
const BASKET = /\b(shoot|basket|dunk)\b/i;
const LAUNCH = /\b(launch|rocket|catapult)\b|in(to)? the (air|sky)/i;
const JUGGLE = /\b(juggle|juggling|keepy)\b/i;
const TOWER = /\b(tower|skyscraper|tallest)\b/i;
const TOWER_MAX = 6;

// Each colour's stack: the pallet's far corner and the far end of its front row, so the arm never
// reaches down past one colour's stack to get to the other's.
const SORT_SLOTS: Record<Color, [string, number]> = {
  red: ["pallet_a", 3],
  yellow: ["pallet_a", 1],
  blue: ["pallet_b", 3],
  green: ["pallet_b", 1],
};

function toNumber(word: string): number {
  return NUMBERS[word.toLowerCase()] ?? Number(word);
}

const PLACE_NAMES: Record<string, string> = {
  pallet_a: "pallet A",
  pallet_b: "pallet B",
  reject_bin: "the reject bin",
  conveyor: "the conveyor",
  parts_table: "the parts table",
  cnc: "the CNC",
};

const KIND_NAMES: Record<string, [string, string]> = {
  box: ["box", "boxes"],
  crate: ["crate", "crates"],
  billet: ["billet", "billets"],
};

function kindName(kind: ObjectKind, n: number): string {
  const known = KIND_NAMES[kind] as [string, string] | undefined;
  if (known) return n === 1 ? known[0] : known[1];
  // A part the cell defines itself: use its own name.
  const own = kind.replace(/_/g, " ");
  return n !== 1 ? `${own}s` : own;
}

/** A payload or weight with at most one decimal: 11.1, 12.5, 10. */
function kgText(kg: number): string {
  return String(Math.round(kg * 10) / 10);
}

function placeName(id: string, scene: SceneDescription): string {
  const known = PLACE_NAMES[id] as string | undefined;
  return known ?? scene.locations.find((l) => l.id === id)?.label.toLowerCase() ?? id.replace(/_/g, " ");
}

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A name as a whole-phrase pattern, with "_" and a space read the same: "done_tray" is "done tray". */
function phrase(name: string, flags = "iu", plural = ""): RegExp {
  const body = esc(name.trim().replace(/[_\s]+/g, " ")).replace(/ /g, "[ _]+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}${plural}(?![\\p{L}\\p{N}])`, flags);
}

/** Every kind of part the cell knows: the words for the built-in ones, then any it defines itself. */
function kindsIn(text: string, scene: SceneDescription): ObjectKind[] {
  const found = KIND_WORDS.filter(([, re]) => re.test(text)).map(([k]) => k);
  const own = new Set([...Object.keys(scene.parts ?? {}), ...scene.objects.map((o) => o.kind)]);
  for (const k of own) if (!found.includes(k) && phrase(k, "iu", "(?:e?s)?").test(text)) found.push(k);
  return found;
}

function describe(o: SceneObject): string {
  const flag = o.fragile ? "fragile " : o.condition === "damaged" ? "damaged " : "";
  return `${flag}${o.color ? o.color + " " : ""}${kindName(o.kind, 1)}`;
}

/** "3 red boxes" */
function countText(n: number, kind: ObjectKind, colour?: Color): string {
  return `${n} ${colour ? colour + " " : ""}${kindName(kind, n)}`;
}

// A tiny copy of the cell, so plans pick from the top and never bury what they still need.
class Sim {
  private readonly at = new Map<string, { loc: string; slot: number; layer: number }>();
  private readonly locs: Map<string, SceneDescription["locations"][number]>;
  readonly objs: Map<string, SceneObject>;

  constructor(scene: SceneDescription) {
    this.objs = new Map(scene.objects.map((o) => [o.id, o]));
    this.locs = new Map(scene.locations.map((l) => [l.id, l]));
    for (const o of scene.objects) this.at.set(o.id, { loc: o.at, slot: o.slot ?? 0, layer: o.layer ?? 0 });
  }

  where(id: string) {
    return this.at.get(id)!;
  }

  stack(loc: string, slot: number): string[] {
    return [...this.at.entries()]
      .filter(([, p]) => p.loc === loc && p.slot === slot)
      .sort((a, b) => a[1].layer - b[1].layer)
      .map(([id]) => id);
  }

  isTop(id: string): boolean {
    const p = this.where(id);
    return this.stack(p.loc, p.slot).at(-1) === id;
  }

  /** A slot with room that doesn't have a fragile box on top. With a cap, fill slot by slot. */
  freeSlot(loc: string, cap?: number): number | null {
    const l = this.locs.get(loc);
    if (!l) return null;
    let best: number | null = null;
    for (let s = 0; s < l.slots; s++) {
      const stack = this.stack(loc, s);
      if (stack.length >= l.max_layers || (cap && stack.length >= cap)) continue;
      const top = stack.at(-1);
      if (top && this.objs.get(top)?.fragile) continue;
      if (cap) return s;
      if (best === null || stack.length < this.stack(loc, best).length) best = s;
    }
    return best;
  }

  move(id: string, loc: string, slot: number): void {
    this.at.set(id, { loc, slot, layer: this.stack(loc, slot).filter((x) => x !== id).length });
  }
}

interface Job {
  id: string;
  loc: string;
  slot?: number;
  cap?: number;
}

/** Orders the moves so each pick is from the top and nothing lands on an object still to be moved. */
function schedule(sim: Sim, jobs: Job[], buffer = "conveyor"): { steps: Step[]; stuck: string[] } {
  const steps: Step[] = [];
  const remaining = [...jobs].sort((a, b) => Number(!!sim.objs.get(a.id)?.fragile) - Number(!!sim.objs.get(b.id)?.fragile));
  const stuck: string[] = [];
  const occupiedByRemaining = (loc: string, slot: number, self: string) =>
    remaining.some((r) => r.id !== self && sim.where(r.id).loc === loc && sim.where(r.id).slot === slot);

  for (let guard = 0; remaining.length > 0 && guard < 60; guard++) {
    const ready = remaining.find(
      (j) => sim.isTop(j.id) && (j.slot === undefined || !occupiedByRemaining(j.loc, j.slot, j.id)),
    );
    if (ready) {
      remaining.splice(remaining.indexOf(ready), 1);
      const here = sim.where(ready.id);
      if (here.loc === ready.loc && (ready.slot === undefined || here.slot === ready.slot)) continue;
      const slot = ready.slot ?? sim.freeSlot(ready.loc, ready.cap);
      if (slot === null) {
        stuck.push(ready.id);
        continue;
      }
      steps.push({ op: "pick", object: ready.id }, { op: "place", location: ready.loc, slot });
      sim.move(ready.id, ready.loc, slot);
      continue;
    }
    // Everything movable is waiting on a slot that's in use: park one in the buffer.
    const park = remaining.find((j) => sim.isTop(j.id) && sim.where(j.id).loc !== buffer);
    const slot = park ? sim.freeSlot(buffer) : null;
    if (!park || slot === null) {
      stuck.push(...remaining.map((j) => j.id));
      break;
    }
    steps.push({ op: "pick", object: park.id }, { op: "place", location: buffer, slot });
    sim.move(park.id, buffer, slot);
  }
  return { steps, stuck };
}

function speedFor(text: string): number {
  return SLOW.test(text) || PEOPLE.test(text) ? 250 : FAST.test(text) ? 800 : 500;
}

function ask(question: string, speed = 500): Result {
  return { reply: "", question, steps: [], max_speed_mm_s: speed };
}

function answer(reply: string): Result {
  return { reply, question: null, steps: [], max_speed_mm_s: 500 };
}

function done(reply: string, steps: Step[], speed: number): Result {
  if (steps.length === 0) return ask(reply, speed);
  return { reply: reply.replace(/\s+/g, " ").trim(), question: null, steps: [...steps, { op: "home" }], max_speed_mm_s: speed };
}

interface Hit {
  id: string;
  index: number;
  length: number;
}

const KIND_ALONE: [StationKind, RegExp][] = [
  ["pallet", /\bpallet\b/giu],
  ["table", /\b(table|tray)\b/giu],
  ["conveyor", /\b(conveyor|belt)\b/giu],
  ["bin", /\bbin\b/giu],
  ["machine", /\bmachine\b/giu],
];

/**
 * Stations named in the text, in order. A station matched by its label or id beats a generic
 * word at the same position, and a hit inside an earlier, longer one is dropped.
 */
function placeHits(text: string, scene: SceneDescription): Hit[] {
  const ids = new Set(scene.locations.map((l) => l.id));
  const hits: (Hit & { named: boolean })[] = [];
  for (const l of scene.locations) {
    for (const name of new Set([l.label, l.id].map((s) => s.trim().replace(/[_\s]+/g, " ").toLowerCase()))) {
      if (!name) continue;
      for (const m of text.matchAll(phrase(name, "giu"))) hits.push({ id: l.id, index: m.index ?? 0, length: m[0].length, named: true });
    }
  }
  for (const [id, re] of PLACES) {
    if (!ids.has(id)) continue;
    for (const m of text.matchAll(re)) hits.push({ id, index: m.index ?? 0, length: m[0].length, named: false });
  }
  // "The pallet", "the table": the kind alone names a station when the cell has just one of that kind.
  for (const [kind, re] of KIND_ALONE) {
    const only = scene.locations.filter((l) => l.kind === kind);
    if (only.length !== 1 || hits.some((h) => h.id === only[0].id)) continue;
    for (const m of text.matchAll(re)) hits.push({ id: only[0].id, index: m.index ?? 0, length: m[0].length, named: false });
  }
  hits.sort((a, b) => a.index - b.index || b.length - a.length || Number(b.named) - Number(a.named));
  const out: Hit[] = [];
  let end = 0;
  for (const h of hits) {
    if (h.index < end) continue;
    out.push({ id: h.id, index: h.index, length: h.length });
    end = h.index + h.length;
  }
  return out;
}

/** Location ids mentioned in the text, in order, with the one after "from" marked as the source. */
function places(text: string, scene: SceneDescription): { source?: string; targets: string[]; hits: Hit[] } {
  const hits = placeHits(text, scene);
  let source: string | undefined;
  const targets: string[] = [];
  for (const h of hits) {
    if (!source && FROM.test(text.slice(Math.max(0, h.index - 12), h.index))) source = h.id;
    else if (!targets.includes(h.id)) targets.push(h.id);
  }
  return { source, targets, hits };
}

const HELP_TEXT =
  'I can move and stack boxes by colour or count, sort them by colour, reject damaged ones, tend the CNC with the billets, answer questions about the cell and undo my last move. I can also repeat tasks, palletize, run production, trace paths, use signals, and add or move stations by description. Try "Tend the CNC" or "Sort the boxes by colour".';

const ASK_TEXT =
  'What should I do? For example: "Put the blue boxes on pallet B", "Tend the CNC" or "How many boxes are on the conveyor?"';

/** "…, then …", "… and after that …": one request made of jobs to do in turn. */
const IN_TURN = /\s*[,;.]?\s*(?:\band then\b|\bthen\b|\bafter that\b|\bafterwards\b|\bnext,)\s*,?\s*/giu;

/**
 * The cell as a list of plain picks, places and machine cycles leaves it, so the next job in a
 * "then" request is planned against what the last one did. Null when the steps choose their
 * parts as they run (loops, palletizing, conditions): what they leave isn't known here.
 */
function after(scene: SceneDescription, steps: Step[]): SceneDescription | null {
  const objects = scene.objects.map((o) => ({ ...o }));
  let holding: SceneObject | undefined;
  const saved: string[] = [];
  for (const step of steps) {
    if (step.op === "pick") {
      if (!step.object) return null;
      holding = objects.find((o) => o.id === step.object);
    } else if (step.op === "place") {
      if (!holding) return null;
      const here = objects.filter((o) => o !== holding && o.at === step.location);
      const slots = scene.locations.find((l) => l.id === step.location)?.slots ?? 1;
      const height = (s: number) => here.filter((o) => (o.slot ?? 0) === s).length;
      const slot = step.slot ?? Array.from({ length: slots }, (_, s) => s).sort((x, y) => height(x) - height(y))[0] ?? 0;
      Object.assign(holding, { at: step.location, slot, layer: height(slot) });
      holding = undefined;
    } else if (step.op === "machine") {
      const station = step.station ?? scene.locations.find((l) => l.kind === "machine")?.id;
      for (const o of objects) if (o.at === station) o.state = "finished";
    } else if (step.op === "save_waypoint") {
      saved.push(step.name);
    } else if (!["home", "wait", "move", "rotate", "joint", "arc", "set_speed", "set_output", "pulse_output", "wait_input", "message", "counter", "trace"].includes(step.op)) return null;
  }
  const locations = scene.locations.map((l) => ({ ...l, fill: Array.from({ length: l.slots }, (_, s) => objects.filter((o) => o.at === l.id && (o.slot ?? 0) === s).length) }));
  return { ...scene, objects, locations, ...(saved.length ? { waypoints: [...(scene.waypoints ?? []), ...saved] } : {}) };
}

export function planOffline(instruction: string, scene: SceneDescription): Result {
  const jobs = instruction.split(IN_TURN).map((j) => j.trim()).filter(Boolean);
  if (jobs.length < 2) return planOne(instruction, scene);
  // A signal sequence ("turn the lamp on, wait for the door, then start") is one job with its own "then".
  const whole = planOne(instruction, scene);
  if (whole.steps.some((st) => st.op === "set_output" || st.op === "pulse_output" || st.op === "wait_input")) return whole;

  // Each job is planned against the cell as the one before leaves it.
  const first = planOne(jobs[0], scene);
  const later = "Say the rest once that is done.";
  // A question, an answer, a change to the cell or a stunt stands alone.
  if (first.question || first.steps.length === 0 || first.cell_edits?.length || first.playground) {
    return first.question ? first : { ...first, reply: `${first.reply} ${later}`.trim() };
  }
  const steps: Step[] = [];
  const replies: string[] = [];
  let speed = first.max_speed_mm_s;
  let now: SceneDescription | null = scene;
  let left = "";
  for (const [i, job] of jobs.entries()) {
    const r: Result = i === 0 ? first : planOne(job, now!);
    if (r.question || r.steps.length === 0 || r.cell_edits?.length || r.playground) {
      left = r.question ?? later;
      break;
    }
    const body = r.steps.at(-1)?.op === "home" ? r.steps.slice(0, -1) : r.steps;
    steps.push(...body);
    replies.push(r.reply);
    speed = Math.min(speed, r.max_speed_mm_s);
    now = after(now!, body);
    if (!now && i < jobs.length - 1) {
      left = later;
      break;
    }
  }
  return { reply: `${replies.join(" Then: ")}${left ? ` ${left}` : ""}`, question: null, steps: [...steps, { op: "home" }], max_speed_mm_s: speed };
}

function planOne(instruction: string, scene: SceneDescription): Result {
  const text = instruction.trim();
  const speed = speedFor(text);
  const sim = new Sim(scene);
  const objects = scene.objects;
  const colours = COLORS.filter(([, re]) => re.test(text)).map(([c]) => c);
  const kinds = kindsIn(text, scene);
  const { source, targets, hits } = places(text, scene);
  const target = targets.at(-1);
  const pname = (id: string) => placeName(id, scene);

  if (!text) return ask(ASK_TEXT);
  if (HELP.test(text)) return answer(HELP_TEXT);

  // Questions about the cell
  // "Could you move the yellow box to pallet A?" names a destination: that's a job, not a question.
  if (CAN_LIFT.test(text) && !targets.length) {
    const heavy = kinds.includes("crate") || /\bheavy\b/i.test(text);
    return answer(liftReply(scene, heavy));
  }

  if (HOW_MANY.test(text)) {
    const kind = kinds[0] ?? "box";
    const at = targets[0] ?? source;
    const matches = objects.filter(
      (o) =>
        o.kind === kind &&
        (colours.length === 0 || (o.color && colours.includes(o.color))) &&
        (!at || o.at === at) &&
        (!DAMAGED.test(text) || o.condition === "damaged") &&
        (!/\b(finished|machined)\b/i.test(text) || o.state === "finished") &&
        (!/\braw\b/i.test(text) || o.state === "raw"),
    );
    const n = matches.length;
    const what = countText(n, kind, colours.length === 1 ? colours[0] : undefined);
    const where = at ? pname(at) : "in the cell";
    return answer(`There ${n === 1 ? "is" : "are"} ${what} ${at ? inOn(at, scene) + " " + where : where}.`);
  }

  if (WHATS_ON.test(text) && target && !kinds.length && !colours.length) {
    const here = objects.filter((o) => o.at === target);
    const where = pname(target);
    if (here.length === 0) return answer(`${cap(where)} is empty.`);
    const list = here.map((o) => describe(o)).join(", ");
    return answer(`${cap(where)} has: ${list}.`);
  }

  if (WHERE.test(text) && !target) {
    const matches = objects.filter(
      (o) =>
        (kinds.length === 0 || kinds.includes(o.kind)) &&
        (colours.length === 0 || (o.color && colours.includes(o.color))) &&
        (!FRAGILE.test(text) || o.fragile) &&
        (!DAMAGED.test(text) || o.condition === "damaged"),
    );
    if (matches.length > 0 && matches.length <= 4) {
      const parts = matches.map((o) => `the ${describe(o)} is ${inOn(o.at, scene)} ${pname(o.at)}`);
      return answer(cap(parts.join("; ")) + ".");
    }
  }

  // Programs and cell edits. These come before the playground and the generic moves, so
  // "palletize it 3 times" or "add a pallet" are never mistaken for moving boxes.
  const parsed: Parsed = { text, speed, scene, colours, kinds, source, targets, hits };
  for (const intent of [defineIntent, repeatIntent, productionIntent, palletizeIntent, signalIntent, traceIntent, editIntent, manoeuvreIntent]) {
    const result = intent(parsed);
    if (result) return result;
  }

  // Playground stunts, but never at anyone.
  if (THROW.test(text) && AT_PERSON.test(text)) return answer("No. I won't throw anything at or towards a person, even in simulation. I can throw it into the bin or across the floor instead.");
  if (JUGGLE.test(text) || THROW.test(text) || LAUNCH.test(text) || TOWER.test(text)) {
    const within = (o: SceneObject) => o.within_reach !== false;
    let boxes = objects
      .filter((o) => o.kind === "box" && within(o))
      .filter((o) => colours.length === 0 || (o.color && colours.includes(o.color)))
      .sort((a, b) => (b.layer ?? 0) - (a.layer ?? 0) || (a.slot ?? 0) - (b.slot ?? 0));
    if (boxes.length === 0) {
      return ask("There's nothing within reach to play with. Press Reset cell to bring the boxes back.");
    }
    const steps: Step[] = [];

    if (JUGGLE.test(text)) {
      const b = boxes[0];
      const home = sim.where(b.id);
      steps.push({ op: "pick", object: b.id });
      for (const height of [1.0, 1.3, 0.9, 1.5, 1.1]) steps.push({ op: "toss", height });
      steps.push({ op: "place", location: home.loc, slot: home.slot });
      return {
        ...done("Juggling time: five tosses up to 1.5 m, caught every time, then back where it was. Playground only.", steps, 800),
        playground: true,
      };
    }

    if (TOWER.test(text) && !THROW.test(text)) {
      const pallets = scene.locations.filter((l) => l.kind === "pallet");
      const base = targets.find((t) => pallets.some((l) => l.id === t)) ?? pallets[0]?.id ?? "pallet_a";
      boxes = boxes.filter((o) => o.at !== base).slice(0, TOWER_MAX);
      boxes.sort((a, b) => Number(!!a.fragile) - Number(!!b.fragile));
      const { steps: moves } = schedule(sim, boxes.map((o) => ({ id: o.id, loc: base, slot: 0 })));
      const n = boxes.length;
      return {
        ...done(`Building a tower ${n} boxes high on ${pname(base)}, above the normal 4-layer limit. Fragile goes on top. Playground only.`, moves, 500),
        playground: true,
      };
    }

    // Throws and launches: one box by default, everything for "all" or "them".
    const many = ALL.test(text) || /\bthem\b/i.test(text) || LAUNCH.test(text) && !SINGLE.test(text) && !/\bthis\b/i.test(text);
    const count = text.match(COUNT);
    boxes = boxes.slice(0, count ? toNumber(count[1]) : many ? 6 : 1);
    const into = targets.find((t) => {
      const kind = scene.locations.find((l) => l.id === t)?.kind;
      return kind === "bin" || kind === "pallet";
    });
    const style = LAUNCH.test(text) ? "launch" : into || BASKET.test(text) ? "lob" : "baseball";
    for (const b of boxes) {
      steps.push({ op: "pick", object: b.id });
      steps.push(into ? { op: "throw", style, location: into } : { op: "throw", style });
    }
    const n = boxes.length;
    const what = n === 1 ? "one box" : `${n} boxes`;
    const reply =
      style === "launch"
        ? `Launching ${what} into the air, about 3 m up. Stand clear. Playground only.`
        : into
          ? `Going for the shot: ${what} lobbed into ${pname(into)}. Playground only.`
          : `Wind-up and pitch: ${what} thrown like a fastball, about 3.5 m. Playground only.`;
    return { ...done(reply, steps, 1000), playground: true };
  }

  // Machine tending
  const machine = scene.locations.find((l) => l.kind === "machine");
  if (TEND.test(text) || (machine && target === machine.id && kinds.some((k) => machine.accepts.includes(k)) && ALL.test(text))) {
    if (!machine) {
      return ask("There's no machine in this cell to tend.");
    }
    // The raw parts wait on the first table that holds any the machine accepts, or failing a
    // table, wherever else they are.
    const tables = scene.locations.filter((l) => l.kind === "table");
    const others = scene.locations.filter((l) => l.kind !== "table" && l.kind !== "machine");
    const isRaw = (o: SceneObject, at: string) => o.state !== "finished" && o.at === at && machine.accepts.includes(o.kind);
    const table = [...tables, ...others].find((t) => objects.some((o) => isRaw(o, t.id))) ?? tables[0] ?? others[0];
    if (!table) {
      return ask("There's no table of raw parts for the machine in this cell.");
    }
    // From the top of a stack down, where they are stacked.
    const raw = objects.filter((o) => isRaw(o, table.id)).sort((x, y) => (y.layer ?? 0) - (x.layer ?? 0));
    const countMatch = text.match(COUNT);
    const n = countMatch ? toNumber(countMatch[1]) : SINGLE.test(text) ? 1 : raw.length;
    const steps: Step[] = [];
    const cycle = (): Step => ({ op: "machine", seconds: MACHINE_SECONDS.default, ...(machine.id === "cnc" ? {} : { station: machine.id }) });
    const inMachine = objects.find((o) => o.at === machine.id);
    if (inMachine) {
      if (inMachine.state === "raw") steps.push(cycle());
      const slot = sim.freeSlot(table.id);
      if (slot !== null) {
        steps.push({ op: "pick", object: inMachine.id }, { op: "place", location: table.id, slot });
        sim.move(inMachine.id, table.id, slot);
      }
    }
    // Stacked raw parts can't go back where they came from: a finished one would sit on the next
    // raw one. They go to another station that takes them.
    const stacked = raw.some((o) => (o.layer ?? 0) > 0);
    const outfeed = stacked
      ? scene.locations.find((l) => l.id !== table.id && l.kind !== "machine" && l.kind !== "bin" && raw.every((o) => l.accepts.includes(o.kind)) && sim.freeSlot(l.id) !== null)
      : undefined;
    if (stacked && !outfeed) {
      return ask(`The raw parts on ${pname(table.id)} are stacked, so finished ones can't go back there. Add a table or pallet for the finished parts first.`);
    }
    const batch: SceneObject[] = [];
    for (const b of raw.slice(0, n)) {
      // Each part goes back to the nest it came from, unless they are stacked.
      const slot = outfeed ? sim.freeSlot(outfeed.id) : sim.where(b.id).slot;
      if (slot === null) break;
      const to = outfeed?.id ?? table.id;
      steps.push(
        { op: "pick", object: b.id },
        { op: "place", location: machine.id },
        cycle(),
        { op: "pick", object: b.id },
        { op: "place", location: to, slot },
      );
      if (outfeed) sim.move(b.id, to, slot);
      batch.push(b);
    }
    const back = outfeed ? `put each finished part on ${pname(outfeed.id)}` : "put each finished part back in its nest";
    const m = batch.length + (inMachine?.state === "raw" ? 1 : 0);
    const partKind = (batch[0] ?? inMachine)?.kind ?? "billet";
    if (m === 0) {
      return ask(`All the ${kindName(partKind, 2)} are already machined. Reset the cell for a fresh batch.`);
    }
    const mname = machine.id === "cnc" ? "the CNC" : pname(machine.id);
    return done(
      `Tending ${mname}: I'll load ${m === 1 ? `a ${kindName(partKind, 1)}` : `${m} ${kindName(partKind, m)}`} one at a time, run a ${MACHINE_SECONDS.default}-second cycle with the hatch shut, and ${back}.`,
      steps,
      speed,
    );
  }

  // Sort boxes by colour, damaged ones to the bin
  if (SORT.test(text)) {
    const boxes = objects.filter((o) => o.kind === "box");
    const standard = scene.locations.some((l) => l.id === "pallet_a") && scene.locations.some((l) => l.id === "pallet_b");
    const sortPallets = scene.locations.filter((l) => l.kind === "pallet");
    const sortBin = standard ? scene.locations.find((l) => l.id === "reject_bin") : scene.locations.find((l) => l.kind === "bin");
    if (!standard && (boxes.length === 0 || sortPallets.length === 0)) {
      return ask("I need boxes and at least one pallet in the cell to sort by colour.");
    }
    // Another layout: one slot per colour, handed out pallet by pallet.
    const routes = new Map<Color, [string, number | undefined]>();
    if (!standard) {
      const used = new Map<string, number>();
      for (const [c] of COLORS) {
        if (!boxes.some((o) => (o.color ?? "red") === c && !(sortBin && o.condition === "damaged"))) continue;
        const pallet = sortPallets[routes.size % sortPallets.length];
        const n = used.get(pallet.id) ?? 0;
        used.set(pallet.id, n + 1);
        routes.set(c, [pallet.id, n < pallet.slots ? n : undefined]);
      }
    }
    const jobs: Job[] = boxes.map((o) => {
      if (o.condition === "damaged" && sortBin) return { id: o.id, loc: sortBin.id };
      const colour = o.color ?? "red";
      if (standard) return { id: o.id, loc: SORT_SLOTS[colour][0], slot: SORT_SLOTS[colour][1] };
      const [loc, slot] = routes.get(colour)!;
      return { id: o.id, loc, slot };
    });
    const { steps, stuck } = schedule(sim, jobs);
    const damaged = boxes.filter((o) => o.condition === "damaged").length;
    const binName = sortBin ? pname(sortBin.id) : "";
    const plan = [...routes].map(([c, [loc]]) => `${c} to ${pname(loc)}`).join(", ");
    return done(
      standard
        ? `Sorting by colour: red and yellow to pallet A, blue and green to pallet B, one stack per colour${damaged ? ", and the damaged box into the reject bin" : ""}. The fragile box goes last so it stays on top.${stuck.length ? " A few boxes have nowhere to go." : ""}`
        : `Sorting by colour: ${plan}, one stack per colour${damaged && sortBin ? `, and the damaged ${damaged === 1 ? "box" : "boxes"} into ${binName}` : ""}. The fragile box goes last so it stays on top.${stuck.length ? " A few boxes have nowhere to go." : ""}`,
      steps,
      speed,
    );
  }

  // Damaged boxes to the reject bin
  const rejectBin = scene.locations.find((l) => l.id === "reject_bin") ?? scene.locations.find((l) => l.kind === "bin");
  if (DAMAGED.test(text) && rejectBin && (!target || target === rejectBin.id)) {
    const damaged = objects.filter((o) => o.condition === "damaged" && o.at !== rejectBin.id);
    const { steps } = schedule(sim, damaged.map((o) => ({ id: o.id, loc: rejectBin.id })));
    if (damaged.length === 0) {
      return ask("The camera hasn't flagged any damaged boxes outside the reject bin.");
    }
    return done(
      `The camera flagged ${damaged.length === 1 ? "one damaged box" : `${damaged.length} damaged boxes`}. Moving ${damaged.length === 1 ? "it" : "them"} to the reject bin.`,
      steps,
      speed,
    );
  }

  // Moving things
  const clearing = CLEAR.test(text) && (Boolean(source) || targets.length > 0);
  const from = source ?? (clearing ? targets[0] : undefined);
  const dest = clearing && !source && targets.length === 1 ? scene.locations.find((l) => l.kind === "conveyor")?.id ?? "conveyor" : target === from ? undefined : target;
  const countMatch = text.match(COUNT);
  const wantsAll = ALL.test(text) || clearing || THEM.test(text);
  // "The red box" is one box; "the red boxes" is all of them.
  const oneNamed = /\bthe\s+(?:\w+\s+){0,2}(box|crate|billet|part|carton)\b/i.test(text) && !/\b(boxes|crates|billets|parts|cartons)\b/i.test(text);
  const single = !countMatch && !wantsAll && (SINGLE.test(text) || oneNamed || (IT.test(text) && kinds.length === 0 && colours.length === 0));
  const heightMatch = text.match(STACK_HEIGHT);
  const stackHeight = heightMatch ? toNumber(heightMatch[1]) : STACK_WORD.test(text) ? 4 : 0;

  if (!dest || (colours.length === 0 && kinds.length === 0 && !wantsAll && !countMatch && !single && !FRAGILE.test(text))) {
    return ask(ASK_TEXT, speed);
  }

  const destLoc = scene.locations.find((l) => l.id === dest);
  const accepts = destLoc?.accepts ?? [];
  const everyKind = scene.parts ? Object.keys(scene.parts) : ["box", "crate", "billet"];
  const wantedKinds: ObjectKind[] = kinds.length ? kinds : everyKind.filter((k) => accepts.includes(k));
  const misfit = wantedKinds.filter((k) => !accepts.includes(k));
  if (misfit.length && wantedKinds.length === misfit.length) {
    const standard = ["conveyor", "pallet_a", "pallet_b", "reject_bin", "parts_table", "cnc"].every((id) => scene.locations.some((l) => l.id === id));
    const takes = accepts.map((k) => kindName(k, 2)).join(", ");
    return ask(
      standard
        ? `${cap(kindName(misfit[0], 2))} don't go on ${pname(dest)}. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`
        : `${cap(kindName(misfit[0], 2))} don't go on ${pname(dest)}.${takes ? ` It takes ${takes}.` : ""}`,
      speed,
    );
  }

  let picked = objects
    .filter((o) => o.at !== dest)
    .filter((o) => !from || o.at === from)
    .filter((o) => wantedKinds.includes(o.kind))
    .filter((o) => colours.length === 0 || (o.color && colours.includes(o.color)))
    .filter((o) => !FRAGILE.test(text) || o.fragile)
    .sort((a, b) => (b.layer ?? 0) - (a.layer ?? 0));

  const heavy = picked.filter((o) => o.weight_kg > scene.robot.payload_kg);
  const skipDamaged = !DAMAGED.test(text) && destLoc?.kind !== "bin";
  const damaged = skipDamaged ? picked.filter((o) => o.condition === "damaged") : [];
  picked = picked.filter((o) => !heavy.includes(o) && !damaged.includes(o));
  if (countMatch) picked = picked.slice(0, toNumber(countMatch[1]));
  else if (single) picked = picked.slice(0, 1);

  if (picked.length === 0) {
    if (heavy.length) {
      const w = Math.max(...heavy.map((o) => o.weight_kg));
      const what = heavy.length === 1 ? `The ${describe(heavy[0])} weighs` : "Those weigh up to";
      return answer(`No. ${what} ${kgText(w)} kg and my payload is ${kgText(scene.robot.payload_kg)} kg, so it needs a forklift, two people or a bigger arm.`);
    }
    return ask(`I can't find anything like that which isn't already on ${pname(dest)}.`, speed);
  }

  const { steps, stuck } = schedule(
    sim,
    picked.map((o) => ({ id: o.id, loc: dest, cap: stackHeight || undefined })),
  );
  const n = picked.length - stuck.length;
  const kind = picked[0].kind;
  const colourText = colours.join(" and ");
  const where = pname(dest);
  const fragile = picked.some((o) => o.fragile);
  let notes = "";
  if (fragile) notes += " I'll carry the fragile box slowly and keep it on top.";
  if (damaged.length) notes += ` I left out the damaged box; say "reject damaged boxes" to bin it.`;
  if (heavy.length) {
    const payload = kgText(scene.robot.payload_kg);
    const weight = kgText(Math.max(...heavy.map((o) => o.weight_kg)));
    if (heavy.every((o) => o.kind === "crate")) notes += ` The ${weight} kg crate stays put: it's over my ${payload} kg payload.`;
    else notes += ` That weighs ${weight} kg, over my ${payload} kg payload, so it stays put.`;
  }
  if (stuck.length) {
    notes += ` ${cap(where)} runs out of room, so ${stuck.length} stay${stuck.length === 1 ? "s" : ""} where ${stuck.length === 1 ? "it is" : "they are"}.`;
  }
  if (speed < 500) notes += " Speed reduced to 250 mm/s.";
  const stackNote = stackHeight > 0;
  return done(
    `Moving ${n} ${colourText ? colourText + " " : ""}${kindName(kind, n)} to ${where}${stackNote ? `, stacked up to ${stackHeight} high` : ""}.${notes}`,
    steps,
    speed,
  );
}

function inOn(location: string, scene: SceneDescription): string {
  const kind = scene.locations.find((l) => l.id === location)?.kind;
  return location === "reject_bin" || location === "cnc" || kind === "bin" || kind === "machine" ? "in" : "on";
}

/** Can the arm lift it? Names the crate and the stock weights only when the cell has them. */
function liftReply(scene: SceneDescription, heavyAsked: boolean): string {
  const payload = kgText(scene.robot.payload_kg);
  // Only what really is inside the payload is called fine.
  const fine = (box: number, billet: number, b: string, t: string) => {
    const ok = [box <= scene.robot.payload_kg ? `boxes (${b} kg)` : "", billet <= scene.robot.payload_kg ? `billets (${t} kg)` : ""].filter(Boolean);
    return ok.length ? ` ${cap(ok.join(" and "))} ${ok.length > 1 ? "are" : "is"} fine.` : "";
  };
  const weightOf = (kind: ObjectKind) => scene.parts?.[kind]?.weight_kg ?? scene.objects.find((o) => o.kind === kind)?.weight_kg;
  const heaviest = scene.objects.filter((o) => o.weight_kg > scene.robot.payload_kg).sort((a, b) => b.weight_kg - a.weight_kg)[0];
  const [crate, box, billet] = [weightOf("crate"), weightOf("box"), weightOf("billet")];
  if (heaviest?.kind === "crate" && crate !== undefined && box !== undefined && billet !== undefined) {
    const [c, b, t] = [kgText(crate), kgText(box), kgText(billet)];
    return heavyAsked
      ? `No. The crate weighs ${c} kg and my payload is ${payload} kg, so it needs a forklift or two people.${fine(box, billet, b, t)}`
      : `Yes. Boxes weigh ${b} kg and billets ${t} kg, well inside my ${payload} kg payload. Only the ${c} kg crate is too heavy.`;
  }
  if (heaviest) {
    const w = kgText(heaviest.weight_kg);
    return heavyAsked
      ? `No. That weighs ${w} kg, over my ${payload} kg payload.`
      : `Yes, for most things. Only the heaviest, at ${w} kg, is over my ${payload} kg payload.`;
  }
  const most = kgText(Math.max(0, ...scene.objects.map((o) => o.weight_kg)));
  return `Yes. Nothing in the cell weighs more than ${most} kg, inside my ${payload} kg payload.`;
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Manoeuvres: turning, nudging, joints, the gripper, waypoints and arcs ------------------

const UNIT = "(mm|millimet\\w*|cm|centimet\\w*|metres?|meters?|m(?![a-z]))";
const DIST_G = new RegExp(`(-?\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "gi");
const HAS_DIST = new RegExp(`\\d\\s*${UNIT}`, "i");
const ANGLE = /(-?\d+(?:\.\d+)?)\s*(?:°|º|˚|degrees?(?![a-z])|degs?(?![a-z]))/i;
const ANGLE_WORD = /\b(ten|fifteen|twenty|thirty|forty[- ]five|sixty|ninety|(?:one |a )?hundred(?: and)? eighty|one eighty)\s*(?:degrees?|deg)(?![a-z])/i;
const ANGLE_TURN = /\b(quarter|half|full)[- ]turn\b/i;
const WORD_ANGLES: Record<string, number> = { ten: 10, fifteen: 15, twenty: 20, thirty: 30, "forty five": 45, sixty: 60, ninety: 90 };
const BARE = /(?<![\w.])-?\d+(?:\.\d+)?(?!\w|\.\d)/;
const CCW = /\b(anti-?\s?clockwise|counter-?\s?clockwise|ccw)\b/i;
const CW = /\bclockwise\b|\bcw\b/i;

const ROT_VERB = /\b(rotate|spin|twist|turn|swivel)\b/i;
const STRONG_ROT = /\b(rotate|spin|twist)\b/i;
const WEAK_OK = /\b(it|around|in place|on the spot|gripper|tool|wrist|hand)\b/i;
const SPIN_180 = /\bspin\b|\b(turn|flip)\b[^.]*\baround\b/i;
const TWIST = /\btwist\b|\btool'?s? (own )?axis\b|\b(its|own) axis\b/i;
const TILT_VERB = /\b(tilt|tip|lean)\b/i;
const FACE_VERB = /\b(face|facing|point|aim)\b/i;
const GRIPPER = /\b(gripper|grippers|fingers?|jaws?)\b/i;
const GRIP_CLOSE = /\b(close|shut)\b[^.]*\b(?:gripper|fingers?|jaws?)\b|\b(grip|clamp|clench|grab)\b/i;
const GRIP_OPEN = /\b(open)\b[^.]*\b(?:gripper|fingers?|jaws?)\b|\b(release|let go|drop)\b/i;
const PICK_UP = /\b(pick|lift|take|grab)\b/i;
const HOLD = /\bhold\b/i;
const MOVES = /\b(put|place|move|stack|carry|bring|send|pick|take|grab)\b/i;
const LAYER = /\blayers?\b/i;
const BIT = /\b(a bit|a little|slightly|a touch|a tad)\b/i;
const TOOL_AXIS = /\balong the (?:tool|gripper)\b|\bpush(?: it)? in\b|\bplunge\b/i;
const RETRACT = /\b(retract|withdraw|pull (?:it )?(?:out|back))\b/i;
const ARC_WORD = /\barc\b/i;
const ARC_POINT = new RegExp(`(-?\\d+(?:\\.\\d+)?)(?:\\s*,\\s*|\\s+)(-?\\d+(?:\\.\\d+)?)(?:\\s*,\\s*|\\s+)(-?\\d+(?:\\.\\d+)?)\\s*(mm|cm|m(?![a-z]))?`, "gi");
const SAVE_WP = /\b(remember|save|store|mark)\b[^.]*\b(position|pose|spot|location|place|point|here)\b/i;
const THIS_POS = /\b(this|current|here)\b/i;
const WP_NAME = /\b(?:as|called|named)\s+["“']?([a-z][a-z0-9_-]*)/i;
const GO_WORD = /\b(go|move|return|back|navigate|head)\b/i;
const ABSOLUTE = /\b(set|to)\s*-?\d|\bset\b/i;
const JOINT_WORDS: [JointName, RegExp][] = [
  ["wrist3", /\bwrist\s*(?:joint\s*)?(?:3|three)\b/i],
  ["wrist2", /\bwrist\s*(?:joint\s*)?(?:2|two)\b/i],
  ["wrist1", /\bwrist\s*(?:joint\s*)?(?:1|one)\b/i],
  ["base", /\bbase\b/i],
  ["shoulder", /\bshoulder\b/i],
  ["elbow", /\belbow\b/i],
];
const JOINT_NAME: Record<JointName, string> = {
  base: "base",
  shoulder: "shoulder",
  elbow: "elbow",
  wrist1: "wrist 1",
  wrist2: "wrist 2",
  wrist3: "wrist 3",
};

// Words for the six ways the tool can point or move: up, down, left, right, front, back.
const DIR_WORDS: [Facing, RegExp][] = [
  ["up", /\b(up|upwards?|raise)\b/gi],
  ["down", /\b(down|downwards?|lower)\b/gi],
  ["left", /\bleft\b/gi],
  ["right", /\bright\b/gi],
  ["front", /\b(front|forwards?|ahead)\b/gi],
  ["back", /\b(back|backwards?|rear|behind)\b/gi],
];
const DIR: Record<Facing, string> = {
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  front: "forward",
  back: "back",
};
const VEC: Record<Facing, [number, number]> = { right: [0, 1], left: [0, -1], up: [1, 1], down: [1, -1], front: [2, 1], back: [2, -1] };
const AXIS_DIRS: [Facing, Facing][] = [["right", "left"], ["up", "down"], ["front", "back"]];

// Flipping a part over where it lies, and picking it from the side
const FLIP_UPRIGHT = /\bupright\b|\bright side up\b|\bstand\b[^.]*\bup\b/i;
const FLIP_SIDE = /\bon\s+(?:its|their|a)\s+side\b|\bsideways\b/i;
const FLIP_OVER = /\bflip(?:ped|ping)?\b|\bupside[- ]?down\b|\bturn\b[^.]*\bover\b/i;
const APPROACH = /\bfrom\s+(?:the\s+)?(side|front|back|rear|left|right)(?:\s+side)?(?![a-z])/i;

const FLIP_ASK = 'Which part should I flip? For example: "flip the red box".';

const TILT_ASK = 'Which way and how far should I tilt it? For example: "tilt it forward 30°".';
const PART_ASK = 'Which part should I pick up? For example: "pick up the red box and hold it".';
const ARC_ASK = 'Give me a point to pass through and a point to end at, in mm. For example: "arc through 600,300,0 to 400,300,300".';
const jointAsk = (joint: JointName): string =>
  `How far should the ${JOINT_NAME[joint]} turn? For example: "turn the ${JOINT_NAME[joint]} 90 degrees".`;

/** What a manoeuvre does: its steps, a short phrase for the reply, and whether it leaves a part held. */
interface Doing {
  steps: Step[];
  say: string;
  holding?: boolean;
}
type Made = Doing | Result | null;
const isDoing = (x: Made): x is Doing => x !== null && "say" in x;

const fmt = (n: number): string => String(Math.round(n * 10) / 10);

function toMm(n: number, unit: string): number {
  return n * (/^(cm|centi)/i.test(unit) ? 10 : /^(m|metres?|meters?)$/i.test(unit) ? 1000 : 1);
}

/** The angle in the text, in degrees. Loose reads a bare number too, when no length is given. */
function angleOf(text: string, loose = false): number | null {
  const t = text.replace(/[−–]/g, "-");
  const digits = t.match(ANGLE);
  if (digits) return Number(digits[1]);
  const word = t.match(ANGLE_WORD);
  if (word) return /eighty/i.test(word[1]) ? 180 : WORD_ANGLES[word[1].toLowerCase().replace("-", " ")];
  const turn = t.match(ANGLE_TURN);
  if (turn) return { quarter: 90, half: 180, full: 360 }[turn[1].toLowerCase() as "quarter" | "half" | "full"];
  const bare = loose && !HAS_DIST.test(t) ? t.match(BARE) : null;
  return bare ? Number(bare[0]) : null;
}

/** Clockwise is negative, anticlockwise positive; a bare number keeps its own sign. */
const signed = (text: string, angle: number): number => (CCW.test(text) ? Math.abs(angle) : CW.test(text) ? -Math.abs(angle) : angle);
const sense = (by: number): string => (by < 0 ? "clockwise" : "anticlockwise");

/** Direction words in the text, in the order they come. */
function dirsIn(text: string): { dir: Facing; at: number; end: number }[] {
  const out: { dir: Facing; at: number; end: number }[] = [];
  for (const [dir, re] of DIR_WORDS) {
    for (const m of text.matchAll(re)) {
      // "Pick up", "pick it up", "stand it back up": part of the verb, not a direction.
      if (dir === "up" && /\b(pick|picks|picking|lift|lifts|stand|stands|hold|holds)\b(\s+\w+){0,2}\s*$/i.test(text.slice(0, m.index ?? 0))) continue;
      out.push({ dir, at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** "up 50 mm and left 10 mm", "10 cm to the left", "a bit forward" as one [right, up, front] vector. */
function relativeMm(text: string): [number, number, number] | null {
  const v: [number, number, number] = [0, 0, 0];
  const add = (dir: Facing, mm: number) => {
    const [axis, sign] = VEC[dir];
    v[axis] += sign * mm;
  };
  const found = [...text.matchAll(DIST_G)];
  let used = 0;
  found.forEach((m, i) => {
    const mm = toMm(Number(m[1]), m[2]);
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prev = i ? (found[i - 1].index ?? 0) + found[i - 1][0].length : 0;
    let dirs = dirsIn(text.slice(Math.max(used, prev), start));
    if (dirs.length === 0) {
      dirs = dirsIn(text.slice(end, found[i + 1]?.index ?? text.length)).map((d) => ({ ...d, at: d.at + end, end: d.end + end }));
      used = dirs.at(-1)?.end ?? used;
    }
    for (const d of dirs) add(d.dir, mm);
  });
  if (found.length === 0 && BIT.test(text)) for (const d of dirsIn(text)) add(d.dir, 20);
  return v.some((n) => n !== 0) ? v : null;
}

function finish(p: Parsed, doing: Doing): Result {
  const reply = `${cap(doing.say)}.` + (p.speed < 500 ? " Speed reduced to 250 mm/s." : "");
  // A plan that ends holding a part leaves it in the gripper: no home then.
  if (doing.holding) return { reply, question: null, steps: doing.steps, max_speed_mm_s: p.speed };
  return done(reply, doing.steps, p.speed);
}

interface Part {
  ref: { object: string } | { select: Selector };
  label: string;
}

/** The part a sentence names: by id when exactly one matches, otherwise by selector. */
function findPart(p: Parsed): Part | null {
  const { text, scene, colours, kinds } = p;
  const byId = scene.objects.find((o) => phrase(o.id).test(text));
  if (!byId && kinds.length === 0 && colours.length === 0) return null;
  const at = p.source ?? p.targets[0];
  const matches = byId
    ? [byId]
    : scene.objects.filter(
        (o) =>
          (kinds.length === 0 || kinds.includes(o.kind)) &&
          (colours.length === 0 || (o.color !== undefined && colours.includes(o.color))) &&
          (!at || o.at === at) &&
          (!FRAGILE.test(text) || o.fragile) &&
          (!DAMAGED.test(text) || o.condition === "damaged"),
      );
  if (matches.length === 0) return null;
  const one = matches.length === 1;
  const shown: SceneObject = one ? matches[0] : { ...matches[0], fragile: false, condition: "ok" };
  const label = `the ${describe(shown)}`;
  const select: Selector = { ...(kinds.length === 1 ? { kind: kinds[0] } : {}), ...(colours.length === 1 ? { color: colours[0] } : {}), ...(at ? { at } : {}) };
  return { ref: one ? { object: matches[0].id } : { select }, label };
}

/** "Remember this position as spot1": the name after "as", or `here`. */
function saveOf(p: Parsed): Made {
  const { text } = p;
  if (!SAVE_WP.test(text) || !THIS_POS.test(text) || p.kinds.length || p.colours.length) return null;
  const m = text.match(WP_NAME);
  const raw = (m?.[1] ?? "here").toLowerCase().replace(/-/g, "_");
  const name = ID.test(raw) ? raw : "here";
  return {
    steps: [{ op: "save_waypoint", name }],
    say: `remembering this position as ${name}`,
  };
}

/** "Go back to spot1", for a waypoint the cell has. */
function goOf(p: Parsed): Made {
  const wp = (p.scene.waypoints ?? []).find((w) => new RegExp(`(?<![a-z0-9_])${esc(w)}(?![a-z0-9_])`, "i").test(p.text));
  if (!wp || !GO_WORD.test(p.text)) return null;
  return { steps: [{ op: "move", to: wp }], say: `going back to ${wp}` };
}

/** "Do an arc through 600,300,0 to 400,300,300": two points in mm. */
function arcOf(p: Parsed): Made {
  if (!ARC_WORD.test(p.text)) return null;
  const points = [...p.text.matchAll(ARC_POINT)].map((m) => {
    const k = m[4] ? toMm(1, m[4]) : 1;
    return [Number(m[1]) * k, Number(m[2]) * k, Number(m[3]) * k] as [number, number, number];
  });
  if (points.length < 2) return ask(ARC_ASK, p.speed);
  const [via, to] = points;
  return {
    steps: [{ op: "arc", via_mm: via, to_mm: to }],
    say: `moving in an arc through ${via.join(", ")} to ${to.join(", ")} (mm)`,
  };
}

/** "Pick up the red box and hold it", "pick it up and rotate it 90 degrees": a pick, maybe a turn, no place. */
function holdOf(p: Parsed): Made {
  const { text } = p;
  if (!PICK_UP.test(text)) return null;
  const made = ROT_VERB.test(text) || TILT_VERB.test(text) ? (tiltOf(p) ?? spinOf(p)) : null;
  if (made && !isDoing(made)) return made;
  const turn: Doing | null = made;
  if (!turn && !HOLD.test(text)) return null;
  const part = findPart(p);
  if (!part) return ask(PART_ASK, p.speed);
  return {
    steps: [{ op: "pick", ...part.ref }, ...(turn?.steps ?? [])],
    say: `picking up ${part.label}${turn ? `, ${turn.say}` : ""} and holding it there`,
    holding: true,
  };
}

/** "Turn the base 90 degrees", "set wrist 3 to 0": one joint, by an angle or to one. */
function jointOf(p: Parsed): Made {
  const found = JOINT_WORDS.find(([, re]) => re.test(p.text));
  if (!found) return null;
  const [joint, re] = found;
  const rest = p.text.replace(re, " ");
  const absolute = ABSOLUTE.test(rest);
  if (!ROT_VERB.test(rest) && !absolute) return null;
  const angle = angleOf(rest, true);
  if (angle === null) return ask(jointAsk(joint), p.speed);
  const j = JOINT_NAME[joint];
  if (absolute) {
    return {
      steps: [{ op: "joint", joint, to_deg: angle }],
      say: `setting the ${j} to ${fmt(angle)}°`,
    };
  }
  const by = signed(rest, angle);
  const [s, mag] = [sense(by), fmt(Math.abs(by))];
  return {
    steps: [{ op: "joint", joint, by_deg: by }],
    say: `turning the ${j} ${mag}° ${s}`,
  };
}

/** "Turn the red box 90 degrees": a named part is turned where it lies. */
function turnPartOf(p: Parsed): Made {
  const { text } = p;
  if (!ROT_VERB.test(text) || TILT_VERB.test(text)) return null;
  const part = findPart(p);
  if (!part) return null;
  const by = signed(text, angleOf(text, true) ?? 90);
  const [l, s, mag] = [part.label, sense(by), fmt(Math.abs(by))];
  const step: Step = { op: "turn_part", ...part.ref, by_deg: by };
  return {
    steps: [step],
    say: `turning ${l} ${mag}° ${s} where it lies`,
  };
}

/** "Flip the red box", "lay it on its side", "stand the box up": a named part is turned over where it lies. */
function flipOf(p: Parsed): Made {
  const { text } = p;
  if (PICK_UP.test(text)) return null;
  const to = FLIP_UPRIGHT.test(text) ? "upright" : FLIP_SIDE.test(text) ? "on_side" : FLIP_OVER.test(text) ? "upside_down" : null;
  if (!to) return null;
  const part = findPart(p);
  if (!part) return /\baround\b/i.test(text) ? null : ask(FLIP_ASK, p.speed);
  const l = part.label;
  const say = to === "upright" ? `standing ${l} back upright where it lies` : to === "on_side" ? `laying ${l} on its side where it lies` : `turning ${l} upside down where it lies`;
  const step: Step = { op: "flip", ...part.ref, ...(to === "upside_down" ? {} : { to }) };
  return { steps: [step], say };
}

/** "Pick up the billet from the side", "grab the red box from the front and put it in the bin": a level approach. */
function approachOf(p: Parsed): Made {
  const { text } = p;
  const m = text.match(APPROACH);
  if (!m || !PICK_UP.test(text)) return null;
  const word = m[1].toLowerCase();
  const approach = word === "rear" ? "back" : (word as "side" | "front" | "back" | "left" | "right");
  // A station named is where the part goes, so it must not narrow the search for the part.
  const part = findPart({ ...p, targets: [] });
  if (!part) return ask(PART_ASK, p.speed);
  const pick: Step = { op: "pick", ...part.ref, approach };
  const how = approach === "side" ? "from the side" : `from the ${approach}`;
  const dest = p.targets.at(-1);
  if (dest) {
    return {
      steps: [pick, { op: "place", location: dest }],
      say: `picking up ${part.label} ${how} and putting it ${inOn(dest, p.scene)} ${placeName(dest, p.scene)}`,
    };
  }
  return { steps: [pick], say: `picking up ${part.label} ${how} and holding it there`, holding: true };
}

/** "Close the gripper", "grab it", "let go": the gripper alone, unless a part is named. */
function gripOf(p: Parsed): Made {
  const { text } = p;
  const alone = p.kinds.length === 0 && p.colours.length === 0 && p.hits.length === 0 && !p.scene.objects.some((o) => phrase(o.id).test(text));
  if (!GRIPPER.test(text) && !alone) return null;
  const close = text.search(GRIP_CLOSE);
  const open = text.search(GRIP_OPEN);
  if (close < 0 && open < 0) return null;
  if (open < 0 || (close >= 0 && close < open)) {
    return { steps: [{ op: "grip" }], say: "closing the gripper", holding: true };
  }
  return { steps: [{ op: "release" }], say: "opening the gripper" };
}

/** "Tilt it forward 30°": pitch for front and back, roll for left and right. */
function tiltOf(p: Parsed): Made {
  const { text } = p;
  if (!TILT_VERB.test(text)) return null;
  const side = dirsIn(text).find((d) => d.dir !== "up" && d.dir !== "down")?.dir;
  const angle = angleOf(text);
  if (!side || !angle) return ask(TILT_ASK, p.speed);
  const by = Math.abs(angle) * (side === "front" || side === "right" ? 1 : -1);
  const [d, mag] = [DIR[side], fmt(Math.abs(angle))];
  return {
    steps: [{ op: "rotate", about: side === "front" || side === "back" ? "pitch" : "roll", by_deg: by }],
    say: `tilting the tool ${mag}° ${d}`,
  };
}

/** "Face the front", "point the tool left": only the orientation changes. */
function faceOf(p: Parsed): Made {
  if (!FACE_VERB.test(p.text)) return null;
  const dir = dirsIn(p.text)[0]?.dir;
  if (!dir) return null;
  return { steps: [{ op: "move", face: dir }], say: `turning the tool to face ${DIR[dir]}` };
}

/** "Rotate it 90 degrees", "spin it around", "twist the tool 30°": a turn where the tool stands. */
function spinOf(p: Parsed): Made {
  const { text } = p;
  if (!ROT_VERB.test(text)) return null;
  let angle = angleOf(text, true);
  if (angle === null) {
    if (!STRONG_ROT.test(text) && !WEAK_OK.test(text)) return null;
    angle = SPIN_180.test(text) ? 180 : 90;
  }
  if (angle === 0) return null;
  const by = signed(text, angle);
  const [s, mag] = [sense(by), fmt(Math.abs(by))];
  if (TWIST.test(text)) {
    return {
      steps: [{ op: "rotate", about: "tool", by_deg: by }],
      say: `twisting the tool ${mag}° ${s} about its own axis`,
    };
  }
  return {
    steps: [{ op: "rotate", by_deg: by }],
    say: `turning the tool ${mag}° ${s} where it stands`,
  };
}

/** "Move up 50 mm", "go left 10 cm", "push in 10 mm": a straight move from where the tool is. */
function nudgeOf(p: Parsed): Made {
  const { text } = p;
  if (p.kinds.length || p.colours.length || p.hits.length || ADD_WORD.test(text) || STATION_WORDS.some(([, re]) => re.test(text))) return null;
  if (TOOL_AXIS.test(text)) {
    const first = text.match(new RegExp(DIST_G.source, "i"));
    if (!first) return null;
    const mm = toMm(Number(first[1]), first[2]) * (RETRACT.test(text) ? -1 : 1);
    return {
      steps: [{ op: "move", by_mm: [0, 0, mm], frame: "tool" }],
      say: `moving ${fmt(mm)} mm along the tool`,
    };
  }
  const v = relativeMm(text);
  if (!v) return null;
  const bits = AXIS_DIRS.flatMap(([pos, neg], i) => (v[i] === 0 ? [] : [{ d: DIR[v[i] > 0 ? pos : neg], mm: fmt(Math.abs(v[i])) }]));
  return {
    steps: [{ op: "move", by_mm: v }],
    say: `moving ${bits.map((b) => `${b.mm} mm ${b.d}`).join(" and ")}`,
  };
}

/**
 * Turns, nudges, joint moves, the gripper, waypoints and arcs. Signals ("turn on the lamp") and
 * palletizing ("turn every other layer") keep their own meaning, and so does moving parts to a station.
 */
function manoeuvreIntent(p: Parsed): Result | null {
  const { text } = p;
  if (PALLETIZE.test(text) || INTERLOCK.test(text) || LAYER.test(text)) return null;
  // Flipping and side picks name their own part (and a station to put it on): they come before the guards below.
  for (const make of [flipOf, approachOf]) {
    const made = make(p);
    if (made) return isDoing(made) ? finish(p, made) : made;
  }
  if ((TURN_ON.test(text) || TURN_OFF.test(text)) && angleOf(text) === null && !GRIPPER.test(text)) return null;
  if (MOVES.test(text) && p.targets.length > 0) return null;
  for (const make of [saveOf, goOf, arcOf, holdOf, jointOf, turnPartOf, gripOf, tiltOf, faceOf, spinOf, nudgeOf]) {
    const made = make(p);
    if (made) return isDoing(made) ? finish(p, made) : made;
  }
  return null;
}

// Intents beyond moving things ---------------------------------------------------

/** What planOffline has read from the sentence by the time it tries the program and edit intents. */
interface Parsed {
  text: string;
  speed: number;
  scene: SceneDescription;
  colours: Color[];
  kinds: ObjectKind[];
  source?: string;
  targets: string[];
  hits: Hit[];
}

/** "palletize the conveyor onto pallet A 3 times": the rest of the sentence is planned, then looped. */
function repeatIntent(p: Parsed): Result | null {
  const m = p.text.match(TIMES);
  if (!m) return null;
  const times = Math.min(500, Math.max(1, toNumber(m[1])));
  const rest = p.text.replace(m[0], " ").replace(REPEAT_WORD, " ").replace(/\s+/g, " ").trim();
  if (!rest) return ask(ASK_TEXT, p.speed);
  const inner = planOffline(rest, p.scene);
  if (inner.steps.length === 0 || inner.cell_edits?.length || inner.steps.some((s) => s.op === "repeat")) return inner;

  // A pick by id would find its part already moved on the second pass; only selectors and state-free steps loop.
  if (inner.steps.some((s) => s.op === "pick" && s.object !== undefined)) {
    return { ...inner, reply: inner.reply + " The parts can only be moved once, so I'll do a single pass." };
  }
  const body = inner.steps.at(-1)?.op === "home" ? inner.steps.slice(0, -1) : inner.steps;
  return { ...inner, reply: `Repeating ${times} times: ` + inner.reply, steps: [{ op: "repeat", times, body }, { op: "home" }] };
}

/** Production: take parts from the source, bin the damaged, split the rest by colour, swap what fills up. */
function productionIntent(p: Parsed): Result | null {
  const { text, scene } = p;
  if (!PRODUCTION.test(text) && !CONTINUOUS.test(text)) return null;
  const pallets = scene.locations.filter((l) => l.kind === "pallet");
  const bin = scene.locations.find((l) => l.kind === "bin");
  const feed = scene.locations.find((l) => l.source) ?? scene.locations.find((l) => l.kind === "conveyor");
  if (!feed || pallets.length === 0) {
    return ask("Production needs a station that parts arrive on and at least one pallet to fill, and this cell lacks one.", p.speed);
  }
  const [first, second] = pallets;
  const heldIf = (select: Selector, location: string): Step => ({ op: "if", condition: { type: "held", select }, then: [{ op: "place", location }] });
  const guards = [first, ...(second ? [second] : []), ...(bin ? [bin] : [])].map(
    (l): Step => ({ op: "if", condition: { type: "full", station: l.id }, then: [{ op: "swap", station: l.id }] }),
  );
  const body: Step[] = [...guards, { op: "pick", select: { at: feed.id, order: "front" } }];
  // The gripper may be empty after an `if`, so every placement is guarded by what is held.
  if (bin) body.push(heldIf({ condition: "damaged" }, bin.id));
  if (second) {
    for (const color of ["red", "yellow"] as Color[]) body.push(heldIf({ color }, first.id));
    for (const color of ["blue", "green"] as Color[]) body.push(heldIf({ color }, second.id));
  } else body.push(heldIf({}, first.id));

  const [f, a, b] = [placeName(feed.id, scene), placeName(first.id, scene), placeName((second ?? first).id, scene)];
  const d = bin ? placeName(bin.id, scene) : f;
  return done(
    `Running production: I'll take each part from ${f}${bin ? `, put damaged ones in ${d}` : ""}${second ? `, send red and yellow to ${a} and blue and green to ${b}` : `, and put the rest on ${a}`}. A full ${bin ? "pallet or bin" : "pallet"} is swapped for an empty one. Say "stop" to end it.`,
    [{ op: "repeat", forever: true, body }],
    800,
  );
}

/** "Palletize the conveyor onto pallet A, 2 layers, interlocked". */
function palletizeIntent(p: Parsed): Result | null {
  const { text, scene, colours, kinds, source, targets } = p;
  if (!PALLETIZE.test(text) && !(STACK_WORD.test(text) && ALL.test(text) && source && colours.length === 0)) return null;
  const kindOf = (id: string) => scene.locations.find((l) => l.id === id)?.kind;
  let from = source ?? (targets.length > 1 ? targets[0] : undefined);
  let to = targets.filter((t) => t !== from).at(-1);
  // A single station named without "from" is the pallet to fill, unless it's something else.
  if (!from && targets.length === 1 && kindOf(targets[0]) !== "pallet") {
    from = targets[0];
    to = undefined;
  }
  from = from ?? scene.locations.find((l) => l.kind === "conveyor" && l.id !== to)?.id;
  to = to ?? scene.locations.find((l) => l.kind === "pallet" && l.id !== from)?.id;
  if (!from || !to || from === to) {
    return ask("Palletizing needs a station to take parts from and a pallet to stack them on.", p.speed);
  }
  const select: Selector = {};
  if (colours.length === 1) select.color = colours[0];
  if (kinds.length === 1) select.kind = kinds[0];
  const countMatch = text.match(COUNT);
  const heightMatch = text.match(STACK_HEIGHT);
  const layers = heightMatch ? toNumber(heightMatch[1]) : undefined;
  const interlock = INTERLOCK.test(text);
  const step: Step = {
    op: "palletize", from, to,
    ...(Object.keys(select).length ? { select } : {}),
    ...(countMatch ? { count: toNumber(countMatch[1]) } : {}),
    ...(layers ? { layers } : {}),
    ...(interlock ? { interlock: true } : {}),
  };
  const [f, t] = [placeName(from, scene), placeName(to, scene)];
  return done(
    `Palletizing from ${f} onto ${t}${layers ? `, ${layers} ${layers === 1 ? "layer" : "layers"} high` : ""}${interlock ? ", turning every other layer so they interlock" : ""}.`,
    [step],
    p.speed,
  );
}

/** "Turn on the lamp", "wait for door open": only for signals the cell has. */
function signalStep(text: string, scene: SceneDescription): { step: Step; reply: string } | null {
  const signals = scene.signals ?? [];
  const find = (dir: "in" | "out") => signals.filter((s) => s.dir === dir && phrase(s.name).test(text)).sort((a, b) => b.name.length - a.name.length)[0];
  const label = (name: string) => name.replace(/_/g, " ");
  if (WAIT.test(text)) {
    const s = find("in");
    if (s) {
      return {
        step: { op: "wait_input", signal: s.name, value: true, timeout_s: 30 },
        reply: `Waiting up to 30 s for ${label(s.name)}.`,
      };
    }
  }
  const off = TURN_OFF.test(text);
  if (off || TURN_ON.test(text)) {
    const s = find("out");
    if (s) {
      return {
        step: { op: "set_output", signal: s.name, value: !off },
        reply: `Turning ${label(s.name)} ${off ? "off" : "on"}.`,
      };
    }
  }
  return null;
}

function signalIntent(p: Parsed): Result | null {
  if (!p.scene.signals?.length) return null;
  const then = THEN.exec(p.text);
  const first = signalStep(then ? p.text.slice(0, then.index) : p.text, p.scene);
  if (!first) return null;
  const steps: Step[] = [first.step];
  let reply = first.reply;
  let edits: CellEdit[] | undefined;
  const tail = then ? p.text.slice(then.index + then[0].length).trim() : "";
  if (tail) {
    const rest = planOffline(tail, p.scene);
    steps.push(...(rest.steps.at(-1)?.op === "home" ? rest.steps.slice(0, -1) : rest.steps));
    edits = rest.cell_edits;
    const more = rest.reply || rest.question;
    if (more) reply += ` ${more}`;
  }
  return { ...done(reply, steps, p.speed), ...(edits ? { cell_edits: edits } : {}) };
}

/** "Glue a rectangle on the parts table": a path just above the station's surface. */
function traceIntent(p: Parsed): Result | null {
  const { text, scene } = p;
  if (!TRACE.test(text)) return null;
  const station = p.targets.at(-1) ?? p.source;
  if (!station) {
    return ask("Which station should I trace the path on?", p.speed);
  }
  const shape = TRACE_SHAPE_WORDS.find(([, re]) => re.test(text))?.[0] ?? "rectangle";
  const signal = scene.signals?.find((s) => s.dir === "out" && /glue|dispense|tool/i.test(s.name))?.name;
  const step: Step = { op: "trace", station, shape, height_mm: 5, speed_mm_s: 100, ...(signal ? { signal } : {}) };
  return done(
    `Tracing a ${shape} on ${placeName(station, scene)}, 5 mm above the surface at 100 mm/s${signal ? `, with ${signal.replace(/_/g, " ")} on` : ""}.`,
    [step],
    p.speed,
  );
}

const STATION_LABELS: Record<StationKind, string> = {
  conveyor: "conveyor",
  pallet: "pallet",
  bin: "bin",
  table: "table",
  machine: "machine",
};

/** The sides named in the text, front and back first: "back-right". */
function directions(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(DIRECTION)) {
    const w = m[0].toLowerCase();
    found.add(/^(front|forward)$/.test(w) ? "front" : /^(back|rear|behind)$/.test(w) ? "back" : w === "left" ? "left" : "right");
  }
  return ["front", "back", "left", "right"].filter((d) => found.has(d));
}

/** "in front", "at the back", "on the left", "at the back-right". */
const whereText = (dirs: string[]): string =>
  dirs.length === 1 && dirs[0] === "front" ? "in front" : dirs.length === 1 && (dirs[0] === "left" || dirs[0] === "right") ? `on the ${dirs[0]}` : `at the ${dirs.join("-")}`;

/** The id for a new station: its name as written, or the next free <kind>_<n> (pallet_c after pallet_a, pallet_b). */
function newStationId(kind: StationKind, name: string | undefined, taken: Set<string>): string {
  const given = name?.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (given && ID.test(given) && !taken.has(given)) return given;
  if (kind === "pallet") {
    for (const letter of "abcdefghijklmnopqrstuvwxyz") if (!taken.has(`pallet_${letter}`)) return `pallet_${letter}`;
  }
  let n = 1;
  while (taken.has(`${kind}_${n}`)) n++;
  return `${kind}_${n}`;
}

const STATION_OF_WORD = (word: string): StationKind =>
  /^(conveyor|belt)/i.test(word) ? "conveyor" : /^pallet/i.test(word) ? "pallet" : /^bin/i.test(word) ? "bin" : /^(table|tray)/i.test(word) ? "table" : "machine";

/**
 * Every station a sentence asks to have built, with what each starts with: "a table with 4 billets,
 * two pallets on the left and a bin" is a table, its billets, two pallets and a bin.
 */
function stationsToBuild(text: string, taken: Set<string>, scene: SceneDescription): { edits: CellEdit[]; said: string[] } {
  const found = [...text.matchAll(NEW_STATION)].filter((m) => !/\b(to|on|onto|in|into|from|at)\s+$/i.test(text.slice(0, m.index)));
  const edits: CellEdit[] = [];
  const said: string[] = [];
  found.forEach((m, i) => {
    const kind = STATION_OF_WORD(m[3]);
    const many = m[2] ? Math.min(6, Math.max(1, toNumber(m[2]))) : 1;
    const tail = text.slice((m.index ?? 0) + m[0].length, found[i + 1]?.index ?? text.length);
    const dirs = directions(tail);
    const named = many === 1 ? tail.match(NAMED) : null;
    const load = tail.match(LOADED_WITH);
    const part = load ? kindsIn(load[0], scene)[0] : undefined;
    const count = load && part ? Math.min(200, Math.max(1, toNumber(load[1]))) : 0;
    const colour = load?.[2]?.toLowerCase() as Color | undefined;
    for (let k = 0; k < many; k++) {
      const id = newStationId(kind, named?.[1], taken);
      taken.add(id);
      edits.push({ edit: "add_station", id, kind, ...(dirs.length ? { where: dirs.join("-") } : {}) });
      if (part) edits.push({ edit: "add_objects", kind: part, at: id, count, ...(colour ? { color: colour } : {}) });
    }
    const label = STATION_LABELS[kind];
    said.push(
      `${many > 1 ? `${many} ` : "a "}${label}${many > 1 ? "s" : ""}${part ? ` with ${countText(count, part, colour)}` : ""}${dirs.length ? ` ${whereText(dirs)}` : ""}`,
    );
  });
  return { edits, said };
}

const listed = (items: string[]): string =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

const MAKE_WORD = /\b(add|define|create|make|new)\b/i;
const DIMENSIONS = /(\d+(?:\.\d+)?)\s*(?:x|×|\*|by)\s*(\d+(?:\.\d+)?)\s*(?:x|×|\*|by)\s*(\d+(?:\.\d+)?)\s*(mm|cm|m)?\b/i;
const WEIGHT = /(\d+(?:\.\d+)?)\s*(kg|kilos?|g|grams?)\b/i;
const POINT = /(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*(mm|cm|m)\b/i;
const RENAME = /\b(?:rename|call|name)\s+(?:the|this|my)?\s*cell\s+(?:to\s+|as\s+)?["“']?(.+?)["”']?[.!]?$/i;

/** The name after "called": its words up to where the sentence moves on, as an id. */
function givenName(text: string): string | undefined {
  const named = text.match(NAMED);
  const words = (named?.[1] ?? "").split(/\s+/);
  const stop = words.findIndex((w) => /^(that|which|with|means?|is|are|on|pin|for|and|\d.*)$/i.test(w));
  const name = (stop < 0 ? words : words.slice(0, stop)).join("_").toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return name && ID.test(name) ? name : undefined;
}

/**
 * The cell's own vocabulary: a part with its size and weight, a named signal, a named point, the
 * cell's name. These come before everything else, so "add an input called door_open" is never
 * read as a step that waits on it.
 */
function defineIntent(p: Parsed): Result | null {
  const { text, scene, colours } = p;
  const edit = (e: CellEdit, reply: string): Result => ({ ...answer(reply), cell_edits: [e] });

  const rename = text.match(RENAME);
  if (rename) {
    const name = rename[1].trim().slice(0, 80);
    return edit({ edit: "rename", name }, `Naming the cell "${name}".`);
  }
  if (!MAKE_WORD.test(text)) return null;
  const name = givenName(text);

  // "Add a part called bracket, 80 x 40 x 120 mm, 0.5 kg"
  const size = text.match(DIMENSIONS);
  const weight = text.match(WEIGHT);
  if (size && weight && /\b(part|component|workpiece|item|product)\b/i.test(text)) {
    if (!name) return ask('What is the part called? For example: "add a part called bracket, 80 x 40 x 120 mm, 0.5 kg".');
    const unit = (size[4] ?? "mm").toLowerCase();
    const k = unit === "m" ? 1000 : unit === "cm" ? 10 : 1;
    const size_mm = [Number(size[1]) * k, Number(size[2]) * k, Number(size[3]) * k] as [number, number, number];
    const weight_kg = /^g/i.test(weight[2]) ? Number(weight[1]) / 1000 : Number(weight[1]);
    const shape = /\b(cylind\w*|round|rod|bar|tube)\b/i.test(text) ? ("cylinder" as const) : undefined;
    return edit(
      { edit: "define_part", kind: name, size_mm, weight_kg, ...(shape ? { shape } : {}), ...(colours[0] ? { color: colours[0] } : {}) },
      `Defining the part ${name}: ${size_mm.join(" × ")} mm (width, height, depth), ${weight_kg} kg.`,
    );
  }

  // "Add an input called part_damaged on pin 3 that means damaged", "add an output called lamp"
  const signal = text.match(/\b(inputs?|outputs?|sensors?|signals?)\b/i);
  if (signal && name) {
    const dir = /output/i.test(text) ? ("out" as const) : ("in" as const);
    const pin = text.match(/\b(?:pin|input|output|di|do)\s*#?(\d)\b/i);
    const meaning = text.match(/\b(?:means?|when|for)\b(.*)$/i)?.[1] ?? "";
    const kind = kindsIn(meaning, scene)[0];
    const colour = COLORS.find(([, re]) => re.test(meaning))?.[0];
    const means: Selector = {
      ...(DAMAGED.test(meaning) ? { condition: "damaged" as const } : {}),
      ...(FRAGILE.test(meaning) ? { fragile: true } : {}),
      ...(colour ? { color: colour } : {}),
      ...(kind && !colour && !DAMAGED.test(meaning) ? { kind } : {}),
    };
    const has = dir === "in" && Object.keys(means).length > 0;
    return edit(
      { edit: "add_signal", name, dir, ...(pin ? { pin: Number(pin[1]) } : {}), ...(has ? { means } : {}) },
      `Adding the ${dir === "in" ? "input" : "output"} ${name}${pin ? ` on pin ${pin[1]}` : ""}${has ? ", which tells the program what kind of part is at the pick position" : ""}.`,
    );
  }

  // "Add a waypoint called safe at 400, 300, 200 mm" (right, up, in front of the base)
  const point = text.match(POINT);
  if (point && name && /\b(waypoint|point|position|pose)\b/i.test(text)) {
    const unit = point[4].toLowerCase();
    const k = unit === "m" ? 1000 : unit === "cm" ? 10 : 1;
    const xyz_mm = [Number(point[1]) * k, Number(point[2]) * k, Number(point[3]) * k] as [number, number, number];
    return edit(
      { edit: "add_waypoint", name, xyz_mm },
      `Setting the waypoint ${name} at ${xyz_mm.join(", ")} mm (right, up and in front of the base).`,
    );
  }
  return null;
}

/** Changes to the cell itself: stations, arm, gripper, parts, a fresh cell. Steps stay empty. */
function editIntent(p: Parsed): Result | null {
  const { text, scene, colours, source, targets, hits } = p;
  const edit = (e: CellEdit, reply: string): Result => ({ ...answer(reply), cell_edits: [e] });

  // Station names and object words are told apart on the text with the station names blanked out.
  let plain = text;
  for (const h of [...hits].reverse()) plain = plain.slice(0, h.index) + " ".repeat(h.length) + plain.slice(h.index + h.length);
  const objectKinds = kindsIn(plain, scene);
  const objectWords = objectKinds.length > 0 || colours.length > 0 || DAMAGED.test(plain) || ALL.test(plain) || FRAGILE.test(plain);
  const armMatch = text.match(ARM);
  const arm = armMatch ? `UR${armMatch[1].toLowerCase()}` : undefined;

  if (NEW_CELL.test(text)) {
    const gripper = VACUUM.test(text) ? "vacuum" : FINGERS.test(text) ? "fingers" : undefined;
    const start: CellEdit = { edit: "new_cell", ...(arm ? { arm } : {}), ...(gripper ? { gripper } : {}) };
    // The old cell's stations are gone, so nothing in the sentence names one of them.
    const built = stationsToBuild(text, new Set(), { ...scene, locations: [], objects: [] });
    if (built.edits.length) {
      return {
        ...answer(`Starting a new cell${arm ? ` with a ${arm}` : ""}: ${listed(built.said)}.`),
        cell_edits: [start, ...built.edits],
      };
    }
    return edit(start, `Starting a blank cell${arm ? ` with a ${arm}` : ""}.`);
  }
  if (arm && USE_ARM.test(text)) {
    return edit({ edit: "set_arm", arm }, `Switching the arm to a ${arm}.`);
  }
  if (USE_ARM.test(text) && (VACUUM.test(text) || FINGERS.test(text))) {
    const gripper = VACUUM.test(text) ? "vacuum" : "fingers";
    return edit({ edit: "set_gripper", gripper }, gripper === "vacuum" ? "Fitting the vacuum gripper." : "Fitting the two-finger gripper.");
  }

  if (ADD_WORD.test(text)) {
    // More than one thing to build, or a station with something on it.
    const built = stationsToBuild(text, new Set(scene.locations.map((l) => l.id)), scene);
    if (built.edits.length >= 2) {
      return {
        ...answer(`Adding ${listed(built.said)}.`),
        cell_edits: built.edits,
      };
    }
    const at = targets.at(-1) ?? source;
    if (objectKinds.length > 0 && at) {
      const amount = plain.match(new RegExp(NUM, "i"));
      const count = Math.min(200, Math.max(1, amount ? toNumber(amount[1]) : 1));
      const kind = objectKinds[0];
      const color = colours[0];
      const where = placeName(at, scene);
      return edit(
        {
          edit: "add_objects", kind, at, count,
          ...(color ? { color } : {}),
          ...(FRAGILE.test(plain) ? { fragile: true } : {}),
          ...(DAMAGED.test(plain) ? { damaged: true } : {}),
        },
        `Adding ${countText(count, kind, color)} to ${where}.`,
      );
    }
    // The new station is the first station word after "add", before any name or place it is next to.
    const named = text.match(NAMED);
    const body = named ? text.replace(named[0], " ") : text;
    const after = body.slice(Math.max(0, body.search(ADD_WORD)));
    const found = STATION_WORDS.map(([kind, re]) => ({ kind, at: after.search(re) })).filter((f) => f.at >= 0).sort((a, b) => a.at - b.at)[0];
    if (found && objectKinds.length === 0) {
      const dirs = directions(named ? plain.replace(named[0], " ") : plain);
      const id = newStationId(found.kind, named?.[1], new Set(scene.locations.map((l) => l.id)));
      const label = STATION_LABELS[found.kind];
      return edit(
        { edit: "add_station", id, kind: found.kind, ...(dirs.length ? { where: dirs.join("-") } : {}) },
        `Adding a ${label} called ${id}${dirs.length ? `, ${whereText(dirs)}` : ""}.`,
      );
    }
  }

  const subject = targets[0] ?? source;
  if (REMOVE_WORD.test(text) && !objectWords && subject) {
    return edit({ edit: "remove_station", id: subject }, `Removing ${placeName(subject, scene)} from the cell.`);
  }
  if (MOVE_WORD.test(text) && !objectWords && subject) {
    const dirs = directions(plain);
    const distance = text.match(DISTANCE);
    if (dirs.length === 0) return null;
    const n = placeName(subject, scene);
    if (distance) {
      const mm = Number(distance[1]) * (/^(cm|centimet)/i.test(distance[2]) ? 10 : 1);
      const dx = (dirs.includes("right") ? 1 : 0) - (dirs.includes("left") ? 1 : 0);
      const dz = (dirs.includes("front") ? 1 : 0) - (dirs.includes("back") ? 1 : 0);
      return edit(
        { edit: "move_station", id: subject, ...(dx ? { dx_mm: dx * mm } : {}), ...(dz ? { dz_mm: dz * mm } : {}) },
        `Moving ${n} ${mm} mm ${dirs.join("-")}.`,
      );
    }
    return edit(
      { edit: "move_station", id: subject, where: dirs.join("-") },
      `Moving ${n} to the ${dirs.join("-")}.`,
    );
  }
  return null;
}
