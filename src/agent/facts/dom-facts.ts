/** Deterministic pre-computed DOM facts for Layer 2 perception and Layer 3 arbiter (Layer 1). */

import type {
  Action,
  ActionCandidate,
  DateFact,
  LastActionDiff,
  NumericTargetFact,
  Page,
  ScrollRegionFact,
  StepFacts,
} from "../../core/types.ts";
import type { Actor } from "../outcomes.ts";
import type { AgentState } from "../state.ts";
import { shownDiff } from "./diff.ts";
import { extractPendingSelects } from "./select-facts.ts";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function monthIndex(word: string): number | null {
  const idx = MONTHS.indexOf(word.toLowerCase().slice(0, 3));
  return idx >= 0 ? idx + 1 : null;
}

const DOC_EXCERPT_JS = `(() => {
  const sh = Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);
  if (sh < 4000) return null;
  const full = document.body?.innerText || '';
  if (full.length < 4000) return null;
  const snippets = [];
  const idx = full.toLowerCase().lastIndexOf('appendix');
  if (idx >= 0) snippets.push(full.slice(idx, idx + 1500));
  snippets.push(full.slice(-1500));
  return snippets.join('\\n---\\n').slice(0, 1200);
})()`;

const DISABLED_SUBMIT_JS = `(() => {
  const SUBMIT_RE = /\\b(submit|order|save|confirm|agree|accept|continue|place|proceed|finish|apply|send|next)\\b/i;
  const els = [...document.querySelectorAll('button:disabled, input[type="submit"]:disabled, [role="button"][aria-disabled="true"]')];
  return els.some((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden') return false;
    if (el.tagName === 'INPUT' && el.type === 'submit') return true;
    const text = [el.getAttribute('aria-label'), el.textContent, el.value].filter(Boolean).join(' ');
    return SUBMIT_RE.test(text);
  });
})()`;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2100) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

