/**
 * Layer 3b scoring: one candidate's perception score after the deterministic vetoes and boosts.
 * Rules add to the score in a fixed order; keep it, since the floating point sum depends on it.
 */

import type { ActionCandidate, Page, PerceptionResult, Plan, StepFacts } from "../core/types.ts";
import { isUnrequestedExternal, isUnrequestedMedia } from "./action-risk.ts";
import { allPlanValuesConsumedElsewhere, lookupCachedValue } from "./fill-resolve.ts";
import { otherItem, unrequestedChange } from "./goal-intent.ts";
import { isFinalizingClick, type NumericMismatch } from "./value-guard.ts";

const REMOVE_GOAL_RE = /\b(remove|delete|clear|unassign|revoke|deselect|drop|kick)\b|削除|解除/i;
const AVATAR_REMOVE_RE = /^avatar\b[\s\S]*\b(?:close|remove|delete)\s*$/i;
const ASC_GOAL_RE = /\b(ascending|lowest|cheapest|least expensive)\b|最安/i;
const DESC_GOAL_RE = /\b(descending|highest|most expensive|most recent|newest|latest)\b|最高|最新/i;
const SORT_DIR_LABEL_RE = /set (ascending|descending) direction/i;
const SUBMIT_LABEL_RE = /^(submit|send|送信|送信する)$/i;
const SUBMIT_CONFIRM_RE = /\b(invite|save|submit|confirm|create|update|add|apply|place order)\b/i;

/** Lightweight state view so arbiter.ts compiles independently of AgentState implementation. */
export interface ArbiterStateView {
  valueCache: ReadonlyMap<string, string>;
  revertedFillLabels: ReadonlySet<string>;
  clickedOnce: ReadonlyMap<string, number>;
  silentMutationClicks?: ReadonlySet<string>;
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
  page?: Page;
  numericMismatch?: NumericMismatch | null;
  allowedDomains?: string[] | null;
}

/** What is the same for every candidate of one decision. */
export interface ScoreContext {
  perception: PerceptionResult;
  facts: StepFacts;
  state: ArbiterStateView;
  options: ArbiterOptions;
  searchPending: boolean;
  hasEmptyFill: boolean;
  plan: Plan;
  actionPool: Record<string, unknown>[];
  hasNumericMismatch: boolean;
}

interface Scored {
  candidate: ActionCandidate;
  raw: Record<string, unknown>;
  kind: string;
  label: string;
  pageUrl: string;
  clickKey: string;
  fails: number;
  /** How many presses the goal asks for, and how many were made. */
  asked: number;
  made: number;
  /** While the goal still asks for more presses of this control, pressing it again is not a repeat to avoid. */
  counting: boolean;
}

function describeCandidate(candidate: ActionCandidate, { state, options }: ScoreContext): Scored {
  const raw = candidate.raw;
  const kind = String(raw.kind ?? "");
  const label = String(raw.label ?? "");
  const pageUrl = options.pageUrl ?? "";
  const clickKey = `${pageUrl}|${candidate.sig}`;
  const fails = candidate.failCount ?? state.noEffectCount.get(candidate.sig) ?? 0;
  const [asked, made] = [state.pressCounts?.get(label) ?? 0, state.presses?.get(candidate.sig) ?? 0];
  const counting = kind === "click" && made < asked;
  return { candidate, raw, kind, label, pageUrl, clickKey, fails, asked, made, counting };
}

/** Vetoes that no later boost can outweigh, then the penalties for leaving the goal or the site. */
function applyVetoes(start: number, one: Scored, ctx: ScoreContext): number {
  const { candidate, raw, kind, label, asked, made, counting } = one;
  const { state, options, perception } = ctx;
  const goal = ctx.plan.goal;
  let score = start;
  if (state.cycles.vetoed.has(candidate.sig) && !counting) score -= 8.0;
  if (state.walledSigs?.has(candidate.sig)) score -= 8.0;
  // Never press more often than the goal asks: a press is not undone.
  if (kind === "click" && asked && made >= asked) score -= 8.0;
  if (kind === "click" && (unrequestedChange(label, goal) || otherItem(label, goal))) score -= 8.0;
  if (kind === "click" && (raw.token_remove || AVATAR_REMOVE_RE.test(label.trim())) && !REMOVE_GOAL_RE.test(goal)) {
    score -= 8.0;
  }
  if (isUnrequestedExternal(raw, goal, options.allowedDomains)) score -= 2.0;
  if (isUnrequestedMedia(raw, goal)) score -= 2.0;

  const dest = perception.destructive.get(candidate.key) ?? 0;
  if (options.doNotSubmit && (dest >= 0.5 || (kind === "click" && SUBMIT_LABEL_RE.test(label.trim())))) {
    score -= 8.0;
  } else if (dest >= 0.6) {
    score -= 5.0;
  }
  return score;
}

