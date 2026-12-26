/** When a blocking dialog or non-goal modal stops progress, asks Jev for a safe decline control. */

import type { Action } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import type { ExecuteChoice } from "./execute.ts";

/** Ways out taken per attempt before handing back control. */
const MAX_DECLINES = 2;

/** Pressing what declines is only done on a clear yes. */
const DECLINE_AT = 0.7;

export class Decline {
  private used = 0;
  private readonly run: Attempt;

  constructor(run: Attempt) {
    this.run = run;
  }

  /** The click that declines, or null when no safe decline is available. */
  async choose(): Promise<ExecuteChoice | null> {
    const run = this.run;
    const { policy } = run;
    if (!policy.decline || this.used >= MAX_DECLINES) return null;
    const actions: Action[] = (run.page.actions ?? []).filter((action: Action) => action.kind === "click");
    if (!actions.length) return null;
    const controls = actions.map((action, i) => ({ key: String(i + 1), label: String(action.label) }));
    const answer = await policy.decline(run.page, run.activePlan(), controls);
    run.throwIfAborted();
    run.flushCalls();
    const action = actions[Number(answer.key) - 1];
    if (!action) return null;
    const pressed = answer.noul >= DECLINE_AT;
    run.recorder.event("decline", { attempt: run.number, target: action.label, score: answer.noul, pressed });
    if (!pressed) return null;
    this.used += 1;
    run.tacticalHints.push(
      `The page asked for a step the goal does not ask for, and "${action.label}" was pressed to decline it. Reach the goal without that step.`,
    );
    return { operation: "CLICK", action, confidence: answer.noul, text: null };
  }
}
