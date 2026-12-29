/**
 * Layer 3b: Pure deterministic policy arbiter.
 * Applies done gates, destructive/doNotSubmit/blur-revert/no-effect/repeat vetoes,
 * search & ascending boosts, Vision trigger, viability floor, and fill value resolution.
 */

import type { ActionCandidate, ArbiterDecision, PerceptionResult, Plan, StepFacts } from "../core/types.ts";
import { otherItem, unrequestedChange } from "./goal-intent.ts";

const REMOVE_GOAL_RE = /\b(remove|delete|clear|unassign|revoke|deselect|drop|kick)\b|削除|解除/i;
const AVATAR_REMOVE_RE = /^avatar\b[\s\S]*\b(?:close|remove|delete)\s*$/i;
const ASC_GOAL_RE = /\b(ascending|lowest|cheapest|least expensive)\b|最安/i;
const DESC_GOAL_RE = /\b(descending|highest|most expensive|most recent|newest|latest)\b|最高|最新/i;
const SORT_DIR_LABEL_RE = /set (ascending|descending) direction/i;
const SUBMIT_CONFIRM_RE = /\b(invite|save|submit|confirm|create|update|add|apply|place order)\b/i;

/** Lightweight state view so arbiter.ts compiles independently of AgentState implementation. */
export interface ArbiterStateView {
  valueCache: ReadonlyMap<string, string>;
  revertedFillLabels: ReadonlySet<string>;
  clickedOnce: ReadonlyMap<string, number>;
  inPlaceRepeatable?: ReadonlySet<string>;
  noEffectCount: ReadonlyMap<string, number>;
  walledSigs?: ReadonlySet<string>;
  pressCounts?: ReadonlyMap<string, number>;
  presses?: ReadonlyMap<string, number>;
  cycles: { readonly vetoed: ReadonlySet<string> };
  sortToggleCount?: (url: string) => number;
  lastScrollDir?: ReadonlyMap<string, number>;
  scrollReversals?: ReadonlyMap<string, number>;
  searchBoxFilled: boolean;
  searchSubmitted: boolean;
}

export interface ArbiterOptions {
  doNotSubmit?: boolean;
  needsVisual?: boolean;
  pageUrl?: string;
  allActions?: Record<string, unknown>[];
}

function lookupCachedValue(
  cache: ReadonlyMap<string, string>,
  pageUrl: string,
  raw: Record<string, unknown>,
): string | null {
  const label = String(raw.label ?? "");
  const placeholder = String(raw.placeholder ?? "");
  for (const key of [`${pageUrl}|${label}`, `${label}|${placeholder}`, label]) {
    const found = cache.get(key);
    if (found !== undefined) return found;
  }
  return null;
}

function isSearchFieldAction(raw: Record<string, unknown>): boolean {
  return (
    raw.role === "searchbox" || /\bsearch\b|検索/i.test(`${String(raw.label ?? "")} ${String(raw.placeholder ?? "")}`)
  );
}

function resolveFillText(
  perception: PerceptionResult,
  candidate: ActionCandidate,
  state: ArbiterStateView,
  plan: Plan,
  pageUrl: string,
  actionPool: Record<string, unknown>[],
): string | null {
  if (perception.fillValue !== null && perception.fillValue !== undefined) return perception.fillValue;
  const cached = lookupCachedValue(state.valueCache, pageUrl, candidate.raw);
  if (cached !== null) return cached;
  const labelLower = String(candidate.raw.label ?? "")
    .trim()
    .toLowerCase();
  const phLower = String(candidate.raw.placeholder ?? "")
    .trim()
    .toLowerCase();
  if (labelLower) {
    const exact = plan.values.find((v) => v.label.trim().toLowerCase() === labelLower);
    if (exact) return exact.value;
  }
  if (phLower) {
    const byPh = plan.values.find((v) => v.label.trim().toLowerCase() === phLower);
    if (byPh) return byPh.value;
  }
  const fieldText = `${labelLower} ${phLower}`.trim();
  if (fieldText) {
    const partial = plan.values.filter((v) => {
      const vl = v.label.trim().toLowerCase();
      return vl.length >= 3 && (fieldText.includes(vl) || (labelLower.length >= 3 && vl.includes(labelLower)));
    });
    if (partial.length === 1) return partial[0].value;
  }
  // Single unfilled non-search field + single unused plan value fallback (e.g. "What's on your mind?" textarea).
  if (!isSearchFieldAction(candidate.raw) && !String(candidate.raw.value ?? "").trim() && plan.values.length > 0) {
    const unfilledNonSearch = actionPool.filter(
      (a) => a.kind === "fill" && !isSearchFieldAction(a) && !String(a.value ?? "").trim(),
    );
    const usedValues = new Set<string>([
      ...state.valueCache.values(),
      ...actionPool.filter((a) => a.kind === "fill").map((a) => String(a.value ?? "").trim()),
    ]);
    const unused = plan.values.filter((v) => v.value.trim() && !usedValues.has(v.value.trim()));
    if (unfilledNonSearch.length === 1 && unused.length === 1) return unused[0].value;
  }
  return null;
}

