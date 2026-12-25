/** The boxes ahead of a step: E evaluate, RET done, CS and S stop conditions, VR recovery, EX exemptions. */

import { stopReason } from "../guards.ts";
import type { Budget } from "../outcomes.ts";
import { type AgentResult, GOAL_REPORTED, STUCK } from "../outcomes.ts";
import { type Loop, throwIfAborted } from "./context.ts";

/** What the attempt does before a step, as L, CS and S decide it. */
export type BeforeStep =
  | { next: "done" }
  | { next: "stop_checklist"; reason: string }
  | { next: "stop_attempt"; stop: [string, string] }
  | { next: "step" };

/** E, then L, CS and S: the first that applies ends the decision. Counts the iteration when CS does not stop. */
export function decideBeforeStep({ run, checklist, values }: Loop, budget: Budget): BeforeStep {
  if (checklist) {
    checklist.evaluate(run.page); // E
    const numberDiffers = Boolean(values.currentMismatch(run.page));
    if (checklist.allDone() && !numberDiffers) return { next: "done" }; // L
    const reason = checklist.stop(); // CS
    if (reason) return { next: "stop_checklist", reason };
    checklist.noteIteration();
  }
  const stop = stopReason(run.history, run.page, run.number, budget, run.decisions); // S
  return stop ? { next: "stop_attempt", stop } : { next: "step" };
}

/** RET: every item is done and no number differs from the plan's value. */
export function returnDone({ run, checklist }: Loop): AgentResult {
  return run.finish(GOAL_REPORTED, "every checklist item is done", { checklist: checklist?.report() });
}

/** EX: exemption judgments are evidence for the host only; policy failures cannot alter the run's terminal decision. */
async function suggestExemptions(loop: Loop): Promise<void> {
  const { run, checklist } = loop;
  if (!checklist?.openItems().length || !run.policy.suggestExemptions) return;
  try {
    const plan = { ...run.activePlan(), marks: checklist.marks() };
    const suggestions = await run.policy.suggestExemptions(
      run.page,
      plan,
      checklist.openItems().map((item) => item.id),
    );
    run.throwIfAborted();
    run.flushCalls();
    checklist.setExemptionSuggestions(suggestions);
  } catch (error) {
    run.throwIfAborted();
    run.recorder.event("exemption_suggestion_failed", {
      attempt: run.number,
      reason: error instanceof Error ? error.message : String(error),
    });
    run.flushCalls();
  }
}

/** EX → RH2: the attempt is stuck on its checklist, reported with what Jev thinks could be excused. */
export async function stopWithExemptions(loop: Loop, reason: string): Promise<AgentResult> {
  const { run, checklist } = loop;
  if (!checklist) return run.finish(STUCK, reason);
  checklist.setStop(reason);
  await suggestExemptions(loop);
  return run.finish(STUCK, reason, { checklist: checklist.report(reason) });
}

/** VR: a stop of the attempt, after Vision had its turn. "retry" goes back to E. */
export async function recoverFromStop(loop: Loop, stop: [string, string]): Promise<AgentResult | "retry"> {
  const { run, checklist, options } = loop;
  // Not while a number differs from the plan, for the same reason as locateByVision.
  if (stop[0] === STUCK && loop.vision.canTry(run) && !loop.values.currentMismatch(run.page)) {
    const visual = await loop.vision.tryLocateAndAct(run, {
      readOnly: options.readOnly,
      memory: options.memory,
      screenshots: options.screenshots,
    });
    throwIfAborted(options.signal);
    if (visual.result) return visual.result;
    if (visual.handled) return "retry";
  }
  throwIfAborted(options.signal);
  const stopped = run.finish(...stop);
  if (checklist) {
    checklist.setStop(stop[1]);
    await suggestExemptions(loop);
    stopped.checklist = checklist.report(stop[1]);
  }
  return stopped;
}
