// Kata's MCP server: Claude (claude.ai, Claude Desktop, Claude Code) can read a workspace's cells,
// plan in Kata's step language, simulate plans in the Studio's own simulator, export URScript and
// save programs. It can't approve or run anything: a saved program waits for an operator in Kata,
// and only an approval made there (api/approve.ts) ever reaches a robot.
//
// Transport: stateless Streamable HTTP. Each POST carries one JSON-RPC message (or a batch) and
// gets a JSON answer; there are no sessions and no server-sent stream, so GET and DELETE are 405.
// Works for clients on 2025-03-26 to 2025-11-25 (initialize handshake) and on 2026-07-28 (none).

import { SPEED_LIMITS, validatePlan, type Plan } from "../../src/shared/plan.js";
import { BENCH_CELL, CellState, DEFAULT_CELL, loadCell, validateCell, type CellDefinition } from "../../src/studio/cell.js";
import { buildProgram, describeIssue, type Program } from "../../src/studio/motion.js";
import { planRows, programNotes } from "../../src/studio/plantext.js";
import { toURScript } from "../../src/studio/urscript.js";
import { PLANNER_PROMPT } from "./planner-prompt.js";
import { DESKTOP_PAGES, PLAYBACK, RATES, checkCommand, type DesktopCommand, type DesktopReply } from "../../src/shared/desktop.js";

export const PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"];
const LATEST_HANDSHAKE = "2025-11-25";
const SERVER = { name: "kata", title: "Kata by Seventh Axis", version: "1.0.0" };
/** Browsers may only call from these origins; Claude's own servers and local clients send no Origin. */
const ORIGINS = [/^https:\/\/([a-z0-9-]+\.)*claude\.ai$/, /^https:\/\/([a-z0-9-]+\.)*claude\.com$/, /^https:\/\/([a-z0-9-]+\.)*anthropic\.com$/];
const MAX_BODY = 256_000;

/** Who is calling: a Kata user, signed in through an OAuth client (Claude). */
export interface Caller {
  userId: string;
  email: string;
  clientId: string;
}

export interface Workspace {
  id: string;
  name: string;
  role: string;
}

export interface CellRow {
  id: string;
  orgId: string;
  name: string;
  definition: unknown;
}

export interface ProgramRow {
  id: string;
  orgId: string;
  cellId: string | null;
  instruction: string;
  plan?: unknown;
  script?: string;
  cycleSeconds: number;
  issues: unknown[];
  createdAt: string;
}

/** What the server reads and writes. Every call is for one user and sees only their workspaces. */
export interface Store {
  workspaces(userId: string): Promise<Workspace[]>;
  cells(userId: string): Promise<CellRow[]>;
  programs(userId: string, cellId?: string): Promise<ProgramRow[]>;
  program(userId: string, id: string): Promise<ProgramRow | null>;
  save(userId: string, input: { orgId: string; cellId: string | null; instruction: string; plan: unknown }): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Sends a command to the user's Kata for Windows and waits for its answer (api/_lib/desktop.ts). */
  desktop(userId: string, command: DesktopCommand): Promise<DesktopReply | { offline: true }>;
}

export interface Deps {
  /** The caller behind the request's bearer token, or null when there is none or it isn't valid here. */
  authenticate(req: Request): Promise<Caller | null>;
  store: Store;
  /** Whether this caller may make another call now. */
  allow(caller: Caller): Promise<boolean>;
}

// JSON-RPC ---------------------------------------------------------------------

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: RpcRequest["id"], code: number, message: string, data?: unknown) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const rpcResult = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });

const send = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...(body === null ? {} : { "Content-Type": "application/json" }), "Cache-Control": "no-store", ...headers } });

/** Where a client finds how to sign in (RFC 9728), for the WWW-Authenticate challenge. */
export function resourceMetadataUrl(req: Request): string {
  return `${new URL(req.url).origin}/.well-known/oauth-protected-resource`;
}

