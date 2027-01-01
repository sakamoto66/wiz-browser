/**
 * First half of an agent step: facts and candidates (Layer 1), then the shortcuts that act without
 * perception (fast path, Playbook step, deterministic scans).
 */

import type { Action, ActionCandidate, Page, StepFacts } from "../core/types.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "./facts/candidates.ts";
import { computeLastActionDiff } from "./facts/diff.ts";
import { extractDomFacts } from "./facts/dom-facts.ts";
import { runFastPathIfReady } from "./fast-path.ts";
import { asksSeparateJobs } from "./goal-intent.ts";
import { execStep, type LoopContext, reobserve, type StepSignal } from "./loop-context.ts";
import type { AgentResult } from "./outcomes.ts";
import { runPlaybookStepIfReady } from "./playbook-runner.ts";
import { runPrePerceptionScans } from "./scans.ts";

export interface Observation {
  pageUrl: string;
  allActions: Action[];
  usable: ActionCandidate[];
  candidates: ActionCandidate[];
  facts: StepFacts;
}

export async function observeStep(ctx: LoopContext): Promise<Observation> {
  const { run, state, plan, browser, prevPage } = ctx;
  const pageUrl = String(run.page.url ?? "");
  state.cycles.observe(run.page);

  const [diff, allActions] = [computeLastActionDiff(prevPage, run.page), (run.page.actions ?? []) as Action[]];
  const usable = buildAllUsableCandidates(
    allActions,
    plan.goal,
    state.newlyAppearedSigs,
    state.noEffectCount,
    state.revertedFillLabels,
    new Map(state.correctedFillFacts().map((f) => [f.label.trim(), f])),
  );
  const candidates = selectBalancedCandidates(usable, plan.goal, 34);
  const facts = await extractDomFacts({
    page: run.page,
    goal: plan.goal,
    candidates,
    state,
    actor: browser,
    lastActionDiff: prevPage ? diff : undefined,
    serviceFacts: plan.service?.facts,
  });
  run.throwIfAborted();
  return { pageUrl, allActions, usable, candidates, facts };
}

function shortcutSignal(
  ctx: LoopContext,
  r: { done?: AgentResult; handled?: boolean; page?: Page; before?: Page },
): StepSignal {
  if (r.handled && r.page && r.before) [ctx.run.page, ctx.prevPage] = [r.page, r.before];
  return r.done ?? (r.handled ? "next" : null);
}

export async function runShortcuts(ctx: LoopContext, seen: Observation): Promise<StepSignal> {
  const { run, state, options, refuse, policy, plan } = ctx;
  const shared = {
    run,
    state,
    refuse,
    options,
    reobserve: () => reobserve(ctx),
    execStep: (c: Parameters<typeof execStep>[1], sig: string, by: string) => {
      // A playbook step can be followed by a tab switch: a refused switch is not the step that ran.
      ctx.attempted = c;
      return execStep(ctx, c, sig, by);
    },
    onAttemptedChoice: (c: Parameters<typeof execStep>[1]) => {
      ctx.attempted = c;
    },
  };
  const fast = shortcutSignal(
    ctx,
    await runFastPathIfReady({
      ...shared,
      prevPage: ctx.prevPage,
      facts: seen.facts,
      startUrl: ctx.startUrl,
      step: ctx.step,
      separateJobs: () => asksSeparateJobs(policy, plan.goal, state),
    }),
  );
  if (fast) return fast;

  const playbook = shortcutSignal(ctx, await runPlaybookStepIfReady(shared));
  if (playbook) return playbook;

  const observed = run.page;
  const scan = await runPrePerceptionScans(run, state, ctx.step, options, refuse);
  if (scan && "done" in scan) return scan.done;
  if (scan?.reobserve) {
    await reobserve(ctx);
    return "next";
  }
  // A scan that gave up may have left the browser on another page, where the node of a candidate is another control.
  return run.page === observed ? null : "next";
}
