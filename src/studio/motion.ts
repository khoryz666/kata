import type { Lang, Plan } from "../shared/plan.ts";
import { CellState, KINDS, LOCATION_BY_ID, PAYLOAD_KG, aabbAt, type Aabb } from "./cell.ts";
import { forward, jointDistance, lerpJoints, solveIK, type Joints, type Pose } from "./kinematics.ts";

// Turns a validated plan into timed robot motion, checking reach, clearance,
// payload and fit along the way. The same program drives the animation and
// the exported controller code.

export const HOME: Pose = { x: 0.45, y: 0.45, z: 0, yaw: 0 };
export const HOME_JOINTS = solveIK(HOME)!;

const APPROACH_SPEED = 0.15; // m/s for the last few centimetres
const FRAGILE_SPEED = 0.25; // m/s cap while carrying something fragile
const GRIP_TIME = 0.4;
const CLEARANCE = 0.08;
const EPS = 0.004;

export type Segment =
  | { kind: "movej"; from: Joints; to: Joints; duration: number; step: number }
  | { kind: "movel"; from: Pose; to: Pose; duration: number; step: number }
  | { kind: "grip"; object: string; duration: number; step: number }
  | { kind: "release"; object: string; location: string; slot: number; layer: number; duration: number; step: number }
  | { kind: "wait"; duration: number; step: number }
  | { kind: "machine"; object: string; duration: number; step: number };

export type Command =
  | { kind: "comment"; text: string }
  | { kind: "movej"; pose: Pose; slow: boolean }
  | { kind: "movel"; pose: Pose; slow: boolean }
  | { kind: "gripper"; close: boolean }
  | { kind: "sleep"; seconds: number }
  | { kind: "payload"; kg: number }
  | { kind: "cycle"; seconds: number };

export interface Issue {
  step: number;
  kind: "reach" | "blocked" | "full" | "collision" | "payload" | "fit" | "fragile" | "machine";
  detail: string;
}

export type Note = "fragile_slow";

export interface Program {
  segments: Segment[];
  commands: Command[];
  issues: Issue[];
  notes: Note[];
  collisions: number;
  cycleTime: number;
  speed: number;
  path: [number, number, number][];
  final: CellState;
}