export async function handleMcp(req: Request, deps: Deps): Promise<Response> {
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin && !ORIGINS.some((o) => o.test(origin))) return send({ error: "forbidden_origin" }, 403);
  if (req.method !== "POST") return send(null, 405, { Allow: "POST" });

  const version = req.headers.get("mcp-protocol-version");
  if (version && !PROTOCOL_VERSIONS.includes(version)) {
    return send(rpcError(null, -32600, `Unsupported protocol version ${version}`, { supported: PROTOCOL_VERSIONS }), 400);
  }

  const caller = await deps.authenticate(req);
  if (!caller) {
    return send({ error: "invalid_token", error_description: "Sign in to Kata to use this connector." }, 401, {
      "WWW-Authenticate": `Bearer resource_metadata="${resourceMetadataUrl(req)}"`,
    });
  }
  if (!(await deps.allow(caller))) return send(rpcError(null, -32000, "Too many requests: wait a few minutes and try again."), 429, { "Retry-After": "60" });

  let body: unknown;
  try {
    const text = await req.text();
    if (text.length > MAX_BODY) return send(rpcError(null, -32600, "Request too large"), 413);
    body = JSON.parse(text);
  } catch {
    return send(rpcError(null, -32700, "Parse error"), 400);
  }

  const messages = Array.isArray(body) ? body : [body];
  const answers: unknown[] = [];
  for (const m of messages) {
    const msg = m as RpcRequest;
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      answers.push(rpcError((msg as RpcRequest | null)?.id, -32600, "Invalid request"));
      continue;
    }
    // Notifications (no id) need no answer.
    if (msg.id === undefined) continue;
    answers.push(await dispatch(msg, caller, deps, version));
  }
  if (!answers.length) return send(null, 202);
  return send(Array.isArray(body) ? answers : answers[0]);
}

