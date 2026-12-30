/** Second half of an agent step: replan on a stall, ask Jev (Layer 2), and arbitrate (Layer 3). */

import type { ActionCandidate, ArbiterDecision, PerceptionResult } from "../core/types.ts";
import { decideWithArbiter } from "./arbiter.ts";
import { routeZonesIfLarge } from "./attempt.ts";
import { detectVisualIntent } from "./auto-visual.ts";
import { runReplanWithGate } from "./done-gate.ts";
import { DO_NOT_SUBMIT_RE, notePressCounts } from "./goal-intent.ts";
import type { LoopContext, StepSignal } from "./loop-context.ts";
import type { Observation } from "./loop-observe.ts";

const DESTRUCTIVE_RE = /\b(delete|erase|purge|remove|destroy|cancel|unsubscribe|sign\s*in|log\s*in)\b/i;

export interface Judgement {
  perception: PerceptionResult;
  decision: ArbiterDecision;
  needsVisual: boolean;
}

/** Visual intent and the stall-only replan. A signal ends the step before Jev is asked. */
export async function prepareJudgement(
  ctx: LoopContext,
  seen: Observation,
): Promise<{ signal: StepSignal; needsVisual: boolean }> {
  const { run, state, options, replanState, visCtx } = ctx;
  const visualIntent = await detectVisualIntent(ctx.policy, ctx.plan.goal, state, seen.facts.unseenCanvases);
  run.throwIfAborted();
  run.flushCalls();

  const hintsBefore = run.tacticalHints.length;
  const rep = await runReplanWithGate({
    run,
    state,
    options,
    replanState,
    visCtx,
    pageUrl: seen.pageUrl,
    step: ctx.step,
  });
  if (rep.beforePage) ctx.prevPage = rep.beforePage;
  if (run.tacticalHints.length > hintsBefore) ctx.auxTriedFields.clear();
  const signal = rep.done ?? (rep.retry ? "next" : null);
  return { signal, needsVisual: visualIntent.needsVisual };
}

export async function judgeStep(ctx: LoopContext, seen: Observation, needsVisual: boolean): Promise<Judgement> {
  const { run, state, plan, policy, options } = ctx;
  const { facts, usable, allActions, pageUrl } = seen;
  let candidates: ActionCandidate[] = seen.candidates;

  run.bumpDecisions();
  if (usable.length > 34 && policy.scoreZones) candidates = await routeZonesIfLarge(run, usable, ctx.step);
  const doNotSubmit = DO_NOT_SUBMIT_RE.test(plan.goal);
  const attemptHistory = run.history.filter((h) => (h.attempt ?? 1) === run.number);
  const perception = await policy.perceive({
    goal: plan.goal,
    page: run.page,
    facts,
    candidates,
    history: attemptHistory,
    values: plan.values ?? [],
    files: plan.files,
    goalAllowsDestructive: DESTRUCTIVE_RE.test(plan.goal),
    doNotSubmit,
    notes: plan.notes,
    instructions: run.activePlan().instructions,
  });
  await notePressCounts(policy, plan.goal, candidates, state);
  run.throwIfAborted();
  run.flushCalls();

  const numericMismatch = ctx.valueGuard.currentMismatch(run.page, plan.values ?? []);
  const decision = decideWithArbiter(perception, facts, candidates, state, plan, {
    doNotSubmit,
    needsVisual,
    pageUrl,
    allActions,
    numericMismatch,
    allowedDomains: options.allowedDomains,
  });
  const top = decision.rankedPreview?.[0];
  run.recorder.metric({
    type: "perceive",
    attempt: run.number,
    step: ctx.step,
    goal_done: perception.goalDone,
    has_blocker: perception.hasBlocker,
    candidates: candidates.length,
    top_key: top?.key ?? null,
    top_score: top?.score ?? decision.score,
    margin: decision.margin,
  });
  return { perception, decision, needsVisual };
}
