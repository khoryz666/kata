// Claude's commands for Kata for Windows (src/shared/desktop.ts): only known commands, in the shape expected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCommand, describeCommand, pagePath } from "../src/shared/desktop.ts";

test("pages map to the app's routes, and ids that aren't ids are dropped", () => {
  assert.equal(pagePath("studio"), "/studio");
  assert.equal(pagePath("program"), "/app#/program");
  assert.equal(pagePath("approvals", "abc-123"), "/app#/approvals/abc-123");
  assert.equal(pagePath("cells", "../../x"), "/app#/cells");
  assert.equal(pagePath("team", "abc"), "/app#/team");
});

test("open accepts only Kata's pages", () => {
  assert.deepEqual(checkCommand({ kind: "open", page: "runs" }), { kind: "open", page: "runs" });
  assert.equal(typeof checkCommand({ kind: "open", page: "file:///C:/" }), "string");
  assert.equal(typeof checkCommand({ kind: "open", page: "cells", id: "a b" }), "string");
});

test("play needs a cell and steps, or a saved program", () => {
  const cell = { key: "demo", name: "Demo", definition: { stations: [] } };
  assert.equal(typeof checkCommand({ kind: "play", cell, steps: [] }), "string");
  assert.equal(typeof checkCommand({ kind: "play", steps: [{ op: "home" }] }), "string");
  assert.equal(typeof checkCommand({ kind: "play", cell, steps: Array.from({ length: 401 }, () => ({ op: "home" })) }), "string");
  const ok = checkCommand({ kind: "play", cell, steps: [{ op: "home" }], instruction: "  " });
  assert.ok(typeof ok !== "string" && ok.kind === "play" && ok.instruction === "Planned with Claude");
  assert.deepEqual(checkCommand({ kind: "play", cell: { id: "bench" }, steps: [{ op: "home" }], instruction: "x" }), { kind: "play", cell: { id: "bench" }, steps: [{ op: "home" }], instruction: "x" });
  assert.deepEqual(checkCommand({ kind: "play", program_id: "p-1" }), { kind: "play", program_id: "p-1", instruction: "" });
});

test("playback and view are checked; anything else is refused", () => {
  assert.deepEqual(checkCommand({ kind: "playback", action: "step", step: 3 }), { kind: "playback", action: "step", step: 3 });
  assert.equal(typeof checkCommand({ kind: "playback", action: "step", step: 0 }), "string");
  assert.equal(typeof checkCommand({ kind: "playback", action: "play", rate: 3 }), "string");
  assert.deepEqual(checkCommand({ kind: "view" }), { kind: "view", screenshot: false });
  assert.equal(typeof checkCommand({ kind: "approve" }), "string");
  assert.equal(typeof checkCommand(null), "string");
});

test("each command has a short description for the notice on screen", () => {
  assert.equal(describeCommand({ kind: "open", page: "approvals" }), "Opening Approvals");
  assert.equal(describeCommand({ kind: "playback", action: "step", step: 4 }), "Showing step 4");
  assert.match(describeCommand({ kind: "play", program_id: "p", instruction: "x".repeat(100) }), /…”$/);
});