export function buildProgram(plan: Plan, start: CellState): Program {
  const state = start.clone();
  const segments: Segment[] = [];
  const commands: Command[] = [];
  const issues: Issue[] = [];
  const notes = new Set<Note>();
  const path: [number, number, number][] = [];
  const planSpeed = plan.max_speed_mm_s / 1000;
  const collided = new Set<string>();

  let pose: Pose = HOME;
  let joints: Joints = HOME_JOINTS;
  let holding: string | null = null;
  let step = 0;

  const held = () => (holding ? state.get(holding)! : null);
  const heldH = () => (holding ? KINDS[held()!.kind].h : 0);
  const gentle = () => Boolean(held()?.fragile) && planSpeed > FRAGILE_SPEED;
  const speed = () => (gentle() ? FRAGILE_SPEED : planSpeed);
  const safeY = () => state.highestTop(holding ? [holding] : []) + heldH() + CLEARANCE;

  const clearOf = (tip: Pose, obstacles: Aabb[], label: string) => {
    const shapes: Aabb[] = [pointBox(tip)];
    if (holding) shapes.push(aabbAt([tip.x, tip.y - heldH() / 2, tip.z], held()!.kind));
    for (const s of shapes) {
      if (obstacles.some((o) => overlaps(s, o))) {
        const key = `${step}:${label}`;
        if (!collided.has(key)) {
          collided.add(key);
          issues.push({ step, kind: "collision", detail: label });
        }
        return;
      }
    }
  };

  const moveL = (to: Pose, slow: boolean, ignore: string[] = []) => {
    const dist = Math.hypot(to.x - pose.x, to.y - pose.y, to.z - pose.z);
    if (dist < 1e-4) return;
    const obstacles = state.obstacles([...ignore, ...(holding ? [holding] : [])]);
    const samples = Math.max(2, Math.ceil(dist / 0.02));
    for (let i = 1; i <= samples; i++) {
      const t = i / samples;
      const p = { x: lerp(pose.x, to.x, t), y: lerp(pose.y, to.y, t), z: lerp(pose.z, to.z, t), yaw: to.yaw };
      if (!solveIK(p)) {
        issues.push({ step, kind: "reach", detail: "out of reach" });
        return;
      }
      clearOf(p, obstacles, "linear move");
      if (i % 3 === 0 || i === samples) path.push([p.x, p.y, p.z]);
    }
    if (gentle()) notes.add("fragile_slow");
    const v = slow ? Math.min(speed(), APPROACH_SPEED) : speed();
    segments.push({ kind: "movel", from: pose, to, duration: dist / v + 0.1, step });
    commands.push({ kind: "movel", pose: to, slow: slow || gentle() });
    pose = to;
    joints = solveIK(to)!;
  };

  const moveJ = (to: Pose) => {
    const target = solveIK(to);
    if (!target) {
      issues.push({ step, kind: "reach", detail: "out of reach" });
      return;
    }
    const obstacles = state.obstacles(holding ? [holding] : []);
    const dq = jointDistance(joints, target);
    const samples = Math.max(4, Math.ceil(dq / 0.05));
    for (let i = 1; i <= samples; i++) {
      const p = forward(lerpJoints(joints, target, i / samples));
      clearOf(p, obstacles, "joint move");
      if (i % 2 === 0 || i === samples) path.push([p.x, p.y, p.z]);
    }
    if (gentle()) notes.add("fragile_slow");
    const jointSpeed = Math.min(2, Math.max(0.4, speed() * 2));
    segments.push({ kind: "movej", from: joints, to: target, duration: dq / jointSpeed + 0.2, step });
    commands.push({ kind: "movej", pose: to, slow: gentle() });
    pose = to;
    joints = target;
  };

  const rise = () => {
    const y = safeY();
    if (pose.y < y - 1e-3) moveL({ ...pose, y }, false);
  };

  path.push([pose.x, pose.y, pose.z]);
  plan.steps.forEach((s, index) => {
    step = index;
    if (issues.some((i) => i.kind !== "collision")) return;

    if (s.op === "home") {
      commands.push({ kind: "comment", text: `${pad(index)} HOME` });
      rise();
      moveJ(HOME);
    } else if (s.op === "pick") {
      commands.push({ kind: "comment", text: `${pad(index)} PICK ${s.object}` });
      const obj = state.get(s.object)!;
      const kg = KINDS[obj.kind].kg;
      if (kg > PAYLOAD_KG) {
        issues.push({ step, kind: "payload", detail: `${s.object} weighs ${kg} kg` });
        return;
      }
      if (!state.isTopmost(s.object)) {
        issues.push({ step, kind: "blocked", detail: `${s.object} has something on top` });
        return;
      }
      const [x, y, z] = state.centre(s.object);
      const top = y + KINDS[obj.kind].h / 2;
      rise();
      moveJ({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 });
      moveL({ x, y: top, z, yaw: 0 }, true, [s.object]);
      segments.push({ kind: "grip", object: s.object, duration: GRIP_TIME, step });
      commands.push({ kind: "gripper", close: true }, { kind: "sleep", seconds: GRIP_TIME }, { kind: "payload", kg });
      holding = s.object;
      rise();
    } else if (s.op === "place") {
      const loc = LOCATION_BY_ID.get(s.location)!;
      commands.push({ kind: "comment", text: `${pad(index)} PLACE ${holding} -> ${loc.label}` });
      const obj = held();
      if (!obj) return;
      if (!loc.accepts.includes(obj.kind)) {
        issues.push({ step, kind: "fit", detail: `${obj.kind} does not belong on ${loc.label}` });
        return;
      }
      const target = state.chooseSlot(s.location, s.slot);
      if (!target) {
        issues.push({ step, kind: "full", detail: `${loc.label} has no room left` });
        return;
      }
      if (state.top(s.location, target.slot)?.fragile) {
        issues.push({ step, kind: "fragile", detail: `slot ${target.slot + 1} has a fragile box on top` });
        return;
      }
      const [x, y, z] = CellState.centreAt(s.location, target.slot, target.layer, obj.kind);
      const top = y + KINDS[obj.kind].h / 2;
      rise();
      moveJ({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 });
      moveL({ x, y: top, z, yaw: 0 }, true);
      segments.push({ kind: "release", object: obj.id, location: s.location, ...target, duration: GRIP_TIME, step });
      commands.push({ kind: "gripper", close: false }, { kind: "sleep", seconds: GRIP_TIME }, { kind: "payload", kg: 0 });
      state.move(obj.id, s.location, target.slot, target.layer);
      holding = null;
      moveL({ x, y: Math.max(safeY(), top + CLEARANCE), z, yaw: 0 }, true);
    } else if (s.op === "wait") {
      commands.push({ kind: "comment", text: `${pad(index)} WAIT` }, { kind: "sleep", seconds: s.seconds });
      segments.push({ kind: "wait", duration: s.seconds, step });
    } else if (s.op === "machine") {
      commands.push({ kind: "comment", text: `${pad(index)} MACHINE` });
      const part = state.top("cnc", 0);
      if (!part) {
        issues.push({ step, kind: "machine", detail: "the CNC is empty" });
        return;
      }
      // Stand clear while the hatch is shut and the spindle runs.
      rise();
      commands.push({ kind: "cycle", seconds: s.seconds });
      segments.push({ kind: "machine", object: part.id, duration: s.seconds, step });
      state.finish(part.id);
    }
  });

  return {
    segments,
    commands,
    issues,
    notes: [...notes],
    collisions: issues.filter((i) => i.kind === "collision").length,
    cycleTime: segments.reduce((t, s) => t + s.duration, 0),
    speed: plan.max_speed_mm_s,
    path,
    final: state,
  };
}

