/**
 * Layer 3b: Pure deterministic policy arbiter.
 * Applies done gates, destructive/doNotSubmit/blur-revert/no-effect/repeat vetoes,
 * search & ascending boosts, Vision trigger, viability floor, and fill value resolution.
 */

import type { ActionCandidate, ArbiterDecision, Page, PerceptionResult, Plan, StepFacts } from "../core/types.ts";
import {
  COMMIT_AUTO_SCORE,
  COMMIT_MARGIN_MIN,
  classifyActionRisk,
  isUnrequestedExternal,
  type RiskTier,
  tierScoreFloor,
} from "./action-risk.ts";
import { type ArbiterOptions, type ArbiterStateView, adjustedScore, type ScoreContext } from "./arbiter-score.ts";
import { resolveFillText } from "./fill-resolve.ts";
import { readsReviews } from "./goal-intent.ts";
import { REPEATED_CLICK } from "./outcomes.ts";
import { compareControlRef, controlRefOf } from "./press-gate.ts";
import { findNumericMismatch } from "./value-guard.ts";

export type { ArbiterOptions, ArbiterStateView };

interface Ranked {
  candidate: ActionCandidate;
  tier: RiskTier;
  score: number;
}

interface Ranking {
  ranked: Ranked[];
  viable: Ranked[];
  best: Ranked | undefined;
  margin: number;
  rankedPreview: { key: string; score: number }[];
}

function rankCandidates(candidates: ActionCandidate[], ctx: ScoreContext): Ranking {
  const ranked = candidates
    .map((candidate) => {
      const tier: RiskTier = classifyActionRisk(candidate.raw);
      return { candidate, tier, score: adjustedScore(candidate, ctx) };
    })
    .sort((a, b) => b.score - a.score);
  const viable = ranked.filter((r) => r.score >= tierScoreFloor(r.tier));
  const best = viable[0] ?? ranked[0];
  const second = viable[0] ? viable[1] : ranked[1];
  const margin = best ? Number((best.score - (second?.score ?? 0)).toFixed(3)) : 0;
  const rankedPreview = ranked.slice(0, 5).map((r) => ({ key: r.candidate.key, score: Number(r.score.toFixed(2)) }));
  return { ranked, viable, best, margin, rankedPreview };
}

/** A click Jev wants that only the silent-POST veto keeps from being pressed again. */
function isRepeatVetoed(candidates: ActionCandidate[], ctx: ScoreContext): boolean {
  const pageUrl = ctx.options.pageUrl ?? "";
  return candidates.some(
    (c) =>
      String(c.raw.kind ?? "") === "click" &&
      (ctx.perception.scores.get(c.key) ?? 0) >= 0.5 &&
      Boolean(ctx.state.silentMutationClicks?.has(`${pageUrl}|${c.sig}`)),
  );
}

/** Why the arbiter does not act on a candidate at all, or null when the top viable one goes on. */
function refuseToAct(candidates: ActionCandidate[], ranking: Ranking, ctx: ScoreContext): ArbiterDecision | null {
  const { viable, best, margin, rankedPreview } = ranking;
  const { facts, options, perception } = ctx;
  const score = best?.score ?? 0;
  if (!viable.length && isRepeatVetoed(candidates, ctx)) {
    return { kind: "stuck", score, margin, reason: REPEATED_CLICK, rankedPreview };
  }
  if (
    (facts.unseenCanvases > 0 && (!viable[0] || viable[0].score < 2.2)) ||
    (options.needsVisual && (!viable[0] || viable[0].score < 1.8))
  ) {
    const reason =
      facts.unseenCanvases > 0 ? "unseen canvas with low DOM confidence" : "visual goal with low DOM confidence";
    return { kind: "vision_fallback", score, margin, reason, rankedPreview };
  }
  if (viable[0]) return null;
  const kind = facts.activeDialog || perception.hasBlocker >= 0.6 ? "decline" : "stuck";
  const reason =
    kind === "decline"
      ? "blocking dialog with no viable action"
      : best && best.tier === 2 && best.score >= 0.5
        ? `mutating action "${String(best.candidate.raw.label ?? best.candidate.key)}" below commit floor (${best.score.toFixed(2)} < ${tierScoreFloor(2)})`
        : "no viable action above score floor";
  return { kind, score, margin, reason, rankedPreview };
}

/**
 * The other Tier 2 commits that score too close to the chosen one, by ControlRef: another row's
 * same-named control is a different control and competes; the same control does not (section 5).
 */
