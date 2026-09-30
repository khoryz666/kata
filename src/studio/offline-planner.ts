import type { Color, Lang, SceneDescription, Step } from "../shared/plan.ts";

// A small rule-based planner for when the AI planner is unreachable. It covers
// the common "move these boxes there" instructions in English, BM and Chinese.

const COLORS: [Color, RegExp][] = [
  ["red", /\b(red|merah)\b|红/i],
  ["blue", /\b(blue|biru)\b|蓝/i],
  ["yellow", /\b(yellow|kuning)\b|黄/i],
  ["green", /\b(green|hijau)\b|绿/i],
];

const TARGETS: [string, RegExp][] = [
  ["pallet_a", /\b(pallet|palet)\s*a\b|a\s*号?\s*托盘|托盘\s*a/i],
  ["pallet_b", /\b(pallet|palet)\s*b\b|b\s*号?\s*托盘|托盘\s*b/i],
  ["reject_bin", /\b(reject|bin|tong|buang|scrap)\b|废|垃圾/i],
];
const BACK_TO_CONVEYOR = /\b(back|balik)\b.*\b(conveyor|konveyor)\b|\bke\s+konveyor\b|放回传送带|回到传送带/i;

const NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6,
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6,
};
const NUM = "(\\d+|one|two|three|four|five|six|satu|dua|tiga|empat|lima|enam|一|二|两|三|四|五|六)";
const STACK_HEIGHT = new RegExp(`${NUM}\\s*(high|tall|layers?|levels?|tingkat|lapis|层)`, "i");
const STACK_WORD = /\b(stack|susun|tindih)\b|叠|堆/i;
const COUNT = new RegExp(`${NUM}\\s*(boxes|box|kotak|个|箱)`, "i");
const ALL = /\b(all|every|everything|semua|segala)\b|所有|全部/i;
const SLOW = /\b(slow|slowly|carefully|perlahan|lambat|pelan)\b|慢/i;
const FAST = /\b(fast|quick|quickly|cepat|laju)\b|快/i;
const PEOPLE = /\b(people|person|worker|operator|orang|pekerja)\b|工人|有人/i;

const BM_WORDS = /\b(kotak|susun|ambil|letak|atas|semua|pindah|pindahkan|masuk|tingkat|perlahan|palet|dari|dan)\b/i;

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

const LOCATION_NAMES: Record<Lang, Record<string, string>> = {
  en: { pallet_a: "pallet A", pallet_b: "pallet B", reject_bin: "the reject bin", conveyor: "the conveyor" },
  ms: { pallet_a: "palet A", pallet_b: "palet B", reject_bin: "tong reject", conveyor: "konveyor" },
  zh: { pallet_a: "A号托盘", pallet_b: "B号托盘", reject_bin: "废料箱", conveyor: "传送带" },
};

const ASK: Record<Lang, string> = {
  en: "Which boxes should I move, and where to? For example: \"Put the blue boxes on pallet B.\"",
  ms: "Kotak mana yang perlu dipindahkan, dan ke mana? Contoh: \"Letak kotak biru atas palet B.\"",
  zh: "要搬哪些箱子，放到哪里？例如：“把蓝色箱子放到B号托盘。”",
};

export function planOffline(instruction: string, scene: SceneDescription) {
  const text = instruction.trim();
  const lang = detectLang(text);

  let target = TARGETS.find(([, re]) => re.test(text))?.[0];
  if (!target && BACK_TO_CONVEYOR.test(text)) target = "conveyor";

  const colors = COLORS.filter(([, re]) => re.test(text)).map(([c]) => c);
  const wantsAll = ALL.test(text);
  const countMatch = text.match(COUNT);
  const heightMatch = text.match(STACK_HEIGHT);
  const stackHeight = heightMatch ? toNumber(heightMatch[1]) : STACK_WORD.test(text) ? 4 : 0;

  const speed = SLOW.test(text) || PEOPLE.test(text) ? 250 : FAST.test(text) ? 800 : 500;

  if (!target || (colors.length === 0 && !wantsAll && !countMatch)) {
    return { reply: "", language: lang, question: ASK[lang], steps: [], max_speed_mm_s: speed };
  }

  // Take the top of each stack first so nothing is picked from underneath.
  let boxes = scene.objects
    .filter((o) => o.at !== target && (colors.length === 0 || colors.includes(o.color)))
    .sort((a, b) => (b.layer ?? 0) - (a.layer ?? 0));
  if (countMatch) boxes = boxes.slice(0, toNumber(countMatch[1]));

  if (boxes.length === 0) {
    const what = colors.map((c) => COLOR_NAMES[lang][c]).join("/");
    const none: Record<Lang, string> = {
      en: `I can't find any ${what} boxes that aren't already on ${LOCATION_NAMES.en[target]}.`,
      ms: `Tiada kotak ${what} yang belum berada di ${LOCATION_NAMES.ms[target]}.`,
      zh: `找不到还没在${LOCATION_NAMES.zh[target]}上的${what}箱子。`,
    };
    return { reply: "", language: lang, question: none[lang], steps: [], max_speed_mm_s: speed };
  }

  const steps: Step[] = [];
  boxes.forEach((box, i) => {
    steps.push({ op: "pick", object: box.id });
    const place: Step = { op: "place", location: target! };
    if (stackHeight > 0) place.slot = Math.floor(i / stackHeight);
    steps.push(place);
  });
  steps.push({ op: "home" });

  const n = boxes.length;
  const colorText = colors.map((c) => COLOR_NAMES[lang][c]).join(lang === "zh" ? "和" : lang === "ms" ? " dan " : " and ");
  const where = LOCATION_NAMES[lang][target];
  const slowNote = speed < 500;
  const reply: Record<Lang, string> = {
    en: `Moving ${n} ${colorText ? colorText + " " : ""}box${n === 1 ? "" : "es"} to ${where}${
      stackHeight > 0 ? `, stacked up to ${stackHeight} high` : ""
    }${slowNote ? ", at a reduced 250 mm/s" : ""}.`,
    ms: `Baik. ${n} kotak ${colorText} ke ${where}${stackHeight > 0 ? `, disusun ${stackHeight} tingkat` : ""}${
      slowNote ? ", kelajuan dikurangkan ke 250 mm/s" : ""
    }.`,
    zh: `好的，把${n}个${colorText}箱子搬到${where}${stackHeight > 0 ? `，最多叠${stackHeight}层` : ""}${
      slowNote ? "，速度降到250 mm/s" : ""
    }。`,
  };

  return { reply: reply[lang].replace(/\s+/g, " "), language: lang, question: null, steps, max_speed_mm_s: speed };
}
