import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  headers: { source: string; headers: { key: string; value: string }[] }[];
};
const all = config.headers.find((h) => h.source === "/(.*)");
const sent = new Map((all?.headers ?? []).map((h) => [h.key, h.value]));
const csp = sent.get("Content-Security-Policy") ?? "";
const directive = (name: string) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";

test("vercel.json sends the security headers for all paths", () => {
  assert.ok(all, "a headers entry for /(.*)");
  assert.equal(sent.get("Strict-Transport-Security"), "max-age=63072000; includeSubDomains; preload");
  assert.equal(sent.get("X-Content-Type-Options"), "nosniff");
  assert.equal(sent.get("X-Frame-Options"), "DENY");
  assert.equal(sent.get("Referrer-Policy"), "strict-origin-when-cross-origin");
  assert.equal(sent.get("Cross-Origin-Opener-Policy"), "same-origin");
  assert.ok(csp, "a Content-Security-Policy");
  assert.ok(sent.get("Permissions-Policy"), "a Permissions-Policy");
});

test("the CSP forbids framing and plugins", () => {
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("object-src 'none'"));
});

test("the CSP allows no eval and no inline scripts", () => {
  assert.ok(!csp.includes("'unsafe-eval'"));
  assert.ok(!directive("script-src").includes("'unsafe-inline'"));
  assert.equal(directive("script-src"), "script-src 'self' 'wasm-unsafe-eval'");
});

test("the microphone is the only device allowed", () => {
  const policy = sent.get("Permissions-Policy") ?? "";
  const allowed = policy.split(",").map((p) => p.trim()).filter((p) => !p.endsWith("=()"));
  assert.deepEqual(allowed, ["microphone=(self)"]);
  for (const device of ["camera", "geolocation", "payment", "usb", "serial"]) {
    assert.ok(policy.includes(`${device}=()`), `${device} is denied`);
  }
});
