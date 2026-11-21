import {
  ID,
  MACHINE_SECONDS,
  type CellEdit,
  type Color,
  type Facing,
  type JointName,
  type Lang,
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
// questions about the cell, and the payload and fragile rules, in English, BM
// and Chinese. It reads the stations, parts, payload and signals of the cell it
// is given, repeats tasks, palletizes, runs production, traces paths and edits
// the cell by description. A small simulation keeps every pick on top of its stack.

type Result = {
  reply: string;
  language: Lang;
  question: string | null;
  steps: Step[];
  max_speed_mm_s: number;
  playground?: boolean;
  cell_edits?: CellEdit[];
};
type Text = Record<Lang, string>;

const COLORS: [Color, RegExp][] = [
  ["red", /\b(red|merah)\b|红/i],
  ["blue", /\b(blue|biru)\b|蓝/i],
  ["yellow", /\b(yellow|kuning)\b|黄/i],
  ["green", /\b(green|hijau)\b|绿/i],
];

const KIND_WORDS: [ObjectKind, RegExp][] = [
  ["billet", /\b(billets?|parts?|blanks?|bilet|komponen)\b|坯料|零件|工件/i],
  ["crate", /\b(crates?|peti)\b|板条箱|木箱/i],
  ["box", /\b(box(es)?|cartons?|kotak)\b|箱子|纸箱/i],
];

const PLACES: [string, RegExp][] = [
  ["pallet_a", /\b(pallet|palet)\s*a\b|a\s*号?\s*托盘|托盘\s*a/gi],
  ["pallet_b", /\b(pallet|palet)\s*b\b|b\s*号?\s*托盘|托盘\s*b/gi],
  ["reject_bin", /\b(reject|bin|scrap|trash|buang)\b|\btong\b|废料箱|废料|垃圾/gi],
  ["parts_table", /\b(parts?\s+table|table|meja)\b|零件台/gi],
  ["cnc", /\b(cnc|machine)\b|\bmesin\b|机床|数控/gi],
  ["conveyor", /\b(conveyor|konveyor)\b|传送带/gi],
];
const FROM = /\b(from|off|dari)\s*(the\s+)?$|从\s*$/i;

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6,
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6,
};
const NUM = "(\\d+|one|two|three|four|five|six|satu|dua|tiga|empat|lima|enam|一|二|两|三|四|五|六)";
const STACK_HEIGHT = new RegExp(`${NUM}\\s*(high|tall|layers?|levels?|tingkat|lapis|层)`, "i");
const STACK_WORD = /\b(stack|susun|tindih)\b|叠|堆/i;
const COUNT = new RegExp(`${NUM}\\s*(red|blue|yellow|green|merah|biru|kuning|hijau|raw|mentah)?\\s*(boxes|box|kotak|billets?|parts?|bilet|komponen|个|箱|件|根)`, "i");
const SINGLE = /\b(a|an|one|satu|sebuah|sebiji)\s+(red|blue|yellow|green|box|billet|part|crate|merah|biru|kuning|hijau|kotak|bilet)\b|一个|一件|一根/i;
const ALL = /\b(all|every|everything|semua|segala|kesemua)\b|所有|全部/i;
const SLOW = /\b(slow|slowly|careful|carefully|gently|perlahan|lambat|pelan|hati-hati)\b|慢|小心/i;
const FAST = /\b(fast|quick|quickly|faster|cepat|laju)\b|快/i;
const PEOPLE = /\b(people|person|worker|operator|orang|pekerja)\b|工人|有人/i;

const HELP = /\b(help|what can you do|bantuan|boleh buat apa)\b|你能做什么|帮助|怎么用/i;
const HOW_MANY = /\b(how many|count|berapa)\b|多少|几个|几件|几根/i;
const WHERE = /\b(where|di mana|mana)\b|在哪/i;
const WHATS_ON = /\b(what'?s|what is|what are|apa (yang )?ada)\b|有什么|有哪些/i;
const CAN_LIFT = /\b(can you|could you|are you able|boleh(kah)?)\b.*\b(lift|carry|move|pick|handle|angkat|bawa|pindah)|能不能|能否|能.{0,2}(搬|举|拿)|可以.{0,4}(搬|举|拿)|搬得动/i;
const TEND = /\b(tend|machine|machining|mill|process|cut|mesinkan|proses|larik)\b|加工|上下料/i;
const SORT = /\b(sort|organi[sz]e|by colou?r|asingkan|isih|ikut warna)\b|分类|分拣|按颜色/i;
const DAMAGED = /\b(damaged?|broken|defect(ive|s)?|faulty|rosak|cacat|pecah|qc)\b|损坏|破损|次品|坏/i;
const FRAGILE = /\b(fragile|mudah pecah)\b|易碎/i;
const CLEAR = /\b(clear|empty|unload|kosongkan)\b|清空|卸/i;

// Programs: loops, palletizing, production, signals and paths
const TIMES_EN = new RegExp(`\\b${NUM}\\s*(?:times|kali)\\b`, "i");
const TIMES_ZH = new RegExp(`${NUM}\\s*次|重复\\s*${NUM}`, "i");
const REPEAT_WORD = /\b(repeat|ulang)\b|重复/gi;
const PALLETIZE = /\bpalleti[sz](e|ing)\b|码垛/i;
const INTERLOCK = /\b(interlock(ed|ing)?|alternate|alternating|brick|selang(-seli)?)\b|交错/i;
const PRODUCTION = /\b(run|start|begin)\s+(the\s+)?production\b|\bproduction mode\b|\b(jalankan|mulakan)\s+(mod\s+)?pengeluaran\b|开始生产|运行生产/i;
const CONTINUOUS = /\bkeep\b.*\bgoing\b|\bcontinuous(ly)?\b|\bnon-?stop\b|\bforever\b|\bberterusan\b|持续/i;
const THEN = /\b(then|kemudian|lepas itu)\b|然后/i;
const WAIT = /\b(wait|tunggu)\b|等待|等/i;
const TURN_OFF = /\b(turn|switch|set)\b[^.]*?\boff\b|\bmatikan\b|关闭|关掉/i;
const TURN_ON = /\b(turn|switch|set)\b[^.]*?\bon\b|\bhidupkan\b|打开|开启/i;
const TRACE = /\b(trace|glue|dispense|seal|inspect)\b|\bgam\b|涂胶|点胶/i;
const TRACE_SHAPE_WORDS: [TraceShape, RegExp][] = [
  ["circle", /\b(circle|circular|round|bulatan|bulat)\b|圆/i],
  ["zigzag", /\b(zig-?zag)\b|之字|锯齿/i],
  ["line", /\b(line|garis|garisan)\b|直线|线/i],
  ["rectangle", /\b(rectangle|rectangular|square|segi empat)\b|矩形|方形/i],
];

// Cell edits by description
const ADD_WORD = /\b(add|tambah|insert|new)\b|添加|加一个|加个|再加|新增/i;
const REMOVE_WORD = /\b(remove|delete|get rid of|take away)\b|\b(buang|alih keluar|padam)\s+(stesen|konveyor|palet|tong|meja|mesin)\b|删除|移除/i;
const MOVE_WORD = /\b(move|shift|nudge|slide|geser|alih|pindah(kan)?)\b|移动|挪/i;
const STATION_WORDS: [StationKind, RegExp][] = [
  ["conveyor", /\b(conveyor|konveyor)\b|传送带/i],
  ["pallet", /\b(pallet|palet)s?\b|托盘/i],
  ["bin", /\b(bin|tong)\b|废料箱/i],
  ["table", /\b(table|tray|meja|dulang)\b|零件台|桌/i],
  ["machine", /\b(machine|cnc|mesin)\b|机床|数控/i],
];
const NAMED = /\b(?:called|named|bernama)\s+["“']?([^\s"”',.]+(?:\s+(?!(?:on|at|to|in|di|ke)\b)[^\s"”',.]+)*)|叫(?:做)?\s*([^\s，。,.在到]+)/i;
const DIRECTION = /\b(front|forward|back|rear|behind|left|right|depan|belakang|kiri|kanan)\b|前|后|左|右/gi;
const DISTANCE = /(-?\d+(?:\.\d+)?)\s*(mm|cm|millimet\w*|centimet\w*|毫米|厘米|公分)/i;
const ARM = /\bUR\s?(3e|5e|10e|16e|20|30)\b/i;
const USE_ARM = /\b(use|switch to|change to|guna(kan)?)\b|使用|换成|换|用/i;
const VACUUM = /\b(vacuum|suction|vakum|sedutan)\b|真空|吸盘/i;
const FINGERS = /\b(fingers?|two-finger|jari)\b|手指|夹爪|二指|两指/i;
/** "a table", "two pallets", "another bin": a station to build, as opposed to "the table" already there. */
const NEW_STATION = new RegExp(
  `\\b(?:(a|an|another|one more)|${NUM})\\s+(?:(?:new|more|extra|second|third|big|small|empty)\\s+)*(conveyor|belt|pallets?|bins?|tables?|trays?|machines?|cnc)\\b`,
  "gi",
);
/** "with 4 red billets", "holding six boxes": what a new station starts with. */
const LOADED_WITH = new RegExp(`\\b(?:with|holding|carrying|of)\\s+${NUM}\\s+(?:(red|blue|yellow|green)\\s+)?[a-z_ ]+`, "i");
/** "them", "those": whatever the last sentence was about, which here is whatever is not where it should go. */
const THEM = /\b(them|those|these|the lot|the rest)\b|它们|semuanya\b/i;
const IT = /\b(it|that one|this one)\b|它(?!们)/i;
const NEW_CELL = /\b(new|blank|empty|fresh)\s+cell\b|\bsel\s+(baharu|baru|kosong)\b|新建|空白(的)?(工作)?单元|新的?(工作)?单元/i;

// Playground: simulation-only stunts
const THROW = /\b(throw|chuck|fling|pitch|hurl|yeet|lempar|baling|campak)\b|扔|投|抛出|丢/i;
const BASKET = /\b(shoot|basket|dunk|masukkan)\b|投篮/i;
const LAUNCH = /\b(launch|rocket|catapult|lancar|lontar)\b|in(to)? the (air|sky)|ke udara|发射|弹射|抛向空中|飞上天|抛到空中/i;
const JUGGLE = /\b(juggle|juggling|keepy|lambung)\b|杂耍|抛接|颠球/i;
const TOWER = /\b(tower|skyscraper|tallest|menara)\b|高塔|叠成塔|塔/i;
const TOWER_MAX = 6;

