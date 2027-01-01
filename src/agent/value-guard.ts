/**
 * Layer 3 Form-Readiness Contract (Pillar 2):
 * Unifies numeric-value mismatch checks, unused plan.values matching empty form fields,
 * DOM `required` empty fields, and goal-quoted empty body fields before any form submit.
 * Never gives up and submits an incomplete form: pivots directly to filling the missing field
 * (via plan value -> aux_value -> NEEDS_VALUE) or escalates on mismatch.
 */

import { quote } from "../core/format.ts";
import { readDate, readNumber } from "../core/quantity.ts";
import type { Action, ArbiterDecision, Page, Value } from "../core/types.ts";
import { isFinalizingClick, verifyCommitWithJev, verifyExternalNavWithJev } from "./action-risk.ts";
import { type Attempt, needsValue, pauseForHumanGate } from "./attempt.ts";
import { tryAuxNeedsValue } from "./aux-luna.ts";
import type { ExecuteChoice } from "./execute.ts";
import { valueLabelMatchesField } from "./fill-resolve.ts";
import { crossesHumanBoundary, pendingHumanStep } from "./human-gate.ts";
import { type AgentResult, ESCALATE } from "./outcomes.ts";

export { isFinalizingClick };

/** Refused finalizing clicks per attempt before handing a numeric mismatch back to the host. */
const MAX_REFUSALS = 2;

const POSTING_BUTTON_RE = /^(create\b.*|submit\b.*|post|publish)$/i;
const NON_SUBMIT_FILTER_RE = /^(?:search|find|filter|apply\s+filters?|reset\s+filters?|cancel|close)\b/i;
const PASSWORD_FIELD_RE = /password|passwd|パスワード/i;
const SEARCH_FIELD_RE = /\bsearch\b|検索/i;
const BODY_WORD = "(?:body|details?|description|content)";
const BODY_FIELD_RE = new RegExp(`\\b${BODY_WORD}\\b`, "i");
// The goal quotes what the body says: `body "..."`, `post details ask "..."`.
const BODY_QUOTE_RE = new RegExp(`\\b${BODY_WORD}\\b[^"“”]{0,30}["“]([^"”]+)["”]`, "i");

function isEligibleEmptyField(a: Action, submitRegion: unknown): boolean {
  if (a.kind !== "fill") return false;
  if (typeof submitRegion !== "string" || !submitRegion || a.region !== submitRegion) return false;
  if (String(a.value ?? "").trim()) return false;
  if (a.role === "searchbox") return false;
  const desc = [a.role, a.type, a.label, a.placeholder].filter(Boolean).join(" ");
  if (PASSWORD_FIELD_RE.test(desc) || SEARCH_FIELD_RE.test(String(a.label ?? ""))) return false;
  return true;
}

/** The empty body field of the form `action` posts, when the goal quotes what that body says. */
export function emptyBodyField(page: Page, goal: string, action: Action): Action | null {
  if (action.kind !== "click" || !POSTING_BUTTON_RE.test(String(action.label ?? "").trim())) return null;
  if (!BODY_QUOTE_RE.test(goal)) return null;
  return (
    ((page.actions ?? []) as Action[]).find(
      (a) => isEligibleEmptyField(a, action.region) && BODY_FIELD_RE.test(String(a.label ?? "")),
    ) ?? null
  );
}

export interface UnfilledFormField {
  field: Action;
  reason: string;
  suggestedValue?: string;
}

function isFormSubmitClick(action: Action): boolean {
  if (action.kind !== "click") return false;
  const label = String(action.label ?? "").trim();
  if (NON_SUBMIT_FILTER_RE.test(label)) return false;
  return action.change === "form" || POSTING_BUTTON_RE.test(label) || isFinalizingClick(action);
}

/**
 * Checks whether a form submission click has an unfilled prerequisite field in the same form/region:
 * 1) an unused `plan.values` entry matching an empty field,
 * 2) an empty body/description field whose content is quoted in the goal, or
 * 3) an explicitly `required` empty field.
 */
