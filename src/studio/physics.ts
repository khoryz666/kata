import type RAPIER_TYPE from "@dimforge/rapier3d-compat";
import { CellState, FIXTURES, FLOOR_Y, KINDS } from "./cell.ts";

// Real rigid-body physics (Rapier) for anything that leaves the gripper in
// flight. The flight is simulated once, when the program is built, and
// recorded as keyframes: playback stays deterministic and scrubbable, and the
// planner knows exactly where things end up.

type Rapier = typeof RAPIER_TYPE;
let R: Rapier | null = null;

export async function initPhysics(): Promise<boolean> {
  if (R) return true;
  try {
    const mod = await import("@dimforge/rapier3d-compat");
    await mod.default.init();
    R = mod.default;
    return true;
  } catch {
    return false;
  }
}

export const physicsReady = (): boolean => R !== null;

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

export interface Frame {
  t: number;
  p: Vec3;
  q: Quat;
}

const STEP = 1 / 120;
const RECORD_EVERY = 2; // 60 frames a second
const MAX_SECONDS = 6;

export function quatFromYaw(yaw: number): Quat {
  return [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];
}

/**
 * Throw one object: everything else in the cell (fixtures, boxes, the crate,
 * billets, things already on the floor) is solid. Returns the recorded
 * flight until the object comes to rest.
 */
export function simulateThrow(opts: {
  state: CellState;
  id: string;
  from: Vec3;
  yaw: number;
  /** Its whole orientation, when it isn't simply turned about the vertical. */
  q?: Quat;
  velocity: Vec3;
  spin: Vec3;
}): Frame[] | null {
  if (!R) return null;
  const obj = opts.state.get(opts.id);
  if (!obj) return null;
  const k = KINDS[obj.kind];
  const world = new R.World({ x: 0, y: -9.81, z: 0 });
  try {
    // Floor and fixed cell geometry
    world.createCollider(R.ColliderDesc.cuboid(20, 0.05, 20).setTranslation(0, FLOOR_Y - 0.05, 0).setFriction(0.9));
    for (const a of FIXTURES) {
      const h = [(a.max[0] - a.min[0]) / 2, (a.max[1] - a.min[1]) / 2, (a.max[2] - a.min[2]) / 2];
      world.createCollider(
        R.ColliderDesc.cuboid(h[0], h[1], h[2])
          .setTranslation((a.max[0] + a.min[0]) / 2, (a.max[1] + a.min[1]) / 2, (a.max[2] + a.min[2]) / 2)
          .setFriction(0.8)
          .setRestitution(0.2),
      );
    }
    // Everything else in the cell stays put and gets hit.
    for (const other of opts.state.objects.values()) {
      if (other.id === opts.id) continue;
      const ok = KINDS[other.kind];
      const [x, y, z] = opts.state.centre(other.id);
      const desc =
        other.kind === "billet"
          ? R.ColliderDesc.cylinder(ok.h / 2, ok.w / 2)
          : R.ColliderDesc.cuboid(ok.w / 2, ok.h / 2, ok.d / 2);
      desc.setTranslation(x, y, z).setFriction(0.7);
      if (other.location === "floor" && other.pose) {
        const [, , , qx, qy, qz, qw] = other.pose;
        desc.setRotation({ x: qx, y: qy, z: qz, w: qw });
      } else if (other.turn) {
        const [qx, qy, qz, qw] = other.turn;
        desc.setRotation({ x: qx, y: qy, z: qz, w: qw });
      }
      world.createCollider(desc);
    }

    const [qx, qy, qz, qw] = opts.q ?? quatFromYaw(opts.yaw);
    const body = world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(...opts.from)
        .setRotation({ x: qx, y: qy, z: qz, w: qw })
        .setLinvel(...opts.velocity)
        .setAngvel({ x: opts.spin[0], y: opts.spin[1], z: opts.spin[2] })
        .setCcdEnabled(true)
        .setLinearDamping(0.05)
        .setAngularDamping(0.3),
    );
    const collider =
      obj.kind === "billet" ? R.ColliderDesc.cylinder(k.h / 2, k.w / 2) : R.ColliderDesc.cuboid(k.w / 2, k.h / 2, k.d / 2);
    world.createCollider(collider.setMass(k.kg).setFriction(0.75).setRestitution(0.28), body);

    world.timestep = STEP;
    const frames: Frame[] = [];
    let still = 0;
    for (let i = 0; i * STEP <= MAX_SECONDS; i++) {
      if (i % RECORD_EVERY === 0) {
        const p = body.translation();
        const q = body.rotation();
        frames.push({ t: i * STEP, p: [p.x, p.y, p.z], q: [q.x, q.y, q.z, q.w] });
        const v = body.linvel();
        const w = body.angvel();
        still = Math.hypot(v.x, v.y, v.z) < 0.03 && Math.hypot(w.x, w.y, w.z) < 0.08 ? still + 1 : 0;
        if (still > 18 && i * STEP > 0.5) break;
      }
      world.step();
    }
    return frames;
  } finally {
    world.free();
  }
}

/** Where a recorded flight is at time t (seconds), with smooth interpolation. */
export function sampleFrames(frames: Frame[], t: number): { p: Vec3; q: Quat } {
  const last = frames[frames.length - 1];
  if (t >= last.t) return { p: last.p, q: last.q };
  const i = Math.max(0, Math.min(frames.length - 2, Math.floor(t / (STEP * RECORD_EVERY))));
  const a = frames[i];
  const b = frames[i + 1];
  const f = Math.min(1, Math.max(0, (t - a.t) / (b.t - a.t)));
  const p: Vec3 = [a.p[0] + (b.p[0] - a.p[0]) * f, a.p[1] + (b.p[1] - a.p[1]) * f, a.p[2] + (b.p[2] - a.p[2]) * f];
  return { p, q: slerp(a.q, b.q, f) };
}

function slerp(a: Quat, b: Quat, t: number): Quat {
  let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const s = dot < 0 ? -1 : 1;
  dot *= s;
  if (dot > 0.9995) {
    const q = a.map((v, i) => v + (s * b[i] - v) * t) as Quat;
    const n = Math.hypot(...q);
    return q.map((v) => v / n) as Quat;
  }
  const th = Math.acos(dot);
  const sa = Math.sin((1 - t) * th) / Math.sin(th);
  const sb = (Math.sin(t * th) / Math.sin(th)) * s;
  return a.map((v, i) => v * sa + b[i] * sb) as Quat;
}
