/**
 * Deterministic numeric-value mismatch guard across all numeric `plan.values` (form fields + labeled page text).
 * Hard-blocks finalizing DOM clicks, Vision `click_box`, and `DONE` while any numeric plan value disagrees
 * with what the page currently shows.
 */

import { quote } from "../core/format.ts";
import type { Action, Page, Value } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { type AgentResult, ESCALATE } from "./outcomes.ts";

/** Refused finalizing clicks per attempt before handing the mismatch back to the host. */
const MAX_REFUSALS = 2;

/** A number with an optional short unit or currency sign, and nothing else: "3", "22 °C", "$1,200", "3個". */
const NUMBER_RE = /^[¥$€£]?\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:[%°℃℉]\s*[CF]?|[^\d\s.,:/-]{1,4})?$/;

const FINALIZING_CLICK_RE =
  /\b(submit|place\s+order|confirm|save|buy|book|checkout|check\s+out|pay|purchase|complete\s+(?:order|booking|reservation|purchase|payment)|order\s+now|reserve|finish|send|apply)\b|注文|購入|確定|予約|支払|送信|保存/i;

const POSTING_BUTTON_RE = /^(create\b.*|submit\b.*|post|publish)$/i;
const BODY_WORD = "(?:body|details?|description|content)";
const BODY_FIELD_RE = new RegExp(`\\b${BODY_WORD}\\b`, "i");
// The goal quotes what the body says: `body "..."`, `post details ask "..."`.
const BODY_QUOTE_RE = new RegExp(`\\b${BODY_WORD}\\b[^"“”]{0,30}["“]([^"”]+)["”]`, "i");

/** The empty body field of the form `action` posts, when the goal quotes what that body says. */
export function emptyBodyField(page: Page, goal: string, action: Action): Action | null {
  if (action.kind !== "click" || !POSTING_BUTTON_RE.test(String(action.label ?? "").trim())) return null;
  if (!BODY_QUOTE_RE.test(goal)) return null;
  return (
    ((page.actions ?? []) as Action[]).find(
      (a) =>
        a.kind === "fill" &&
        a.region === action.region &&
        BODY_FIELD_RE.test(String(a.label ?? "")) &&
        !String(a.value ?? "").trim(),
    ) ?? null
  );
}

export interface NumericMismatch {
  label: string;
  shown: string;
  wanted: string;
  /** Whether the shown value came from a form field (`field`) or heuristic page text (`text`). */
  source: "field" | "text";
}

function numberIn(text: string): number | null {
  const found = NUMBER_RE.exec(text.trim());
  return found ? Number(found[1].replaceAll(",", "")) : null;
}

const labelKey = (label: string): string =>
  label
    .replace(/[\s*:：]+$/u, "")
    .trim()
    .toLowerCase();

/** True when `action` is a DOM or Vision click whose label looks like a finalizing / mutating confirmation control. */
export function isFinalizingClick(action: Action | Record<string, unknown>): boolean {
  const kind = String(action.kind ?? "");
  if (kind !== "click" && kind !== "click_box") return false;
  return FINALIZING_CLICK_RE.test(String(action.label ?? ""));
}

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

/** First numeric value in `values` that disagrees with what `page` shows under the same label, or null. */
export function findNumericMismatch(page: Page, values: Value[]): NumericMismatch | null {
  if (!values.length) return null;
  const wanted = new Map<string, { label: string; numbers: Map<number, string> }>();
  for (const { label, value } of values) {
    const num = numberIn(String(value));
    if (num === null) continue;
    const key = labelKey(label);
    if (!key) continue;
    const entry = wanted.get(key) ?? { label, numbers: new Map<number, string>() };
    entry.numbers.set(num, String(value));
    wanted.set(key, entry);
  }
  for (const [key, { label, numbers }] of wanted) {
    const found = shownUnder(page, key);
    const shown = found.values.filter((text) => numberIn(text) !== null);
    if (!shown.length || shown.some((text) => numbers.has(numberIn(text) as number))) continue;
    return { label, shown: shown[0], wanted: [...numbers.values()].join(" or "), source: found.source };
  }
  return null;
}

export function formatMismatchDetail(control: string, found: NumericMismatch): string {
  return `${quote(control)} was not pressed: ${quote(found.label)} shows ${found.shown}, but the plan's value is ${found.wanted}`;
}

/** Stateful per-attempt guard enforcing numeric consistency on finalizing clicks before execution. */
export class ValueGuard {
  private refusals = 0;
  private bodyAsked = 0;

  currentMismatch(page: Page, values: Value[]): NumericMismatch | null {
    return findNumericMismatch(page, values);
  }

  /** Returns null if allowed, `"refused"` to skip execution and nudge Jev, or an `AgentResult` to escalate. */
  checkClick(run: Attempt, action: Action): AgentResult | "refused" | null {
    // Never a hard block: the third press goes through, so a form that needs no body is only two decisions late.
    const body = this.bodyAsked >= MAX_REFUSALS ? null : emptyBodyField(run.page, run.plan.goal, action);
    if (body) {
      this.bodyAsked += 1;
      const detail = `${quote(String(action.label ?? ""))} was not pressed: ${quote(String(body.label))} is still empty`;
      run.recorder.event("value_guard", {
        attempt: run.number,
        label: body.label,
        target: action.label,
        refused: true,
      });
      run.tacticalHints.push(`${detail}. Fill it with the goal's text before posting.`);
      run.pushNote("verify", "VALUE_GUARD", detail);
      run.onChange(run.page);
      return "refused";
    }
    if (!isFinalizingClick(action)) return null;
    const found = this.currentMismatch(run.page, run.plan.values ?? []);
    if (!found) return null;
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
    if (this.refusals >= MAX_REFUSALS) return run.finish(ESCALATE, detail);
    this.refusals += 1;
    run.tacticalHints.push(`${detail}. Change it on the page first before confirming.`);
    run.pushNote(
      "verify",
      "VALUE_GUARD",
      `Not pressed ${quote(control)}: ${found.label} is ${found.shown} (want ${found.wanted})`,
    );
    run.onChange(run.page);
    return "refused";
  }
}
