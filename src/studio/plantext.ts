// A plan in words: one line per step for the plan list, and what the simulator has to say
// about a program. Shared by the Studio and the app, so both describe a plan the same way.

import type { Condition, Plan, Selector, Step } from "../shared/plan.ts";
import { LOCATION_BY_ID, type CellState, type ObjectState } from "./cell.ts";
import { UI } from "./i18n.ts";
import type { Program } from "./motion.ts";

export const selectorText = (sel: Selector | undefined): string => {
  const s = sel ?? {};
  const what = [s.condition === "damaged" ? "damaged" : "", s.fragile ? "fragile" : "", s.state ?? "", s.color ?? "", (s.kind ?? "part").replace(/_/g, " ")].filter(Boolean).join(" ");
  return s.at ? `${what} · ${LOCATION_BY_ID.get(s.at)?.label.toLowerCase() ?? s.at}` : what;
};

export function conditionText(c: Condition): string {
  const label = (id?: string) => (id ? LOCATION_BY_ID.get(id)?.label.toLowerCase() ?? id : "");
  const text =
    c.type === "input" ? `${c.signal} is ${c.is === false ? "off" : "on"}`
    : c.type === "count" ? `${selectorText(c.select)} count ${c.cmp ?? ">="} ${c.value ?? 1}`
    : c.type === "full" ? `${label(c.station)} is full`
    : c.type === "empty" ? `${label(c.station)} is empty`
    : c.type === "counter" ? `${c.name} ${c.cmp ?? ">="} ${c.value ?? 1}`
    : c.type === "contact" ? "it touched something"
    : `holding ${selectorText(c.select)}`;
  return c.not ? `not (${text})` : text;
}

