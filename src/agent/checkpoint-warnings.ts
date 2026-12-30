/** Unmet `warn` checkpoints: the run goes on, and cannot end as done. A leaf, so the attempt can read it. */

import type { CheckVerdict, Plan } from "../core/types.ts";
import { CHECK_FAILED, CHECK_INCONCLUSIVE } from "./outcomes.ts";

export function recordWarning(plan: Plan, key: string, verdict: CheckVerdict, message: string): void {
  plan.checkpoint_warnings = {
    ...plan.checkpoint_warnings,
    [key]: { verdict: verdict === "INCONCLUSIVE" ? "INCONCLUSIVE" : "FAIL", message },
  };
}

export function clearWarning(plan: Plan, key: string): void {
  if (!plan.checkpoint_warnings || !(key in plan.checkpoint_warnings)) return;
  const { [key]: _removed, ...rest } = plan.checkpoint_warnings;
  if (Object.keys(rest).length) plan.checkpoint_warnings = rest;
  else delete plan.checkpoint_warnings;
}

/** How a run with unmet `warn` checkpoints ends, or null when there are none. */
export function warnedEnd(plan: Plan) {
  const warnings = Object.values(plan.checkpoint_warnings ?? {});
  if (!warnings.length) return null;
  const outcome = warnings.some((w) => w.verdict === "FAIL") ? CHECK_FAILED : CHECK_INCONCLUSIVE;
  return { outcome, detail: warnings.map((w) => w.message).join(" / ") };
}
