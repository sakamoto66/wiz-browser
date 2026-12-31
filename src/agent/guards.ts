/** Progress tracking, stuck/looping detectors, page comparison, and attempt stop conditions. */

import type { Action, Decision, HistoryEntry, Page, Value } from "../core/types.ts";
import { ATTEMPT_BUDGET, type Budget, MISSING, STALE, STUCK } from "./outcomes.ts";

/** Executed actions only, in every attempt: not a person's step, self-check, recovery, stop rule, NOT_VISIBLE, or refused stale. */
export function executed(history: HistoryEntry[]): HistoryEntry[] {
  return history.filter(
    (h) => !["human", "answer", "verify", "recovery", "dialog", "stop_if", MISSING, STALE].includes(h.kind),
  );
}

/** Executed actions of one attempt; they count against the budget. */
export function actionsIn(history: HistoryEntry[], attempt: number): HistoryEntry[] {
  return executed(history).filter((h) => (h.attempt ?? 1) === attempt);
}

/** Three entries without progress: unchanged pages, targets Jev could not see, or refused stale choices. */
function stuck(history: HistoryEntry[], attempt = 1): boolean {
  const recent = sinceAnswer(history, attempt).slice(-3);
  return recent.length === 3 && recent.every((s) => s.page_changed === false && s.kind !== "wait" && !s.counted);
}

/** Entries of this attempt after Claude's last answer or a dead-end recovery: restarts the count so Jev can act again. */
function sinceAnswer(history: HistoryEntry[], attempt: number): HistoryEntry[] {
  const notes = ["human", "dialog", "stop_if"];
  const own = history.filter((h) => (h.attempt ?? 1) === attempt && !notes.includes(h.kind));
  let last = -1;
  for (let i = own.length - 1; i >= 0; i--) {
    if (own[i].kind === "answer" || own[i].kind === "recovery") {
      last = i;
      break;
    }
  }
  return own.slice(last + 1);
}

/** v2: back and forth scrolling (three round trips) with nothing else done between. Each scroll changes the page, so stuck() never sees it. */
function looping(history: HistoryEntry[], attempt = 1): boolean {
  const recent = sinceAnswer(history, attempt).slice(-6);
  const scrolls = recent.map((entry) => {
    if (entry.kind === "scroll") {
      if (entry.operation === "SCROLL_DOWN") return { target: "document", direction: "DOWN" };
      if (entry.operation === "SCROLL_UP") return { target: "document", direction: "UP" };
    }
    if (entry.kind === "scroll_element") {
      const match = /^SCROLL_AREA_(\d+)_(UP|DOWN)$/.exec(String(entry.operation));
      if (match) return { target: match[1], direction: match[2] };
    }
    return null;
  });
  return (
    recent.length === 6 &&
    scrolls.every(
      (scroll, i) =>
        scroll !== null &&
        scroll.target === scrolls[0]?.target &&
        (i === 0 || scroll.direction !== scrolls[i - 1]?.direction),
    )
  );
}

const LOOP_ACTION_KINDS = new Set(["click", "hover"]);
const actionKey = (h: HistoryEntry): string => JSON.stringify([h.kind ?? null, h.action ?? null, h.url ?? null]);

/** Three unsure picks in a row on one dropdown: each changes the page, so no other check sees it. */
function guessingSelect(recent: HistoryEntry[]): boolean {
  const field = (h: HistoryEntry) => String(h.action ?? "").split(" → ")[0];
  return (
    recent.length === 3 &&
    recent.every((h) => h.kind === "select" && Number(h.confidence ?? 1) < 0.4 && field(h) === field(recent[0]))
  );
}

/**
 * v2+: repeated click/hover loop with nothing else done between (6 identical actions in a row, or 2 round trips of
 * two alternating actions). Each click may change the page (sort toggle, mini-cart open/close), so stuck() never sees it.
 */
function actionLooping(history: HistoryEntry[], attempt = 1): boolean {
  const own = sinceAnswer(history, attempt);
  if (guessingSelect(own.slice(-3))) return true;
  const last4 = own.slice(-4);
  if (last4.length === 4 && last4.every((h) => !h.counted && LOOP_ACTION_KINDS.has(String(h.kind ?? "")))) {
    const k4 = last4.map(actionKey);
    if (k4[0] !== k4[1] && k4[0] === k4[2] && k4[1] === k4[3]) return true;
  }
  const recent = own.slice(-6);
  if (recent.length < 6 || !recent.every((h) => !h.counted && LOOP_ACTION_KINDS.has(String(h.kind ?? ""))))
    return false;
  const keys = recent.map(actionKey);
  return keys.every((k) => k === keys[0]);
}