export function describeIssue(issue: Issue, lang: Lang): string {
  const n = issue.step + 1;
  const text: Record<Issue["kind"], Record<Lang, string>> = {
    reach: {
      en: `Step ${n} is out of the arm's reach.`,
      ms: `Langkah ${n} di luar jangkauan lengan.`,
      zh: `第${n}步超出机械臂的工作范围。`,
    },
    blocked: {
      en: `Step ${n}: something is stacked on top of that.`,
      ms: `Langkah ${n}: ada benda lain di atasnya.`,
      zh: `第${n}步：上面还压着别的东西。`,
    },
    full: {
      en: `Step ${n}: there's no room left there.`,
      ms: `Langkah ${n}: tempat itu sudah penuh.`,
      zh: `第${n}步：那里已经放满了。`,
    },
    collision: {
      en: `Step ${n} would hit something in the cell.`,
      ms: `Langkah ${n} akan melanggar sesuatu dalam sel.`,
      zh: `第${n}步会碰到工作单元里的物体。`,
    },
    payload: {
      en: `Step ${n}: that weighs more than the arm's ${PAYLOAD_KG} kg payload. It needs a forklift or two people.`,
      ms: `Langkah ${n}: berat itu melebihi muatan lengan ${PAYLOAD_KG} kg. Guna forklift atau dua orang.`,
      zh: `第${n}步：它超过了机械臂${PAYLOAD_KG}公斤的负载，需要叉车或两个人搬。`,
    },
    fit: {
      en: `Step ${n}: that doesn't belong there. Boxes go on the conveyor, pallets or bin; billets go on the parts table, in the CNC or in the bin.`,
      ms: `Langkah ${n}: itu tidak sesuai di situ. Kotak di konveyor, palet atau tong; bilet di meja komponen, CNC atau tong.`,
      zh: `第${n}步：它不能放在那里。箱子放传送带、托盘或废料箱；坯料放零件台、机床或废料箱。`,
    },
    fragile: {
      en: `Step ${n}: I won't stack anything on a fragile box.`,
      ms: `Langkah ${n}: saya tidak akan menyusun apa-apa atas kotak mudah pecah.`,
      zh: `第${n}步：易碎箱上不能再叠东西。`,
    },
    machine: {
      en: `Step ${n}: load a billet into the CNC before running it.`,
      ms: `Langkah ${n}: masukkan bilet ke dalam CNC dahulu.`,
      zh: `第${n}步：先把坯料装进机床再开机。`,
    },
  };
  return text[issue.kind][lang];
}

function pad(i: number): string {
  return String(i + 1).padStart(2, "0");
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function pointBox(p: Pose): Aabb {
  return { min: [p.x, p.y, p.z], max: [p.x, p.y, p.z] };
}

function overlaps(a: Aabb, b: Aabb): boolean {
  for (let i = 0; i < 3; i++) {
    if (a.max[i] <= b.min[i] + EPS || a.min[i] >= b.max[i] - EPS) return false;
  }
  return true;
}
