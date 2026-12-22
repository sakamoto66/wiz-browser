/**
 * Jev's loop toward Claude's goal: observe, choose, execute. It stops; it never claims success.
 * The loop returns to Claude only when it cannot continue on its own. The task's verify() decides success.
 * The boxes of the flow chart are in `flow/`.
 */

import type { Recorder } from "../core/metrics.ts";
import type { Plan, Policy } from "../core/types.ts";
import { Attempt } from "./attempt.ts";
import { Checklist } from "./checklist.ts";
import { DeadEnd } from "./dead-end.ts";
import { Decline } from "./decline.ts";
import { captureScreenshot, checkPage, execute } from "./execute.ts";
import { type Loop, type RunOptions, throwIfAborted } from "./flow/context.ts";
import { runEvents } from "./flow/events.ts";
import { executed } from "./guards.ts";
import {
  type Actor,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  CHECKED_OUTCOMES,
  ESCALATE,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_HUMAN,
  NEEDS_PLAN,
  NEEDS_VALUE,
  PLAN_INVALID,
  READ_ONLY,
  STUCK,
  UNCERTAIN,
} from "./outcomes.ts";
import { NoEffectClicks } from "./repeat.ts";
import { SelfVerify } from "./self-verify.ts";
import { ValueGuard } from "./value-guard.ts";
import { VisionFallback } from "./vision-fallback.ts";

export {
  type Actor,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  CHECKED_OUTCOMES,
  captureScreenshot,
  checkPage,
  ESCALATE,
  execute,
  executed,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_HUMAN,
  NEEDS_PLAN,
  NEEDS_VALUE,
  PLAN_INVALID,
  READ_ONLY,
  STUCK,
  UNCERTAIN,
};

/** Runs one attempt until an outcome above. history is extended in place. */
export async function runAgent(
  browser: Actor,
  policy: Policy,
  plan: Plan,
  recorder: Recorder,
  budget: Budget = new Budget(),
  options: RunOptions = {},
): Promise<AgentResult> {
  const history = options.history ?? [];
  const onChange = options.onChange ?? (() => {});
  const decisions = options.decisions ?? 0;
  const started = performance.now();
  throwIfAborted(options.signal);
  const page = options.page || (await browser.observe());
  throwIfAborted(options.signal);
  const checklist = plan.items?.length ? new Checklist(plan) : null;
  const run = new Attempt({
    browser,
    policy,
    plan,
    recorder,
    history,
    onChange,
    page,
    decisions,
    started,
    signal: options.signal,
    checklist,
  });
  const values = new ValueGuard(run);
  const loop: Loop = {
    run,
    checklist,
    selfVerify: new SelfVerify(run, checklist, values),
    values,
    decline: new Decline(run),
    deadEnd: new DeadEnd(run),
    noEffect: new NoEffectClicks(),
    vision: new VisionFallback(),
    options,
  };

  return runEvents(loop, budget);
}
