/** Semantic UI zone classification, candidate deduplication, and control-balanced selection (Layer 1). */

import type { Action, ActionCandidate, CorrectedFillFact, ZoneKind } from "../../core/types.ts";
import { actionSig } from "./diff.ts";
import { observedMeta } from "./observed-meta.ts";

const PASSWORD_HINT_RE = /password|passwd|パスワード/i;
const STRUCTURAL_SELECT_RE = /price|position|name|date|relevance|rating|newest|50|20/i;
const STRUCTURAL_SORT_RE = /set (ascending|descending) direction/i;
const MEDIA_GOAL_RE =
  /\b(image|images|photo|photos|picture|pictures|pic|pics|img|jpg|jpeg|png|gif|webp|pdf|download)\b|画像|写真|PDF/i;
const EXTERNAL_GOAL_RE = /\b(external|outside|source|article|website|site|visit)\b|外部/i;
const REMOVE_GOAL_RE = /\b(remove|delete|clear|unassign|revoke|deselect|drop|kick)\b|削除|解除/i;
const STOPWORDS = new Set(
  "the to of in on at by for and or is are was be an as it its this that with from into once then stop go open click press my your our all any can not has have get set make do did does will would should after before when where which who what how".split(
    " ",
  ),
);

function isPasswordField(action: Action): boolean {
  return PASSWORD_HINT_RE.test([action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" "));
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2 && !STOPWORDS.has(w)),
  );
}

function countTokenHits(goalTokens: ReadonlySet<string>, text: string): number {
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  if (!words.length) return 0;
  const wordSet = new Set(words);
  let hits = 0;
  for (const token of goalTokens) {
    if (
      wordSet.has(token) ||
      (token.length >= 4 && words.some((w) => w.length >= 4 && (w.startsWith(token) || token.startsWith(w))))
    ) {
      hits += 1;
    }
  }
  return hits;
}

