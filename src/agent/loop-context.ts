/** State shared by the phases of one agent step (`loop-observe.ts`, `loop-judge.ts`, `loop-act.ts`). */

import type { Action, Page, Plan, Policy } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import type { Decline } from "./decline.ts";
import { recoverFromStuck } from "./done-gate.ts";
import { type ExecuteChoice, runStepExecution } from "./execute.ts";
import type { Actor, AgentOptions, AgentResult, Budget } from "./outcomes.ts";
import type { AgentState } from "./state.ts";
import type { ValueGuard } from "./value-guard.ts";
import type { VisionFallback } from "./vision-fallback.ts";

/** How a phase ends the step early: a result ends the run, "next" starts the next step, null goes on. */
export type StepSignal = AgentResult | "next" | null;

export interface LoopContext {
  browser: Actor;
  policy: Policy;
  plan: Plan;
  budget: Budget;
  options: AgentOptions;
  run: Attempt;
  state: AgentState;
  decline: Decline;
  valueGuard: ValueGuard;
  auxTriedFields: Set<string>;
  replanState: { count: number; lastStep: number; sameUrlSteps: number; lastUrl: string };
  visCtx: {
    vision: VisionFallback;
    readOnly: NonNullable<AgentOptions["readOnly"]> | null;
    memory: AgentOptions["memory"];
    screenshots: AgentOptions["screenshots"];
  };
  refuse: ((action: Action) => string | null) | null;
  allValues: NonNullable<Plan["values"]>;
  startUrl: string;
  /** The page before the last change, for the diff the next step reads. */
  prevPage: Page | null;
  step: number;
  /** The choice this step is about to run, so a StalePage can be logged against it. */
  attempted: ExecuteChoice | null;
}

export async function reobserve(ctx: LoopContext): Promise<void> {
  ctx.prevPage = ctx.run.page;
  ctx.run.page = await ctx.browser.observe();
  ctx.run.throwIfAborted();
  ctx.run.onChange(ctx.run.page);
}

export function execStep(ctx: LoopContext, choice: ExecuteChoice, sig: string, by: string) {
  return runStepExecution(ctx.run, ctx.state, choice, sig, ctx.step, by, ctx.allValues, ctx.options);
}

/** Tries Vision recovery for a stuck step: "next" when the run can go on. */
export async function recoverStuck(ctx: LoopContext, reason: string): Promise<AgentResult | "next"> {
  const out = await recoverFromStuck(ctx.run, ctx.state, ctx.visCtx, reason, ctx.options);
  if (out.beforePage) ctx.prevPage = out.beforePage;
  return out.retry ? "next" : (out.result as AgentResult);
}
