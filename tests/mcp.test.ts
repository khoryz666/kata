// The MCP connector (api/_lib/mcp.ts): the protocol, signing in, and every tool, with a fake store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { Caller, CellRow, Deps, ProgramRow, Store } from "../api/_lib/mcp.ts";
import type { DesktopCommand } from "../src/shared/desktop.ts";

// The API imports its modules as .js, as Vercel builds them; here they are the .ts sources.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) return next(specifier.replace(/\.js$/, ".ts"), context);
      throw e;
    }
  },
});
const { handleMcp } = await import("../api/_lib/mcp.ts");
const { GET: resourceMetadata } = await import("../api/oauth-protected-resource.ts");
const { DEFAULT_CELL } = await import("../src/studio/cell.ts");

const URL_ = "https://kata.example/mcp";
const ME: Caller = { userId: "u1", email: "me@factory.my", clientId: "mcp-client" };
const ORG = "11111111-1111-4111-8111-111111111111";
const CELL: CellRow = { id: "22222222-2222-4222-8222-222222222222", orgId: ORG, name: "Line 2", definition: { ...DEFAULT_CELL, name: "Line 2" } };

function fakeStore(over: Partial<Store> = {}): Store & { saved: unknown[]; sent: DesktopCommand[] } {
  const saved: unknown[] = [];
  const sent: DesktopCommand[] = [];
  return {
    saved,
    sent,
    desktop: async (_u, command) => {
      sent.push(command);
      return { ok: true, result: { page: "studio", playing: true } };
    },
    workspaces: async () => [{ id: ORG, name: "Factory", role: "operator" }],
    cells: async () => [CELL],
    programs: async () => [],
    program: async () => null,
    save: async (_u, input) => {
      saved.push(input);
      return { status: 201, body: { program: { id: "p1", cycle_seconds: 12.3, issues: [] } } };
    },
    ...over,
  };
}

const deps = (store: Store = fakeStore(), who: Caller | null = ME): Deps => ({ authenticate: async () => who, store, allow: async () => true });

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(URL_, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer t", ...headers }, body: JSON.stringify(body) });

async function rpc(method: string, params: Record<string, unknown> = {}, d = deps()) {
  const res = await handleMcp(post({ jsonrpc: "2.0", id: 1, method, params }), d);
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
}

async function call(name: string, args: Record<string, unknown> = {}, d = deps()) {
  const { result } = await rpc("tools/call", { name, arguments: args }, d);
  const r = result as { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
  return { text: r.content[0].text, data: r.structuredContent, isError: Boolean(r.isError) };
}

test("without a sign-in it says where to sign in", async () => {
  const res = await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }), deps(fakeStore(), null));
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("www-authenticate"), 'Bearer resource_metadata="https://kata.example/.well-known/oauth-protected-resource"');
});

test("the protected resource metadata names Supabase's authorization server", async () => {
  process.env.SUPABASE_URL = "https://abc.supabase.co";
  const res = resourceMetadata(new Request("https://kata.example/.well-known/oauth-protected-resource"));
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal(body.resource, "https://kata.example/mcp");
  assert.deepEqual(body.authorization_servers, ["https://abc.supabase.co/auth/v1"]);
});

test("stateless transport: GET and DELETE are 405, notifications 202, and a batch gets a batch", async () => {
  assert.equal((await handleMcp(new Request(URL_, { method: "GET" }), deps())).status, 405);
  assert.equal((await handleMcp(new Request(URL_, { method: "DELETE" }), deps())).status, 405);
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", method: "notifications/initialized" }), deps())).status, 202);
  const res = await handleMcp(post([{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "nope" }]), deps());
  const out = (await res.json()) as { id: number; result?: unknown; error?: { code: number } }[];
  assert.deepEqual(out[0], { jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(out[1].error?.code, -32601);
});

test("only same-origin (or no Origin) may call it, and unknown protocol versions are refused", async () => {
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "https://evil.example" }), deps())).status, 403);
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "https://claude.ai" }), deps())).status, 403);
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: new URL(URL_).origin }), deps())).status, 200);
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "1999-01-01" }), deps())).status, 400);
  assert.equal((await handleMcp(post({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "2026-07-28" }), deps())).status, 200);
});

test("initialize agrees a version and tells MCP clients how to use Kata", async () => {
  const { result } = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-client", version: "1" } });
  assert.equal(result!.protocolVersion, "2025-06-18");
  assert.deepEqual(result!.capabilities, { tools: { listChanged: false } });
  assert.match(String(result!.instructions), /cannot approve or run programs/);
  const newer = await rpc("initialize", { protocolVersion: "2099-01-01" });
  assert.equal(newer.result!.protocolVersion, "2025-11-25");
});

