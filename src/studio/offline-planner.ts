import { MACHINE_SECONDS, type Color, type Lang, type ObjectKind, type SceneDescription, type SceneObject, type Step } from "../shared/plan.ts";

// A rule-based planner for when the AI planner is unreachable. It understands
// moving, stacking and sorting boxes, rejecting damaged ones, tending the CNC,
// questions about the cell, and the payload and fragile rules, in English, BM
// and Chinese. A small simulation keeps every pick on top of its stack.

type Result = { reply: string; language: Lang; question: string | null; steps: Step[]; max_speed_mm_s: number; playground?: boolean };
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

// Playground: simulation-only stunts
const THROW = /\b(throw|chuck|fling|pitch|hurl|yeet|lempar|baling|campak)\b|扔|投|抛出|丢/i;
const BASKET = /\b(shoot|basket|dunk|masukkan)\b|投篮/i;
const LAUNCH = /\b(launch|rocket|catapult|lancar|lontar)\b|in(to)? the (air|sky)|ke udara|发射|弹射|抛向空中|飞上天|抛到空中/i;
const JUGGLE = /\b(juggle|juggling|keepy|lambung)\b|杂耍|抛接|颠球/i;
const TOWER = /\b(tower|skyscraper|tallest|menara)\b|高塔|叠成塔|塔/i;
const TOWER_MAX = 6;

const BM_WORDS =
  /\b(kotak|susun|ambil|letak|atas|semua|pindah|pindahkan|masuk|tingkat|perlahan|palet|dari|dan|berapa|apa|ada|rosak|asingkan|ikut|warna|mesin|proses|bilet|peti|boleh|angkat|buang|tolong|kosongkan|meja|mana)\b/i;

const PAYLOAD = 10;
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
  return names[kind][lang];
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

/** Location ids mentioned in the text, in order, with the one after "from" marked as the source. */
function places(text: string): { source?: string; targets: string[] } {
  const hits: { id: string; index: number }[] = [];
  for (const [id, re] of PLACES) for (const m of text.matchAll(re)) hits.push({ id, index: m.index ?? 0 });
  hits.sort((a, b) => a.index - b.index);
  let source: string | undefined;
  const targets: string[] = [];
  for (const h of hits) {
    if (!source && FROM.test(text.slice(Math.max(0, h.index - 12), h.index))) source = h.id;
    else if (!targets.includes(h.id)) targets.push(h.id);
  }
  return { source, targets };
}

const HELP_TEXT: Text = {
  en: 'I can move and stack boxes by colour or count, sort them by colour, reject damaged ones, tend the CNC with the billets, answer questions about the cell and undo my last move. Try "Tend the CNC" or "Sort the boxes by colour".',
  ms: 'Saya boleh pindah dan susun kotak ikut warna atau bilangan, asingkan ikut warna, buang kotak rosak, kendalikan mesin CNC dengan bilet, jawab soalan tentang sel dan batalkan langkah terakhir. Cuba "Proses bilet dalam CNC" atau "Asingkan kotak ikut warna".',
  zh: "我可以按颜色或数量搬运、堆叠箱子，按颜色分拣，把损坏的箱子放进废料箱，给数控机床上下料，回答关于工作单元的问题，还能撤销上一步。试试“给机床上下料”或“按颜色分拣箱子”。",
};

const ASK_TEXT: Text = {
  en: 'What should I do? For example: "Put the blue boxes on pallet B", "Tend the CNC" or "How many boxes are on the conveyor?"',
  ms: 'Apa yang perlu saya buat? Contoh: "Letak kotak biru atas palet B", "Proses bilet dalam CNC" atau "Berapa kotak di konveyor?"',
  zh: "要我做什么？例如：“把蓝色箱子放到B号托盘”、“给机床上下料”或“传送带上有几个箱子？”",
};