function competingCommitsOf(
  chosen: Ranked,
  ranked: Ranked[],
  pageActions: ActionCandidate["raw"][],
): { labels: string[]; refs: ReturnType<typeof controlRefOf>[] } {
  if (chosen.tier !== 2) return { labels: [], refs: [] };
  const page = { actions: pageActions } as Page;
  const chosenRef = controlRefOf(chosen.candidate.raw, page);
  const hits = ranked.filter((r) => {
    if (r.tier !== 2 || r.score < tierScoreFloor(2) || chosen.score - r.score >= COMMIT_MARGIN_MIN) return false;
    return compareControlRef(chosenRef, controlRefOf(r.candidate.raw, page), pageActions) !== "same";
  });
  return {
    labels: hits.map((r) => String(r.candidate.raw.label ?? r.candidate.key)),
    refs: hits.map((r) => controlRefOf(r.candidate.raw, page)),
  };
}

function decisionFor(chosen: Ranked, ranking: Ranking, ctx: ScoreContext): ArbiterDecision {
  const { perception, state, plan, options, actionPool } = ctx;
  const { margin, rankedPreview } = ranking;
  const base = { candidate: chosen.candidate, score: chosen.score, margin };
  const tail = { rankedPreview, riskTier: chosen.tier };
  const valued = (text: string | null, missing: string, found: string): ArbiterDecision =>
    text === null
      ? { kind: "needs_value", ...base, text: null, reason: missing, ...tail }
      : { kind: "act", ...base, text, reason: found, ...tail };

  const bestKind = String(chosen.candidate.raw.kind ?? "");
  if (bestKind === "fill") {
    const url = options.pageUrl ?? "";
    const text = resolveFillText(perception, chosen.candidate, state.valueCache, plan, url, actionPool);
    return valued(text, "fill candidate lacks resolved value", "top scored fill candidate");
  }
  if (bestKind === "upload") {
    const file = perception.uploadFile || null;
    return valued(file, "upload candidate lacks resolved file", "top scored upload candidate");
  }

  const competing = competingCommitsOf(chosen, ranking.ranked, actionPool);
  const competingCommits = competing.labels;
  const needsCommitCheck = chosen.tier === 2 && (chosen.score < COMMIT_AUTO_SCORE || competingCommits.length > 0);
  const needsExternalCheck = isUnrequestedExternal(chosen.candidate.raw, plan.goal, options.allowedDomains);
  return {
    kind: "act",
    ...base,
    text: null,
    reason: "top scored candidate",
    ...tail,
    ...(needsCommitCheck ? { needsCommitCheck: true } : {}),
    ...(competingCommits.length ? { competingCommits } : {}),
    ...(competing.refs.length ? { competingRefs: competing.refs } : {}),
    ...(needsExternalCheck ? { needsExternalCheck: true } : {}),
  };
}

/** Deterministically decides the next step given Layer 2 perception and Layer 1 facts. */
export function decideWithArbiter(
  perception: PerceptionResult,
  facts: StepFacts,
  candidates: ActionCandidate[],
  state: ArbiterStateView,
  plan: Plan,
  options: ArbiterOptions = {},
): ArbiterDecision {
  const numTarget = facts.numericTarget;
  const valueMismatch =
    options.numericMismatch !== undefined
      ? options.numericMismatch
      : options.page
        ? findNumericMismatch(options.page, plan.values ?? [])
        : null;
  const hasNumericMismatch = Boolean(valueMismatch || (numTarget && !numTarget.targetReached));
  const targetOk = !hasNumericMismatch;
  const searchPending = facts.unsubmittedSearch || (state.searchBoxFilled && !state.searchSubmitted);
  // Writing a review is done without opening the reviews tab, and nothing would clear the flag then.
  const reviewsPending = Boolean(facts.needsReviewsTab) && readsReviews(String(plan.goal ?? ""));
  const prereqsClear = targetOk && !searchPending && !reviewsPending && !facts.needsAscendingToggle;
  const doneThreshold = numTarget || valueMismatch ? 0.88 : 0.85;

  if (prereqsClear && perception.goalDone >= doneThreshold) {
    return {
      kind: "done",
      score: perception.goalDone,
      margin: 0,
      reason: `goal_done=${perception.goalDone.toFixed(2)}`,
    };
  }

  const actionPool = options.allActions ?? candidates.map((c) => c.raw);
  const hasEmptyFill = actionPool.some((a) => a.kind === "fill" && !String(a.value ?? "").trim());
  const ctx: ScoreContext = {
    perception,
    facts,
    state,
    options,
    searchPending,
    hasEmptyFill,
    plan,
    actionPool,
    hasNumericMismatch,
  };
  const ranking = rankCandidates(candidates, ctx);
  return refuseToAct(candidates, ranking, ctx) ?? decisionFor(ranking.viable[0], ranking, ctx);
}