async function dispatch(msg: RpcRequest, caller: Caller, deps: Deps, header: string | null): Promise<unknown> {
  const params = msg.params ?? {};
  switch (msg.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : header;
      const protocolVersion = asked && PROTOCOL_VERSIONS.includes(asked) && asked !== "2026-07-28" ? asked : LATEST_HANDSHAKE;
      return rpcResult(msg.id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS });
    }
    case "ping":
      return rpcResult(msg.id, {});
    case "tools/list":
      return rpcResult(msg.id, { tools: TOOLS.map(({ run: _run, ...t }) => t) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return rpcError(msg.id, -32602, `Unknown tool: ${String(params.name)}`);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      try {
        const out = await tool.run(args, caller, deps.store);
        if (out instanceof WithImage) {
          return rpcResult(msg.id, { content: [{ type: "text", text: JSON.stringify(out.data, null, 1) }, { type: "image", data: out.image, mimeType: "image/jpeg" }], structuredContent: out.data });
        }
        return rpcResult(msg.id, { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out, null, 1) }], ...(typeof out === "string" ? {} : { structuredContent: out }) });
      } catch (e) {
        // A tool that can't do what was asked says why, for Claude to fix and try again.
        const message = e instanceof ToolError ? e.message : "Something went wrong in Kata.";
        if (!(e instanceof ToolError)) console.error("mcp tool failed", tool.name, e);
        return rpcResult(msg.id, { content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

class ToolError extends Error {}

/** A tool result with a picture of the user's window alongside it. */
class WithImage {
  readonly data: Record<string, unknown>;
  readonly image: string;
  constructor(data: Record<string, unknown>, image: string) {
    this.data = data;
    this.image = image;
  }
}

// Tools ----------------------------------------------------------------------------

const INSTRUCTIONS = `Kata plans and checks programs for Universal Robots arms. Every plan you write is simulated in Kata's own simulator, which checks reach, joint limits, collisions, payload, fit and safety; nothing you do here moves a robot. To program a cell: call list_cells, then describe_cell for the one you want; call planning_guide once for the step language; write the steps; call simulate_plan and fix what it reports until it is clean; then save_program. A saved program waits in Kata until an operator reviews and approves it there; you cannot approve or run programs. Tell the user to open Kata to approve it. If the user has Kata for Windows open, you can show them your work there live: play_in_kata plays a plan (or a saved program) in its Studio while they watch, control_kata_playback pauses, restarts or jumps to a step, show_in_kata opens a page, and look_at_kata tells you (and shows you) what the window shows.`;

/** The built-in cells, for trying things without a workspace cell. */
const DEMO_CELLS: Record<string, { name: string; def: CellDefinition }> = {
  demo: { name: "Demo line (UR10e): conveyor, two pallets, reject bin, CNC with a parts table", def: DEFAULT_CELL },
  bench: { name: "UR3e bench (collaborative): parts tray, CNC, finished tray, reject bin", def: BENCH_CELL },
};

const CELL_ID = { type: "string", description: "A cell id from list_cells, or \"demo\" / \"bench\" for the built-in cells." };
const PLAN_INPUT = {
  type: "object",
  properties: {
    cell_id: CELL_ID,
    steps: { type: "array", items: { type: "object" }, description: "The plan's steps, in the step language from planning_guide (each has an \"op\")." },
    max_speed_mm_s: { type: "integer", minimum: 50, maximum: 1000, description: "Tool speed limit, mm/s (default: the cell's top speed, 1000, which a collaborative cell caps at 250). Ask for 250 for careful or slow work." },
  },
  required: ["cell_id", "steps"],
  additionalProperties: false,
};

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean | string>;
  run(args: Record<string, unknown>, caller: Caller, store: Store): Promise<unknown>;
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

async function cellFor(caller: Caller, store: Store, id: unknown): Promise<{ id: string; orgId: string | null; name: string; def: CellDefinition }> {
  if (typeof id !== "string" || !id) throw new ToolError("cell_id is required: call list_cells for the cells you can use.");
  const demo = DEMO_CELLS[id];
  if (demo) return { id, orgId: null, name: demo.name, def: demo.def };
  const row = (await store.cells(caller.userId)).find((c) => c.id === id);
  if (!row) throw new ToolError(`No cell ${id} in your workspaces: call list_cells.`);
  const checked = validateCell(row.definition);
  if (!checked.cell) throw new ToolError(`Cell ${row.name} isn't valid any more: fix it in Kata first (${checked.errors.slice(0, 3).join("; ")}).`);
  return { id, orgId: row.orgId, name: row.name, def: checked.cell };
}

/** Runs fn with cell loaded as the Studio's current cell. Synchronous, so no other request can switch cells halfway. */
function inCell<T>(def: CellDefinition, fn: () => T): T {
  loadCell(def);
  try {
    return fn();
  } finally {
    loadCell(DEFAULT_CELL);
  }
}

interface Simulated {
  plan: Plan;
  program: Program;
  start: CellState;
  script: string | null;
}

function simulate(def: CellDefinition, args: Record<string, unknown>): Simulated {
  if (!Array.isArray(args.steps)) throw new ToolError("steps must be an array of steps (see planning_guide).");
  const raw = { reply: "", question: null, steps: args.steps, max_speed_mm_s: typeof args.max_speed_mm_s === "number" ? args.max_speed_mm_s : SPEED_LIMITS.default };
  return inCell(def, () => {
    const start = CellState.initial();
    const plan = validatePlan(raw, start.describe(), "ai");
    const program = buildProgram(plan, start);
    const clean = !program.issues.length && plan.steps.length > 0 && !plan.playground;
    const script = clean ? toURScript(program, { instruction: typeof args.instruction === "string" ? args.instruction : "Planned with Claude", generatedAt: new Date() }) : null;
    return { plan, program, start, script };
  });
}

/** What Claude needs back from a simulation: whether it is clean, what is wrong, and what the plan does. */
function report(cell: { id: string; name: string }, s: Simulated) {
  const rows = planRows(s.plan, s.program, s.start).slice(0, 200).map((r) => `${"  ".repeat(r.depth)}${r.numbered ? `${r.step + 1}. ` : ""}${r.op}${r.detail ? ` ${r.detail}` : ""}${r.issue ? "  <- problem" : ""}`);
  return {
    cell: cell.id,
    clean: Boolean(s.script),
    issues: s.program.issues.map((i) => describeIssue(i)),
    refused_steps: s.plan.refused ?? [],
    ...(s.plan.playground ? { playground: "This plan throws or tosses: simulation only, never exported to a robot." } : {}),
    cycle_time_s: Number(s.program.cycleTime.toFixed(1)),
    top_speed_mm_s: s.program.speed,
    notes: programNotes(s.plan, s.program),
    placed: s.program.stats.placed,
    rejected: s.program.stats.rejected,
    plan: rows,
    validated_steps: s.plan.steps,
  };
}

const TOOLS: Tool[] = [
  {
    name: "planning_guide",
    title: "Kata step language",
    description: "How Kata plans are written: what a cell description contains, every step (pick, place, move, rotate, flip, insert, screw, trace, loops, conditions, signals and more), the cell's rules and safety limits. Read it once before writing steps.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnly,
    async run() {
      // The planner's own instructions, less the parts about answering as JSON for the Studio.
      const guide = PLANNER_PROMPT.slice(PLANNER_PROMPT.indexOf("THE SCENE")).replace(/\n*Respond with JSON only\.\s*$/, "");
      return `${guide}\n\nWith this connector you pass only "steps" (and optionally "max_speed_mm_s") to simulate_plan and save_program; "reply", "question" and "cell_edits" aren't used. Change a cell's layout in Kata itself.`;
    },
  },
  {
    name: "list_cells",
    title: "List cells",
    description: "The robot cells in the user's Kata workspaces (id, name, arm, safeguarding), plus two built-in cells, \"demo\" and \"bench\", for trying things out.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: readOnly,
    async run(_args, caller, store) {
      const [workspaces, cells] = await Promise.all([store.workspaces(caller.userId), store.cells(caller.userId)]);
      const name = new Map(workspaces.map((w) => [w.id, w]));
      return {
        workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, your_role: w.role })),
        cells: cells.map((c) => {
          const d = c.definition as Partial<CellDefinition>;
          return { id: c.id, name: c.name, workspace: name.get(c.orgId)?.name ?? c.orgId, arm: d.arm ?? "UR10e", safeguarding: d.safeguarding ?? "fenced", stations: Array.isArray(d.stations) ? d.stations.length : 0 };
        }),
        built_in: Object.entries(DEMO_CELLS).map(([id, c]) => ({ id, name: c.name })),
      };
    },
  },
  {
    name: "describe_cell",
    title: "Describe a cell",
    description: "A cell as the planner sees it: the arm, its reach and payload, the gripper, every station with its slots and what it accepts, the parts on them, signals, waypoints and how the cell is safeguarded. Plans refer to these ids.",
    inputSchema: { type: "object", properties: { cell_id: CELL_ID }, required: ["cell_id"], additionalProperties: false },
    annotations: readOnly,
    async run(args, caller, store) {
      const cell = await cellFor(caller, store, args.cell_id);
      return { cell: cell.id, name: cell.name, scene: inCell(cell.def, () => CellState.initial().describe()) };
    },
  },
  {
    name: "simulate_plan",
    title: "Simulate a plan",
    description: "Validates a plan's steps against the cell and simulates every move: reach, joint limits, collisions, payload, fit, fragile parts and safeguarding. Returns whether it is clean, each problem in plain words with its step, cycle time, notes for the operator, and the plan as Kata lists it. Fix the problems and simulate again until clean. Nothing moves.",
    inputSchema: PLAN_INPUT,
    annotations: readOnly,
    async run(args, caller, store) {
      const cell = await cellFor(caller, store, args.cell_id);
      return report(cell, simulate(cell.def, args));
    },
  },
  {
    name: "export_urscript",
    title: "Export URScript",
    description: "The URScript program Kata would send to the arm for a plan that simulates cleanly, for reading or review. To run it, save the program and have an operator approve it in Kata.",
    inputSchema: { ...PLAN_INPUT, properties: { ...PLAN_INPUT.properties, instruction: { type: "string", description: "What the program does, for the script's header." } } },
    annotations: readOnly,
    async run(args, caller, store) {
      const cell = await cellFor(caller, store, args.cell_id);
      const s = simulate(cell.def, args);
      if (!s.script) throw new ToolError(`This plan doesn't simulate cleanly, so there is no script: ${JSON.stringify(report(cell, s).issues.concat(s.plan.refused ?? []))}`);
      return s.script;
    },
  },
  {
    name: "save_program",
    title: "Save a program for approval",
    description: "Saves a plan as a program in the user's Kata workspace, where it waits for an operator to review and approve it; it does not run. Kata simulates it again and writes the URScript itself. The user must be an owner or operator of the workspace. Simulate first: a program with problems can be saved but can never be approved.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLAN_INPUT.properties,
        instruction: { type: "string", maxLength: 2000, description: "What the program does, in the user's words: operators see this in Kata." },
        workspace_id: { type: "string", description: "Only for the built-in cells: which of the user's workspaces to save it in." },
      },
      required: ["cell_id", "steps", "instruction"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async run(args, caller, store) {
      const cell = await cellFor(caller, store, args.cell_id);
      let orgId = cell.orgId;
      if (!orgId) {
        const ws = await store.workspaces(caller.userId);
        const asked = typeof args.workspace_id === "string" ? ws.find((w) => w.id === args.workspace_id) : ws.length === 1 ? ws[0] : undefined;
        if (!asked) throw new ToolError(`Say which workspace to save it in (workspace_id): ${ws.map((w) => `${w.name} (${w.id})`).join(", ") || "you have none"}.`);
        orgId = asked.id;
        if (cell.def !== DEFAULT_CELL) throw new ToolError("Programs for a built-in cell can only be saved for the demo cell; use a cell from your workspace.");
      }
      if (typeof args.instruction !== "string" || !args.instruction.trim()) throw new ToolError("instruction is required: say what the program does.");
      const plan = { reply: "", question: null, steps: args.steps, max_speed_mm_s: typeof args.max_speed_mm_s === "number" ? args.max_speed_mm_s : SPEED_LIMITS.default };
      const { status, body } = await store.save(caller.userId, { orgId, cellId: cell.orgId ? cell.id : null, instruction: args.instruction, plan });
      if (status === 403) throw new ToolError("Only owners and operators of the workspace can save programs.");
      if (status !== 201) throw new ToolError(`Kata didn't save it: ${String(body.error)}${body.detail ? ` (${typeof body.detail === "string" ? body.detail : JSON.stringify(body.detail)})` : ""}.`);
      const p = body.program as { id: string; cycle_seconds: number; issues: unknown[] };
      return {
        program_id: p.id,
        cycle_time_s: p.cycle_seconds,
        clean: !p.issues.length,
        next: p.issues.length
          ? "Saved, but it has problems the simulator found, so it can't be approved. Fix the plan and save it again."
          : "Saved. An operator can now review it in Kata (Program page) and approve it to run on a robot.",
      };
    },
  },
  {
    name: "list_programs",
    title: "List saved programs",
    description: "Programs saved in the user's workspaces, newest first (optionally for one cell): id, instruction, cycle time and whether it simulated cleanly.",
    inputSchema: { type: "object", properties: { cell_id: { type: "string", description: "Only programs for this cell." } }, additionalProperties: false },
    annotations: readOnly,
    async run(args, caller, store) {
      const rows = await store.programs(caller.userId, typeof args.cell_id === "string" ? args.cell_id : undefined);
      return { programs: rows.map((p) => ({ id: p.id, instruction: p.instruction, cell_id: p.cellId, cycle_time_s: p.cycleSeconds, clean: !p.issues.length, saved_at: p.createdAt })) };
    },
  },
  {
    name: "get_program",
    title: "Get a saved program",
    description: "One saved program: its instruction, its steps (to change and simulate again), cycle time and any problems the simulator found. Set include_script for its URScript.",
    inputSchema: { type: "object", properties: { program_id: { type: "string" }, include_script: { type: "boolean" } }, required: ["program_id"], additionalProperties: false },
    annotations: readOnly,
    async run(args, caller, store) {
      if (typeof args.program_id !== "string") throw new ToolError("program_id is required: call list_programs.");
      const p = await store.program(caller.userId, args.program_id);
      if (!p) throw new ToolError(`No program ${args.program_id} in your workspaces.`);
      const plan = (p.plan ?? {}) as { steps?: unknown[]; max_speed_mm_s?: number };
      return {
        id: p.id,
        instruction: p.instruction,
        cell_id: p.cellId ?? "demo",
        steps: plan.steps ?? [],
        max_speed_mm_s: plan.max_speed_mm_s,
        cycle_time_s: p.cycleSeconds,
        problems: (p.issues as Parameters<typeof describeIssue>[0][]).map((i) => describeIssue(i)),
        saved_at: p.createdAt,
        ...(args.include_script === true ? { script: p.script } : {}),
      };
    },
  },
];