export function planOffline(instruction: string, scene: SceneDescription): Result {
  const text = instruction.trim();
  const lang = detectLang(text);
  const speed = speedFor(text);
  const sim = new Sim(scene);
  const objects = scene.objects;
  const colours = COLORS.filter(([, re]) => re.test(text)).map(([c]) => c);
  const kinds = KIND_WORDS.filter(([, re]) => re.test(text)).map(([k]) => k);
  const { source, targets } = places(text);
  const target = targets.at(-1);

  if (!text) return ask(lang, ASK_TEXT);
  if (HELP.test(text)) return answer(lang, HELP_TEXT);

  // Questions about the cell
  if (CAN_LIFT.test(text)) {
    const heavy = kinds.includes("crate") || /\b(heavy|berat)\b|重/i.test(text);
    return answer(
      lang,
      heavy
        ? {
            en: `No. The crate weighs 14 kg and my payload is ${PAYLOAD} kg, so it needs a forklift or two people. Boxes (4.5 kg) and billets (1.2 kg) are fine.`,
            ms: `Tidak. Peti itu 14 kg dan muatan saya ${PAYLOAD} kg, jadi perlukan forklift atau dua orang. Kotak (4.5 kg) dan bilet (1.2 kg) tiada masalah.`,
            zh: `不行。板条箱重14公斤，我的负载只有${PAYLOAD}公斤，需要叉车或两个人。箱子（4.5公斤）和坯料（1.2公斤）没问题。`,
          }
        : {
            en: `Yes. Boxes weigh 4.5 kg and billets 1.2 kg, well inside my ${PAYLOAD} kg payload. Only the 14 kg crate is too heavy.`,
            ms: `Boleh. Kotak 4.5 kg dan bilet 1.2 kg, jauh dalam muatan ${PAYLOAD} kg saya. Hanya peti 14 kg terlalu berat.`,
            zh: `可以。箱子4.5公斤、坯料1.2公斤，都在我${PAYLOAD}公斤的负载以内。只有14公斤的板条箱太重。`,
          },
    );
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
    const where = at ? PLACE_NAMES[lang][at] : { en: "in the cell", ms: "dalam sel", zh: "工作单元里" }[lang];
    return answer(lang, {
      en: `There ${n === 1 ? "is" : "are"} ${what} ${at ? inOn(at) + " " + where : where}.`,
      ms: `Ada ${what} ${at ? "di " + where : where}.`,
      zh: `${at ? where + "上" : where}有${what}。`,
    });
  }

  if (WHATS_ON.test(text) && target && !kinds.length && !colours.length) {
    const here = objects.filter((o) => o.at === target);
    const where = PLACE_NAMES[lang][target];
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
        const where = PLACE_NAMES[lang][o.at];
        return lang === "zh" ? `${describe(o, lang)}在${where}` : lang === "ms" ? `${describe(o, lang)} di ${where}` : `the ${describe(o, lang)} is ${inOn(o.at)} ${where}`;
      });
      const joined = parts.join(lang === "zh" ? "，" : "; ");
      return answer(lang, { en: cap(joined) + ".", ms: cap(joined) + ".", zh: joined + "。" });
    }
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
      const base = targets.find((t) => t === "pallet_a" || t === "pallet_b") ?? "pallet_a";
      boxes = boxes.filter((o) => o.at !== base).slice(0, TOWER_MAX);
      boxes.sort((a, b) => Number(!!a.fragile) - Number(!!b.fragile));
      const { steps: moves } = schedule(sim, boxes.map((o) => ({ id: o.id, loc: base, slot: 0 })));
      const n = boxes.length;
      return {
        ...done(lang, {
          en: `Building a tower ${n} boxes high on ${PLACE_NAMES.en[base]}, above the normal 4-layer limit. Fragile goes on top. Playground only.`,
          ms: `Membina menara ${n} kotak tinggi di ${PLACE_NAMES.ms[base]}, melebihi had biasa 4 tingkat. Simulasi sahaja.`,
          zh: `在${PLACE_NAMES.zh[base]}上叠一座${n}层高的塔，超过平时4层的上限。易碎箱放最上面。仅限仿真。`,
        }, moves, 500),
        playground: true,
      };
    }

    // Throws and launches: one box by default, everything for "all" or "them".
    const many = ALL.test(text) || /\b(them|semuanya)\b|它们|全部/i.test(text) || LAUNCH.test(text) && !SINGLE.test(text) && !/\bthis\b|这个|ini\b/i.test(text);
    const count = text.match(COUNT);
    boxes = boxes.slice(0, count ? toNumber(count[1]) : many ? 6 : 1);
    const into = targets.find((t) => t === "reject_bin" || t === "pallet_a" || t === "pallet_b");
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
          ? { en: `Going for the shot: ${what.en} lobbed into ${PLACE_NAMES.en[into]}. Playground only.`, ms: `Cuba menjaring: ${what.ms} dilambung ke ${PLACE_NAMES.ms[into]}. Simulasi sahaja.`, zh: `投篮：把${what.zh}抛进${PLACE_NAMES.zh[into]}。仅限仿真。` }
          : { en: `Wind-up and pitch: ${what.en} thrown like a fastball, about 3.5 m. Playground only.`, ms: `Hayun dan baling: ${what.ms} dibaling macam besbol, kira-kira 3.5 m. Simulasi sahaja.`, zh: `蓄力投球：像棒球一样把${what.zh}扔出约3.5米。仅限仿真。` };
    return { ...done(lang, reply, steps, 1000), playground: true };
  }

  // Machine tending
  if (TEND.test(text) || (target === "cnc" && kinds.includes("billet") && ALL.test(text))) {
    const raw = objects.filter((o) => o.kind === "billet" && o.state === "raw" && o.at === "parts_table");
    const countMatch = text.match(COUNT);
    const n = countMatch ? toNumber(countMatch[1]) : SINGLE.test(text) ? 1 : raw.length;
    const steps: Step[] = [];
    const inMachine = objects.find((o) => o.at === "cnc");
    if (inMachine) {
      if (inMachine.state === "raw") steps.push({ op: "machine", seconds: MACHINE_SECONDS.default });
      const slot = sim.freeSlot("parts_table");
      if (slot !== null) {
        steps.push({ op: "pick", object: inMachine.id }, { op: "place", location: "parts_table", slot });
        sim.move(inMachine.id, "parts_table", slot);
      }
    }
    const batch = raw.slice(0, n);
    for (const b of batch) {
      // Each part goes back to the nest it came from.
      const nest = sim.where(b.id).slot;
      steps.push(
        { op: "pick", object: b.id },
        { op: "place", location: "cnc" },
        { op: "machine", seconds: MACHINE_SECONDS.default },
        { op: "pick", object: b.id },
        { op: "place", location: "parts_table", slot: nest },
      );
    }
    const m = batch.length + (inMachine?.state === "raw" ? 1 : 0);
    if (m === 0) {
      return ask(lang, {
        en: "All the billets are already machined. Reset the cell for a fresh batch.",
        ms: "Semua bilet sudah diproses. Set semula sel untuk kelompok baharu.",
        zh: "所有坯料都已经加工好了。重置工作单元即可换一批新的。",
      });
    }
    return done(
      lang,
      {
        en: `Tending the CNC: I'll load ${m === 1 ? "a billet" : `${m} billets`} one at a time, run a ${MACHINE_SECONDS.default}-second cycle with the hatch shut, and put each finished part back in its nest.`,
        ms: `Mengendalikan CNC: saya muatkan ${m} bilet satu demi satu, jalankan kitaran ${MACHINE_SECONDS.default} saat dengan penutup tertutup, dan letak semula setiap komponen siap di tempatnya.`,
        zh: `开始给机床上下料：我会逐个装入${m}根坯料，关门加工${MACHINE_SECONDS.default}秒，再把加工好的零件放回原位。`,
      },
      steps,
      speed,
    );
  }

  // Sort boxes by colour, damaged ones to the bin
  if (SORT.test(text)) {
    const boxes = objects.filter((o) => o.kind === "box");
    const jobs: Job[] = boxes.map((o) =>
      o.condition === "damaged"
        ? { id: o.id, loc: "reject_bin" }
        : { id: o.id, loc: SORT_SLOTS[o.color ?? "red"][0], slot: SORT_SLOTS[o.color ?? "red"][1] },
    );
    const { steps, stuck } = schedule(sim, jobs);
    const damaged = boxes.filter((o) => o.condition === "damaged").length;
    return done(
      lang,
      {
        en: `Sorting by colour: red and yellow to pallet A, blue and green to pallet B, one stack per colour${damaged ? ", and the damaged box into the reject bin" : ""}. The fragile box goes last so it stays on top.${stuck.length ? " A few boxes have nowhere to go." : ""}`,
        ms: `Mengasingkan ikut warna: merah dan kuning ke palet A, biru dan hijau ke palet B, satu timbunan setiap warna${damaged ? ", dan kotak rosak ke tong reject" : ""}. Kotak mudah pecah diletak terakhir supaya kekal di atas.`,
        zh: `按颜色分拣：红色和黄色放A号托盘，蓝色和绿色放B号托盘，每种颜色一摞${damaged ? "，损坏的箱子放进废料箱" : ""}。易碎箱最后放，保证在最上面。`,
      },
      steps,
      speed,
    );
  }

  // Damaged boxes to the reject bin
  if (DAMAGED.test(text) && (!target || target === "reject_bin")) {
    const damaged = objects.filter((o) => o.condition === "damaged" && o.at !== "reject_bin");
    const { steps } = schedule(sim, damaged.map((o) => ({ id: o.id, loc: "reject_bin" })));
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
  const dest = clearing && !source && targets.length === 1 ? "conveyor" : target === from ? undefined : target;
  const countMatch = text.match(COUNT);
  const wantsAll = ALL.test(text) || clearing;
  const single = !countMatch && SINGLE.test(text);
  const heightMatch = text.match(STACK_HEIGHT);
  const stackHeight = heightMatch ? toNumber(heightMatch[1]) : STACK_WORD.test(text) ? 4 : 0;

  if (!dest || (colours.length === 0 && kinds.length === 0 && !wantsAll && !countMatch && !single && !FRAGILE.test(text))) {
    return ask(lang, ASK_TEXT, speed);
  }

  const accepts = scene.locations.find((l) => l.id === dest)?.accepts ?? [];
  const wantedKinds: ObjectKind[] = kinds.length ? kinds : ["box", "crate", "billet"].filter((k) => accepts.includes(k as ObjectKind)) as ObjectKind[];
  const misfit = wantedKinds.filter((k) => !accepts.includes(k));
  if (misfit.length && wantedKinds.length === misfit.length) {
    return ask(
      lang,
      {
        en: `${cap(kindName(misfit[0], 2, "en"))} don't go on ${PLACE_NAMES.en[dest]}. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`,
        ms: `${cap(kindName(misfit[0], 2, "ms"))} tidak sesuai di ${PLACE_NAMES.ms[dest]}. Kotak di konveyor, palet atau tong; bilet di meja komponen, CNC atau tong.`,
        zh: `${kindName(misfit[0], 2, "zh")}不能放到${PLACE_NAMES.zh[dest]}。箱子放传送带、托盘或废料箱；坯料放零件台、机床或废料箱。`,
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

  const heavy = picked.filter((o) => o.weight_kg > PAYLOAD);
  const skipDamaged = !DAMAGED.test(text) && dest !== "reject_bin";
  const damaged = skipDamaged ? picked.filter((o) => o.condition === "damaged") : [];
  picked = picked.filter((o) => !heavy.includes(o) && !damaged.includes(o));
  if (countMatch) picked = picked.slice(0, toNumber(countMatch[1]));
  else if (single) picked = picked.slice(0, 1);

  if (picked.length === 0) {
    if (heavy.length) return planOffline(lang === "zh" ? "能不能搬板条箱" : lang === "ms" ? "boleh angkat peti" : "can you lift the crate", scene);
    return ask(lang, {
      en: `I can't find anything like that which isn't already on ${PLACE_NAMES.en[dest]}.`,
      ms: `Tiada benda seperti itu yang belum berada di ${PLACE_NAMES.ms[dest]}.`,
      zh: `找不到还没在${PLACE_NAMES.zh[dest]}上的这类物品。`,
    }, speed);
  }

  const { steps, stuck } = schedule(
    sim,
    picked.map((o) => ({ id: o.id, loc: dest, cap: stackHeight || undefined })),
  );
  const n = picked.length - stuck.length;
  const kind = picked[0].kind;
  const colourText = colours.map((c) => COLOR_NAMES[lang][c]).join(lang === "zh" ? "和" : lang === "ms" ? " dan " : " and ");
  const where = PLACE_NAMES[lang][dest];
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
    notes.en += ` The 14 kg crate stays put: it's over my ${PAYLOAD} kg payload.`;
    notes.ms += ` Peti 14 kg tidak diangkat: melebihi muatan ${PAYLOAD} kg.`;
    notes.zh += ` 14公斤的板条箱超过${PAYLOAD}公斤负载，不搬。`;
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

function inOn(location: string): string {
  return location === "reject_bin" || location === "cnc" ? "in" : "on";
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