/** What one step does, in the words of the plan list. */
export function stepText(s: Step): [string, string] {
  const label = (id: string) => LOCATION_BY_ID.get(id)?.label.toLowerCase() ?? id;
  switch (s.op) {
    case "home": return ["HOME", "home position"];
    case "wait": return ["WAIT", `${s.seconds} s`];
    case "machine": return ["CYCLE", `${s.station ? label(s.station) : "CNC"} · ${s.seconds} s, hatch shut`];
    case "pick": return ["PICK", `${s.object ?? `next ${selectorText(s.select)}`}${s.approach ? ` · from the ${s.approach === "side" ? "robot's side" : s.approach}` : ""}`];
    case "place": return ["PLACE", `${label(s.location)}${s.slot !== undefined ? ` · slot ${s.slot + 1}` : ""}${s.yaw_deg ? ` · turned ${s.yaw_deg}°` : ""}`];
    case "throw": return ["THROW", s.location ? `${s.style} into ${label(s.location)}` : `${s.style} throw · simulation only`];
    case "toss": return ["TOSS", `${s.height.toFixed(1)} m up and catch`];
    case "move": {
      const [x, y, z] = s.by_mm ?? [0, 0, 0];
      const tool = s.frame === "tool";
      const moved = [
        x && (tool ? `tool x ${x} mm` : `${x > 0 ? "right" : "left"} ${Math.abs(x)} mm`),
        y && (tool ? `tool y ${y} mm` : `${y > 0 ? "up" : "down"} ${Math.abs(y)} mm`),
        z && (tool ? `tool z ${z} mm` : `${z > 0 ? "front" : "back"} ${Math.abs(z)} mm`),
      ].filter(Boolean);
      const where = s.by_mm ? (moved.join(" · ") || "turn in place") : s.to ? label(s.to) : `to ${s.xyz_mm?.join(", ")} mm`;
      const extras = [
        s.face && `facing ${s.face}`,
        s.tilt_deg !== undefined && `tilted ${s.tilt_deg}° ${s.tilt_toward}`,
        s.yaw_deg !== undefined && `turned ${s.yaw_deg}°`,
        s.speed_mm_s !== undefined && `${s.speed_mm_s} mm/s`,
        s.blend_mm !== undefined && `blend ${s.blend_mm} mm`,
        s.until_contact_n !== undefined && `until ${s.until_contact_n} N of contact`,
      ].filter(Boolean);
      return [s.until_contact_n !== undefined ? "MOVE TO TOUCH" : "MOVE", [where, ...extras].join(" · ")];
    }
    case "set_speed": return ["SPEED", `${s.mm_s} mm/s`];
    case "set_output": return ["OUTPUT", `${s.signal} ${s.value ? "on" : "off"}`];
    case "pulse_output": return ["PULSE", `${s.signal} for ${s.seconds} s`];
    case "wait_input": return ["WAIT FOR", `${s.signal} ${s.value ? "on" : "off"}${s.timeout_s ? ` · ${s.timeout_s} s limit` : ""}`];
    case "message": return [s.popup ? "POPUP" : "LOG", s.text];
    case "counter": return ["COUNT", s.set !== undefined ? `${s.name} = ${s.set}` : `${s.name} + ${s.add ?? 1}`];
    case "repeat": return ["REPEAT", s.times ? `${s.times} times` : s.until ? `until ${conditionText(s.until)}` : "for ever"];
    case "if": return ["IF", conditionText(s.condition)];
    case "palletize": return ["PALLETIZE", `${label(s.from)} → ${label(s.to)}${s.layers ? ` · ${s.layers} layers` : ""}${s.interlock ? " · interlocked" : ""}${s.count ? ` · ${s.count} parts` : ""}`];
    case "trace": return ["TRACE", [`${s.shape} on ${label(s.station)}`, s.signal && `${s.signal} on`, s.tilt_deg && `tilted ${s.tilt_deg}°`, s.press_n && `pressed ${s.press_n} N`].filter(Boolean).join(" · ")];
    case "push": return ["PUSH", `${s.object ?? selectorText(s.select)} · ${s.to_slot !== undefined ? `to slot ${s.to_slot + 1}` : `${s.by_mm!.map((v) => `${v}`).join(", ")} mm`}${s.force_n ? ` · up to ${s.force_n} N` : ""}`];
    case "insert": return ["INSERT", `${label(s.location)}${s.slot !== undefined ? ` · slot ${s.slot + 1}` : ""} · ${s.depth_mm} mm at ${s.force_n} N${s.spiral_mm ? ` · search ${s.spiral_mm} mm` : ""}`];
    case "screw": return [s.direction === "in" ? "SCREW IN" : "UNSCREW", `${s.direction === "in" ? label(s.location!) : s.object ?? selectorText(s.select)} · ${s.turns} turns · ${s.torque_nm} N·m`];
    case "hand_over": return ["HAND OVER", `${s.to ?? (s.xyz_mm ? `${s.xyz_mm.join(", ")} mm` : "in front")} · let go at a ${s.pull_n} N pull`];
    case "freedrive": return ["FREEDRIVE", `guide the arm by hand · ${s.seconds} s`];
    case "swap": return ["SWAP", `${label(s.station)}${s.signal ? ` · wait for ${s.signal}` : ""}`];
    case "rotate": {
      if (s.by_deg === undefined) return ["ROTATE", `to heading ${s.to_deg}°`];
      const about = s.about ?? "vertical";
      const by = s.by_deg;
      const sense =
        about === "tool" ? "about the tool"
        : about === "pitch" ? (by > 0 ? "tilt forward" : "tilt back")
        : about === "roll" ? (by > 0 ? "tilt right" : "tilt left")
        : by < 0 ? "clockwise" : "anticlockwise";
      return ["ROTATE", about === "vertical" ? `${Math.abs(by)}° ${sense}` : `${Math.abs(by)}° · ${sense}`];
    }
    case "joint": {
      if (s.joints_deg) return ["JOINT", `all six: ${s.joints_deg.join(", ")}°`];
      const name = (s.joint ?? "").replace(/(\d)/, " $1");
      return ["JOINT", s.by_deg !== undefined ? `${name} ${s.by_deg > 0 ? "+" : ""}${s.by_deg}°` : `${name} to ${s.to_deg}°`];
    }
    case "grip": return ["GRIP", "close the gripper"];
    case "release": return ["RELEASE", "open the gripper"];
    case "turn_part": return ["TURN", `${s.object ?? selectorText(s.select)} · ${s.by_deg}°`];
    case "save_waypoint": return ["REMEMBER", s.name];
    case "flip": return ["FLIP", `${s.object ?? selectorText(s.select)} · ${(s.to ?? "upside_down").replace("_", " ")}`];
    case "arc": {
      const at = (id?: string, mm?: number[]) => (id ? label(id) : `${mm?.join(", ")} mm`);
      return ["ARC", `through ${at(s.via, s.via_mm)} to ${at(s.to, s.to_mm)}`];
    }
  }
}