const DRIFT_NON_PROGRESS_KINDS = new Set(["click", "hover", "scroll", "scroll_element"]);

/** Five consecutive non-form actions with confidence < 0.5 (score < 2.0/4): hand back to host before burning budget. */
function lowConfidenceDrift(history: HistoryEntry[], attempt = 1): boolean {
  const recent = sinceAnswer(history, attempt)
    .filter((h) => h.kind !== "wait")
    .slice(-5);
  return (
    recent.length === 5 &&
    recent.every(
      (h) =>
        !h.counted &&
        DRIFT_NON_PROGRESS_KINDS.has(String(h.kind ?? "")) &&
        typeof h.confidence === "number" &&
        h.confidence < 0.5,
    )
  );
}

/** Kinds where two consecutive identical no-ops cannot be a stateful counter (unlike local clicks such as Add guest). */
const NOOP_REPEAT_KINDS = new Set(["hover", "scroll", "scroll_element"]);

/** v2: the exact same hover/scroll action ran twice in a row on the same URL without changing the page. */
function repeatedNoEffect(history: HistoryEntry[], attempt = 1): boolean {
  const recent = sinceAnswer(history, attempt).slice(-2);
  if (recent.length < 2) return false;
  if (!recent.every((h) => h.page_changed === false && NOOP_REPEAT_KINDS.has(String(h.kind ?? "")))) return false;
  return actionKey(recent[0]) === actionKey(recent[1]);
}

/** How many frames, canvases, and plugin objects the page has: parts wiz-browser cannot see into. */
function unseenParts(page: Page): number {
  const unseen = (page.status?.unseen ?? {}) as Record<string, number>;
  return (unseen.frames ?? 0) + (unseen.canvases ?? 0) + (unseen.objects ?? 0);
}

/** v2: the needed element was not offered twice in a row, on a page with parts wiz-browser cannot see into. */
function missingInUnseen(history: HistoryEntry[], page: Page, attempt = 1): boolean {
  const recent = sinceAnswer(history, attempt).slice(-2);
  return recent.length === 2 && recent.every((h) => h.kind === MISSING) && unseenParts(page) > 0;
}

