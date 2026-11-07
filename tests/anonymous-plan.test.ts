import { test } from "node:test";
import assert from "node:assert/strict";
import { anonymousGate } from "../api/_lib/anon.ts";

const yes = async () => true;
const no = async () => false;

test("anonymous planning fails closed without Redis", async () => {
  assert.equal(await anonymousGate(false, [yes, yes]), "unauthorized");
});

test("anonymous planning is allowed within both limits", async () => {
  assert.equal(await anonymousGate(true, [yes, yes]), "ok");
});

test("going over either limit is rate limited", async () => {
  assert.equal(await anonymousGate(true, [no, yes]), "rate_limited");
  assert.equal(await anonymousGate(true, [yes, no]), "rate_limited");
});

test("an over-limit visitor does not use up the shared daily budget", async () => {
  let dayCalls = 0;
  await anonymousGate(true, [no, async () => (dayCalls++, true)]);
  assert.equal(dayCalls, 0);
});
