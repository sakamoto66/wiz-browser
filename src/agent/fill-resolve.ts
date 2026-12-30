/** Deterministic fill-value resolution and field-safety guards (Layer 3b helper). */

import type { ActionCandidate, PerceptionResult, Plan } from "../core/types.ts";

function isSearchFieldAction(raw: Record<string, unknown>): boolean {
  return (
    raw.role === "searchbox" || /\bsearch\b|検索/i.test(`${String(raw.label ?? "")} ${String(raw.placeholder ?? "")}`)
  );
}

function isEmailFieldAction(raw: Record<string, unknown>): boolean {
  if (String(raw.type ?? "").toLowerCase() === "email") return true;
  const label = String(raw.label ?? "").trim();
  // Match "Email" / "E-mail" / "Email address", but not "Username or email address" (which also accepts usernames).
  return /\be-?mail\b/i.test(label) && !/\busername\b/i.test(label);
}

function isPlausibleEmail(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 120 && !/\s/.test(t) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t);
}

export function valueLabelMatchesField(valueLabel: string, raw: Record<string, unknown>): boolean {
  const vl = valueLabel.trim().toLowerCase();
  if (!vl) return false;
  const labelLower = String(raw.label ?? "")
    .trim()
    .toLowerCase();
  const phLower = String(raw.placeholder ?? "")
    .trim()
    .toLowerCase();
  if (vl === labelLower || (phLower && vl === phLower)) return true;
  const fieldText = `${labelLower} ${phLower}`.trim();
  return vl.length >= 3 && (fieldText.includes(vl) || (labelLower.length >= 3 && vl.includes(labelLower)));
}

export function lookupCachedValue(
  cache: ReadonlyMap<string, string>,
  pageUrl: string,
  raw: Record<string, unknown>,
): string | null {
  const label = String(raw.label ?? "");
  const placeholder = String(raw.placeholder ?? "");
  for (const key of [`${pageUrl}|${label}|${placeholder}`, `${pageUrl}|${label}`, `${label}|${placeholder}`, label]) {
    const found = cache.get(key);
    if (found !== undefined) return found;
  }
  return null;
}

/** True when `value` is already typed into a DIFFERENT fill control on this page. */
function valueAlreadyEnteredElsewhere(
  text: string,
  candidateRaw: Record<string, unknown>,
  actionPool: Record<string, unknown>[],
): boolean {
  const target = text.trim();
  if (!target) return false;
  return actionPool.some(
    (a) =>
      a.kind === "fill" &&
      a.node !== candidateRaw.node &&
      String(a.label ?? "") !== String(candidateRaw.label ?? "") &&
      String(a.value ?? "").trim() === target,
  );
}

/** True when every non-empty plan value is already entered in another fill field and does not match this candidate. */
export function allPlanValuesConsumedElsewhere(
  candidateRaw: Record<string, unknown>,
  plan: Plan,
  actionPool: Record<string, unknown>[],
): boolean {
  const nonEmpty = plan.values.filter((v) => v.value.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  if (nonEmpty.some((v) => valueLabelMatchesField(v.label, candidateRaw))) return false;
  return nonEmpty.every((v) => valueAlreadyEnteredElsewhere(v.value, candidateRaw, actionPool));
}

function acceptFillCandidate(
  text: string,
  candidateRaw: Record<string, unknown>,
  plan: Plan,
  actionPool: Record<string, unknown>[],
): boolean {
  if (isEmailFieldAction(candidateRaw) && text.trim().length > 0 && !isPlausibleEmail(text)) {
    return false;
  }
  if (valueAlreadyEnteredElsewhere(text, candidateRaw, actionPool)) {
    const matchesAnyLabel = plan.values.some(
      (v) => v.value.trim() === text.trim() && valueLabelMatchesField(v.label, candidateRaw),
    );
    if (!matchesAnyLabel) return false;
  }
  return true;
}

/** Resolves text for a chosen FILL candidate, guarding against email-type mismatch and cross-field value pollution. */
export function resolveFillText(
  perception: PerceptionResult,
  candidate: ActionCandidate,
  valueCache: ReadonlyMap<string, string>,
  plan: Plan,
  pageUrl: string,
  actionPool: Record<string, unknown>[],
): string | null {
  const raw = candidate.raw;
  if (perception.fillValue !== null && perception.fillValue !== undefined) {
    return acceptFillCandidate(perception.fillValue, raw, plan, actionPool) ? perception.fillValue : null;
  }
  const cached = lookupCachedValue(valueCache, pageUrl, raw);
  if (cached !== null) return cached;

  const labelLower = String(raw.label ?? "")
    .trim()
    .toLowerCase();
  const phLower = String(raw.placeholder ?? "")
    .trim()
    .toLowerCase();
  if (labelLower) {
    const exact = plan.values.find((v) => v.label.trim().toLowerCase() === labelLower);
    if (exact && acceptFillCandidate(exact.value, raw, plan, actionPool)) return exact.value;
  }
  if (phLower) {
    const byPh = plan.values.find((v) => v.label.trim().toLowerCase() === phLower);
    if (byPh && acceptFillCandidate(byPh.value, raw, plan, actionPool)) return byPh.value;
  }
  const fieldText = `${labelLower} ${phLower}`.trim();
  if (fieldText) {
    const partial = plan.values.filter((v) => valueLabelMatchesField(v.label, raw));
    if (partial.length === 1 && acceptFillCandidate(partial[0].value, raw, plan, actionPool)) return partial[0].value;
  }

  // Single unfilled non-search field + single unused plan value fallback (e.g. "What's on your mind?" textarea).
  if (!isSearchFieldAction(raw) && !String(raw.value ?? "").trim() && plan.values.length > 0) {
    const unfilledNonSearch = actionPool.filter(
      (a) => a.kind === "fill" && !isSearchFieldAction(a) && !String(a.value ?? "").trim(),
    );
    const usedValues = new Set<string>([
      ...valueCache.values(),
      ...actionPool.filter((a) => a.kind === "fill").map((a) => String(a.value ?? "").trim()),
    ]);
    const unused = plan.values.filter((v) => v.value.trim() && !usedValues.has(v.value.trim()));
    if (unfilledNonSearch.length === 1 && unused.length === 1) {
      return acceptFillCandidate(unused[0].value, raw, plan, actionPool) ? unused[0].value : null;
    }
  }
  return null;
}
