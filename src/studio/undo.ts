import type { Plan, Step } from "../shared/plan.ts";
import type { CellState } from "./cell.ts";

export const UNDO = /^\s*(undo|undo (that|it|this|the last (one|move|plan|step))|go back|revert)\b/i;

/** A plan that puts every object back where it was in `before`, top of each stack first. */
export function planUndo(before: CellState, now: CellState): Plan {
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
  const reply = `Undoing the last plan: putting ${n === 1 ? "one object" : `${n} objects`} back where ${n === 1 ? "it was" : "they were"}.${machined ? " Machined parts stay machined, of course." : ""}`;
  const none = machined
    ? "Nothing moved in that plan: the parts went back to their nests, and machined parts can't be un-machined."
    : "There's nothing to undo yet.";

  return {
    reply: n > 0 ? reply : "",
    question: n > 0 ? null : none,
    steps: n > 0 ? [...steps, { op: "home" }] : [],
    max_speed_mm_s: 500,
    source: "offline",
  };
}
