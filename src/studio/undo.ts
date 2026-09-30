import type { Lang, Plan, Step } from "../shared/plan.ts";
import type { CellState } from "./cell.ts";

export const UNDO = /^\s*(undo|undo (that|it|this|the last (one|move|plan|step))|go back|revert|batal(kan)?|buat asal|kembalikan)\b|^\s*(撤销|撤回|还原|恢复原状)/i;

export function undoLang(text: string, fallback: Lang): Lang {
  if (/[一-鿿]/.test(text)) return "zh";
  if (/\b(batal|batalkan|buat asal|kembalikan)\b/i.test(text)) return "ms";
  if (/\b(undo|revert|go back)\b/i.test(text)) return "en";
  return fallback;
}

/** A plan that puts every object back where it was in `before`, top of each stack first. */
export function planUndo(before: CellState, now: CellState, lang: Lang): Plan {
  const sim = now.clone();
  const steps: Step[] = [];
  const moved = [...now.objects.values()]
    .filter((o) => {
      const b = before.get(o.id);
      return b && (b.location !== o.location || b.slot !== o.slot || b.layer !== o.layer);
    })
    .map((o) => o.id);
  const remaining = [...moved];

  for (let guard = 0; remaining.length > 0 && guard < 80; guard++) {
    // Ready: on top where it is now, and everything that belongs under it is back in place.
    const id = remaining.find((id) => {
      const b = before.get(id)!;
      return sim.isTopmost(id) && sim.stack(b.location, b.slot).length === b.layer;
    });
    if (!id) break;
    const b = before.get(id)!;
    steps.push({ op: "pick", object: id }, { op: "place", location: b.location, slot: b.slot });
    sim.move(id, b.location, b.slot, b.layer);
    remaining.splice(remaining.indexOf(id), 1);
  }

  const n = moved.length - remaining.length;
  const machined = [...now.objects.values()].some((o) => o.finished && !before.get(o.id)?.finished);
  const reply: Record<Lang, string> = {
    en: `Undoing the last plan: putting ${n === 1 ? "one object" : `${n} objects`} back where ${n === 1 ? "it was" : "they were"}.${machined ? " Machined parts stay machined, of course." : ""}`,
    ms: `Membatalkan pelan terakhir: memulangkan ${n} objek ke tempat asal.${machined ? " Komponen yang sudah diproses kekal siap." : ""}`,
    zh: `撤销上一个计划：把${n}件物品放回原位。${machined ? "已加工的零件当然还是加工好的。" : ""}`,
  };
  const none: Record<Lang, string> = machined
    ? {
        en: "Nothing moved in that plan: the parts went back to their nests, and machined parts can't be un-machined.",
        ms: "Tiada yang dipindahkan: komponen kembali ke tempatnya, dan komponen yang sudah diproses tidak boleh dikembalikan mentah.",
        zh: "上一个计划没有移动物品：零件已放回原位，已加工的零件无法还原成毛坯。",
      }
    : {
        en: "There's nothing to undo yet.",
        ms: "Belum ada apa-apa untuk dibatalkan.",
        zh: "目前没有可以撤销的操作。",
      };

  return {
    reply: n > 0 ? reply[lang] : "",
    language: lang,
    question: n > 0 ? null : none[lang],
    steps: n > 0 ? [...steps, { op: "home" }] : [],
    max_speed_mm_s: 500,
    source: "offline",
  };
}