function adjustedScore(
  candidate: ActionCandidate,
  perception: PerceptionResult,
  facts: StepFacts,
  state: ArbiterStateView,
  options: ArbiterOptions,
  searchPending: boolean,
  hasEmptyFill: boolean,
  goal: string,
): number {
  const raw = candidate.raw;
  const kind = String(raw.kind ?? "");
  const label = String(raw.label ?? "");
  const pageUrl = options.pageUrl ?? "";
  let score = perception.scores.get(candidate.key) ?? 0;
  const fails = candidate.failCount ?? state.noEffectCount.get(candidate.sig) ?? 0;
  const [asked, made] = [state.pressCounts?.get(label) ?? 0, state.presses?.get(candidate.sig) ?? 0];
  // While the goal still asks for more presses of this control, pressing it again is not a repeat to avoid.
  const counting = kind === "click" && made < asked;
  // Vetoes that no boost below can outweigh.
  if (state.cycles.vetoed.has(candidate.sig) && !counting) score -= 8.0;
  if (state.walledSigs?.has(candidate.sig)) score -= 8.0;
  // Never press more often than the goal asks: a press is not undone.
  if (kind === "click" && asked && made >= asked) score -= 8.0;
  if (kind === "click" && (unrequestedChange(label, goal) || otherItem(label, goal))) score -= 8.0;
  if (kind === "click" && (raw.token_remove || AVATAR_REMOVE_RE.test(label.trim())) && !REMOVE_GOAL_RE.test(goal)) {
    score -= 8.0;
  }

  const dest = perception.destructive.get(candidate.key) ?? 0;
  if (options.doNotSubmit && (dest >= 0.5 || (kind === "click" && /^(submit|send)$/i.test(label.trim())))) {
    score -= 8.0;
  } else if (dest >= 0.6) {
    score -= 5.0;
  }

  if (kind === "fill" && (candidate.revertedOnBlur || state.revertedFillLabels.has(label))) score -= 6.0;
  if (fails > 0 && !counting) score -= 2.5 * fails;

  if (kind === "fill") {
    const desired = lookupCachedValue(state.valueCache, pageUrl, raw);
    if (desired !== null && String(raw.value ?? "").trim() === desired) score -= 4.0;
  }
  if (kind === "select") {
    const opt = label.split(" → ").pop()?.trim() ?? "";
    if (
      opt &&
      String(raw.current_value ?? "")
        .trim()
        .toLowerCase() === opt.toLowerCase()
    )
      score -= 4.0;
  }
  if (searchPending && kind === "click") {
    if (/find|search/i.test(label)) score += 2.5;
    if (/^view\b|^open\b/i.test(label)) score -= 3.0;
  }
  if (facts.needsAscendingToggle && /set ascending direction/i.test(label)) score += 2.5;
  if (kind === "click" && SORT_DIR_LABEL_RE.test(label)) {
    const wantsAsc = ASC_GOAL_RE.test(goal);
    const wantsDesc = DESC_GOAL_RE.test(goal);
    if (/set descending direction/i.test(label) && wantsAsc && !wantsDesc) score -= 4.0;
    else if (/set ascending direction/i.test(label) && wantsDesc && !wantsAsc) score -= 4.0;
    if ((state.sortToggleCount?.(pageUrl) ?? 0) >= 2) score -= 5.0;
  }
  if (facts.numericTarget && !facts.numericTarget.targetReached && /save|place order|confirm/i.test(label)) {
    score -= 3.5;
  }
  if (facts.pendingSelects?.length) {
    if (kind === "select") {
      const pending = facts.pendingSelects.find((ps) => ps.sigs.includes(candidate.sig));
      if (pending) score += pending.sigs.length === 1 ? 2.5 : 1.5;
    } else if (kind === "click" && SUBMIT_CONFIRM_RE.test(label)) {
      score -= 3.5;
    }
  }
  const isScroll = kind === "scroll" || kind === "scroll_element";
  if (isScroll) {
    const delta = Number(raw.delta ?? 0);
    const dir = delta > 0 || /scroll down/i.test(label) ? 1 : delta < 0 || /scroll up/i.test(label) ? -1 : 0;
    const lastDir = state.lastScrollDir?.get(pageUrl) ?? 0;
    const reversals = state.scrollReversals?.get(pageUrl) ?? 0;
    if (dir !== 0 && lastDir !== 0 && dir !== lastDir) {
      score -= reversals === 0 ? 1.2 : 3.5 * reversals;
    }
  }
  const clickKey = `${pageUrl}|${candidate.sig}`;
  const isRepeatable =
    isScroll ||
    /^\s*[+−-]\s*$/.test(label) ||
    /\+|increase|decrease|next|prev|scroll/i.test(candidate.summary) ||
    Boolean(state.inPlaceRepeatable?.has(clickKey));
  if (!isRepeatable && !counting && kind === "click" && raw.role !== "checkbox") {
    const clicks = state.clickedOnce.get(clickKey) ?? 0;
    const isOpenField = /^Open\s+/.test(label);
    if (clicks >= 1 && (!hasEmptyFill || isOpenField)) score -= 1.8 * clicks;
    else if (clicks >= 2) score -= 2.5 * (clicks - 1);
  }
  return score;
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
  const pageUrl = options.pageUrl ?? "";
  const numTarget = facts.numericTarget;
  const targetOk = !numTarget || numTarget.targetReached;
  const searchPending = facts.unsubmittedSearch || (state.searchBoxFilled && !state.searchSubmitted);
  const prereqsClear = targetOk && !searchPending && !facts.needsReviewsTab && !facts.needsAscendingToggle;
  const doneThreshold = numTarget ? 0.88 : 0.85;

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
  const ranked = candidates
    .map((candidate) => ({
      candidate,
      score: adjustedScore(candidate, perception, facts, state, options, searchPending, hasEmptyFill, plan.goal),
    }))
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const second = ranked[1];
  const margin = best ? Number((best.score - (second?.score ?? 0)).toFixed(3)) : 0;
  const rankedPreview = ranked.slice(0, 5).map((r) => ({ key: r.candidate.key, score: Number(r.score.toFixed(2)) }));

  if (
    (facts.unseenCanvases > 0 && (!best || best.score < 2.2)) ||
    (options.needsVisual && (!best || best.score < 1.8))
  ) {
    return {
      kind: "vision_fallback",
      score: best?.score ?? 0,
      margin,
      reason:
        facts.unseenCanvases > 0 ? "unseen canvas with low DOM confidence" : "visual goal with low DOM confidence",
      rankedPreview,
    };
  }
  if (!best || best.score < 0.5) {
    const kind = facts.activeDialog || perception.hasBlocker >= 0.6 ? "decline" : "stuck";
    const reason = kind === "decline" ? "blocking dialog with no viable action" : "no viable action above score floor";
    return { kind, score: best?.score ?? 0, margin, reason, rankedPreview };
  }

  const bestKind = String(best.candidate.raw.kind ?? "");
  if (bestKind === "fill") {
    const text = resolveFillText(perception, best.candidate, state, plan, pageUrl, actionPool);
    return text === null
      ? {
          kind: "needs_value",
          candidate: best.candidate,
          score: best.score,
          margin,
          text: null,
          reason: "fill candidate lacks resolved value",
          rankedPreview,
        }
      : {
          kind: "act",
          candidate: best.candidate,
          score: best.score,
          margin,
          text,
          reason: "top scored fill candidate",
          rankedPreview,
        };
  }
  if (bestKind === "upload") {
    const file = perception.uploadFile ?? null;
    return !file
      ? {
          kind: "needs_value",
          candidate: best.candidate,
          score: best.score,
          margin,
          text: null,
          reason: "upload candidate lacks resolved file",
          rankedPreview,
        }
      : {
          kind: "act",
          candidate: best.candidate,
          score: best.score,
          margin,
          text: file,
          reason: "top scored upload candidate",
          rankedPreview,
        };
  }
  return {
    kind: "act",
    candidate: best.candidate,
    score: best.score,
    margin,
    text: null,
    reason: "top scored candidate",
    rankedPreview,
  };
}
