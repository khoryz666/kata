import type { Plan, Step } from "../shared/plan.ts";
import { CellState, LOCATIONS, compactConveyor, currentCell } from "./cell.ts";
import type { Program } from "./motion.ts";

// Continuous production in the Studio. A production run is an ordinary program with a
// loop that never ends; the Studio plays it one pass at a time, each pass planned and
// checked in simulation like any other program, and keeps the tally.

/** Belt speed, m/s. */
export const BELT_SPEED = 0.45;
/** Gap between parts as they come onto a belt, m. */
const SPACING = 0.3;

/**
 * The part of a plan that goes round for ever: everything up to and including its first
 * endless loop (run once, to get going), and the loop alone (for every pass after that).
 * Null when the plan has no such loop at its top level.
 */
export function endlessLoop(plan: Plan): { first: Plan; again: Plan } | null {
  const at = plan.steps.findIndex((s) => s.op === "repeat" && !s.times && (s.forever || s.until?.type === "input"));
  if (at < 0) return null;
  const only = (steps: Step[]): Plan => ({ ...plan, steps });
  return { first: only(plan.steps.slice(0, at + 1)), again: only([plan.steps[at]]) };
}

/**
 * The belts run: parts close up towards the pick end, and belts with a source fill from
 * the far end. Returns each part that moved, the x it rode in from, and how much belt
 * passes before it sets off, ready for CellScene.arrive().
 */
export function feedSources(state: CellState): { id: string; fromX: number; lead: number }[] {
  const rides: { id: string; fromX: number; lead: number }[] = [];
  for (const loc of LOCATIONS) {
    // A belt the robot runs itself is fed by the program, at each pick.
    if (loc.kind !== "conveyor" || !loc.supply || loc.io) continue;
    const st = currentCell().stations.find((s) => s.id === loc.id)!;
    // The scene shows parts riding in along x; on a belt that runs the other way they simply appear.
    const alongX = st.size[0] >= st.size[1];
    for (const m of compactConveyor(state, loc.id)) if (alongX) rides.push({ id: m.id, fromX: loc.slotXZ[m.fromSlot][0], lead: 0 });
    const infeedX = st.center[0] + st.size[0] / 2 - 0.2;
    for (let n = 0; ; n++) {
      const part = state.supply(loc.id);
      if (!part) break;
      if (alongX) rides.push({ id: part.id, fromX: infeedX, lead: n * SPACING });
    }
  }
  return rides;
}

/** What a production run has done so far. */
export class Tally {
  placed = 0;
  rejected = 0;
  swaps = 0;
  /** Simulated seconds of robot time, for throughput. */
  seconds = 0;

  add(program: Program): void {
    this.placed += program.stats.placed;
    this.rejected += program.stats.rejected;
    this.swaps += program.stats.swaps;
    this.seconds += program.cycleTime;
  }

  get perHour(): number {
    const done = this.placed + this.rejected;
    return this.seconds > 0 ? Math.round((done / this.seconds) * 3600) : 0;
  }
}
