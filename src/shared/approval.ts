// Operator approvals. The server signs exactly one run of one program on one robot,
// and the bridge refuses to move the arm unless the signature checks out, the script
// it is about to send hashes to the approved value, and the approval hasn't expired.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export interface Approval {
  runId: string;
  programId: string;
  robotId: string;
  scriptSha256: string;
  /** ISO time after which the bridge must refuse the run. */
  expiresAt: string;
}

/** How long an operator's approval stays valid if the run doesn't start. */
export const APPROVAL_TTL_MS = 5 * 60_000;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The exact bytes that are signed. Field order is fixed; ids and hashes contain no dots. */
export function approvalMessage(a: Approval): string {
  return [a.runId, a.programId, a.robotId, a.scriptSha256, new Date(a.expiresAt).toISOString()].join(".");
}

/** Signs with the base64 PKCS#8 Ed25519 key in APPROVAL_SIGNING_KEY. Returns base64. */
export function signApproval(a: Approval, privateKeyB64: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(approvalMessage(a)), key).toString("base64");
}

export type ApprovalCheck = { ok: true } | { ok: false; reason: string };

/** Everything the bridge checks before sending a program to the controller. */
export function checkApproval(a: Approval, signatureB64: string, script: string, publicKeyB64: string, now = Date.now()): ApprovalCheck {
  const key = createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
  let valid = false;
  try {
    valid = verify(null, Buffer.from(approvalMessage(a)), key, Buffer.from(signatureB64, "base64"));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "the approval signature is not valid" };
  if (sha256(script) !== a.scriptSha256) return { ok: false, reason: "the program differs from the one that was approved" };
  if (new Date(a.expiresAt).getTime() < now) return { ok: false, reason: "the approval has expired" };
  return { ok: true };
}