/** Classifies an observed browser action into one of 9 semantic UI zones. */
export function classifyZone(action: Action): ZoneKind {
  const lbl = String(action.label ?? "").toLowerCase();
  const ctx = String(action.context ?? "").toLowerCase();
  const role = String(action.role ?? "").toLowerCase();
  const region = String(action.region ?? "").toLowerCase();
  const kind = String(action.kind ?? "");

  if ((kind === "fill" && /search/i.test(lbl)) || role === "searchbox") return "HEADER_SEARCH";
  if (kind === "click" && /^(search|open search|go)$/i.test(lbl.trim()) && (role === "button" || /search/i.test(ctx))) {
    return "HEADER_SEARCH";
  }
  if ((kind === "fill" || kind === "select") && /sort by|limiter|show.*per page/i.test(lbl)) return "TOOLBAR_SORT";
  if (/set (ascending|descending) direction|sort by|view as (grid|list)|per page/i.test(lbl)) return "TOOLBAR_SORT";
  if (/^(grid|list)$/i.test(lbl.trim()) && /sort|view|toolbar/i.test(ctx)) return "TOOLBAR_SORT";

  if (
    kind === "fill" ||
    kind === "select" ||
    kind === "upload" ||
    role === "checkbox" ||
    role === "radio" ||
    role === "switch" ||
    role === "spinbutton" ||
    role === "textbox"
  ) {
    return "FORMS_INPUTS";
  }
  if (role === "menuitem" || kind === "hover") return "CATEGORY_MENU";
  if (role === "tab" || /\bpage\b|\bnext\b|\bprevious\b|reviews?\s*\d*/i.test(lbl)) return "PAGINATION_TABS";
  if (
    kind === "click" &&
    /\$\d|\bprice\b|\bcategory\b|\bfilter\b|\bshopping options\b|\bclear all\b|\bunder\b/i.test(`${lbl} ${ctx}`)
  ) {
    return "SIDEBAR_FILTERS";
  }
  if (
    /my account|my orders|view order|reorder|my wish list|wish list|account information|address book|my product reviews/i.test(
      lbl,
    )
  ) {
    return "ACCOUNT_ORDERS";
  }
  if (
    /^footer(?:#|:|$)/.test(region) ||
    /contact us|about us|privacy|customer service|newsletter|advanced search|search terms|orders and returns/i.test(
      `${lbl} ${ctx}`,
    )
  ) {
    return "FOOTER";
  }
  if (/^aside(?:#|:|$)/.test(region)) return "SIDEBAR_FILTERS";
  if (/^nav(?:#|:|$)/.test(region) || /^header(?:#|:|\/nav)/.test(region)) return "CATEGORY_MENU";
  return "MAIN_CONTENT";
}

function formatSummary(
  action: Action,
  newlyRevealed: boolean,
  failCount: number,
  revertedOnBlur: boolean,
  dupIndex?: number,
  observed = true,
  showRow = true,
  corrected?: CorrectedFillFact,
): string {
  const meta: string[] = [];
  if (action.role) meta.push(`role=${String(action.role)}`);
  if (action.ext) meta.push(`ext=${String(action.ext).slice(0, 40)}`);
  if (action.media) meta.push(`media=${String(action.media)}`);
  if (observed) meta.push(...observedMeta(action, showRow));
  if (action.value !== undefined && action.value !== "" && !isPasswordField(action)) {
    meta.push(`val=${JSON.stringify(String(action.value).slice(0, 50))}`);
  }
  if (action.placeholder) meta.push(`ph=${JSON.stringify(String(action.placeholder))}`);
  if (action.pattern) meta.push(`pat=${JSON.stringify(String(action.pattern))}`);
  if (action.checked !== undefined) meta.push(`checked=${String(action.checked)}`);
  if (action.current_value !== undefined && action.current_value !== "") {
    meta.push(`cur=${JSON.stringify(String(action.current_value))}`);
  }
  if (newlyRevealed) meta.push("NEWLY_REVEALED");
  if (action.offscreen) meta.push("offscreen");
  if (dupIndex !== undefined) meta.push(`#${dupIndex}`);
  if (action.context) meta.push(`ctx=${JSON.stringify(String(action.context).slice(0, 60))}`);
  if (failCount > 0) meta.push(`FAILED_${failCount}x`);
  if (revertedOnBlur) meta.push("REVERTED_ON_BLUR_DO_NOT_TYPE");
  // What the field corrected a fill to, so the next fill can put the field right; never a do-not-type mark.
  if (corrected) {
    meta.push(`corrected_from=${JSON.stringify(corrected.typed.slice(0, 50))}`);
    meta.push(`corrected_to=${JSON.stringify(corrected.shown.slice(0, 50))}`);
  }
  if (action.token_remove) meta.push("SELECTED_CHIP_REMOVE");
  if (action.code_editor) meta.push("CODE_EDITOR_REPLACES_ALL");
  const kindLabel = String(action.kind ?? "action").toUpperCase();
  const target = JSON.stringify(action.label ?? action.id ?? "");
  return `${kindLabel} ${target}${meta.length ? ` (${meta.join(", ")})` : ""}`;
}

/** Filters wait / skip links and deduplicates large select dropdowns into usable candidates. */
export function buildAllUsableCandidates(
  actions: Action[],
  goal: string,
  newlyAppearedSigs: ReadonlySet<string> = new Set(),
  noEffectCount: ReadonlyMap<string, number> = new Map(),
  revertedLabels: ReadonlySet<string> = new Set(),
  correctedFills: ReadonlyMap<string, CorrectedFillFact> = new Map(),
): ActionCandidate[] {
  const goalTokens = tokenize(goal);
  const goalLower = goal.toLowerCase();
  const selectSamples = new Map<string, number>();
  const dupTotals = new Map<string, number>();
  const dupKeyOf = (a: Action) => `${String(a.kind ?? "")}|${String(a.role ?? "")}|${String(a.label ?? "")}`;
  for (const a of actions) {
    if (a.kind === "wait" || a.kind === "select" || !a.context) continue;
    const k = dupKeyOf(a);
    dupTotals.set(k, (dupTotals.get(k) ?? 0) + 1);
  }
  // Controls sharing a role and label, by node: a control's own click and hover are one control, not two.
  const sameNameNodes = new Map<string, Set<unknown>>();
  const sameNameKeyOf = (a: Action) => `${String(a.role ?? "")}|${String(a.label ?? "")}`;
  for (const a of actions) {
    if (a.kind === "wait" || a.kind === "select") continue;
    const k = sameNameKeyOf(a);
    let nodes = sameNameNodes.get(k);
    if (!nodes) {
      nodes = new Set();
      sameNameNodes.set(k, nodes);
    }
    nodes.add(a.node ?? a);
  }
  const dupSeen = new Map<string, number>();
  const usable: ActionCandidate[] = [];

  for (const action of actions) {
    if (action.kind === "wait") continue;
    const labelStr = String(action.label ?? "");
    if (/^skip to\b/i.test(labelStr.trim())) continue;

    if (action.kind === "select") {
      const fieldPrefix = labelStr.split(" → ")[0] ?? "";
      const fieldKey = `${String(action.node ?? "")}:${fieldPrefix}`;
      const opt = (labelStr.split(" → ").pop() ?? "").trim().toLowerCase();
      const matchesGoal = (opt.length >= 2 && goalLower.includes(opt)) || [...goalTokens].some((t) => opt.includes(t));
      const structural = STRUCTURAL_SELECT_RE.test(opt);
      const count = selectSamples.get(fieldKey) ?? 0;
      if (!matchesGoal && !structural) {
        if (count >= 2) continue;
        selectSamples.set(fieldKey, count + 1);
      }
    }

    const sig = actionSig(action);
    const newlyRevealed = newlyAppearedSigs.has(sig);
    const failCount = noEffectCount.get(sig) ?? 0;
    const revertedOnBlur = action.kind === "fill" && revertedLabels.has(labelStr.trim());
    const corrected = action.kind === "fill" ? correctedFills.get(labelStr.trim()) : undefined;
    let dupIndex: number | undefined;
    if (action.kind !== "select" && action.context) {
      const dk = dupKeyOf(action);
      if ((dupTotals.get(dk) ?? 0) >= 2) {
        dupIndex = (dupSeen.get(dk) ?? 0) + 1;
        dupSeen.set(dk, dupIndex);
      }
    }
    const showRow = (sameNameNodes.get(sameNameKeyOf(action))?.size ?? 0) >= 2;
    usable.push({
      key: `A${usable.length + 1}`,
      sig,
      zone: classifyZone(action),
      raw: action,
      summary: formatSummary(action, newlyRevealed, failCount, revertedOnBlur, dupIndex, true, showRow, corrected),
      judgeText: formatSummary(action, newlyRevealed, failCount, revertedOnBlur, dupIndex, false, showRow, corrected),
      ...(newlyRevealed ? { newlyRevealed: true } : {}),
      ...(failCount > 0 ? { failCount } : {}),
      ...(revertedOnBlur ? { revertedOnBlur: true } : {}),
      ...(dupIndex !== undefined ? { dupIndex } : {}),
    });
  }

  return usable;
}

function candidatePriority(
  candidate: ActionCandidate,
  goalLower: string,
  goalTokens: ReadonlySet<string>,
  zoneWeights?: Partial<Record<ZoneKind, number>>,
): number {
  const a = candidate.raw;
  const label = String(a.label ?? "");
  const ctx = String(a.context ?? "");
  const labelHits = countTokenHits(goalTokens, label);
  const ctxHits = ctx ? countTokenHits(goalTokens, ctx) : 0;
  const hits = labelHits + ctxHits;

  const roleLower = String(a.role ?? "").toLowerCase();
  const unnamedFallback = Boolean(roleLower) && label.trim().toLowerCase() === roleLower && !ctx.trim();

  let typePriority = 10;
  if (a.kind === "fill") typePriority = 40;
  else if (a.kind === "select") {
    const opt = (label.split(" → ").pop() ?? "").trim().toLowerCase();
    typePriority = opt.length >= 2 && goalLower.includes(opt) ? 50 : -10;
  } else if (a.role === "checkbox" || a.role === "switch" || a.role === "radio" || a.kind === "scroll_element") {
    typePriority = 35;
  } else if (a.kind === "click" && a.role === "button") {
    typePriority = unnamedFallback ? 4 : 30;
  } else if (a.kind === "hover") {
    typePriority = 22;
  } else if (a.kind === "scroll") {
    typePriority = 20;
  } else if (a.kind === "click" && a.role === "link") {
    typePriority = unnamedFallback ? 2 : 12;
  }

  const revealedBoost = candidate.newlyRevealed ? 45 : 0;
  const structuralBoost = STRUCTURAL_SORT_RE.test(label) ? 30 : 0;
  const zoneBoost = (zoneWeights?.[candidate.zone] ?? 0) * 20;
  const blurPenalty = candidate.revertedOnBlur ? -25 : 0;
  const tokenRemovePenalty = a.token_remove && !REMOVE_GOAL_RE.test(goalLower) ? -45 : 0;
  const mediaPenalty = a.media && !MEDIA_GOAL_RE.test(goalLower) ? -12 : 0;
  const extPenalty =
    a.ext && !goalLower.includes(String(a.ext).toLowerCase()) && !EXTERNAL_GOAL_RE.test(goalLower) ? -6 : 0;
  const viewportBias = a.offscreen ? -4 : 4;
  const dupIdx = candidate.dupIndex;
  const dupPosBias =
    dupIdx === undefined
      ? 0
      : (a.offscreen ? -12 : 8) +
        (dupIdx === 1 ? 18 : dupIdx === 2 ? 12 : dupIdx <= 4 ? 6 : a.offscreen && ctxHits === 0 ? -10 : 0);

  return (
    typePriority +
    hits * 14 +
    revealedBoost +
    structuralBoost +
    zoneBoost +
    blurPenalty +
    tokenRemovePenalty +
    mediaPenalty +
    extPenalty +
    viewportBias +
    dupPosBias
  );
}

/** Selects up to `limit` candidates balancing form controls, newly revealed menus, sort icons, and zone weights. */
export function selectBalancedCandidates(
  usable: ActionCandidate[],
  goal: string,
  limit = 34,
  zoneWeights?: Partial<Record<ZoneKind, number>>,
): ActionCandidate[] {
  const goalLower = goal.toLowerCase();
  const goalTokens = tokenize(goal);
  return usable
    .map((candidate, index) => ({
      candidate,
      index,
      priority: candidatePriority(candidate, goalLower, goalTokens, zoneWeights),
    }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .slice(0, limit)
    .map((entry, idx) => ({ ...entry.candidate, key: `A${idx + 1}` }));
}

/** Summarizes each non-empty semantic UI zone for stage-1 Jev zone routing when usable > 34. */
export function summarizeZones(usable: ActionCandidate[]): Partial<Record<ZoneKind, string>> {
  const grouped = new Map<ZoneKind, ActionCandidate[]>();
  for (const candidate of usable) {
    const list = grouped.get(candidate.zone) ?? [];
    list.push(candidate);
    grouped.set(candidate.zone, list);
  }
  const summaries: Partial<Record<ZoneKind, string>> = {};
  for (const [zone, items] of grouped) {
    const samples = items
      .slice(0, 8)
      .map(
        (item) =>
          `${String(item.raw.kind ?? "")}:${String(item.raw.label ?? item.raw.id ?? "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 32)}`,
      )
      .join(", ");
    summaries[zone] = `${items.length} controls (e.g. ${samples})`;
  }
  return summaries;
}