test("the tools read, simulate, save and show, and none of them approves or runs", async () => {
  const { result } = await rpc("tools/list");
  const tools = result!.tools as { name: string; annotations: { readOnlyHint: boolean } }[];
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    "control_kata_playback",
    "describe_cell",
    "export_urscript",
    "get_program",
    "list_cells",
    "list_programs",
    "look_at_kata",
    "planning_guide",
    "play_in_kata",
    "save_program",
    "show_in_kata",
    "simulate_plan",
  ]);
  assert.ok(!tools.some((t) => /approve|run|execute/.test(t.name)));
  // Besides saving, only what changes the user's screen isn't read-only.
  assert.deepEqual(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name).sort(), ["control_kata_playback", "play_in_kata", "save_program", "show_in_kata"]);
});

test("list_cells and describe_cell show the user's cells and the built-in ones", async () => {
  const cells = await call("list_cells");
  assert.equal((cells.data!.cells as { name: string }[])[0].name, "Line 2");
  assert.deepEqual((cells.data!.built_in as { id: string }[]).map((c) => c.id), ["demo", "bench"]);
  const scene = await call("describe_cell", { cell_id: "demo" });
  const locations = (scene.data!.scene as { locations: { id: string }[] }).locations.map((l) => l.id);
  assert.ok(locations.includes("pallet_a") && locations.includes("cnc"));
  const mine = await call("describe_cell", { cell_id: CELL.id });
  assert.equal(mine.data!.name, "Line 2");
  const nope = await call("describe_cell", { cell_id: "33333333-3333-4333-8333-333333333333" });
  assert.ok(nope.isError);
  assert.match(nope.text, /list_cells/);
});

test("planning_guide is the planner's step language, without the Studio's JSON envelope", async () => {
  const guide = await call("planning_guide");
  assert.match(guide.text, /STEPS/);
  assert.match(guide.text, /"op":"insert"/);
  assert.doesNotMatch(guide.text, /Respond with JSON only/);
});

test("simulate_plan reports a clean plan, and what is wrong with a bad one", async () => {
  const ok = await call("simulate_plan", { cell_id: "demo", steps: [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }] });
  assert.equal(ok.data!.clean, true);
  assert.deepEqual(ok.data!.issues, []);
  assert.ok((ok.data!.cycle_time_s as number) > 0);
  assert.ok((ok.data!.plan as string[]).some((r) => /PLACE/.test(r)));

  const bad = await call("simulate_plan", { cell_id: "demo", steps: [{ op: "pick", object: "crate_1" }, { op: "place", location: "pallet_a" }] });
  assert.equal(bad.data!.clean, false);
  assert.match((bad.data!.issues as string[])[0], /payload/);

  const typo = await call("simulate_plan", { cell_id: "demo", steps: [{ op: "pick", object: "box_zz" }] });
  assert.ok((typo.data!.refused_steps as string[]).some((r) => /box_zz/.test(r)));
});

test("export_urscript gives the script only for a clean plan", async () => {
  const ok = await call("export_urscript", { cell_id: "demo", steps: [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }], instruction: "one red box to A" });
  assert.ok(!ok.isError);
  assert.match(ok.text, /def seventh_axis_program\(\):/);
  assert.match(ok.text, /one red box to A/);
  const bad = await call("export_urscript", { cell_id: "demo", steps: [{ op: "pick", object: "crate_1" }, { op: "place", location: "pallet_a" }] });
  assert.ok(bad.isError);
});

test("save_program saves for approval in the cell's workspace, and says when it can't", async () => {
  const store = fakeStore();
  const saved = await call("save_program", { cell_id: CELL.id, instruction: "Red to A", steps: [{ op: "pick", object: "box_r1" }, { op: "place", location: "pallet_a" }] }, deps(store));
  assert.equal(saved.data!.program_id, "p1");
  assert.match(String(saved.data!.next), /approve/);
  assert.deepEqual((store.saved[0] as { orgId: string; cellId: string }).orgId, ORG);
  assert.equal((store.saved[0] as { cellId: string }).cellId, CELL.id);

  // The demo cell goes to the user's only workspace, with no cell id.
  await call("save_program", { cell_id: "demo", instruction: "Red to A", steps: [{ op: "home" }] }, deps(store));
  assert.deepEqual(store.saved[1], { orgId: ORG, cellId: null, instruction: "Red to A", plan: { reply: "", question: null, steps: [{ op: "home" }], max_speed_mm_s: 1000 } });

  const viewer = fakeStore({ save: async () => ({ status: 403, body: { error: "forbidden" } }) });
  const refused = await call("save_program", { cell_id: CELL.id, instruction: "x", steps: [{ op: "home" }] }, deps(viewer));
  assert.ok(refused.isError);
  assert.match(refused.text, /owners and operators/);
});