/** Markers are JSON values from the page; equal content means the same page. */
function sameMarker(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The same page in the same tab setup, frames, and whole-document text digest. */
export function samePage(a: Page, b: Page): boolean {
  return (
    sameMarker(a.marker, b.marker) &&
    sameMarker(a.tabs ?? null, b.tabs ?? null) &&
    sameMarker(a.frame_markers ?? null, b.frame_markers ?? null) &&
    sameMarker(a.doc_text_sig ?? null, b.doc_text_sig ?? null)
  );
}

function elementCounts(page: { actions?: Action[] }): Map<string, number> {
  const counts = new Map<string, number>();
  for (const action of page.actions ?? []) {
    if (action.kind === "scroll" || action.kind === "scroll_element" || action.kind === "wait") continue;
    const key = `${String(action.kind ?? "")}\0${String(action.role ?? "")}\0${String(action.label ?? "")}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function textLines(page: { text?: unknown }): Set<string> {
  const lines = new Set<string>();
  for (const line of String(page.text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) lines.add(trimmed);
  }
  return lines;
}

/** True when a scroll exposed an element (including duplicate labels) or a text line absent before it. */
export function revealedNewContent(
  before: { actions?: Action[]; text?: unknown },
  after: { actions?: Action[]; text?: unknown },
): boolean {
  const beforeElements = elementCounts(before);
  for (const [key, count] of elementCounts(after)) {
    if (count > (beforeElements.get(key) ?? 0)) return true;
  }
  const beforeLines = textLines(before);
  for (const line of textLines(after)) {
    if (!beforeLines.has(line)) return true;
  }
  return false;
}

/** Why the stuck guards stop the attempt on these entries, or null. */
function stuckReason(history: HistoryEntry[], page: Page, attempt: number): string | null {
  if (stuck(history, attempt)) return "three actions without a page change";
  if (looping(history, attempt)) return "scrolled up and down three times with nothing else done";
  if (actionLooping(history, attempt)) return "repeated the same actions in a loop with nothing else done";
  if (lowConfidenceDrift(history, attempt)) return "five consecutive low-confidence actions without form progress";
  if (repeatedNoEffect(history, attempt)) return "repeated the same action twice without a page change";
  if (missingInUnseen(history, page, attempt)) {
    return "the needed element was not offered twice, and the page has parts wiz-browser cannot see";
  }
  return null;
}

/** What the same call notes after a recovery, or with the action itself before the guards look: it did not end there. */
const SAME_CALL_NOTES = new Set(["AUX_VISUAL_HINT", "AUX_VISUAL_ANSWER", "OFFSCREEN_UPDATE"]);
const wentOn = (h: HistoryEntry | undefined): boolean =>
  String(h?.decided_by ?? "").endsWith(":vision") || SAME_CALL_NOTES.has(String(h?.operation ?? ""));

/**
 * The clicks of this attempt that sent a request, once a stuck guard has ended one of its calls; else none. The
 * history does not say whether such a click showed anything, so after a stop none of them is made again.
 */
export function sentBeforeStop(history: HistoryEntry[], page: Page, attempt: number): HistoryEntry[] {
  const own = history.filter((h) => (h.attempt ?? 1) === attempt);
  const sent = own.filter((h) => h.sent_request === true && (h.kind === "click" || h.kind === "click_box"));
  if (!sent.length) return [];
  const stopped = own.some((_, i) => !wentOn(own[i + 1]) && stuckReason(own.slice(0, i + 1), page, attempt) !== null);
  return stopped ? sent : [];
}

/**
 * Why the attempt stops before Jev is asked again: [outcome, detail], or null to go on. Entries before `answered` are
 * from calls the host has answered since: they count against the budget only.
 */
export function stopReason(
  all: HistoryEntry[],
  page: Page,
  attempt: number,
  budget: Budget,
  decisions: number,
  answered = 0,
): [string, string] | null {
  const reason = stuckReason(all.slice(answered), page, attempt);
  if (reason) return [STUCK, reason];
  const done = actionsIn(all, attempt).length;
  if (done >= budget.maxActions || decisions >= budget.maxDecisions) {
    return [ATTEMPT_BUDGET, `${done} actions, ${decisions} decisions; pass restart: true to start a new attempt`];
  }
  return null;
}

/** All current-page fill/upload fields that still need host values when Jev found no value for one. */
export function missingValue(
  decision: Decision,
  page: Page,
  values: Value[],
): { detail: string; fields: Record<string, unknown>[] } | null {
  const { action } = decision;
  if (!action || (action.kind !== "fill" && action.kind !== "upload") || decision.text !== null) return null;
  const secret = (candidate: Record<string, unknown>): boolean =>
    /password|passwd|パスワード/i.test(
      [candidate.role, candidate.type, candidate.label, candidate.placeholder].filter(Boolean).join(" "),
    );
  const provided = new Set(values.map((value) => value.label.trim().toLocaleLowerCase()));
  const fields = new Map<string, Record<string, unknown>>();
  const add = (candidate: Record<string, unknown>) => {
    if (secret(candidate)) return;
    const label = String(candidate.label ?? "").trim();
    const key = `${candidate.kind}:${label.toLocaleLowerCase()}`;
    if (provided.has(label.toLocaleLowerCase()) && candidate !== action) return;
    const field: Record<string, unknown> = { label: label || null, role: candidate.role ?? null, kind: candidate.kind };
    for (const key of ["placeholder", "pattern"]) if (candidate[key]) field[key] = candidate[key];
    if (candidate === action && "value" in candidate) field.value = candidate.value ?? null;
    fields.set(key, field);
  };
  for (const candidate of (page.actions ?? []) as Record<string, unknown>[]) {
    if (candidate.kind === "fill" || candidate.kind === "upload") add(candidate);
  }
  add(action);
  const list = [...fields.values()];
  const what = action.kind === "upload" ? "file" : "value";
  return {
    detail: `no ${what} from the plan fits this field; provide values for all current-page fields without a matching value`,
    fields: list,
  };
}
