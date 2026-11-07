// Who may use the planner without signing in. Kept free of imports so the rules are testable on their own.

export type AnonymousVerdict = "ok" | "unauthorized" | "rate_limited";

/**
 * Anonymous callers (the public /demo) are allowed only when limits can actually be
 * enforced: without Redis the counters are per-instance and easy to sidestep, so we
 * fail closed. The checks run in order and stop at the first refusal, so a visitor
 * who is over their own limit doesn't also use up the shared daily budget.
 */
export async function anonymousGate(redisConfigured: boolean, checks: (() => Promise<boolean>)[]): Promise<AnonymousVerdict> {
  if (!redisConfigured) return "unauthorized";
  for (const check of checks) if (!(await check())) return "rate_limited";
  return "ok";
}
