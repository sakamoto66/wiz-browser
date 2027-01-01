/** Turns the arbiter's decision into one choice, passes it through the value guard, and runs it. */

import type { ArbiterDecision } from "../core/types.ts";
import { needsValue } from "./attempt.ts";
import { tryAuxNeedsValue } from "./aux-luna.ts";
import { runDoneGate } from "./done-gate.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import { execStep, type LoopContext, recoverStuck, type StepSignal } from "./loop-context.ts";
import type { Judgement } from "./loop-judge.ts";
import type { Observation } from "./loop-observe.ts";
import { BLOCKED, REPEATED_CLICK, STUCK } from "./outcomes.ts";
import { pressAsAsked } from "./press-run.ts";

const confidenceOf = (decision: ArbiterDecision): number => Number((decision.score / 4).toFixed(3));

/** Handles the decisions that are not a plain action. null: `ctx.attempted` or the chosen candidate goes on. */
async function settleDecision(ctx: LoopContext, seen: Observation, judged: Judgement): Promise<StepSignal> {
  const { run, state, options, visCtx } = ctx;
  const { decision, perception, needsVisual } = judged;
  if (decision.kind === "done") {
    const gate = await runDoneGate({
      run,
      state,
      options,
      visCtx,
      needsVisual,
      unseenCanvases: seen.facts.unseenCanvases,
      reason: decision.reason,
    });
    if (gate.beforePage) ctx.prevPage = gate.beforePage;
    if (gate.done) return gate.done;
    return gate.retry ? "next" : null;
  }
  if (decision.kind === "vision_fallback") return recoverStuck(ctx, decision.reason);
  if (decision.kind === "decline") {
    const declined = await ctx.decline.choose();
    run.throwIfAborted();
    if (!declined) {
      const blocked = seen.facts.activeDialog || perception.hasBlocker >= 0.6;
      return run.finish(blocked ? BLOCKED : STUCK, decision.reason);
    }
    ctx.attempted = declined;
    return null;
  }
  if (decision.kind === "needs_value" && decision.candidate?.raw) {
    const raw = decision.candidate.raw;
    const generated = await tryAuxNeedsValue(run, seen.pageUrl, raw, ctx.auxTriedFields);
    if (!generated) return needsValue(run, raw, seen.allActions);
    ctx.attempted = {
      operation: String(raw.kind ?? "FILL").toUpperCase(),
      action: raw,
      text: generated,
      confidence: confidenceOf(decision),
    };
    return null;
  }
  if (decision.kind === "stuck") {
    if (decision.reason !== REPEATED_CLICK) return recoverStuck(ctx, decision.reason);
    run.recorder.event("repeat_refused", { attempt: run.number, step: ctx.step });
    return run.finish(STUCK, REPEATED_CLICK);
  }
  return null;
}

function candidateChoice(decision: ArbiterDecision): ExecuteChoice | null {
  const candidate = decision.candidate;
  if (!candidate) return null;
  return {
    operation: String(candidate.raw.kind ?? "ACT").toUpperCase(),
    action: candidate.raw,
    text: decision.text ?? null,
    confidence: confidenceOf(decision),
  };
}

export async function actOnDecision(ctx: LoopContext, seen: Observation, judged: Judgement): Promise<StepSignal> {
  const { run, state, budget } = ctx;
  const { decision, perception } = judged;
  const settled = await settleDecision(ctx, seen, judged);
  if (settled) return settled;

  ctx.attempted ??= candidateChoice(decision);
  if (!ctx.attempted) return run.finish(STUCK, decision.reason);

  const candidate = decision.candidate ?? null;
  const destructive = candidate ? (perception.destructive.get(candidate.key) ?? 0) : 0;
  const pre = await ctx.valueGuard.guardBeforeExecute(
    run,
    ctx.attempted,
    decision,
    ctx.step,
    seen.pageUrl,
    seen.allActions,
    ctx.auxTriedFields,
    destructive,
    ctx.refuse,
  );
  if (pre.kind === "refused") return "next";
  if (pre.kind === "done") return pre.result;
  const unpivoted = pre.choice === ctx.attempted;
  ctx.attempted = pre.choice;
  if (unpivoted)
    ctx.attempted = {
      ...pre.choice,
      gate: {
        score: decision.score,
        competingLabels: decision.competingCommits,
        competingRefs: decision.competingRefs,
        destructive,
        commitCheckDone: decision.needsCommitCheck === true,
      },
    };
  const sig = candidate && pre.choice.action === candidate.raw ? candidate.sig : actionSig(pre.choice.action);
  const res = await pressAsAsked(run, state, budget, ctx.attempted, sig, (c, s, by) => execStep(ctx, c, s, by));
  if (res.refusedResult) return res.refusedResult;
  run.page = res.page;
  ctx.prevPage = res.before;
  return null;
}
