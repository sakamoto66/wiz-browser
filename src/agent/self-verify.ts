/**
 * Checklist predicates gate premature DONE. The host's old independent `expect` list is migrated into items.
 */

import type { Attempt } from "./attempt.ts";
import type { Checklist } from "./checklist.ts";
import { mismatch, type ValueGuard } from "./value-guard.ts";

/** Max self-verification rejections per attempt before letting GOAL_REPORTED reach Claude. */
const MAX_SELF_VERIFY_REJECTIONS = 2;

export class SelfVerify {
  private rejections = 0;
  private exhausted: string | null = null;
  private readonly run: Attempt;
  private readonly checklist: Checklist | null;
  private readonly values: ValueGuard | null;

  constructor(run: Attempt, checklist: Checklist | null = null, values: ValueGuard | null = null) {
    this.run = run;
    this.checklist = checklist;
    this.values = values;
  }

  /** True when expectations are unmet: they are added to the history and the instructions, and the attempt goes on. */
  async rejectsDone(): Promise<boolean> {
    const run = this.run;
    const { plan } = run;
    // The numeric mismatch behind ValueGuard, as a completion predicate: a plan value the page shows
    // differently is unmet even when the only expectation is a bare display claim such as "Order placed".
    let found = this.values ? this.values.currentMismatch(run.page) : mismatch(run.page, plan.values ?? []);
    if (
      found?.source === "text" &&
      this.values &&
      (await this.values.confirmVisualMatch(run.page, found, "self_verify"))
    ) {
      found = null;
    }
    const unmet = this.checklist?.unmetForDone() ?? [];
    if (found) unmet.push(`"${found.label}" shows ${found.shown}, but the plan's value is ${found.wanted}`);
    if (!unmet.length) return false;
    if (this.rejections >= MAX_SELF_VERIFY_REJECTIONS) {
      this.exhausted = `DONE remained unverified after ${MAX_SELF_VERIFY_REJECTIONS} corrections: ${unmet.join("; ")}`;
      return true;
    }

    const counts = this.checklist?.verifyCounts() ?? { met: 0, unknown: 0 };
    const itemsUnmet = this.checklist ? this.checklist.unmetForDone().length : 0;
    run.recorder.event("self_verify", {
      attempt: run.number,
      met: counts.met,
      unmet: unmet.length,
      unknown: counts.unknown,
      ...(this.checklist ? { items_unmet: itemsUnmet } : {}),
    });
    if (!unmet.length) return false;
    this.rejections += 1;
    run.tacticalHints.push(
      `Self-verification rejected premature DONE. Complete these unmet expectations before choosing DONE: ${unmet.join("; ")}`,
    );
    run.history.push({
      step: run.history.length + 1,
      attempt: run.number,
      kind: "verify",
      operation: "SELF_VERIFY",
      action: `Unmet expectations: ${unmet.join("; ")}`,
      text: null,
      url: run.page.url,
      page_changed: true,
    });
    run.onChange(run.page);
    return true;
  }

  exhaustedReason(): string | null {
    return this.exhausted;
  }
}
