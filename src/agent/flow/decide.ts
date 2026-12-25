/** D: Jev's choice as events — VZ Vision, V verify DONE, DE dead end, DC decline, or the guarded action. */

import type { Decision } from "../../core/types.ts";
import { noteDropped, noteNotVisible } from "../execute.ts";
import { type AgentResult, BLOCKED, ESCALATE, GOAL_REPORTED, NEEDS_HUMAN } from "../outcomes.ts";
import { type Loop, throwIfAborted } from "./context.ts";
import { applyItemVerdicts } from "./perform.ts";
import { stopWithExemptions } from "./stops.ts";

/** What Jev's choice leads to. `chose_no_action` is the step every choice without an action takes first. */
export type ChoiceEvent =
  | { next: "chose_not_visible"; decision: Decision }
  | { next: "chose_operate"; decision: Decision }
  | { next: "chose_no_action"; decision: Decision }
  | { next: "chose_done"; decision: Decision }
  | { next: "chose_blocked"; decision: Decision }
  | { next: "chose_escalate"; decision: Decision }
  | { next: "chose_needs_human"; decision: Decision }
  | { next: "chose_nothing"; decision: Decision };

/** D: the choice an element is missing for, an operation to guard and run, or one that ends in a conclusion. */
export function decideChoice(decision: Decision): ChoiceEvent {
  if (decision.operation === "NOT_VISIBLE") return { next: "chose_not_visible", decision };
  if (decision.action === null) return { next: "chose_no_action", decision };
  return { next: "chose_operate", decision };
}

/**
 * VZ: the element was not listed. Vision looks for it; failing that, the miss is noted and the page observed again.
 * Not while a number differs from the plan: a Vision press is not asked whether it finalizes, so it could confirm.
 */
export async function locateByVision(loop: Loop, decision: Decision): Promise<AgentResult | null> {
  const { run, options } = loop;
  const { browser, recorder, history, number: attempt } = run;
  if (loop.vision.canTry(run) && !loop.values.currentMismatch(run.page)) {
    const visual = await loop.vision.tryLocateAndAct(run, {
      readOnly: options.readOnly,
      memory: options.memory,
      wanted: decision.wanted,
      screenshots: options.screenshots,
    });
    throwIfAborted(options.signal);
    if (visual.result) return visual.result;
    if (visual.handled) return null;
  }
  await noteNotVisible(browser, recorder, history, run.page, decision, attempt);
  throwIfAborted(options.signal);
  run.page = await browser.observe();
  throwIfAborted(options.signal);
  run.onChange(run.page);
  return null;
}

/** A terminal choice on a page that changed is dropped, not acted on. */
async function dropIfStale({ run, options }: Loop, decision: Decision): Promise<boolean> {
  if (await run.browser.fresh(run.page)) return false;
  throwIfAborted(options.signal);
  // The parts are asked for again, for the log only: a browser that cannot name them, or a failure, leaves them out.
  const changed = await run.browser.staleParts?.(run.page).catch(() => undefined);
  throwIfAborted(options.signal);
  noteDropped(run.recorder, run.number, decision.operation, "page changed after the choice", changed);
  return true;
}

/** V: DONE stands, unless items or numbers are unmet. "retry" goes back to E; a result ends the attempt. */
async function verifyDone(loop: Loop): Promise<AgentResult | "retry" | null> {
  const rejected = await loop.selfVerify.rejectsDone();
  throwIfAborted(loop.options.signal);
  if (!rejected) return null;
  const exhausted = loop.selfVerify.exhaustedReason();
  if (!exhausted) return "retry";
  return stopWithExemptions(loop, exhausted);
}

/** DE: true when another way into a page with nothing to operate was opened. */
async function leaveDeadEnd(loop: Loop): Promise<boolean> {
  const left = await loop.deadEnd.leaves();
  throwIfAborted(loop.options.signal);
  return left;
}

/** DC: the click that declines a step the goal does not ask for, or null. */
async function findDecline(loop: Loop): Promise<Decision | null> {
  const declined = await loop.decline.choose();
  throwIfAborted(loop.options.signal);
  return declined;
}

/** A choice without an action on a page that changed is dropped; otherwise its item verdicts count, then it is sorted by what Jev chose. */
export async function settleNoAction(loop: Loop, decision: Decision): Promise<ChoiceEvent | null> {
  if (await dropIfStale(loop, decision)) return null;
  throwIfAborted(loop.options.signal);
  applyItemVerdicts(loop, decision.itemVerdicts);
  switch (decision.operation) {
    case "DONE":
      return { next: "chose_done", decision };
    case "BLOCKED":
      return { next: "chose_blocked", decision };
    case ESCALATE:
      return { next: "chose_escalate", decision };
    case NEEDS_HUMAN:
      return { next: "chose_needs_human", decision };
    default:
      return { next: "chose_nothing", decision };
  }
}

function finish({ run, options }: Loop, decision: Decision, outcome: string): AgentResult {
  throwIfAborted(options.signal);
  return run.finish(outcome, `Jev chose ${decision.operation}`);
}

/** V: DONE stands, unless items or numbers are unmet. */
export async function concludeDone(loop: Loop, decision: Decision): Promise<AgentResult | null> {
  const verified = await verifyDone(loop);
  if (verified) return verified === "retry" ? null : verified;
  return finish(loop, decision, GOAL_REPORTED);
}

/** DE: another way into the page, or the attempt is blocked. */
export async function concludeBlocked(loop: Loop, decision: Decision): Promise<AgentResult | null> {
  if (await leaveDeadEnd(loop)) return null;
  return finish(loop, decision, BLOCKED);
}

/** DC: the click that declines the step is an operation to guard; with none, the request goes to the host agent. */
export async function concludeEscalate(loop: Loop, decision: Decision): Promise<AgentResult | ChoiceEvent> {
  const declined = await findDecline(loop);
  if (declined) return { next: "chose_operate", decision: declined };
  return finish(loop, decision, ESCALATE);
}

export const concludeNeedsHuman = (loop: Loop, decision: Decision): AgentResult => finish(loop, decision, NEEDS_HUMAN);

export const concludeNothing = (loop: Loop, decision: Decision): AgentResult => finish(loop, decision, BLOCKED);
