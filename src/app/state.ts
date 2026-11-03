import type { User } from "@supabase/supabase-js";
import { validateCell, type CellDefinition } from "../studio/cell.ts";
import { db } from "./supabase.ts";

export type Role = "owner" | "operator" | "viewer";

export interface Org {
  id: string;
  name: string;
  role: Role;
}

export interface RobotRow {
  id: string;
  name: string;
  model: string;
  host: string;
  /** URSim: no force/torque sensor, so force checks only log. */
  simulated: boolean;
  bridge_user: string | null;
  last_seen: string | null;
}

export interface CellRow {
  id: string;
  name: string;
  definition: CellDefinition;
  updated_at: string;
}

export interface Member {
  user_id: string;
  role: Role | "bridge";
  email: string | null;
}

export const app = {
  user: null as User | null,
  orgs: [] as Org[],
  org: null as Org | null,
  robots: [] as RobotRow[],
  cells: [] as CellRow[],
  members: [] as Member[],
};

export const canOperate = () => app.org?.role === "owner" || app.org?.role === "operator";
export const isOwner = () => app.org?.role === "owner";

/** A bridge counts as online if it checked in within the last 75 s (it beats every 30 s). */
export const online = (r: RobotRow) => Boolean(r.last_seen && Date.now() - new Date(r.last_seen).getTime() < 75_000);

export async function loadOrgs(): Promise<void> {
  const { data, error } = await db.from("members").select("org_id, role, orgs(name)").eq("user_id", app.user!.id).neq("role", "bridge");
  if (error) throw error;
  app.orgs = (data ?? []).map((m) => ({
    id: m.org_id as string,
    role: m.role as Role,
    name: (m.orgs as unknown as { name: string } | null)?.name ?? "Workspace",
  }));
  const saved = localStorage.getItem("sa_org");
  app.org = app.orgs.find((o) => o.id === saved) ?? app.orgs[0] ?? null;
}

export function chooseOrg(id: string): void {
  app.org = app.orgs.find((o) => o.id === id) ?? app.org;
  if (app.org) localStorage.setItem("sa_org", app.org.id);
}

export async function loadRobots(): Promise<void> {
  const { data } = await db.from("robots").select("id, name, model, host, simulated, bridge_user, last_seen").eq("org_id", app.org!.id).order("created_at");
  app.robots = (data ?? []) as RobotRow[];
}

export async function loadCells(): Promise<void> {
  const { data } = await db.from("cells").select("id, name, definition, updated_at").eq("org_id", app.org!.id).order("name");
  // Skip anything that no longer validates rather than crash the planner on it.
  app.cells = ((data ?? []) as CellRow[]).filter((c) => validateCell(c.definition).cell);
}

export async function loadMembers(): Promise<void> {
  const { data } = await db.from("members").select("user_id, role, email").eq("org_id", app.org!.id).order("created_at");
  app.members = (data ?? []) as Member[];
}

export function emailOf(userId: string | null): string {
  if (!userId) return "—";
  if (userId === app.user?.id) return "You";
  return app.members.find((m) => m.user_id === userId)?.email ?? "A teammate";
}
