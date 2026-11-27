// How long an approval waits for its run to start. Kept apart from approval.ts, which
// needs Node's crypto, so the browser (the Approvals screen) can say it without it.

/** How long an operator's approval stays valid if the run doesn't start. */
export const APPROVAL_TTL_MS = 5 * 60_000;