export function objectName(o: ObjectState): string {
  if (o.kind === "crate") return "crate";
  if (o.kind === "box") return `${o.fragile ? "fragile " : o.damaged ? "damaged " : ""}${o.color} box`;
  return `${o.kind.replace(/_/g, " ")} ${o.id.split("_").at(-1)}`;
}

/** One line of the plan list. `step` is the top-level step it belongs to; lines inside a loop or condition are indented. */
export interface PlanRow {
  step: number;
  depth: number;
  op: string;
  detail: string;
  /** A top-level step, shown with its number. */
  numbered: boolean;
  /** The simulator found a problem with this step. */
  issue: boolean;
}

/**
 * The plan as lines for a list. Each pick names where the part is at that point, and each place
 * the slot and layer the simulator chose. Loops and conditions show what is inside them.
 */
export function planRows(plan: Plan, program: Program, start: CellState): PlanRow[] {
  const issues = new Set(program.issues.map((i) => i.step));
  const releases = new Map(program.segments.flatMap((s) => (s.kind === "release" ? [[s.step, s] as const] : [])));
  // Where each object is as the plan unfolds, so every pick names its current spot.
  const at = new Map([...start.objects.values()].map((o) => [o.id, o.location]));
  let held: string | null = null;

  const row = (step: number, depth: number, op: string, detail: string, numbered: boolean): PlanRow => ({ step, depth, op, detail, numbered, issue: issues.has(step) });
  const inside = (steps: Step[], step: number, depth: number): PlanRow[] =>
    steps.flatMap((s) => {
      const [op, detail] = stepText(s);
      const own = row(step, depth, op, detail, false);
      if (s.op === "repeat") return [own, ...inside(s.body, step, depth + 1)];
      if (s.op === "if") return [own, ...inside(s.then, step, depth + 1), ...(s.else?.length ? [row(step, depth, "ELSE", "", false), ...inside(s.else, step, depth + 1)] : [])];
      return [own];
    });

  return plan.steps.flatMap((s, i) => {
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
    if (s.op === "repeat") return [own, ...inside(s.body, i, 1)];
    if (s.op === "if") return [own, ...inside(s.then, i, 1), ...(s.else?.length ? [row(i, 0, "ELSE", "", false), ...inside(s.else, i, 1)] : [])];
    return [own];
  });
}

/** What the operator should know about a program that simulated cleanly: slowed moves, detours, how a loop is exported. */
export function programNotes(plan: Plan, program: Program): string[] {
  const out: string[] = [];
  if (plan.source === "ai" && program.notes.includes("fragile_slow")) out.push(UI.fragileSlow);
  if (program.notes.includes("speed_capped")) out.push(UI.speedCapped);
  if (program.notes.includes("rerouted")) out.push(UI.rerouted);
  if (program.notes.includes("blend_dropped")) out.push(UI.blendDropped);
  if (program.notes.includes("ends_holding")) out.push(UI.endsHolding);
  if (program.notes.includes("contact_check")) out.push(UI.contactCheck);
  if (program.notes.includes("force_capped")) out.push(UI.forceCapped);
  if (program.notes.includes("freedrive_end")) out.push(UI.freedriveEnd);
  if (program.loop) {
    const key = program.loop.routed ? "loopRouted" : program.loop.periodic ? "loopExact" : program.notes.includes("route_unmapped") ? "loopNeedsInputs" : "loopPasses";
    out.push(UI[key].replace("{n}", String(program.loop.passes)));
  }
  return out;
}