export function findUnfilledFormField(
  page: Page,
  goal: string,
  values: Value[],
  action: Action,
): UnfilledFormField | null {
  if (!isFormSubmitClick(action)) return null;
  const actions = (page.actions ?? []) as Action[];
  const emptyFields = actions.filter((a) => isEligibleEmptyField(a, action.region));
  if (!emptyFields.length) return null;

  // 1. Unused plan value whose label matches an empty field in this form/region.
  const enteredValues = new Set(
    actions
      .filter((a) => a.kind === "fill" || a.kind === "select")
      .map((a) => String((a.kind === "select" ? a.current_value : a.value) ?? "").trim()),
  );
  for (const v of values) {
    const val = v.value.trim();
    if (!val || enteredValues.has(val)) continue;
    // The page may show the value in its own format ("08/01/2026"): a filled field of that very name has it.
    const own = shownUnder(page, labelKey(v.label));
    if (own.source === "field" && own.values.length > 0 && own.values.every((shown) => shown.trim())) continue;
    const match = emptyFields.find((f) => valueLabelMatchesField(v.label, f));
    if (match) {
      return {
        field: match,
        reason: `matches unused plan value ${quote(v.label)}`,
        suggestedValue: v.value,
      };
    }
  }

  // 2. Empty body field when the goal quotes body text.
  const body = emptyBodyField(page, goal, action);
  if (body) {
    const quoted = BODY_QUOTE_RE.exec(goal)?.[1]?.trim();
    return {
      field: body,
      reason: "body text requested by the goal is still empty",
      ...(quoted ? { suggestedValue: quoted } : {}),
    };
  }

  // 3. Explicitly required empty field on a form submit button.
  if (action.change === "form" || POSTING_BUTTON_RE.test(String(action.label ?? "").trim())) {
    const req = emptyFields.find((f) => f.required === true && !f.offscreen);
    if (req) {
      return { field: req, reason: "required field is still empty" };
    }
  }

  return null;
}

export interface NumericMismatch {
  label: string;
  shown: string;
  wanted: string;
  /** Whether the shown value came from a form field (`field`) or heuristic page text (`text`). */
  source: "field" | "text";
}

/**
 * The one reading the commit-blocking check uses. A text with two readings (1.299) keeps the decimal one,
 * so that a second reading never lets a confirm button through (page-facts design §1).
 */
const numbersOf = (text: string): number[] => readNumber(text).values.slice(0, 1);

/** One spelling per field name: case, spaces and a trailing required mark or colon do not make another field. */
export const labelKey = (label: string): string =>
  label
    .replace(/[\s*:：]+$/u, "")
    .trim()
    .toLowerCase();