test("list_programs and get_program read saved programs", async () => {
  const row: ProgramRow = { id: "44444444-4444-4444-8444-444444444444", orgId: ORG, cellId: CELL.id, instruction: "Red to A", plan: { steps: [{ op: "home" }], max_speed_mm_s: 250 }, script: "def x():\nend", cycleSeconds: 9, issues: [], createdAt: "2026-11-22T00:00:00Z" };
  const store = fakeStore({ programs: async () => [row], program: async (_u, id) => (id === row.id ? row : null) });
  const list = await call("list_programs", {}, deps(store));
  assert.equal((list.data!.programs as { clean: boolean }[])[0].clean, true);
  const one = await call("get_program", { program_id: row.id }, deps(store));
  assert.deepEqual(one.data!.steps, [{ op: "home" }]);
  assert.equal(one.data!.script, undefined);
  assert.equal((await call("get_program", { program_id: row.id, include_script: true }, deps(store))).data!.script, "def x():\nend");
  assert.ok((await call("get_program", { program_id: "nope" }, deps(store))).isError);
});

test("play_in_kata sends the plan with its whole cell to the user's desktop app", async () => {
  const store = fakeStore();
  const r = await call("play_in_kata", { cell_id: CELL.id, steps: [{ op: "home" }], instruction: "Go home" }, deps(store));
  assert.ok(!r.isError, r.text);
  assert.deepEqual(r.data, { page: "studio", playing: true });
  const sent = store.sent[0] as Extract<DesktopCommand, { kind: "play" }>;
  assert.equal(sent.kind, "play");
  assert.deepEqual(sent.steps, [{ op: "home" }]);
  assert.equal(sent.instruction, "Go home");
  assert.ok(sent.cell && "definition" in sent.cell);
  assert.equal((sent.cell as { name: string }).name, "Line 2");
  // A cell that isn't the user's never leaves the server.
  assert.ok((await call("play_in_kata", { cell_id: "33333333-3333-4333-8333-333333333333", steps: [{ op: "home" }] }, deps(store))).isError);
  assert.equal(store.sent.length, 1);
});

test("play_in_kata plays a saved program by its id", async () => {
  const row: ProgramRow = { id: "44444444-4444-4444-8444-444444444444", orgId: ORG, cellId: null, instruction: "Red to A", plan: { steps: [{ op: "home" }], max_speed_mm_s: 250 }, cycleSeconds: 9, issues: [], createdAt: "2026-11-22T00:00:00Z" };
  const store = fakeStore({ program: async (_u, id) => (id === row.id ? row : null) });
  await call("play_in_kata", { program_id: row.id }, deps(store));
  const sent = store.sent[0] as Extract<DesktopCommand, { kind: "play" }>;
  assert.equal(sent.instruction, "Red to A");
  assert.equal(sent.max_speed_mm_s, 250);
  assert.equal((sent.cell as { key: string }).key, "demo");
});

test("the desktop tools check their commands, and say when no desktop is listening", async () => {
  const store = fakeStore();
  assert.ok((await call("show_in_kata", { page: "settings" }, deps(store))).isError);
  assert.ok((await call("control_kata_playback", { action: "step" }, deps(store))).isError);
  assert.equal(store.sent.length, 0);
  assert.ok(!(await call("show_in_kata", { page: "approvals", id: "44444444-4444-4444-8444-444444444444" }, deps(store))).isError);
  assert.deepEqual(store.sent[0], { kind: "open", page: "approvals", id: "44444444-4444-4444-8444-444444444444" });

  const offline = fakeStore({ desktop: async () => ({ offline: true }) });
  const r = await call("show_in_kata", { page: "studio" }, deps(offline));
  assert.ok(r.isError);
  assert.match(r.text, /isn't listening/);

  const refused = fakeStore({ desktop: async () => ({ ok: false, error: "Live MCP control is off on this PC." }) });
  assert.match((await call("show_in_kata", { page: "studio" }, deps(refused))).text, /control is off/);
});

test("look_at_kata returns a picture of the window with what it shows", async () => {
  const store = fakeStore({ desktop: async () => ({ ok: true, result: { page: "program" }, image: "aGVsbG8=" }) });
  const { result } = await rpc("tools/call", { name: "look_at_kata", arguments: {} }, deps(store));
  const r = result as { content: { type: string; data?: string; mimeType?: string }[]; structuredContent: Record<string, unknown> };
  assert.equal(r.content[1].type, "image");
  assert.equal(r.content[1].mimeType, "image/jpeg");
  assert.equal(r.content[1].data, "aGVsbG8=");
  assert.deepEqual(r.structuredContent, { page: "program" });
});