const BM_WORDS =
  /\b(kotak|susun|ambil|letak|atas|semua|pindah|pindahkan|masuk|tingkat|perlahan|palet|dari|dan|berapa|apa|ada|rosak|asingkan|ikut|warna|mesin|proses|bilet|peti|boleh|angkat|buang|tolong|kosongkan|meja|mana|gam|tambah|stesen|ulang|kali|tunggu|kemudian|hidupkan|matikan|jalankan|mulakan|pengeluaran|berterusan|selang|putar|darjah|tutup|buka|pencengkam|lepaskan|hadap|condongkan|naik|turun|kiri|kanan|depan|belakang|tapak|bahu|siku|pergelangan|ingat|simpan|kembali|lengkok)\b/i;

// Each colour's stack: the pallet's far corner and the far end of its front row, so the arm never
// reaches down past one colour's stack to get to the other's.
const SORT_SLOTS: Record<Color, [string, number]> = {
  red: ["pallet_a", 3],
  yellow: ["pallet_a", 1],
  blue: ["pallet_b", 3],
  green: ["pallet_b", 1],
};

function detectLang(text: string): Lang {
  if (/[一-鿿]/.test(text)) return "zh";
  return BM_WORDS.test(text) ? "ms" : "en";
}

function toNumber(word: string): number {
  return NUMBERS[word.toLowerCase()] ?? Number(word);
}

const COLOR_NAMES: Record<Lang, Record<Color, string>> = {
  en: { red: "red", blue: "blue", yellow: "yellow", green: "green" },
  ms: { red: "merah", blue: "biru", yellow: "kuning", green: "hijau" },
  zh: { red: "红色", blue: "蓝色", yellow: "黄色", green: "绿色" },
};

const PLACE_NAMES: Record<Lang, Record<string, string>> = {
  en: { pallet_a: "pallet A", pallet_b: "pallet B", reject_bin: "the reject bin", conveyor: "the conveyor", parts_table: "the parts table", cnc: "the CNC" },
  ms: { pallet_a: "palet A", pallet_b: "palet B", reject_bin: "tong reject", conveyor: "konveyor", parts_table: "meja komponen", cnc: "mesin CNC" },
  zh: { pallet_a: "A号托盘", pallet_b: "B号托盘", reject_bin: "废料箱", conveyor: "传送带", parts_table: "零件台", cnc: "机床" },
};

function kindName(kind: ObjectKind, n: number, lang: Lang): string {
  const names: Record<ObjectKind, Text> = {
    box: { en: n === 1 ? "box" : "boxes", ms: "kotak", zh: "箱子" },
    crate: { en: n === 1 ? "crate" : "crates", ms: "peti", zh: "板条箱" },
    billet: { en: n === 1 ? "billet" : "billets", ms: "bilet", zh: "坯料" },
  };
  const known = names[kind] as Text | undefined;
  if (known) return known[lang];
  // A part the cell defines itself has no translation: use its own name.
  const own = kind.replace(/_/g, " ");
  return lang === "en" && n !== 1 ? `${own}s` : own;
}

/** A payload or weight with at most one decimal: 11.1, 12.5, 10. */
function kgText(kg: number): string {
  return String(Math.round(kg * 10) / 10);
}