// Kata for Windows, live ---------------------------------------------------------------

const onScreen = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const OFFLINE =
  "Kata for Windows isn't listening on any of the user's PCs: ask them to open it and sign in (it stays in the system tray when its window is closed), and check that \"Let Claude control Kata\" is ticked in its tray menu. Then try again.";

/** Checks a command, sends it to the user's desktop app, and returns what it answered or says why it couldn't. */
async function toDesktop(caller: Caller, store: Store, raw: Record<string, unknown>): Promise<DesktopReply> {
  const command = checkCommand(raw);
  if (typeof command === "string") throw new ToolError(command);
  const answer = await store.desktop(caller.userId, command);
  if ("offline" in answer) throw new ToolError(OFFLINE);
  if (!answer.ok) throw new ToolError(answer.error ?? "Kata for Windows couldn't do that.");
  return answer;
}

const DESKTOP_TOOLS: Tool[] = [
  {
    name: "show_in_kata",
    title: "Open a page in Kata for Windows",
    description: `Brings Kata for Windows to the front on the user's PC and opens a page there for the user to see: ${DESKTOP_PAGES.join(", ")}. With id, approvals opens that program's review and cells opens that cell. Only shows: it changes nothing.`,
    inputSchema: {
      type: "object",
      properties: { page: { type: "string", enum: [...DESKTOP_PAGES] }, id: { type: "string", description: "A program id (approvals) or cell id (cells)." } },
      required: ["page"],
      additionalProperties: false,
    },
    annotations: onScreen,
    async run(args, caller, store) {
      return (await toDesktop(caller, store, { kind: "open", page: args.page, id: args.id })).result ?? {};
    },
  },
  {
    name: "play_in_kata",
    title: "Play a plan in Kata for Windows",
    description:
      "Plays a plan in the Studio of Kata for Windows on the user's PC, live, so they watch the arm do it in the simulator: the cell, the path, each step lit as it runs, and any problem the simulator finds. Give cell_id and steps (as for simulate_plan), or program_id for a saved program. Simulation only: nothing reaches a robot. Returns what the Studio shows once it starts.",
    inputSchema: {
      type: "object",
      properties: {
        ...PLAN_INPUT.properties,
        instruction: { type: "string", maxLength: 2000, description: "What the plan does, in a sentence: the Studio shows it to the user." },
        program_id: { type: "string", description: "A saved program to play instead of steps (from list_programs)." },
      },
      additionalProperties: false,
    },
    annotations: onScreen,
    async run(args, caller, store) {
      let cellId = args.cell_id;
      let steps = args.steps;
      let speed = typeof args.max_speed_mm_s === "number" ? args.max_speed_mm_s : undefined;
      let instruction = typeof args.instruction === "string" ? args.instruction : "";
      if (typeof args.program_id === "string") {
        const p = await store.program(caller.userId, args.program_id);
        if (!p) throw new ToolError(`No program ${args.program_id} in your workspaces.`);
        const plan = (p.plan ?? {}) as { steps?: unknown[]; max_speed_mm_s?: number };
        cellId = p.cellId ?? "demo";
        steps = plan.steps;
        speed = plan.max_speed_mm_s;
        instruction ||= p.instruction;
      }
      if (!Array.isArray(steps) || !steps.length) throw new ToolError("Give steps (see planning_guide) and cell_id, or a program_id.");
      const cell = await cellFor(caller, store, cellId);
      const reply = await toDesktop(caller, store, {
        kind: "play",
        cell: { key: cell.id, name: cell.name, definition: cell.def },
        steps,
        max_speed_mm_s: speed,
        instruction,
      });
      return reply.result ?? {};
    },
  },
  {
    name: "control_kata_playback",
    title: "Control the simulation in Kata for Windows",
    description: "Plays, pauses or restarts the plan in the Studio of Kata for Windows, or jumps to a step (action step, with step counting from 1) and holds it there for the user to look at. rate sets the speed: 0.5, 1, 2 or 4.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: [...PLAYBACK] }, step: { type: "integer", minimum: 1 }, rate: { type: "number", enum: [...RATES] } },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: onScreen,
    async run(args, caller, store) {
      return (await toDesktop(caller, store, { kind: "playback", action: args.action, step: args.step, rate: args.rate })).result ?? {};
    },
  },
  {
    name: "look_at_kata",
    title: "Look at Kata for Windows",
    description: "What Kata for Windows shows on the user's PC right now: the page, and in the Studio the cell, the plan, its problems, whether it is playing and which step. With screenshot (the default) it also sends a picture of the window.",
    inputSchema: { type: "object", properties: { screenshot: { type: "boolean" } }, additionalProperties: false },
    annotations: readOnly,
    async run(args, caller, store) {
      const reply = await toDesktop(caller, store, { kind: "view", screenshot: args.screenshot !== false });
      return reply.image ? new WithImage(reply.result ?? {}, reply.image) : (reply.result ?? {});
    },
  },
];

TOOLS.push(...DESKTOP_TOOLS);
