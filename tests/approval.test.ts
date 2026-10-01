import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { checkApproval, sha256, signApproval, type Approval } from "../src/shared/approval.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const priv = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");

const script = "def p():\n  movej([0, -1.57, 1.57, -1.57, -1.57, 0])\nend\n";
const approval: Approval = {
  runId: "11111111-1111-4111-8111-111111111111",
  programId: "22222222-2222-4222-8222-222222222222",
  robotId: "33333333-3333-4333-8333-333333333333",
  scriptSha256: sha256(script),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
};
const sig = signApproval(approval, priv);

test("a signed approval for this exact script passes", () => {
  assert.deepEqual(checkApproval(approval, sig, script, pub), { ok: true });
});

test("a changed script is refused, even by one character", () => {
  const r = checkApproval(approval, sig, script.replace("-1.57, 0]", "-1.57, 0.1]"), pub);
  assert.equal(r.ok, false);
});

test("a run on a different robot, or with any field changed, is refused", () => {
  assert.equal(checkApproval({ ...approval, robotId: "44444444-4444-4444-8444-444444444444" }, sig, script, pub).ok, false);
  assert.equal(checkApproval({ ...approval, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }, sig, script, pub).ok, false);
});

test("a signature from another key, or garbage, is refused", () => {
  assert.equal(checkApproval(approval, sig, script, other).ok, false);
  assert.equal(checkApproval(approval, "bm9wZQ==", script, pub).ok, false);
});

test("an expired approval is refused", () => {
  const r = checkApproval(approval, sig, script, pub, Date.now() + 120_000);
  assert.deepEqual(r, { ok: false, reason: "the approval has expired" });
});