/** What the page shows under a label: fill/select fields first, else labeled lines of page text. */
function shownUnder(page: Page, key: string): { source: "field" | "text"; values: string[] } {
  const actions = (page.actions ?? []) as Action[];
  const fields: string[] = [];
  for (const a of actions) {
    const kind = String(a.kind ?? "");
    const rawLabel = String(a.label ?? "");
    if (kind === "fill" && labelKey(rawLabel) === key) {
      fields.push(String(a.value ?? ""));
    } else if (kind === "select") {
      const fieldPart = rawLabel.includes(" → ") ? rawLabel.split(" → ")[0] : rawLabel;
      if (labelKey(fieldPart) === key) {
        fields.push(String(a.current_value ?? a.value ?? ""));
      }
    }
  }
  if (fields.length) return { source: "field", values: fields };

  const lines = String(page.text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const texts: string[] = [];
  for (const [i, line] of lines.entries()) {
    const [head, ...rest] = line.split(/[:：]/u);
    if (labelKey(head) !== key) continue;
    texts.push(rest.join(":").trim() || (lines[i + 1] ?? ""));
  }
  return { source: "text", values: texts };
}

/**
 * First host value in `values` that disagrees with what `page` shows under the same label, or null.
 * Numbers keep the one-reading rule above. Dates (page-facts §4) block only when no reading of the
 * shown date is a reading of the wanted date: an a/b/year date shown in the field's own order compares
 * equal under one of its readings, and asserting a mismatch then would stop a correct confirm.
 */
export function findNumericMismatch(page: Page, values: Value[]): NumericMismatch | null {
  if (!values.length) return null;
  const wanted = new Map<string, { label: string; numbers: Map<number, string>; dates: Map<string, string> }>();
  for (const { label, value } of values) {
    const readings = numbersOf(String(value));
    const dates = readDate(String(value));
    if (!readings.length && !dates.length) continue;
    const key = labelKey(label);
    if (!key) continue;
    const entry = wanted.get(key) ?? { label, numbers: new Map<number, string>(), dates: new Map<string, string>() };
    for (const num of readings) entry.numbers.set(num, String(value));
    for (const iso of dates) entry.dates.set(iso, String(value));
    wanted.set(key, entry);
  }
  for (const [key, { label, numbers, dates }] of wanted) {
    const found = shownUnder(page, key);
    if (numbers.size) {
      const shown = found.values.filter((text) => numbersOf(text).length > 0);
      if (shown.length && !shown.some((text) => numbersOf(text).some((num) => numbers.has(num)))) {
        return { label, shown: shown[0], wanted: [...new Set(numbers.values())].join(" or "), source: found.source };
      }
    }
    if (dates.size) {
      const shown = found.values.filter((text) => readDate(text).length > 0);
      const matches = shown.some((text) => readDate(text).some((iso) => dates.has(iso)));
      if (shown.length && !matches) {
        return { label, shown: shown[0], wanted: [...new Set(dates.values())].join(" or "), source: found.source };
      }
    }
  }
  return null;
}

export function formatMismatchDetail(control: string, found: NumericMismatch): string {
  return `${quote(control)} was not pressed: ${quote(found.label)} shows ${found.shown}, but the plan's value is ${found.wanted}`;
}

export type PreExecutionOutcome =
  { kind: "proceed"; choice: ExecuteChoice } | { kind: "refused" } | { kind: "done"; result: AgentResult };

/** Stateful per-attempt guard enforcing numeric consistency and form-readiness on submit clicks. */
export class ValueGuard {
  private refusals = 0;
  private pivotedFields = new Set<string>();

  currentMismatch(page: Page, values: Value[]): NumericMismatch | null {
    return findNumericMismatch(page, values);
  }

  /**
   * Enforces Form-Readiness (pivoting directly to empty required/planned/body fields instead of submitting),
   * numeric mismatch hard-blocks, and Commit Gate verification for borderline Tier 2 commits.
   */
  async guardBeforeExecute(
    run: Attempt,
    choice: ExecuteChoice,
    decision: ArbiterDecision,
    step: number,
    pageUrl: string,
    allActions: Action[],
    auxTriedFields: Set<string>,
    destScore = 0,
    refuse: ((a: Action) => string | null) | null = null,
  ): Promise<PreExecutionOutcome> {
    const action = choice.action;
    const roRefused = refuse?.(action);
    if (roRefused) {
      return { kind: "done", result: run.refuseReadOnly(action.kind, action.label, `read-only: ${roRefused}`) };
    }
    const pendingHuman = pendingHumanStep(run.plan);
    if (pendingHuman && crossesHumanBoundary(run.plan, pendingHuman, action, destScore)) {
      return { kind: "done", result: pauseForHumanGate(run, pendingHuman, "playbook_human_boundary") };
    }

    const unfilled = findUnfilledFormField(run.page, run.plan.goal, run.plan.values ?? [], action);
    if (unfilled) {
      const { field, reason, suggestedValue } = unfilled;
      const fieldKey = `${pageUrl}|${String(field.node ?? "")}|${String(field.label ?? "")}`;
      const detail = `${quote(String(action.label ?? ""))} was not pressed: ${quote(String(field.label ?? ""))} (${reason})`;
      run.recorder.event("value_guard", {
        attempt: run.number,
        label: field.label,
        target: action.label,
        reason,
        refused: true,
        pivot: !this.pivotedFields.has(fieldKey),
      });
      run.pushNote("verify", "VALUE_GUARD", detail);

      // Already pivoted once to this exact field and it is still empty: hand back to the host, never submit empty.
      if (this.pivotedFields.has(fieldKey)) {
        return { kind: "done", result: needsValue(run, field, allActions) };
      }
      this.pivotedFields.add(fieldKey);

      const resolved = suggestedValue ?? (await tryAuxNeedsValue(run, pageUrl, field, auxTriedFields));
      if (!resolved) {
        return { kind: "done", result: needsValue(run, field, allActions) };
      }
      return {
        kind: "proceed",
        choice: {
          operation: "FILL",
          action: field,
          text: resolved,
          confidence: choice.confidence ?? null,
        },
      };
    }

    if (isFinalizingClick(action)) {
      const found = this.currentMismatch(run.page, run.plan.values ?? []);
      if (found) {
        const control = String(action.label ?? "");
        run.recorder.event("value_guard", {
          attempt: run.number,
          label: found.label,
          target: control,
          shown: found.shown,
          wanted: found.wanted,
          refused: true,
        });
        const detail = formatMismatchDetail(control, found);
        // Name the mismatched field so the host's next call may correct it like a `needs_value` field.
        if (this.refusals >= MAX_REFUSALS)
          return {
            kind: "done",
            result: run.finish(ESCALATE, detail, {
              field: { label: found.label, shown: found.shown, wanted: found.wanted, source: found.source },
            }),
          };
        this.refusals += 1;
        run.tacticalHints.push(`${detail}. Change it on the page first before confirming.`);
        run.pushNote(
          "verify",
          "VALUE_GUARD",
          `Not pressed ${quote(control)}: ${found.label} is ${found.shown} (want ${found.wanted})`,
        );
        run.onChange(run.page);
        return { kind: "refused" };
      }
    }

    if (decision.needsExternalCheck && decision.candidate) {
      const extChk = await verifyExternalNavWithJev(run, decision.candidate, step, decision.score);
      if (!extChk.approved && extChk.escalate) return { kind: "done", result: extChk.escalate };
    }

    if (decision.needsCommitCheck && decision.candidate) {
      const chk = await verifyCommitWithJev(
        run,
        decision.candidate,
        step,
        decision.score,
        decision.competingCommits ?? [],
      );
      if (!chk.approved && chk.escalate) return { kind: "done", result: chk.escalate };
    }

    return { kind: "proceed", choice };
  }
}