function parseGoalDate(goal: string): { year: number; month: number; day: number; iso: string } | null {
  const numeric =
    /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/.exec(goal) ?? /(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日/.exec(goal);
  if (numeric) {
    const [year, month, day] = [Number(numeric[1]), Number(numeric[2]), Number(numeric[3])];
    const iso = toIsoDate(year, month, day);
    if (iso) return { year, month, day, iso };
  }
  const us = /\b([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(goal);
  if (us) {
    const [month, day, year] = [monthIndex(us[1]), Number(us[2]), Number(us[3])];
    const iso = month ? toIsoDate(year, month, day) : null;
    if (iso && month) return { year, month, day, iso };
  }
  const dmy = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})\b/i.exec(goal);
  if (dmy) {
    const [day, month, year] = [Number(dmy[1]), monthIndex(dmy[2]), Number(dmy[3])];
    const iso = month ? toIsoDate(year, month, day) : null;
    if (iso && month) return { year, month, day, iso };
  }
  return null;
}

type DateOrder = "ymd" | "dmy" | "mdy" | "jp";

function detectDateFormat(
  placeholder: string,
  pattern: string,
): { order: DateOrder; sep: string; twoDigitYear: boolean } | null {
  const hint = `${placeholder} ${pattern}`;
  if (/yyyy\s*年\s*mm\s*月\s*dd\s*日/i.test(hint)) return { order: "jp", sep: "", twoDigitYear: false };
  const ymd = /yyyy([-/.])mm?\1dd?/i.exec(hint) ?? /\\d\{4\}([-/.])\\d\{1,2\}/.exec(hint);
  if (ymd) return { order: "ymd", sep: ymd[1] ?? "-", twoDigitYear: false };
  const dmy = /dd?([-/.])mm?\1(yyyy|yy)/i.exec(hint);
  if (dmy) return { order: "dmy", sep: dmy[1], twoDigitYear: dmy[2].toLowerCase() === "yy" };
  const mdy = /mm?([-/.])dd?\1(yyyy|yy)/i.exec(hint);
  if (mdy) return { order: "mdy", sep: mdy[1], twoDigitYear: mdy[2].toLowerCase() === "yy" };
  return null;
}

function formatDateForField(
  target: { year: number; month: number; day: number },
  fmt: { order: DateOrder; sep: string; twoDigitYear: boolean },
): string {
  const y = fmt.twoDigitYear ? pad2(target.year % 100) : String(target.year).padStart(4, "0");
  const m = pad2(target.month);
  const d = pad2(target.day);
  if (fmt.order === "jp") return `${target.year}年${target.month}月${target.day}日`;
  if (fmt.order === "ymd") return `${y}${fmt.sep}${m}${fmt.sep}${d}`;
  if (fmt.order === "dmy") return `${d}${fmt.sep}${m}${fmt.sep}${y}`;
  return `${m}${fmt.sep}${d}${fmt.sep}${y}`;
}

function parseFieldDateValue(raw: string, preferredOrder: DateOrder | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(trimmed);
  if (iso) return toIsoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const jp = /^(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日$/.exec(trimmed);
  if (jp) return toIsoDate(Number(jp[1]), Number(jp[2]), Number(jp[3]));
  const num = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{2}|\d{4})$/.exec(trimmed);
  if (num) {
    const a = Number(num[1]);
    const b = Number(num[3]);
    const rawYear = Number(num[4]);
    const year = num[4].length === 2 ? 2000 + rawYear : rawYear;
    if (preferredOrder === "dmy") return toIsoDate(year, b, a);
    if (preferredOrder === "mdy") return toIsoDate(year, a, b);
    if (a > 12) return toIsoDate(year, b, a);
    if (b > 12) return toIsoDate(year, a, b);
    return toIsoDate(year, a, b);
  }
  const word = parseGoalDate(trimmed);
  return word?.iso ?? null;
}

/** Strict sign-in gate detection: ignores decoy password inputs inside dense booking forms with selects. */
export function isStrictSignInGate(page: Page): boolean {
  if (page.status?.kind !== "sign_in") return false;
  const actions = (page.actions ?? []) as Action[];
  const titleSignIn = /\bsign in\b|\blog in\b|\blogin\b/i.test(String(page.title ?? ""));
  const hasPasswordSubmit = actions.some((a) => a.password_submit === true);
  const hasSelect = actions.some((a) => a.kind === "select");
  if (hasSelect && !titleSignIn && !hasPasswordSubmit) return false;
  const buttonSignIn = actions.some(
    (a) =>
      a.kind === "click" &&
      (a.password_submit === true || /^(sign in|log in|login|continue to sign in)/i.test(String(a.label ?? "").trim())),
  );
  const textSignIn = /\bsign in to\b|\blog in to\b/i.test(String(page.text ?? ""));
  return titleSignIn || buttonSignIn || textSignIn;
}

function makeNumeric(current: number, target: number): NumericTargetFact {
  const delta = Number((target - current).toFixed(2));
  const targetReached = current === target;
  const direction: NumericTargetFact["direction"] = targetReached ? "exact" : delta > 0 ? "up" : "down";
  return { kind: "quantity", current, target, delta, targetReached, direction };
}

/** The quantity the goal asks for beside the one in the quantity field. */
export function extractNumericTarget(goal: string, actions: Action[]): NumericTargetFact | undefined {
  const qtyGoal = /\b(?:quantity|qty)\s+(?:to\s+)?(\d+)\b/i.exec(goal);
  if (qtyGoal) {
    const qtyInput = actions.find((a) => a.kind === "fill" && /quantity|qty/i.test(String(a.label ?? "")));
    const rawQty = String(qtyInput?.value ?? "").trim();
    if (qtyInput && /^\d+$/.test(rawQty)) {
      return makeNumeric(Number(rawQty), Number(qtyGoal[1]));
    }
  }

  return undefined;
}

/** Extracts date format hints and compares date input values against any date in the goal. */
export function extractDateFacts(goal: string, actions: Action[]): DateFact[] | undefined {
  const goalDate = parseGoalDate(goal);
  const out: DateFact[] = [];
  for (const action of actions) {
    if (action.kind !== "fill") continue;
    if (/password|passwd|パスワード/i.test([action.role, action.type, action.label].filter(Boolean).join(" ")))
      continue;
    const label = String(action.label ?? "");
    const placeholder = action.placeholder ? String(action.placeholder) : undefined;
    const pattern = action.pattern ? String(action.pattern) : undefined;
    const fmt = detectDateFormat(placeholder ?? "", pattern ?? "");
    const looksLikeDate =
      Boolean(fmt) || /\bdate\b|birth|dob|check[- ]?in|check[- ]?out|arrival|departure/i.test(label);
    if (!looksLikeDate || (!placeholder && !pattern && !goalDate)) continue;

    const currentStr = String(action.value ?? "").trim();
    const parsedCurrentIso = parseFieldDateValue(currentStr, fmt?.order ?? null);
    const formattedTarget = goalDate && fmt ? formatDateForField(goalDate, fmt) : null;
    let diffDays: number | null = null;
    if (parsedCurrentIso && goalDate) {
      const cMs = Date.parse(`${parsedCurrentIso}T00:00:00Z`);
      const tMs = Date.parse(`${goalDate.iso}T00:00:00Z`);
      if (Number.isFinite(cMs) && Number.isFinite(tMs)) {
        diffDays = Math.round((tMs - cMs) / 86_400_000);
      }
    }
    const matchesGoal = Boolean(
      goalDate && parsedCurrentIso === goalDate.iso && (!formattedTarget || currentStr === formattedTarget),
    );
    out.push({
      fieldLabel: label,
      ...(placeholder ? { placeholder } : {}),
      ...(pattern ? { pattern } : {}),
      parsedCurrentIso,
      targetIso: goalDate?.iso ?? null,
      formattedTarget,
      diffDays,
      matchesGoal,
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Deduplicates scroll_element actions into one ScrollRegionFact per scrollable container. */
export function extractScrollRegions(actions: Action[]): ScrollRegionFact[] {
  const byRegion = new Map<string, ScrollRegionFact>();
  for (const action of actions) {
    if (action.kind !== "scroll_element") continue;
    const groupKey = String(action.scroll_id ?? action.node ?? action.id ?? "");
    const ts = action.target_state as { scrollTop?: number; scrollHeight?: number; clientHeight?: number } | undefined;
    const remainingBelowPx = ts
      ? Math.max(0, Math.round(Number(ts.scrollHeight ?? 0) - Number(ts.scrollTop ?? 0) - Number(ts.clientHeight ?? 0)))
      : Number(action.delta ?? 0) > 0
        ? 560
        : 0;
    const atBottom = remainingBelowPx <= 1;
    const id = String(action.id ?? groupKey);
    const existing = byRegion.get(groupKey);
    if (!existing || (Number(action.delta ?? 0) > 0 && !atBottom)) {
      byRegion.set(groupKey, { id, remainingBelowPx, atBottom });
    }
  }
  return [...byRegion.values()];
}

export interface ExtractDomFactsOptions {
  page: Page;
  goal: string;
  candidates: ActionCandidate[];
  state: AgentState;
  actor?: Pick<Actor, "evaluate">;
  lastActionDiff?: LastActionDiff;
  serviceFacts?: string[];
}

/** Extracts deterministic StepFacts from the observed page, candidates, and agent state. */
export async function extractDomFacts(options: ExtractDomFactsOptions): Promise<StepFacts> {
  const { page, goal, candidates, state, actor, lastActionDiff, serviceFacts } = options;
  const actions = (page.actions ?? []) as Action[];
  const scrollRegions = extractScrollRegions(actions);
  const contentScrollRegions = extractScrollRegions(actions.filter((a) => !a.nav_region));
  const hasScrollBelow = contentScrollRegions.some((r) => !r.atBottom);

  let disabledSubmitWithScroll =
    hasScrollBelow &&
    actions.some(
      (a) => a.disabled === true && /submit|order|save|confirm|next|continue|place/i.test(String(a.label ?? "")),
    );
  if (!disabledSubmitWithScroll && hasScrollBelow && actor?.evaluate) {
    try {
      disabledSubmitWithScroll = Boolean(await actor.evaluate(DISABLED_SUBMIT_JS));
    } catch {
      disabledSubmitWithScroll = false;
    }
  }

  let documentBottomExcerpt: string | undefined;
  const scrollHeight = Number(page.scroll?.height ?? 0);
  if (scrollHeight >= 4000 && /appendix|bottom|end of the document/i.test(goal) && actor?.evaluate) {
    try {
      const excerpt = await actor.evaluate(DOC_EXCERPT_JS);
      if (typeof excerpt === "string" && excerpt.trim()) documentBottomExcerpt = excerpt;
    } catch {
      documentBottomExcerpt = undefined;
    }
  }

  const numericTarget = extractNumericTarget(goal, actions);
  const dateFacts = extractDateFacts(goal, actions);
  const activeDialog = page.status?.kind === "dialog";
  const pendingSelects = extractPendingSelects(goal, actions, activeDialog);
  const askedPresses = state.pressFacts();
  const needsReviewsTab =
    /\breview/i.test(goal) &&
    !state.reviewsScanned &&
    candidates.some((c) => c.raw.kind === "click" && /\breviews?\b/i.test(String(c.raw.label ?? "")));
  const needsAscendingToggle =
    /\b(ascending|lowest|cheapest|least expensive)\b/i.test(goal) &&
    state.sortToggleCount(String(page.url ?? "")) < 2 &&
    candidates.some((c) => /set ascending direction/i.test(String(c.raw.label ?? "")));

  return {
    activeDialog,
    signInGate: isStrictSignInGate(page),
    unseenCanvases: Number(page.status?.unseen?.canvases ?? 0),
    unseenFrames: Number(page.status?.unseen?.frames ?? 0),
    tabsCount: page.tabs?.count ?? 1,
    offscreenBelowPx: Math.max(0, Math.round(scrollHeight - Number(page.scroll?.y ?? 0) - Number(page.h ?? 0))),
    disabledSubmitWithScroll,
    scrollRegions,
    unsubmittedSearch: state.searchBoxFilled && !state.searchSubmitted,
    revertedOnBlurFields: [...state.revertedFillLabels],
    ...(numericTarget ? { numericTarget } : {}),
    ...(dateFacts ? { dateFacts } : {}),
    ...(pendingSelects ? { pendingSelects } : {}),
    ...(documentBottomExcerpt ? { documentBottomExcerpt } : {}),
    ...(state.signInBlockedUrls.size > 0 ? { signInBlockedUrls: [...state.signInBlockedUrls] } : {}),
    ...(lastActionDiff ? { lastActionDiff: shownDiff(lastActionDiff) } : {}),
    ...(state.reviewsScanned || state.ordersScanned ? { allSectionPagesScanned: true } : {}),
    ...(needsReviewsTab ? { needsReviewsTab } : {}),
    ...(needsAscendingToggle ? { needsAscendingToggle } : {}),
    ...(serviceFacts?.length ? { serviceFacts } : {}),
    ...(askedPresses.length ? { askedPresses } : {}),
  };
}
