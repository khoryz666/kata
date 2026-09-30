import { validatePlan, type Color, type Plan } from "../shared/plan.ts";
import { CONVEYOR, CellState, LOCATION_BY_ID } from "./cell.ts";
import { buildProgram, type Program } from "./motion.ts";

// Continuous production: boxes keep arriving on the conveyor, the vision check
// routes each one (colour to its pallet, damaged to the bin), full pallets are
// swapped for empty ones, and every cycle is still planned and checked in
// simulation like any other program.

export interface ProductionStats {
  palletised: number;
  rejected: number;
  pallets: number;
  /** Simulated seconds of robot time, for throughput. */
  seconds: number;
}

export interface Cycle {
  plan: Plan;
  program: Program;
  /** Something the operator should hear about, like a pallet swap. */
  event: "pallet_a" | "pallet_b" | "reject_bin" | null;
}

const COLOURS: Color[] = ["red", "blue", "yellow", "green"];
/** Boxes come out of the infeed hood here. */
const INFEED_X = CONVEYOR.x1 - CONVEYOR.hood / 2;
/** Gap between boxes as they leave the hood, m. */
const SPACING = 0.3;
/** Belt speed, m/s. */
export const BELT_SPEED = 0.45;
const ROUTE: Record<Color, string> = { red: "pallet_a", yellow: "pallet_a", blue: "pallet_b", green: "pallet_b" };

export class Production {
  stats: ProductionStats = { palletised: 0, rejected: 0, pallets: 0, seconds: 0 };
  private seq = 0;
  private seed = 20260930;

  private random(): number {
    this.seed = (this.seed * 16807) % 2147483647;
    return this.seed / 2147483647;
  }

  /**
   * The belt runs: every box on the conveyor rides forward to close the gaps
   * towards the pick station (slot 0), then new boxes enter at the infeed end.
   * Returns each box that moved, the x it rode in from, and how much belt
   * passes before it sets off (new boxes leave the hood one after another).
   */
  feed(state: CellState): { id: string; fromX: number; lead: number }[] {
    const moved: { id: string; fromX: number; lead: number }[] = [];
    const conveyor = LOCATION_BY_ID.get("conveyor")!;
    const queue = [...state.objects.values()].filter((o) => o.location === "conveyor").sort((a, b) => a.slot - b.slot);
    queue.forEach((o, i) => {
      if (o.slot === i) return;
      moved.push({ id: o.id, fromX: conveyor.slotXZ[o.slot][0], lead: 0 });
      o.slot = i;
    });
    for (let slot = queue.length; slot < conveyor.slots; slot++) {
      const id = `box_p${++this.seq}`;
      const roll = this.random();
      state.objects.set(id, {
        id,
        kind: "box",
        color: COLOURS[Math.floor(this.random() * COLOURS.length)],
        location: "conveyor",
        slot,
        layer: 0,
        ...(roll < 0.08 ? { damaged: true } : roll < 0.18 ? { fragile: true } : {}),
      });
      moved.push({ id, fromX: INFEED_X, lead: (slot - queue.length) * SPACING });
    }
    return moved;
  }

  /** The next pick-and-place, swapping a full pallet or emptying the bin first if needed. */
  next(state: CellState): Cycle | null {
    const box = [...state.objects.values()]
      .filter((o) => o.location === "conveyor" && o.kind === "box")
      .sort((a, b) => a.slot - b.slot)[0];
    if (!box) return null;

    const target = box.damaged ? "reject_bin" : ROUTE[box.color ?? "red"];
    let event: Cycle["event"] = null;
    if (!state.chooseSlot(target)) {
      // A forklift takes the full pallet (or the bin is emptied) and an empty one takes its place.
      for (const o of [...state.objects.values()]) if (o.location === target) state.objects.delete(o.id);
      if (target !== "reject_bin") this.stats.pallets++;
      event = target as Cycle["event"];
    }

    const plan = validatePlan(
      {
        reply: "",
        language: "en",
        question: null,
        max_speed_mm_s: 800,
        steps: [{ op: "pick", object: box.id }, { op: "place", location: target }],
      },
      state.describe(),
      "offline",
    );
    const program = buildProgram(plan, state);
    return { plan, program, event };
  }

  /** Book a finished cycle into the stats. */
  record(cycle: Cycle): void {
    const place = cycle.plan.steps.find((s) => s.op === "place");
    if (place?.op === "place" && place.location === "reject_bin") this.stats.rejected++;
    else this.stats.palletised++;
    this.stats.seconds += cycle.program.cycleTime;
  }

  get perHour(): number {
    const done = this.stats.palletised + this.stats.rejected;
    return this.stats.seconds > 0 ? Math.round((done / this.stats.seconds) * 3600) : 0;
  }
}