/** Penalties for a field that reverted or an action that had no effect, or whose value is already there. */
function applyNoEffect(start: number, one: Scored, ctx: ScoreContext): number {
  const { candidate, raw, kind, label, pageUrl, fails, counting } = one;
  const { state, plan, actionPool } = ctx;
  let score = start;
  if (kind === "fill" && (candidate.revertedOnBlur || state.revertedFillLabels.has(label))) score -= 6.0;
  if (fails > 0 && !counting) score -= 2.5 * fails;

  if (kind === "fill") {
    const desired = lookupCachedValue(state.valueCache, pageUrl, raw);
    if (desired !== null && String(raw.value ?? "").trim() === desired) score -= 4.0;
    else if (!String(raw.value ?? "").trim() && allPlanValuesConsumedElsewhere(raw, plan, actionPool)) score -= 3.0;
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
  return score;
}

function applySearchAndSort(start: number, one: Scored, ctx: ScoreContext): number {
  const { kind, label, pageUrl } = one;
  const { facts, state, searchPending } = ctx;
  let score = start;
  if (searchPending && kind === "click") {
    if (/find|search/i.test(label)) score += 2.5;
    if (/^view\b|^open\b/i.test(label)) score -= 3.0;
  }
  if (facts.needsAscendingToggle && /set ascending direction/i.test(label)) score += 2.5;
  if (kind === "click" && SORT_DIR_LABEL_RE.test(label)) {
    const wantsAsc = ASC_GOAL_RE.test(ctx.plan.goal);
    const wantsDesc = DESC_GOAL_RE.test(ctx.plan.goal);
    if (/set descending direction/i.test(label) && wantsAsc && !wantsDesc) score -= 4.0;
    else if (/set ascending direction/i.test(label) && wantsDesc && !wantsAsc) score -= 4.0;
    if ((state.sortToggleCount?.(pageUrl) ?? 0) >= 2) score -= 5.0;
  }
  return score;
}

/** Choose the pending option before pressing the button that submits it. */
function applyPendingSelects(score: number, one: Scored, ctx: ScoreContext): number {
  const pendingSelects = ctx.facts.pendingSelects;
  if (!pendingSelects?.length) return score;
  if (one.kind === "select") {
    const pending = pendingSelects.find((ps) => ps.sigs.includes(one.candidate.sig));
    if (!pending) return score;
    return score + (pending.sigs.length === 1 ? 2.5 : 1.5);
  }
  return one.kind === "click" && SUBMIT_CONFIRM_RE.test(one.label) ? score - 3.5 : score;
}

const isScrollKind = (kind: string): boolean => kind === "scroll" || kind === "scroll_element";

function applyScrollReversal(score: number, one: Scored, ctx: ScoreContext): number {
  const { raw, kind, label, pageUrl } = one;
  if (!isScrollKind(kind)) return score;
  const delta = Number(raw.delta ?? 0);
  const dir = delta > 0 || /scroll down/i.test(label) ? 1 : delta < 0 || /scroll up/i.test(label) ? -1 : 0;
  const lastDir = ctx.state.lastScrollDir?.get(pageUrl) ?? 0;
  const reversals = ctx.state.scrollReversals?.get(pageUrl) ?? 0;
  if (dir === 0 || lastDir === 0 || dir === lastDir) return score;
  return score - (reversals === 0 ? 1.2 : 3.5 * reversals);
}

function applyRepeatClick(score: number, one: Scored, ctx: ScoreContext): number {
  const { candidate, raw, kind, label, clickKey, counting } = one;
  const isRepeatable =
    isScrollKind(kind) ||
    /^\s*[+−-]\s*$/.test(label) ||
    /\+|increase|decrease|next|prev|scroll/i.test(candidate.judgeText ?? candidate.summary) ||
    Boolean(ctx.state.inPlaceRepeatable?.has(clickKey));
  if (isRepeatable || counting || kind !== "click" || raw.role === "checkbox") return score;
  const clicks = ctx.state.clickedOnce.get(clickKey) ?? 0;
  const isOpenField = /^Open\s+/.test(label);
  if (clicks >= 1 && (!ctx.hasEmptyFill || isOpenField)) return score - 1.8 * clicks;
  return clicks >= 2 ? score - 2.5 * (clicks - 1) : score;
}

export function adjustedScore(candidate: ActionCandidate, ctx: ScoreContext): number {
  const one = describeCandidate(candidate, ctx);
  // Hard vetoes: silent-POST repeat clicks and finalizing clicks during a numeric value mismatch can never be boosted.
  if (one.kind === "click" && ctx.state.silentMutationClicks?.has(one.clickKey)) return -100;
  if (ctx.hasNumericMismatch && isFinalizingClick(one.raw)) return -100;
  let score = ctx.perception.scores.get(candidate.key) ?? 0;
  score = applyVetoes(score, one, ctx);
  score = applyNoEffect(score, one, ctx);
  score = applySearchAndSort(score, one, ctx);
  score = applyPendingSelects(score, one, ctx);
  score = applyScrollReversal(score, one, ctx);
  return applyRepeatClick(score, one, ctx);
}