function placeName(id: string, lang: Lang, scene: SceneDescription): string {
  const known = PLACE_NAMES[lang][id] as string | undefined;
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

function describe(o: SceneObject, lang: Lang): string {
  const colour = o.color ? COLOR_NAMES[lang][o.color] : "";
  const flag =
    o.fragile ? { en: "fragile ", ms: "", zh: "易碎的" }[lang] : o.condition === "damaged" ? { en: "damaged ", ms: "", zh: "损坏的" }[lang] : "";
  const flagMs = o.fragile ? " mudah pecah" : o.condition === "damaged" ? " rosak" : "";
  if (lang === "ms") return `${kindName(o.kind, 1, lang)}${colour ? " " + colour : ""}${flagMs}`;
  if (lang === "zh") return `${flag}${colour}${kindName(o.kind, 1, lang)}`;
  return `${flag}${colour ? colour + " " : ""}${kindName(o.kind, 1, lang)}`;
}

/** "3 red boxes", "3 kotak merah", "3个红色箱子" */
function countText(n: number, kind: ObjectKind, lang: Lang, colour?: Color): string {
  const c = colour ? COLOR_NAMES[lang][colour] : "";
  if (lang === "ms") return `${n} ${kindName(kind, n, lang)}${c ? " " + c : ""}`;
  if (lang === "zh") return `${n}个${c}${kindName(kind, n, lang)}`;
  return `${n} ${c ? c + " " : ""}${kindName(kind, n, lang)}`;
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

function ask(lang: Lang, question: Text, speed = 500): Result {
  return { reply: "", language: lang, question: question[lang], steps: [], max_speed_mm_s: speed };
}

function answer(lang: Lang, reply: Text): Result {
  return { reply: reply[lang], language: lang, question: null, steps: [], max_speed_mm_s: 500 };
}

function done(lang: Lang, reply: Text, steps: Step[], speed: number): Result {
  if (steps.length === 0) return ask(lang, reply, speed);
  return { reply: reply[lang].replace(/\s+/g, " ").trim(), language: lang, question: null, steps: [...steps, { op: "home" }], max_speed_mm_s: speed };
}

interface Hit {
  id: string;
  index: number;
  length: number;
}

const KIND_ALONE: [StationKind, RegExp][] = [
  ["pallet", /\b(pallet|palet)\b|托盘/giu],
  ["table", /\b(table|tray|meja|dulang)\b|台|盘/giu],
  ["conveyor", /\b(conveyor|belt|konveyor)\b|传送带/giu],
  ["bin", /\b(bin|tong)\b|箱(?!子)/giu],
  ["machine", /\b(machine|mesin)\b|机床/giu],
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

const HELP_TEXT: Text = {
  en: 'I can move and stack boxes by colour or count, sort them by colour, reject damaged ones, tend the CNC with the billets, answer questions about the cell and undo my last move. I can also repeat tasks, palletize, run production, trace paths, use signals, and add or move stations by description. Try "Tend the CNC" or "Sort the boxes by colour".',
  ms: 'Saya boleh pindah dan susun kotak ikut warna atau bilangan, asingkan ikut warna, buang kotak rosak, kendalikan mesin CNC dengan bilet, jawab soalan tentang sel dan batalkan langkah terakhir. Saya juga boleh ulang tugas, susun atas palet, jalankan pengeluaran, jejak laluan, guna isyarat, serta tambah atau alih stesen mengikut penerangan. Cuba "Proses bilet dalam CNC" atau "Asingkan kotak ikut warna".',
  zh: "我可以按颜色或数量搬运、堆叠箱子，按颜色分拣，把损坏的箱子放进废料箱，给数控机床上下料，回答关于工作单元的问题，还能撤销上一步。我还可以重复任务、码垛、运行生产、走轨迹、使用信号，并按描述添加或移动工位。试试“给机床上下料”或“按颜色分拣箱子”。",
};

const ASK_TEXT: Text = {
  en: 'What should I do? For example: "Put the blue boxes on pallet B", "Tend the CNC" or "How many boxes are on the conveyor?"',
  ms: 'Apa yang perlu saya buat? Contoh: "Letak kotak biru atas palet B", "Proses bilet dalam CNC" atau "Berapa kotak di konveyor?"',
  zh: "要我做什么？例如：“把蓝色箱子放到B号托盘”、“给机床上下料”或“传送带上有几个箱子？”",
};

/** "…, then …", "… and after that …": one request made of jobs to do in turn. */
const IN_TURN = /\s*[,;.，；。]?\s*(?:\band then\b|\bthen\b|\bafter that\b|\bafterwards\b|\bnext,|\bkemudian\b|\b(?:se)?lepas itu\b|然后|接着|之后|再把)\s*[,，]?\s*/giu;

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
  const lang = first.language;
  const later: Text = {
    en: "Say the rest once that is done.",
    ms: "Beritahu yang selebihnya selepas itu siap.",
    zh: "这一步完成后，再告诉我后面的。",
  };
  // A question, an answer, a change to the cell or a stunt stands alone.
  if (first.question || first.steps.length === 0 || first.cell_edits?.length || first.playground) {
    return first.question ? first : { ...first, reply: `${first.reply} ${later[lang]}`.trim() };
  }
  const steps: Step[] = [];
  const replies: string[] = [];
  let speed = first.max_speed_mm_s;
  let now: SceneDescription | null = scene;
  let left = "";
  for (const [i, job] of jobs.entries()) {
    const r: Result = i === 0 ? first : planOne(job, now!);
    if (r.question || r.steps.length === 0 || r.cell_edits?.length || r.playground) {
      left = r.question ?? later[lang];
      break;
    }
    const body = r.steps.at(-1)?.op === "home" ? r.steps.slice(0, -1) : r.steps;
    steps.push(...body);
    replies.push(r.reply);
    speed = Math.min(speed, r.max_speed_mm_s);
    now = after(now!, body);
    if (!now && i < jobs.length - 1) {
      left = later[lang];
      break;
    }
  }
  const then = { en: " Then: ", ms: " Kemudian: ", zh: " 然后：" }[lang];
  return { reply: `${replies.join(then)}${left ? ` ${left}` : ""}`, language: lang, question: null, steps: [...steps, { op: "home" }], max_speed_mm_s: speed };
}

function planOne(instruction: string, scene: SceneDescription): Result {
  const text = instruction.trim();
  const lang = detectLang(text);
  const speed = speedFor(text);
  const sim = new Sim(scene);
  const objects = scene.objects;
  const colours = COLORS.filter(([, re]) => re.test(text)).map(([c]) => c);
  const kinds = kindsIn(text, scene);
  const { source, targets, hits } = places(text, scene);
  const target = targets.at(-1);
  const pname = (id: string, l: Lang = lang) => placeName(id, l, scene);

  if (!text) return ask(lang, ASK_TEXT);
  if (HELP.test(text)) return answer(lang, HELP_TEXT);

  // Questions about the cell
  if (CAN_LIFT.test(text)) {
    const heavy = kinds.includes("crate") || /\b(heavy|berat)\b|重/i.test(text);
    return answer(lang, liftReply(scene, heavy));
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
        (!/\b(finished|machined|siap)\b|已加工|加工好/i.test(text) || o.state === "finished") &&
        (!/\b(raw|mentah)\b|未加工|毛坯/i.test(text) || o.state === "raw"),
    );
    const n = matches.length;
    const what = countText(n, kind, lang, colours.length === 1 ? colours[0] : undefined);
    const where = at ? pname(at) : { en: "in the cell", ms: "dalam sel", zh: "工作单元里" }[lang];
    return answer(lang, {
      en: `There ${n === 1 ? "is" : "are"} ${what} ${at ? inOn(at, scene) + " " + where : where}.`,
      ms: `Ada ${what} ${at ? "di " + where : where}.`,
      zh: `${at ? where + "上" : where}有${what}。`,
    });
  }

  if (WHATS_ON.test(text) && target && !kinds.length && !colours.length) {
    const here = objects.filter((o) => o.at === target);
    const where = pname(target);
    if (here.length === 0) return answer(lang, { en: `${cap(where)} is empty.`, ms: `${cap(where)} kosong.`, zh: `${where}是空的。` });
    const list = here.map((o) => describe(o, lang)).join(lang === "zh" ? "、" : ", ");
    return answer(lang, { en: `${cap(where)} has: ${list}.`, ms: `${cap(where)} ada: ${list}.`, zh: `${where}上有：${list}。` });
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
      const parts = matches.map((o) => {
        const where = pname(o.at);
        return lang === "zh" ? `${describe(o, lang)}在${where}` : lang === "ms" ? `${describe(o, lang)} di ${where}` : `the ${describe(o, lang)} is ${inOn(o.at, scene)} ${where}`;
      });
      const joined = parts.join(lang === "zh" ? "，" : "; ");
      return answer(lang, { en: cap(joined) + ".", ms: cap(joined) + ".", zh: joined + "。" });
    }
  }

  // Programs and cell edits. These come before the playground and the generic moves, so
  // "palletize it 3 times" or "add a pallet" are never mistaken for moving boxes.
  const parsed: Parsed = { text, lang, speed, scene, colours, kinds, source, targets, hits };
  for (const intent of [defineIntent, repeatIntent, productionIntent, palletizeIntent, signalIntent, traceIntent, editIntent, manoeuvreIntent]) {
    const result = intent(parsed);
    if (result) return result;
  }

  // Playground stunts
  if (JUGGLE.test(text) || THROW.test(text) || LAUNCH.test(text) || TOWER.test(text)) {
    const within = (o: SceneObject) => o.within_reach !== false;
    let boxes = objects
      .filter((o) => o.kind === "box" && within(o))
      .filter((o) => colours.length === 0 || (o.color && colours.includes(o.color)))
      .sort((a, b) => (b.layer ?? 0) - (a.layer ?? 0) || (a.slot ?? 0) - (b.slot ?? 0));
    if (boxes.length === 0) {
      return ask(lang, {
        en: "There's nothing within reach to play with. Press Reset cell to bring the boxes back.",
        ms: "Tiada kotak dalam jangkauan. Tekan Reset cell untuk bawa balik kotak.",
        zh: "够得着的地方没有箱子了。点“Reset cell”把箱子放回来。",
      });
    }
    const steps: Step[] = [];

    if (JUGGLE.test(text)) {
      const b = boxes[0];
      const home = sim.where(b.id);
      steps.push({ op: "pick", object: b.id });
      for (const height of [1.0, 1.3, 0.9, 1.5, 1.1]) steps.push({ op: "toss", height });
      steps.push({ op: "place", location: home.loc, slot: home.slot });
      return {
        ...done(lang, {
          en: "Juggling time: five tosses up to 1.5 m, caught every time, then back where it was. Playground only.",
          ms: "Masa juggling: lima lambungan hingga 1.5 m, disambut setiap kali, kemudian diletak semula. Simulasi sahaja.",
          zh: "杂耍时间：五次抛接，最高1.5米，每次都接住，然后放回原位。仅限仿真。",
        }, steps, 800),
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
        ...done(lang, {
          en: `Building a tower ${n} boxes high on ${pname(base, "en")}, above the normal 4-layer limit. Fragile goes on top. Playground only.`,
          ms: `Membina menara ${n} kotak tinggi di ${pname(base, "ms")}, melebihi had biasa 4 tingkat. Simulasi sahaja.`,
          zh: `在${pname(base, "zh")}上叠一座${n}层高的塔，超过平时4层的上限。易碎箱放最上面。仅限仿真。`,
        }, moves, 500),
        playground: true,
      };
    }

    // Throws and launches: one box by default, everything for "all" or "them".
    const many = ALL.test(text) || /\b(them|semuanya)\b|它们|全部/i.test(text) || LAUNCH.test(text) && !SINGLE.test(text) && !/\bthis\b|这个|ini\b/i.test(text);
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
    const what = n === 1 ? { en: "one box", ms: "sebuah kotak", zh: "一个箱子" } : { en: `${n} boxes`, ms: `${n} kotak`, zh: `${n}个箱子` };
    const reply: Text =
      style === "launch"
        ? { en: `Launching ${what.en} into the air, about 3 m up. Stand clear. Playground only.`, ms: `Melancarkan ${what.ms} ke udara, kira-kira 3 m. Simulasi sahaja.`, zh: `把${what.zh}抛向空中，约3米高。仅限仿真。` }
        : into
          ? { en: `Going for the shot: ${what.en} lobbed into ${pname(into, "en")}. Playground only.`, ms: `Cuba menjaring: ${what.ms} dilambung ke ${pname(into, "ms")}. Simulasi sahaja.`, zh: `投篮：把${what.zh}抛进${pname(into, "zh")}。仅限仿真。` }
          : { en: `Wind-up and pitch: ${what.en} thrown like a fastball, about 3.5 m. Playground only.`, ms: `Hayun dan baling: ${what.ms} dibaling macam besbol, kira-kira 3.5 m. Simulasi sahaja.`, zh: `蓄力投球：像棒球一样把${what.zh}扔出约3.5米。仅限仿真。` };
    return { ...done(lang, reply, steps, 1000), playground: true };
  }

  // Machine tending
  const machine = scene.locations.find((l) => l.kind === "machine");
  if (TEND.test(text) || (machine && target === machine.id && kinds.some((k) => machine.accepts.includes(k)) && ALL.test(text))) {
    if (!machine) {
      return ask(lang, {
        en: "There's no machine in this cell to tend.",
        ms: "Tiada mesin dalam sel ini untuk dikendalikan.",
        zh: "这个工作单元里没有机床可以上下料。",
      });
    }
    // The raw parts wait on the first table that holds any the machine accepts, or failing a
    // table, wherever else they are.
    const tables = scene.locations.filter((l) => l.kind === "table");
    const others = scene.locations.filter((l) => l.kind !== "table" && l.kind !== "machine");
    const isRaw = (o: SceneObject, at: string) => o.state !== "finished" && o.at === at && machine.accepts.includes(o.kind);
    const table = [...tables, ...others].find((t) => objects.some((o) => isRaw(o, t.id))) ?? tables[0] ?? others[0];
    if (!table) {
      return ask(lang, {
        en: "There's no table of raw parts for the machine in this cell.",
        ms: "Tiada meja bahan mentah untuk mesin dalam sel ini.",
        zh: "这个工作单元里没有给机床供料的零件台。",
      });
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
      return ask(lang, {
        en: `The raw parts on ${pname(table.id, "en")} are stacked, so finished ones can't go back there. Add a table or pallet for the finished parts first.`,
        ms: `Komponen mentah di ${pname(table.id, "ms")} bertindih, jadi yang siap tidak boleh diletak semula di situ. Tambah meja atau palet untuk komponen siap dahulu.`,
        zh: `${pname(table.id, "zh")}上的毛坯是叠放的，加工好的零件不能放回去。请先添加一个放成品的台子或托盘。`,
      });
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
    const back: Text = outfeed
      ? { en: `put each finished part on ${pname(outfeed.id, "en")}`, ms: `letak setiap komponen siap di ${pname(outfeed.id, "ms")}`, zh: `再把加工好的零件放到${pname(outfeed.id, "zh")}` }
      : { en: "put each finished part back in its nest", ms: "letak semula setiap komponen siap di tempatnya", zh: "再把加工好的零件放回原位" };
    const m = batch.length + (inMachine?.state === "raw" ? 1 : 0);
    const partKind = (batch[0] ?? inMachine)?.kind ?? "billet";
    if (m === 0) {
      return ask(lang, {
        en: `All the ${kindName(partKind, 2, "en")} are already machined. Reset the cell for a fresh batch.`,
        ms: `Semua ${kindName(partKind, 2, "ms")} sudah diproses. Set semula sel untuk kelompok baharu.`,
        zh: `所有${kindName(partKind, 2, "zh")}都已经加工好了。重置工作单元即可换一批新的。`,
      });
    }
    const unit = partKind === "billet" ? "根" : "个";
    const mname: Text = machine.id === "cnc" ? { en: "the CNC", ms: "CNC", zh: "机床" } : { en: pname(machine.id, "en"), ms: pname(machine.id, "ms"), zh: pname(machine.id, "zh") };
    return done(
      lang,
      {
        en: `Tending ${mname.en}: I'll load ${m === 1 ? `a ${kindName(partKind, 1, "en")}` : `${m} ${kindName(partKind, m, "en")}`} one at a time, run a ${MACHINE_SECONDS.default}-second cycle with the hatch shut, and ${back.en}.`,
        ms: `Mengendalikan ${mname.ms}: saya muatkan ${m} ${kindName(partKind, m, "ms")} satu demi satu, jalankan kitaran ${MACHINE_SECONDS.default} saat dengan penutup tertutup, dan ${back.ms}.`,
        zh: `开始给${mname.zh}上下料：我会逐个装入${m}${unit}${kindName(partKind, m, "zh")}，关门加工${MACHINE_SECONDS.default}秒，${back.zh}。`,
      },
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
      return ask(lang, {
        en: "I need boxes and at least one pallet in the cell to sort by colour.",
        ms: "Saya perlukan kotak dan sekurang-kurangnya satu palet dalam sel untuk mengasingkan ikut warna.",
        zh: "按颜色分拣需要工作单元里有箱子和至少一个托盘。",
      });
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
    const binName: Text = sortBin ? { en: pname(sortBin.id, "en"), ms: pname(sortBin.id, "ms"), zh: pname(sortBin.id, "zh") } : { en: "", ms: "", zh: "" };
    const plan = (l: Lang) =>
      [...routes].map(([c, [loc]]) => (l === "en" ? `${COLOR_NAMES.en[c]} to ${pname(loc, "en")}` : l === "ms" ? `${COLOR_NAMES.ms[c]} ke ${pname(loc, "ms")}` : `${COLOR_NAMES.zh[c]}放${pname(loc, "zh")}`)).join(l === "zh" ? "，" : ", ");
    return done(
      lang,
      standard
        ? {
            en: `Sorting by colour: red and yellow to pallet A, blue and green to pallet B, one stack per colour${damaged ? ", and the damaged box into the reject bin" : ""}. The fragile box goes last so it stays on top.${stuck.length ? " A few boxes have nowhere to go." : ""}`,
            ms: `Mengasingkan ikut warna: merah dan kuning ke palet A, biru dan hijau ke palet B, satu timbunan setiap warna${damaged ? ", dan kotak rosak ke tong reject" : ""}. Kotak mudah pecah diletak terakhir supaya kekal di atas.`,
            zh: `按颜色分拣：红色和黄色放A号托盘，蓝色和绿色放B号托盘，每种颜色一摞${damaged ? "，损坏的箱子放进废料箱" : ""}。易碎箱最后放，保证在最上面。`,
          }
        : {
            en: `Sorting by colour: ${plan("en")}, one stack per colour${damaged && sortBin ? `, and the damaged ${damaged === 1 ? "box" : "boxes"} into ${binName.en}` : ""}. The fragile box goes last so it stays on top.${stuck.length ? " A few boxes have nowhere to go." : ""}`,
            ms: `Mengasingkan ikut warna: ${plan("ms")}, satu timbunan setiap warna${damaged && sortBin ? `, dan kotak rosak ke ${binName.ms}` : ""}. Kotak mudah pecah diletak terakhir supaya kekal di atas.`,
            zh: `按颜色分拣：${plan("zh")}，每种颜色一摞${damaged && sortBin ? `，损坏的箱子放进${binName.zh}` : ""}。易碎箱最后放，保证在最上面。`,
          },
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
      return ask(lang, {
        en: "The camera hasn't flagged any damaged boxes outside the reject bin.",
        ms: "Kamera tidak menandakan sebarang kotak rosak di luar tong reject.",
        zh: "摄像头没有发现废料箱以外的损坏箱子。",
      });
    }
    return done(
      lang,
      {
        en: `The camera flagged ${damaged.length === 1 ? "one damaged box" : `${damaged.length} damaged boxes`}. Moving ${damaged.length === 1 ? "it" : "them"} to the reject bin.`,
        ms: `Kamera menandakan ${damaged.length} kotak rosak. Memindahkannya ke tong reject.`,
        zh: `摄像头发现${damaged.length}个损坏的箱子，正在把它们放进废料箱。`,
      },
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
    return ask(lang, ASK_TEXT, speed);
  }

  const destLoc = scene.locations.find((l) => l.id === dest);
  const accepts = destLoc?.accepts ?? [];
  const everyKind = scene.parts ? Object.keys(scene.parts) : ["box", "crate", "billet"];
  const wantedKinds: ObjectKind[] = kinds.length ? kinds : everyKind.filter((k) => accepts.includes(k));
  const misfit = wantedKinds.filter((k) => !accepts.includes(k));
  if (misfit.length && wantedKinds.length === misfit.length) {
    const standard = ["conveyor", "pallet_a", "pallet_b", "reject_bin", "parts_table", "cnc"].every((id) => scene.locations.some((l) => l.id === id));
    const takes = accepts.map((k) => kindName(k, 2, lang)).join(lang === "zh" ? "、" : ", ");
    return ask(
      lang,
      standard
        ? {
            en: `${cap(kindName(misfit[0], 2, "en"))} don't go on ${pname(dest, "en")}. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`,
            ms: `${cap(kindName(misfit[0], 2, "ms"))} tidak sesuai di ${pname(dest, "ms")}. Kotak di konveyor, palet atau tong; bilet di meja komponen, CNC atau tong.`,
            zh: `${kindName(misfit[0], 2, "zh")}不能放到${pname(dest, "zh")}。箱子放传送带、托盘或废料箱；坯料放零件台、机床或废料箱。`,
          }
        : {
            en: `${cap(kindName(misfit[0], 2, "en"))} don't go on ${pname(dest, "en")}.${takes ? ` It takes ${takes}.` : ""}`,
            ms: `${cap(kindName(misfit[0], 2, "ms"))} tidak sesuai di ${pname(dest, "ms")}.${takes ? ` Ia menerima ${takes}.` : ""}`,
            zh: `${kindName(misfit[0], 2, "zh")}不能放到${pname(dest, "zh")}。${takes ? `这里可以放${takes}。` : ""}`,
          },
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
    if (heavy.length) return answer(lang, liftReply(scene, true));
    return ask(lang, {
      en: `I can't find anything like that which isn't already on ${pname(dest, "en")}.`,
      ms: `Tiada benda seperti itu yang belum berada di ${pname(dest, "ms")}.`,
      zh: `找不到还没在${pname(dest, "zh")}上的这类物品。`,
    }, speed);
  }

  const { steps, stuck } = schedule(
    sim,
    picked.map((o) => ({ id: o.id, loc: dest, cap: stackHeight || undefined })),
  );
  const n = picked.length - stuck.length;
  const kind = picked[0].kind;
  const colourText = colours.map((c) => COLOR_NAMES[lang][c]).join(lang === "zh" ? "和" : lang === "ms" ? " dan " : " and ");
  const where = pname(dest);
  const fragile = picked.some((o) => o.fragile);
  const notes: Text = { en: "", ms: "", zh: "" };
  if (fragile) {
    notes.en += " I'll carry the fragile box slowly and keep it on top.";
    notes.ms += " Kotak mudah pecah dibawa perlahan dan diletak paling atas.";
    notes.zh += " 易碎箱会慢慢搬，并放在最上面。";
  }
  if (damaged.length) {
    notes.en += ` I left out the damaged box; say "reject damaged boxes" to bin it.`;
    notes.ms += ` Kotak rosak tidak dipindahkan; kata "buang kotak rosak" untuk ke tong.`;
    notes.zh += " 损坏的箱子没有搬，说“把损坏的箱子扔掉”即可放进废料箱。";
  }
  if (heavy.length) {
    const payload = kgText(scene.robot.payload_kg);
    const weight = kgText(Math.max(...heavy.map((o) => o.weight_kg)));
    if (heavy.every((o) => o.kind === "crate")) {
      notes.en += ` The ${weight} kg crate stays put: it's over my ${payload} kg payload.`;
      notes.ms += ` Peti ${weight} kg tidak diangkat: melebihi muatan ${payload} kg.`;
      notes.zh += ` ${weight}公斤的板条箱超过${payload}公斤负载，不搬。`;
    } else {
      notes.en += ` That weighs ${weight} kg, over my ${payload} kg payload, so it stays put.`;
      notes.ms += ` Itu berat ${weight} kg, melebihi muatan ${payload} kg, jadi tidak diangkat.`;
      notes.zh += ` 那个重${weight}公斤，超过我${payload}公斤的负载，不搬。`;
    }
  }
  if (stuck.length) {
    notes.en += ` ${cap(where)} runs out of room, so ${stuck.length} stay${stuck.length === 1 ? "s" : ""} where ${stuck.length === 1 ? "it is" : "they are"}.`;
    notes.ms += ` ${cap(where)} penuh, jadi ${stuck.length} kekal di tempatnya.`;
    notes.zh += ` ${where}放不下，有${stuck.length}个留在原处。`;
  }
  if (speed < 500) {
    notes.en += " Speed reduced to 250 mm/s.";
    notes.ms += " Kelajuan dikurangkan ke 250 mm/s.";
    notes.zh += " 速度降到250 mm/s。";
  }
  const stackNote = stackHeight > 0;
  return done(
    lang,
    {
      en: `Moving ${n} ${colourText ? colourText + " " : ""}${kindName(kind, n, "en")} to ${where}${stackNote ? `, stacked up to ${stackHeight} high` : ""}.${notes.en}`,
      ms: `Baik. ${n} ${kindName(kind, n, "ms")}${colourText ? " " + colourText : ""} ke ${where}${stackNote ? `, disusun ${stackHeight} tingkat` : ""}.${notes.ms}`,
      zh: `好的，把${n}个${colourText}${kindName(kind, n, "zh")}搬到${where}${stackNote ? `，最多叠${stackHeight}层` : ""}。${notes.zh}`,
    },
    steps,
    speed,
  );
}

function inOn(location: string, scene: SceneDescription): string {
  const kind = scene.locations.find((l) => l.id === location)?.kind;
  return location === "reject_bin" || location === "cnc" || kind === "bin" || kind === "machine" ? "in" : "on";
}

/** Can the arm lift it? Names the crate and the stock weights only when the cell has them. */
function liftReply(scene: SceneDescription, heavyAsked: boolean): Text {
  const payload = kgText(scene.robot.payload_kg);
  const weightOf = (kind: ObjectKind) => scene.parts?.[kind]?.weight_kg ?? scene.objects.find((o) => o.kind === kind)?.weight_kg;
  const heaviest = scene.objects.filter((o) => o.weight_kg > scene.robot.payload_kg).sort((a, b) => b.weight_kg - a.weight_kg)[0];
  const [crate, box, billet] = [weightOf("crate"), weightOf("box"), weightOf("billet")];
  if (heaviest?.kind === "crate" && crate !== undefined && box !== undefined && billet !== undefined) {
    const [c, b, t] = [kgText(crate), kgText(box), kgText(billet)];
    return heavyAsked
      ? {
          en: `No. The crate weighs ${c} kg and my payload is ${payload} kg, so it needs a forklift or two people. Boxes (${b} kg) and billets (${t} kg) are fine.`,
          ms: `Tidak. Peti itu ${c} kg dan muatan saya ${payload} kg, jadi perlukan forklift atau dua orang. Kotak (${b} kg) dan bilet (${t} kg) tiada masalah.`,
          zh: `不行。板条箱重${c}公斤，我的负载只有${payload}公斤，需要叉车或两个人。箱子（${b}公斤）和坯料（${t}公斤）没问题。`,
        }
      : {
          en: `Yes. Boxes weigh ${b} kg and billets ${t} kg, well inside my ${payload} kg payload. Only the ${c} kg crate is too heavy.`,
          ms: `Boleh. Kotak ${b} kg dan bilet ${t} kg, jauh dalam muatan ${payload} kg saya. Hanya peti ${c} kg terlalu berat.`,
          zh: `可以。箱子${b}公斤、坯料${t}公斤，都在我${payload}公斤的负载以内。只有${c}公斤的板条箱太重。`,
        };
  }
  if (heaviest) {
    const w = kgText(heaviest.weight_kg);
    return heavyAsked
      ? {
          en: `No. That weighs ${w} kg, over my ${payload} kg payload.`,
          ms: `Tidak. Itu berat ${w} kg, melebihi muatan ${payload} kg saya.`,
          zh: `不行。那个重${w}公斤，超过我${payload}公斤的负载。`,
        }
      : {
          en: `Yes, for most things. Only the heaviest, at ${w} kg, is over my ${payload} kg payload.`,
          ms: `Boleh untuk kebanyakan benda. Hanya yang paling berat, ${w} kg, melebihi muatan ${payload} kg saya.`,
          zh: `大多数都可以。只有最重的${w}公斤，超过我${payload}公斤的负载。`,
        };
  }
  const most = kgText(Math.max(0, ...scene.objects.map((o) => o.weight_kg)));
  return {
    en: `Yes. Nothing in the cell weighs more than ${most} kg, inside my ${payload} kg payload.`,
    ms: `Boleh. Tiada apa dalam sel yang melebihi ${most} kg, dalam muatan ${payload} kg saya.`,
    zh: `可以。工作单元里最重的只有${most}公斤，在我${payload}公斤的负载以内。`,
  };
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Manoeuvres: turning, nudging, joints, the gripper, waypoints and arcs ------------------

const UNIT = "(mm|millimet\\w*|cm|centimet\\w*|metres?|meters?|m(?![a-z])|毫米|厘米|公分|米)";
const DIST_G = new RegExp(`(-?\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "gi");
const HAS_DIST = new RegExp(`\\d\\s*${UNIT}`, "i");
const ANGLE = /(-?\d+(?:\.\d+)?)\s*(?:°|º|˚|degrees?(?![a-z])|degs?(?![a-z])|darjah|度)/i;
const ANGLE_WORD = /\b(ten|fifteen|twenty|thirty|forty[- ]five|sixty|ninety|(?:one |a )?hundred(?: and)? eighty|one eighty)\s*(?:degrees?|deg|darjah)(?![a-z])/i;
const ANGLE_TURN = /\b(quarter|half|full)[- ]turn\b/i;
const WORD_ANGLES: Record<string, number> = { ten: 10, fifteen: 15, twenty: 20, thirty: 30, "forty five": 45, sixty: 60, ninety: 90 };
const BARE = /(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/;
const CCW = /\b(anti-?\s?clockwise|counter-?\s?clockwise|ccw)\b|\b(lawan|berlawanan arah) jam\b|逆时针/i;
const CW = /\bclockwise\b|\bcw\b|\b(mengikut arah|ikut) jam\b|顺时针/i;

const ROT_VERB = /\b(rotate|spin|twist|turn|swivel|putar|pusing)\b|旋转|转动|转|扭/i;
const STRONG_ROT = /\b(rotate|spin|twist|putar|pusing)\b|旋转|转动|扭/i;
const WEAK_OK = /\b(it|around|in place|on the spot|gripper|tool|wrist|hand)\b|原地|工具|夹爪/i;
const SPIN_180 = /\bspin\b|\b(turn|flip)\b[^.]*\baround\b|掉头|转身|转个圈|转一圈/i;
const TWIST = /\btwist\b|\btool'?s? (own )?axis\b|\b(its|own) axis\b|扭/i;
const TILT_VERB = /\b(tilt|tip|lean|condongkan|condong|sengetkan|senget)\b|倾斜|倾/i;
const FACE_VERB = /\b(face|facing|point|aim|hadap|menghadap|halakan|arahkan)\b|朝|面向|对准/i;
const GRIPPER = /\b(gripper|grippers|fingers?|jaws?|pencengkam)\b|夹爪|夹具|手爪|吸盘/i;
const GRIP_CLOSE = /\b(close|shut|tutup)\b[^.]*(?:\b(?:gripper|fingers?|jaws?|pencengkam)\b|夹爪)|\b(grip|clamp|clench|grab)\b|闭合|夹紧|夹住|合上/i;
const GRIP_OPEN = /\b(open|buka)\b[^.]*(?:\b(?:gripper|fingers?|jaws?|pencengkam)\b|夹爪)|\b(release|let go|drop|lepaskan)\b|张开|松开|放开/i;
const PICK_UP = /\b(pick|lift|take|grab|angkat|ambil)\b|拿起|捡起|抓起|提起|夹起/i;
const HOLD = /\b(hold|pegang|kekalkan)\b|拿着|举着|握着|抓着/i;
const MOVES = /\b(put|place|move|stack|carry|bring|send|pick|take|grab|letak|pindah\w*|susun|ambil|angkat)\b|放|搬|拿|捡|抓/i;
const LAYER = /\b(layers?|lapisan)\b|层/i;
const BIT = /\b(a bit|a little|slightly|a touch|a tad|sedikit|sikit)\b|一点|稍微|稍稍/i;
const TOOL_AXIS = /\balong the (?:tool|gripper)\b|\bpush(?: it)? in\b|\bplunge\b|\bsepanjang (?:alat|tool)\b|沿(?:着)?(?:工具|夹爪)/i;
const RETRACT = /\b(retract|withdraw|pull (?:it )?(?:out|back))\b|退出|缩回/i;
const ARC_WORD = /\barc\b|\bbusur\b|\blengkok\b|圆弧/i;
const ARC_POINT = new RegExp(`(-?\\d+(?:\\.\\d+)?)(?:\\s*[,，]\\s*|\\s+)(-?\\d+(?:\\.\\d+)?)(?:\\s*[,，]\\s*|\\s+)(-?\\d+(?:\\.\\d+)?)\\s*(mm|cm|m(?![a-z]))?`, "gi");
const SAVE_WP = /\b(remember|save|store|mark|ingat|simpan)\b[^.]*\b(position|pose|spot|location|place|point|here|kedudukan|posisi|tempat|titik)\b|记住|记下|保存|存下/i;
const THIS_POS = /\b(this|current|here|ini|sekarang|semasa)\b|这个|这里|当前|此处|现在/i;
const WP_NAME = /\b(?:as|called|named|sebagai|bernama)\s+["“']?([a-z][a-z0-9_-]*)|(?:叫做?|为|作为|命名为|记为)\s*["“']?([a-z][a-z0-9_]*)/i;
const GO_WORD = /\b(go|move|return|back|navigate|head|kembali|pergi)\b|回到|返回|去|移到|到/i;
const ABSOLUTE = /\b(set|to|ke)\s*-?\d|\bset\b|转到|设为|设成|设置|调到/i;
const JOINT_WORDS: [JointName, RegExp][] = [
  ["wrist3", /\bwrist\s*(?:joint\s*)?(?:3|three)\b|\bpergelangan\s*(?:3|tiga)\b|(?:手)?腕\s*(?:3|三)/i],
  ["wrist2", /\bwrist\s*(?:joint\s*)?(?:2|two)\b|\bpergelangan\s*(?:2|dua)\b|(?:手)?腕\s*(?:2|二)/i],
  ["wrist1", /\bwrist\s*(?:joint\s*)?(?:1|one)\b|\bpergelangan\s*(?:1|satu)\b|(?:手)?腕\s*(?:1|一)/i],
  ["base", /\b(base|tapak|pangkal)\b|底座|基座/i],
  ["shoulder", /\b(shoulder|bahu)\b|肩/i],
  ["elbow", /\b(elbow|siku)\b|肘/i],
];
const JOINT_NAME: Record<JointName, Text> = {
  base: { en: "base", ms: "tapak", zh: "底座" },
  shoulder: { en: "shoulder", ms: "bahu", zh: "肩部" },
  elbow: { en: "elbow", ms: "siku", zh: "肘部" },
  wrist1: { en: "wrist 1", ms: "pergelangan 1", zh: "腕1" },
  wrist2: { en: "wrist 2", ms: "pergelangan 2", zh: "腕2" },
  wrist3: { en: "wrist 3", ms: "pergelangan 3", zh: "腕3" },
};

// Words for the six ways the tool can point or move: up, down, left, right, front, back.
const DIR_WORDS: [Facing, RegExp][] = [
  ["up", /\b(up|upwards?|raise|naik|atas)\b|[向往朝]上|上升|抬高/gi],
  ["down", /\b(down|downwards?|lower|turun|bawah)\b|[向往朝]下|下降/gi],
  ["left", /\b(left|kiri)\b|左/gi],
  ["right", /\b(right|kanan)\b|右/gi],
  ["front", /\b(front|forwards?|ahead|depan|hadapan)\b|前/gi],
  ["back", /\b(back|backwards?|rear|behind|belakang|undur)\b|后/gi],
];
const DIR: Record<Facing, Text> = {
  up: { en: "up", ms: "atas", zh: "上" },
  down: { en: "down", ms: "bawah", zh: "下" },
  left: { en: "left", ms: "kiri", zh: "左" },
  right: { en: "right", ms: "kanan", zh: "右" },
  front: { en: "forward", ms: "depan", zh: "前" },
  back: { en: "back", ms: "belakang", zh: "后" },
};
const VEC: Record<Facing, [number, number]> = { right: [0, 1], left: [0, -1], up: [1, 1], down: [1, -1], front: [2, 1], back: [2, -1] };
const AXIS_DIRS: [Facing, Facing][] = [["right", "left"], ["up", "down"], ["front", "back"]];
const SENSE: Record<"ccw" | "cw", Text> = {
  ccw: { en: "anticlockwise", ms: "melawan arah jam", zh: "逆时针" },
  cw: { en: "clockwise", ms: "mengikut arah jam", zh: "顺时针" },
};

const TILT_ASK: Text = {
  en: 'Which way and how far should I tilt it? For example: "tilt it forward 30°".',
  ms: 'Ke arah mana dan berapa darjah saya perlu condongkan? Contoh: "condongkan ke depan 30 darjah".',
  zh: "往哪个方向倾斜多少度？例如：“向前倾斜30度”。",
};
const PART_ASK: Text = {
  en: 'Which part should I pick up? For example: "pick up the red box and hold it".',
  ms: 'Bahagian mana yang perlu saya ambil? Contoh: "ambil kotak merah dan pegang".',
  zh: "要拿起哪个零件？例如：“拿起红色箱子并夹着”。",
};
const ARC_ASK: Text = {
  en: 'Give me a point to pass through and a point to end at, in mm. For example: "arc through 600,300,0 to 400,300,300".',
  ms: 'Beri satu titik untuk dilalui dan satu titik akhir dalam mm. Contoh: "lengkok melalui 600,300,0 ke 400,300,300".',
  zh: "请给出经过的点和终点，单位毫米。例如：“走圆弧，经过600,300,0到400,300,300”。",
};
const jointAsk = (joint: JointName): Text => ({
  en: `How far should the ${JOINT_NAME[joint].en} turn? For example: "turn the ${JOINT_NAME[joint].en} 90 degrees".`,
  ms: `Berapa darjah ${JOINT_NAME[joint].ms} perlu diputar?`,
  zh: `${JOINT_NAME[joint].zh}要转多少度？`,
});

/** What a manoeuvre does: its steps, a short phrase for the reply, and whether it leaves a part held. */
interface Doing {
  steps: Step[];
  say: Text;
  holding?: boolean;
}
type Made = Doing | Result | null;
const isDoing = (x: Made): x is Doing => x !== null && "say" in x;

const fmt = (n: number): string => String(Math.round(n * 10) / 10);

function toMm(n: number, unit: string): number {
  return n * (/^(cm|centi|厘米|公分)/i.test(unit) ? 10 : /^(m|metres?|meters?|米)$/i.test(unit) ? 1000 : 1);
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
const sense = (by: number): Text => (by < 0 ? SENSE.cw : SENSE.ccw);

/** Direction words in the text, in the order they come. */
function dirsIn(text: string): { dir: Facing; at: number; end: number }[] {
  const out: { dir: Facing; at: number; end: number }[] = [];
  for (const [dir, re] of DIR_WORDS) {
    for (const m of text.matchAll(re)) out.push({ dir, at: m.index ?? 0, end: (m.index ?? 0) + m[0].length });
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
  const slow: Text = { en: " Speed reduced to 250 mm/s.", ms: " Kelajuan dikurangkan ke 250 mm/s.", zh: " 速度降到250 mm/s。" };
  const say = doing.say;
  const sentence: Text = { en: `${cap(say.en)}.`, ms: `${cap(say.ms)}.`, zh: `${say.zh}。` };
  const reply = sentence[p.lang] + (p.speed < 500 ? slow[p.lang] : "");
  // A plan that ends holding a part leaves it in the gripper: no home then.
  if (doing.holding) return { reply, language: p.lang, question: null, steps: doing.steps, max_speed_mm_s: p.speed };
  return done(p.lang, { en: reply, ms: reply, zh: reply }, doing.steps, p.speed);
}

interface Part {
  ref: { object: string } | { select: Selector };
  label: Text;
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
  const label: Text = { en: `the ${describe(shown, "en")}`, ms: describe(shown, "ms"), zh: describe(shown, "zh") };
  const select: Selector = { ...(kinds.length === 1 ? { kind: kinds[0] } : {}), ...(colours.length === 1 ? { color: colours[0] } : {}), ...(at ? { at } : {}) };
  return { ref: one ? { object: matches[0].id } : { select }, label };
}

/** "Remember this position as spot1": the name after "as", or `here`. */
function saveOf(p: Parsed): Made {
  const { text } = p;
  if (!SAVE_WP.test(text) || !THIS_POS.test(text) || p.kinds.length || p.colours.length) return null;
  const m = text.match(WP_NAME);
  const raw = (m?.[1] ?? m?.[2] ?? "here").toLowerCase().replace(/-/g, "_");
  const name = ID.test(raw) ? raw : "here";
  return {
    steps: [{ op: "save_waypoint", name }],
    say: { en: `remembering this position as ${name}`, ms: `mengingat kedudukan ini sebagai ${name}`, zh: `把当前位置记为${name}` },
  };
}

/** "Go back to spot1", for a waypoint the cell has. */
function goOf(p: Parsed): Made {
  const wp = (p.scene.waypoints ?? []).find((w) => new RegExp(`(?<![a-z0-9_])${esc(w)}(?![a-z0-9_])`, "i").test(p.text));
  if (!wp || !GO_WORD.test(p.text)) return null;
  return { steps: [{ op: "move", to: wp }], say: { en: `going back to ${wp}`, ms: `kembali ke ${wp}`, zh: `回到${wp}` } };
}

/** "Do an arc through 600,300,0 to 400,300,300": two points in mm. */
function arcOf(p: Parsed): Made {
  if (!ARC_WORD.test(p.text)) return null;
  const points = [...p.text.matchAll(ARC_POINT)].map((m) => {
    const k = m[4] ? toMm(1, m[4]) : 1;
    return [Number(m[1]) * k, Number(m[2]) * k, Number(m[3]) * k] as [number, number, number];
  });
  if (points.length < 2) return ask(p.lang, ARC_ASK, p.speed);
  const [via, to] = points;
  return {
    steps: [{ op: "arc", via_mm: via, to_mm: to }],
    say: {
      en: `moving in an arc through ${via.join(", ")} to ${to.join(", ")} (mm)`,
      ms: `bergerak melengkok melalui ${via.join(", ")} ke ${to.join(", ")} (mm)`,
      zh: `走圆弧，经过${via.join("、")}，到${to.join("、")}（毫米）`,
    },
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
  if (!part) return ask(p.lang, PART_ASK, p.speed);
  const l = part.label;
  return {
    steps: [{ op: "pick", ...part.ref }, ...(turn?.steps ?? [])],
    say: {
      en: `picking up ${l.en}${turn ? `, ${turn.say.en}` : ""} and holding it there`,
      ms: `mengambil ${l.ms}${turn ? `, ${turn.say.ms}` : ""} dan memegangnya`,
      zh: `拿起${l.zh}${turn ? `，${turn.say.zh}` : ""}并一直夹着`,
    },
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
  if (angle === null) return ask(p.lang, jointAsk(joint), p.speed);
  const j = JOINT_NAME[joint];
  if (absolute) {
    return {
      steps: [{ op: "joint", joint, to_deg: angle }],
      say: { en: `setting the ${j.en} to ${fmt(angle)}°`, ms: `menetapkan ${j.ms} kepada ${fmt(angle)}°`, zh: `把${j.zh}设到${fmt(angle)}度` },
    };
  }
  const by = signed(rest, angle);
  const [s, mag] = [sense(by), fmt(Math.abs(by))];
  return {
    steps: [{ op: "joint", joint, by_deg: by }],
    say: { en: `turning the ${j.en} ${mag}° ${s.en}`, ms: `memutar ${j.ms} ${mag}° ${s.ms}`, zh: `把${j.zh}${s.zh}转${mag}度` },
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
    say: { en: `turning ${l.en} ${mag}° ${s.en} where it lies`, ms: `memutar ${l.ms} ${mag}° ${s.ms} di tempatnya`, zh: `把${l.zh}${s.zh}转${mag}度` },
  };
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
    return { steps: [{ op: "grip" }], say: { en: "closing the gripper", ms: "menutup pencengkam", zh: "闭合夹爪" }, holding: true };
  }
  return { steps: [{ op: "release" }], say: { en: "opening the gripper", ms: "membuka pencengkam", zh: "张开夹爪" } };
}

/** "Tilt it forward 30°": pitch for front and back, roll for left and right. */
function tiltOf(p: Parsed): Made {
  const { text } = p;
  if (!TILT_VERB.test(text)) return null;
  const side = dirsIn(text).find((d) => d.dir !== "up" && d.dir !== "down")?.dir;
  const angle = angleOf(text);
  if (!side || !angle) return ask(p.lang, TILT_ASK, p.speed);
  const by = Math.abs(angle) * (side === "front" || side === "right" ? 1 : -1);
  const [d, mag] = [DIR[side], fmt(Math.abs(angle))];
  return {
    steps: [{ op: "rotate", about: side === "front" || side === "back" ? "pitch" : "roll", by_deg: by }],
    say: { en: `tilting the tool ${mag}° ${d.en}`, ms: `mencondongkan alat ${mag}° ke ${d.ms}`, zh: `把工具向${d.zh}倾斜${mag}度` },
  };
}

/** "Face the front", "point the tool left": only the orientation changes. */
function faceOf(p: Parsed): Made {
  if (!FACE_VERB.test(p.text)) return null;
  const dir = dirsIn(p.text)[0]?.dir;
  if (!dir) return null;
  const d = DIR[dir];
  return { steps: [{ op: "move", face: dir }], say: { en: `turning the tool to face ${d.en}`, ms: `menghadapkan alat ke ${d.ms}`, zh: `让工具朝${d.zh}` } };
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
      say: { en: `twisting the tool ${mag}° ${s.en} about its own axis`, ms: `memulas alat ${mag}° ${s.ms} pada paksinya`, zh: `让工具绕自身轴${s.zh}扭转${mag}度` },
    };
  }
  return {
    steps: [{ op: "rotate", by_deg: by }],
    say: { en: `turning the tool ${mag}° ${s.en} where it stands`, ms: `memutar alat ${mag}° ${s.ms} di tempat`, zh: `让工具原地${s.zh}转${mag}度` },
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
      say: { en: `moving ${fmt(mm)} mm along the tool`, ms: `bergerak ${fmt(mm)} mm sepanjang alat`, zh: `沿工具方向移动${fmt(mm)}毫米` },
    };
  }
  const v = relativeMm(text);
  if (!v) return null;
  const bits = AXIS_DIRS.flatMap(([pos, neg], i) => (v[i] === 0 ? [] : [{ d: DIR[v[i] > 0 ? pos : neg], mm: fmt(Math.abs(v[i])) }]));
  return {
    steps: [{ op: "move", by_mm: v }],
    say: {
      en: `moving ${bits.map((b) => `${b.mm} mm ${b.d.en}`).join(" and ")}`,
      ms: `bergerak ${bits.map((b) => `${b.mm} mm ke ${b.d.ms}`).join(" dan ")}`,
      zh: bits.map((b) => `向${b.d.zh}移动${b.mm}毫米`).join("，"),
    },
  };
}

/**
 * Turns, nudges, joint moves, the gripper, waypoints and arcs. Signals ("turn on the lamp") and
 * palletizing ("turn every other layer") keep their own meaning, and so does moving parts to a station.
 */
function manoeuvreIntent(p: Parsed): Result | null {
  const { text } = p;
  if (PALLETIZE.test(text) || INTERLOCK.test(text) || LAYER.test(text)) return null;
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
  lang: Lang;
  speed: number;
  scene: SceneDescription;
  colours: Color[];
  kinds: ObjectKind[];
  source?: string;
  targets: string[];
  hits: Hit[];
}

const names = (scene: SceneDescription, id: string): Text => ({
  en: placeName(id, "en", scene),
  ms: placeName(id, "ms", scene),
  zh: placeName(id, "zh", scene),
});

/** "palletize the conveyor onto pallet A 3 times": the rest of the sentence is planned, then looped. */
function repeatIntent(p: Parsed): Result | null {
  const m = p.text.match(TIMES_EN) ?? p.text.match(TIMES_ZH);
  if (!m) return null;
  const times = Math.min(500, Math.max(1, toNumber(m[1] ?? m[2])));
  const rest = p.text.replace(m[0], " ").replace(REPEAT_WORD, " ").replace(/\s+/g, " ").trim();
  if (!rest) return ask(p.lang, ASK_TEXT, p.speed);
  const inner = planOffline(rest, p.scene);
  if (inner.steps.length === 0 || inner.cell_edits?.length || inner.steps.some((s) => s.op === "repeat")) return inner;

  // A pick by id would find its part already moved on the second pass; only selectors and state-free steps loop.
  if (inner.steps.some((s) => s.op === "pick" && s.object !== undefined)) {
    const note: Text = {
      en: " The parts can only be moved once, so I'll do a single pass.",
      ms: " Bahagian hanya boleh dipindahkan sekali, jadi saya buat satu pusingan sahaja.",
      zh: " 这些零件只能搬一次，所以只做一遍。",
    };
    return { ...inner, reply: inner.reply + note[inner.language] };
  }
  const body = inner.steps.at(-1)?.op === "home" ? inner.steps.slice(0, -1) : inner.steps;
  const lead: Text = { en: `Repeating ${times} times: `, ms: `Mengulang ${times} kali: `, zh: `重复${times}次：` };
  return { ...inner, reply: lead[inner.language] + inner.reply, steps: [{ op: "repeat", times, body }, { op: "home" }] };
}

/** Production: take parts from the source, bin the damaged, split the rest by colour, swap what fills up. */
function productionIntent(p: Parsed): Result | null {
  const { text, lang, scene } = p;
  if (!PRODUCTION.test(text) && !CONTINUOUS.test(text)) return null;
  const pallets = scene.locations.filter((l) => l.kind === "pallet");
  const bin = scene.locations.find((l) => l.kind === "bin");
  const feed = scene.locations.find((l) => l.source) ?? scene.locations.find((l) => l.kind === "conveyor");
  if (!feed || pallets.length === 0) {
    return ask(lang, {
      en: "Production needs a station that parts arrive on and at least one pallet to fill, and this cell lacks one.",
      ms: "Pengeluaran memerlukan stesen tempat bahagian tiba dan sekurang-kurangnya satu palet, tetapi sel ini tiada.",
      zh: "生产需要一个来料工位和至少一个托盘，这个工作单元里没有。",
    }, p.speed);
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

  const [f, a, b] = [names(scene, feed.id), names(scene, first.id), names(scene, (second ?? first).id)];
  const d = bin ? names(scene, bin.id) : f;
  return done(
    lang,
    {
      en: `Running production: I'll take each part from ${f.en}${bin ? `, put damaged ones in ${d.en}` : ""}${second ? `, send red and yellow to ${a.en} and blue and green to ${b.en}` : `, and put the rest on ${a.en}`}. A full ${bin ? "pallet or bin" : "pallet"} is swapped for an empty one. Say "stop" to end it.`,
      ms: `Menjalankan pengeluaran: saya ambil setiap bahagian dari ${f.ms}${bin ? `, letak yang rosak dalam ${d.ms}` : ""}${second ? `, hantar merah dan kuning ke ${a.ms} serta biru dan hijau ke ${b.ms}` : `, dan letak selebihnya di ${a.ms}`}. ${bin ? "Palet atau tong" : "Palet"} yang penuh ditukar dengan yang kosong. Kata "stop" untuk menamatkannya.`,
      zh: `开始运行生产：我会从${f.zh}取料${bin ? `，损坏的放进${d.zh}` : ""}${second ? `，红色和黄色放${a.zh}，蓝色和绿色放${b.zh}` : `，其余放${a.zh}`}。${bin ? "托盘或料箱" : "托盘"}满了就换一个空的。说“stop”即可结束。`,
    },
    [{ op: "repeat", forever: true, body }],
    800,
  );
}

/** "Palletize the conveyor onto pallet A, 2 layers, interlocked". */
function palletizeIntent(p: Parsed): Result | null {
  const { text, lang, scene, colours, kinds, source, targets } = p;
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
    return ask(lang, {
      en: "Palletizing needs a station to take parts from and a pallet to stack them on.",
      ms: "Menyusun atas palet memerlukan stesen sumber dan palet untuk disusun.",
      zh: "码垛需要一个取料工位和一个用来码放的托盘。",
    }, p.speed);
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
  const [f, t] = [names(scene, from), names(scene, to)];
  return done(
    lang,
    {
      en: `Palletizing from ${f.en} onto ${t.en}${layers ? `, ${layers} ${layers === 1 ? "layer" : "layers"} high` : ""}${interlock ? ", turning every other layer so they interlock" : ""}.`,
      ms: `Menyusun dari ${f.ms} ke atas ${t.ms}${layers ? `, ${layers} lapisan` : ""}${interlock ? ", setiap lapisan selang-seli diputar supaya saling mengunci" : ""}.`,
      zh: `把${f.zh}的零件码垛到${t.zh}上${layers ? `，共${layers}层` : ""}${interlock ? "，隔层转90度交错码放" : ""}。`,
    },
    [step],
    p.speed,
  );
}

/** "Turn on the lamp", "wait for door open": only for signals the cell has. */
function signalStep(text: string, scene: SceneDescription): { step: Step; reply: Text } | null {
  const signals = scene.signals ?? [];
  const find = (dir: "in" | "out") => signals.filter((s) => s.dir === dir && phrase(s.name).test(text)).sort((a, b) => b.name.length - a.name.length)[0];
  const label = (name: string) => name.replace(/_/g, " ");
  if (WAIT.test(text)) {
    const s = find("in");
    if (s) {
      return {
        step: { op: "wait_input", signal: s.name, value: true, timeout_s: 30 },
        reply: { en: `Waiting up to 30 s for ${label(s.name)}.`, ms: `Menunggu ${label(s.name)} sehingga 30 s.`, zh: `等待${label(s.name)}，最多30秒。` },
      };
    }
  }
  const off = TURN_OFF.test(text);
  if (off || TURN_ON.test(text)) {
    const s = find("out");
    if (s) {
      return {
        step: { op: "set_output", signal: s.name, value: !off },
        reply: off
          ? { en: `Turning ${label(s.name)} off.`, ms: `Mematikan ${label(s.name)}.`, zh: `关闭${label(s.name)}。` }
          : { en: `Turning ${label(s.name)} on.`, ms: `Menghidupkan ${label(s.name)}.`, zh: `打开${label(s.name)}。` },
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
  let reply = first.reply[p.lang];
  let edits: CellEdit[] | undefined;
  const tail = then ? p.text.slice(then.index + then[0].length).trim() : "";
  if (tail) {
    const rest = planOffline(tail, p.scene);
    steps.push(...(rest.steps.at(-1)?.op === "home" ? rest.steps.slice(0, -1) : rest.steps));
    edits = rest.cell_edits;
    const more = rest.reply || rest.question;
    if (more) reply += ` ${more}`;
  }
  return { ...done(p.lang, { en: reply, ms: reply, zh: reply }, steps, p.speed), ...(edits ? { cell_edits: edits } : {}) };
}

const SHAPE_NAMES: Record<TraceShape, Text> = {
  rectangle: { en: "rectangle", ms: "segi empat", zh: "矩形" },
  circle: { en: "circle", ms: "bulatan", zh: "圆形" },
  line: { en: "line", ms: "garisan", zh: "直线" },
  zigzag: { en: "zigzag", ms: "zigzag", zh: "之字形" },
};

/** "Glue a rectangle on the parts table": a path just above the station's surface. */
function traceIntent(p: Parsed): Result | null {
  const { text, lang, scene } = p;
  if (!TRACE.test(text)) return null;
  const station = p.targets.at(-1) ?? p.source;
  if (!station) {
    return ask(lang, {
      en: "Which station should I trace the path on?",
      ms: "Di stesen mana saya patut jejak laluan itu?",
      zh: "要在哪个工位上走这条轨迹？",
    }, p.speed);
  }
  const shape = TRACE_SHAPE_WORDS.find(([, re]) => re.test(text))?.[0] ?? "rectangle";
  const signal = scene.signals?.find((s) => s.dir === "out" && /glue|dispense|tool/i.test(s.name))?.name;
  const [s, n] = [SHAPE_NAMES[shape], names(scene, station)];
  const step: Step = { op: "trace", station, shape, height_mm: 5, speed_mm_s: 100, ...(signal ? { signal } : {}) };
  return done(
    lang,
    {
      en: `Tracing a ${s.en} on ${n.en}, 5 mm above the surface at 100 mm/s${signal ? `, with ${signal.replace(/_/g, " ")} on` : ""}.`,
      ms: `Menjejak ${s.ms} di ${n.ms}, 5 mm di atas permukaan pada 100 mm/s${signal ? `, dengan ${signal.replace(/_/g, " ")} dihidupkan` : ""}.`,
      zh: `在${n.zh}上走${s.zh}轨迹，离表面5毫米，速度100 mm/s${signal ? `，同时打开${signal.replace(/_/g, " ")}` : ""}。`,
    },
    [step],
    p.speed,
  );
}

const STATION_LABELS: Record<StationKind, Text> = {
  conveyor: { en: "conveyor", ms: "konveyor", zh: "传送带" },
  pallet: { en: "pallet", ms: "palet", zh: "托盘" },
  bin: { en: "bin", ms: "tong", zh: "料箱" },
  table: { en: "table", ms: "meja", zh: "台子" },
  machine: { en: "machine", ms: "mesin", zh: "机床" },
};

const SIDES: Record<string, Text> = {
  front: { en: "front", ms: "depan", zh: "前" },
  back: { en: "back", ms: "belakang", zh: "后" },
  left: { en: "left", ms: "kiri", zh: "左" },
  right: { en: "right", ms: "kanan", zh: "右" },
};

/** The sides named in the text, front and back first: "back-right". */
function directions(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(DIRECTION)) {
    const w = m[0].toLowerCase();
    found.add(/^(front|forward|depan|前)$/.test(w) ? "front" : /^(back|rear|behind|belakang|后)$/.test(w) ? "back" : /^(left|kiri|左)$/.test(w) ? "left" : "right");
  }
  return ["front", "back", "left", "right"].filter((d) => found.has(d));
}

const sideText = (dirs: string[], lang: Lang): string =>
  lang === "en" ? dirs.join("-") : dirs.map((d) => SIDES[d][lang]).join(lang === "ms" ? " " : "");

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
function stationsToBuild(text: string, taken: Set<string>, scene: SceneDescription): { edits: CellEdit[]; said: Text[] } {
  const found = [...text.matchAll(NEW_STATION)].filter((m) => !/\b(to|on|onto|in|into|from|at)\s+$/i.test(text.slice(0, m.index)));
  const edits: CellEdit[] = [];
  const said: Text[] = [];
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
    const n = many > 1 ? `${many} ` : "";
    said.push({
      en: `${many > 1 ? n : "a "}${label.en}${many > 1 ? "s" : ""}${part ? ` with ${countText(count, part, "en", colour)}` : ""}${dirs.length ? ` ${whereText(dirs)}` : ""}`,
      ms: `${n}${label.ms}${part ? ` dengan ${countText(count, part, "ms", colour)}` : ""}${dirs.length ? ` di ${sideText(dirs, "ms")}` : ""}`,
      zh: `${dirs.length ? `${sideText(dirs, "zh")}边` : ""}${many > 1 ? `${many}个` : "一个"}${label.zh}${part ? `（${countText(count, part, "zh", colour)}）` : ""}`,
    });
  });
  return { edits, said };
}

const listed = (items: Text[], lang: Lang): string =>
  lang === "zh"
    ? items.map((t) => t.zh).join("、")
    : items.length < 2
      ? items.map((t) => t[lang]).join("")
      : `${items.slice(0, -1).map((t) => t[lang]).join(", ")} ${lang === "ms" ? "dan" : "and"} ${items.at(-1)![lang]}`;

const MAKE_WORD = /\b(add|define|create|make|new|tambah|cipta)\b|添加|新增|定义/i;
const DIMENSIONS = /(\d+(?:\.\d+)?)\s*(?:x|×|\*|by)\s*(\d+(?:\.\d+)?)\s*(?:x|×|\*|by)\s*(\d+(?:\.\d+)?)\s*(mm|cm|m)?\b/i;
const WEIGHT = /(\d+(?:\.\d+)?)\s*(kg|kilos?|g|grams?)\b/i;
const POINT = /(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*(mm|cm|m)\b/i;
const RENAME = /\b(?:rename|call|name)\s+(?:the|this|my)?\s*cell\s+(?:to\s+|as\s+)?["“']?(.+?)["”']?[.!]?$/i;

/** The name after "called": its words up to where the sentence moves on, as an id. */
function givenName(text: string): string | undefined {
  const named = text.match(NAMED);
  const words = (named?.[1] ?? named?.[2] ?? "").split(/\s+/);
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
  const { text, lang, scene, colours } = p;
  const edit = (e: CellEdit, reply: Text): Result => ({ ...answer(lang, reply), cell_edits: [e] });

  const rename = text.match(RENAME);
  if (rename) {
    const name = rename[1].trim().slice(0, 80);
    return edit({ edit: "rename", name }, { en: `Naming the cell "${name}".`, ms: `Menamakan sel "${name}".`, zh: `把工作单元命名为“${name}”。` });
  }
  if (!MAKE_WORD.test(text)) return null;
  const name = givenName(text);

  // "Add a part called bracket, 80 x 40 x 120 mm, 0.5 kg"
  const size = text.match(DIMENSIONS);
  const weight = text.match(WEIGHT);
  if (size && weight && /\b(part|component|workpiece|item|product|komponen)\b|零件|工件/i.test(text)) {
    if (!name) return ask(lang, { en: 'What is the part called? For example: "add a part called bracket, 80 x 40 x 120 mm, 0.5 kg".', ms: "Apakah nama komponen itu?", zh: "这个零件叫什么？" });
    const unit = (size[4] ?? "mm").toLowerCase();
    const k = unit === "m" ? 1000 : unit === "cm" ? 10 : 1;
    const size_mm = [Number(size[1]) * k, Number(size[2]) * k, Number(size[3]) * k] as [number, number, number];
    const weight_kg = /^g/i.test(weight[2]) ? Number(weight[1]) / 1000 : Number(weight[1]);
    const shape = /\b(cylind\w*|round|rod|bar|tube|silinder|bulat)\b|圆/i.test(text) ? ("cylinder" as const) : undefined;
    return edit(
      { edit: "define_part", kind: name, size_mm, weight_kg, ...(shape ? { shape } : {}), ...(colours[0] ? { color: colours[0] } : {}) },
      {
        en: `Defining the part ${name}: ${size_mm.join(" × ")} mm (width, height, depth), ${weight_kg} kg.`,
        ms: `Mentakrifkan komponen ${name}: ${size_mm.join(" × ")} mm, ${weight_kg} kg.`,
        zh: `定义零件${name}：${size_mm.join(" × ")}毫米，${weight_kg}公斤。`,
      },
    );
  }

  // "Add an input called part_damaged on pin 3 that means damaged", "add an output called lamp"
  const signal = text.match(/\b(inputs?|outputs?|sensors?|signals?|isyarat)\b|输入|输出|信号/i);
  if (signal && name) {
    const dir = /output|输出/i.test(text) ? ("out" as const) : ("in" as const);
    const pin = text.match(/\b(?:pin|input|output|di|do)\s*#?(\d)\b/i);
    const meaning = text.match(/\b(?:means?|when|for|bermaksud)\b(.*)$/i)?.[1] ?? "";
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
      {
        en: `Adding the ${dir === "in" ? "input" : "output"} ${name}${pin ? ` on pin ${pin[1]}` : ""}${has ? ", which tells the program what kind of part is at the pick position" : ""}.`,
        ms: `Menambah ${dir === "in" ? "input" : "output"} ${name}${pin ? ` pada pin ${pin[1]}` : ""}.`,
        zh: `添加${dir === "in" ? "输入" : "输出"}信号${name}${pin ? `，引脚${pin[1]}` : ""}。`,
      },
    );
  }

  // "Add a waypoint called safe at 400, 300, 200 mm" (right, up, in front of the base)
  const point = text.match(POINT);
  if (point && name && /\b(waypoint|point|position|pose|titik)\b|点|位置/i.test(text)) {
    const unit = point[4].toLowerCase();
    const k = unit === "m" ? 1000 : unit === "cm" ? 10 : 1;
    const xyz_mm = [Number(point[1]) * k, Number(point[2]) * k, Number(point[3]) * k] as [number, number, number];
    return edit(
      { edit: "add_waypoint", name, xyz_mm },
      {
        en: `Setting the waypoint ${name} at ${xyz_mm.join(", ")} mm (right, up and in front of the base).`,
        ms: `Menetapkan titik ${name} pada ${xyz_mm.join(", ")} mm.`,
        zh: `把路径点${name}设在${xyz_mm.join("、")}毫米。`,
      },
    );
  }
  return null;
}

/** Changes to the cell itself: stations, arm, gripper, parts, a fresh cell. Steps stay empty. */
function editIntent(p: Parsed): Result | null {
  const { text, lang, scene, colours, source, targets, hits } = p;
  const edit = (e: CellEdit, reply: Text): Result => ({ ...answer(lang, reply), cell_edits: [e] });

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
        ...answer(lang, {
          en: `Starting a new cell${arm ? ` with a ${arm}` : ""}: ${listed(built.said, "en")}.`,
          ms: `Memulakan sel baharu${arm ? ` dengan ${arm}` : ""}: ${listed(built.said, "ms")}.`,
          zh: `新建工作单元${arm ? `，使用${arm}` : ""}：${listed(built.said, "zh")}。`,
        }),
        cell_edits: [start, ...built.edits],
      };
    }
    return edit(start, {
      en: `Starting a blank cell${arm ? ` with a ${arm}` : ""}.`,
      ms: `Memulakan sel kosong${arm ? ` dengan ${arm}` : ""}.`,
      zh: `新建一个空白工作单元${arm ? `，使用${arm}` : ""}。`,
    });
  }
  if (arm && USE_ARM.test(text)) {
    return edit({ edit: "set_arm", arm }, { en: `Switching the arm to a ${arm}.`, ms: `Menukar lengan kepada ${arm}.`, zh: `把机械臂换成${arm}。` });
  }
  if (USE_ARM.test(text) && (VACUUM.test(text) || FINGERS.test(text))) {
    const gripper = VACUUM.test(text) ? "vacuum" : "fingers";
    return edit({ edit: "set_gripper", gripper }, gripper === "vacuum"
      ? { en: "Fitting the vacuum gripper.", ms: "Memasang gripper vakum.", zh: "换上真空吸盘。" }
      : { en: "Fitting the two-finger gripper.", ms: "Memasang gripper dua jari.", zh: "换上两指夹爪。" });
  }

  if (ADD_WORD.test(text)) {
    // More than one thing to build, or a station with something on it.
    const built = stationsToBuild(text, new Set(scene.locations.map((l) => l.id)), scene);
    if (built.edits.length >= 2) {
      return {
        ...answer(lang, { en: `Adding ${listed(built.said, "en")}.`, ms: `Menambah ${listed(built.said, "ms")}.`, zh: `添加${listed(built.said, "zh")}。` }),
        cell_edits: built.edits,
      };
    }
    const at = targets.at(-1) ?? source;
    if (objectKinds.length > 0 && at) {
      const amount = plain.match(new RegExp(NUM, "i"));
      const count = Math.min(200, Math.max(1, amount ? toNumber(amount[1]) : 1));
      const kind = objectKinds[0];
      const color = colours[0];
      const where = names(scene, at);
      return edit(
        {
          edit: "add_objects", kind, at, count,
          ...(color ? { color } : {}),
          ...(FRAGILE.test(plain) ? { fragile: true } : {}),
          ...(DAMAGED.test(plain) ? { damaged: true } : {}),
        },
        {
          en: `Adding ${countText(count, kind, "en", color)} to ${where.en}.`,
          ms: `Menambah ${countText(count, kind, "ms", color)} ke ${where.ms}.`,
          zh: `在${where.zh}上添加${countText(count, kind, "zh", color)}。`,
        },
      );
    }
    // The new station is the first station word after "add", before any name or place it is next to.
    const named = text.match(NAMED);
    const body = named ? text.replace(named[0], " ") : text;
    const after = body.slice(Math.max(0, body.search(ADD_WORD)));
    const found = STATION_WORDS.map(([kind, re]) => ({ kind, at: after.search(re) })).filter((f) => f.at >= 0).sort((a, b) => a.at - b.at)[0];
    if (found && objectKinds.length === 0) {
      const dirs = directions(named ? plain.replace(named[0], " ") : plain);
      const id = newStationId(found.kind, named?.[1] ?? named?.[2], new Set(scene.locations.map((l) => l.id)));
      const label = STATION_LABELS[found.kind];
      return edit(
        { edit: "add_station", id, kind: found.kind, ...(dirs.length ? { where: dirs.join("-") } : {}) },
        {
          en: `Adding a ${label.en} called ${id}${dirs.length ? `, ${whereText(dirs)}` : ""}.`,
          ms: `Menambah ${label.ms} ${id}${dirs.length ? ` di sebelah ${sideText(dirs, "ms")}` : ""}.`,
          zh: `添加一个${label.zh}“${id}”${dirs.length ? `，放在${sideText(dirs, "zh")}边` : ""}。`,
        },
      );
    }
  }

  const subject = targets[0] ?? source;
  if (REMOVE_WORD.test(text) && !objectWords && subject) {
    const n = names(scene, subject);
    return edit({ edit: "remove_station", id: subject }, { en: `Removing ${n.en} from the cell.`, ms: `Membuang ${n.ms} dari sel.`, zh: `把${n.zh}从工作单元里删除。` });
  }
  if (MOVE_WORD.test(text) && !objectWords && subject) {
    const dirs = directions(plain);
    const distance = text.match(DISTANCE);
    if (dirs.length === 0) return null;
    const n = names(scene, subject);
    if (distance) {
      const mm = Number(distance[1]) * (/^(cm|centimet|厘米|公分)/i.test(distance[2]) ? 10 : 1);
      const dx = (dirs.includes("right") ? 1 : 0) - (dirs.includes("left") ? 1 : 0);
      const dz = (dirs.includes("front") ? 1 : 0) - (dirs.includes("back") ? 1 : 0);
      return edit(
        { edit: "move_station", id: subject, ...(dx ? { dx_mm: dx * mm } : {}), ...(dz ? { dz_mm: dz * mm } : {}) },
        {
          en: `Moving ${n.en} ${mm} mm ${sideText(dirs, "en")}.`,
          ms: `Mengalih ${n.ms} ${mm} mm ke ${sideText(dirs, "ms")}.`,
          zh: `把${n.zh}向${sideText(dirs, "zh")}移动${mm}毫米。`,
        },
      );
    }
    return edit(
      { edit: "move_station", id: subject, where: dirs.join("-") },
      {
        en: `Moving ${n.en} to the ${sideText(dirs, "en")}.`,
        ms: `Mengalih ${n.ms} ke sebelah ${sideText(dirs, "ms")}.`,
        zh: `把${n.zh}移到${sideText(dirs, "zh")}边。`,
      },
    );
  }
  return null;
}

