/** Blur-revert verification after FILL actions so stepper-backed inputs are caught before clicking submit. */

import { halfWidth, readDate, readNumber } from "../core/quantity.ts";
import type { Action, BlurRevertRecord, CorrectedFillFact, Page, RunLogEntry } from "../core/types.ts";
import type { Actor } from "./outcomes.ts";

const MASKED_VALUE = "<redacted>";
const PASSWORD_HINT_RE = /password|passwd|パスワード/i;

/**
 * Blurs plain text/number/tel inputs only; skips combobox/autocomplete/datalist fields so popups stay open.
 * Returns "blurred" if blur() ran, "skip" if guarded off, or "none" if no matching active input.
 */
export const LEAVE_AND_BLUR_JS = `(() => {
  const field = document.activeElement;
  if (!field || field.tagName !== "INPUT") return "none";
  if (!["text", "number", "tel"].includes(field.type) || field.list) return "skip";
  const popup = ["aria-autocomplete", "aria-haspopup", "aria-controls", "aria-expanded", "aria-owns", "aria-activedescendant"];
  if (field.getAttribute("role") === "combobox" || popup.some((name) => field.hasAttribute(name))) return "skip";
  if (field.closest('[role="combobox"],[aria-haspopup],[aria-expanded="true"],[class*="token-selector" i],[class*="autocomplete" i],[class*="typeahead" i],[class*="combobox" i],[class*="select2" i]')) return "skip";
  const scope = field.closest('.dropdown,.gl-token-selector,dialog,[role="dialog"],form') || field.parentElement?.parentElement;
  if (scope) {
    const openMenu = [...scope.querySelectorAll('[role="listbox"],[role="option"],.dropdown-menu.show')].some((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    });
    if (openMenu) return "skip";
  }
  field.blur();
  return "blurred";
})()`;

/** What a fill left in the field (page-facts design §4), judged against the pre-fill value. */
export type FillOutcome = "kept" | "reformatted" | "reverted" | "corrected" | "unknown";

/** Digit-and-separator texts only (a phone number, a date): the digit sequence, or null. */
function digitSequence(text: string): string | null {
  const plain = halfWidth(text).trim();
  if (!plain || !/^\+?[\d().\s\-/]+$/.test(plain)) return null;
  return plain.replace(/\D/g, "") || null;
}

/**
 * Judges a fill by what the field shows after blur, not by character equality (P5: `1000` shown as
 * `1,000` is the same number, not a revert). A number keeps its primary reading, as in the
 * commit-blocking check (`1.299` is 1.299); a date may match either of its two readings, because
 * which order the field uses is the page's, not the typed text's.
 */
export function classifyFillOutcome(input: { typed: string; observed: string; before?: string | null }): FillOutcome {
  const typed = input.typed.trim();
  const observed = input.observed.trim();
  if (observed === MASKED_VALUE) return "unknown";
  if (observed === typed) return "kept";

  const typedNumbers = readNumber(typed).values;
  const observedNumbers = readNumber(observed).values;
  if (typedNumbers.length && observedNumbers.length && typedNumbers[0] === observedNumbers[0]) {
    return "reformatted";
  }
  const typedDates = readDate(typed);
  const observedDates = readDate(observed);
  if (typedDates.length && observedDates.length && observedDates.some((iso) => typedDates.includes(iso))) {
    return "reformatted";
  }
  // Separators may be regrouped freely only where the texts are not numbers at all (a phone number):
  // "1.299" -> "1299" keeps its digits but changes its primary reading, so it falls through to corrected.
  const typedDigits = digitSequence(typed);
  if (!typedNumbers.length && !observedNumbers.length && typedDigits && typedDigits === digitSequence(observed)) {
    return "reformatted";
  }

  if (!observed) return "reverted";
  if (input.before !== undefined && input.before !== null && observed === input.before.trim()) return "reverted";
  return "corrected";
}

/** Whether a corrected pair reads as dates, then numbers, else plain text (only numbers and dates may block a confirm). */
function correctedKind(typed: string, shown: string): CorrectedFillFact["kind"] {
  if (readDate(typed).length && readDate(shown).length) return "date";
  if (readNumber(typed).values.length && readNumber(shown).values.length) return "number";
  return "text";
}

export interface BlurVerifyResult {
  reverted: boolean;
  page: Page;
  /** The judged outcome, or "skipped" when the field was never blurred and read back. */
  outcome: FillOutcome | "skipped";
  /** What the field shows after blur; absent when nothing readable was observed (masked, skipped). */
  observed?: string;
  record?: BlurRevertRecord;
  corrected?: CorrectedFillFact;
}

function isPasswordAction(action: Action): boolean {
  return PASSWORD_HINT_RE.test([action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" "));
}

/**
 * Leaves a newly filled non-combobox field and re-observes the page to verify the typed text stuck.
 * Never reads password values. The pre-fill value is the filled action's own `value`, from the
 * observation the fill was chosen on.
 */
export async function blurVerifyAfterFill(
  actor: Pick<Actor, "observe" | "evaluate">,
  filledAction: Action,
  typedText: string,
  step: number,
): Promise<BlurVerifyResult> {
  if (isPasswordAction(filledAction) || filledAction.code_editor === true) {
    return { reverted: false, page: await actor.observe(), outcome: "skipped" };
  }

  let blurred = filledAction.role !== "combobox";
  if (blurred && actor.evaluate) {
    try {
      const outcome = await actor.evaluate(LEAVE_AND_BLUR_JS);
      if (outcome !== "blurred") blurred = false;
    } catch {
      // Ignore evaluation errors if FILL triggered navigation or closed the element.
    }
  }

  const page = await actor.observe();
  if (!blurred) return { reverted: false, page, outcome: "skipped" };

  const actions = (page.actions ?? []) as Action[];
  const sameField =
    (filledAction.node !== undefined
      ? actions.find((a) => a.kind === "fill" && a.node === filledAction.node)
      : undefined) ??
    actions.find((a) => a.kind === "fill" && String(a.label ?? "") === String(filledAction.label ?? ""));

  if (!sameField || isPasswordAction(sameField)) {
    return { reverted: false, page, outcome: "skipped" };
  }

  const expected = typedText.trim();
  const observed = String(sameField.value ?? "").trim();
  const outcome = classifyFillOutcome({
    typed: expected,
    observed,
    before: filledAction.value === undefined || filledAction.value === null ? undefined : String(filledAction.value),
  });
  // The page observation masks fields that look secret ("Passenger name"): what they hold is unknown, not reverted.
  if (outcome === "unknown") return { reverted: false, page, outcome };
  if (outcome === "reverted") {
    return {
      reverted: true,
      page,
      outcome,
      observed,
      record: {
        label: String(filledAction.label ?? sameField.label ?? "field"),
        typed: expected.slice(0, 80),
        revertedTo: observed.slice(0, 80),
        step,
      },
    };
  }
  if (outcome === "corrected") {
    return {
      reverted: false,
      page,
      outcome,
      observed,
      corrected: {
        label: String(filledAction.label ?? sameField.label ?? "field"),
        typed: expected.slice(0, 80),
        shown: observed.slice(0, 80),
        kind: correctedKind(expected, observed),
      },
    };
  }

  return { reverted: false, page, outcome, observed };
}

/** The slice of agent state a blur outcome writes to (kept structural so this module stays a leaf). */
export interface FillOutcomeState {
  markRevertedFill(label: string): void;
  noteCorrectedFill(fact: CorrectedFillFact): void;
  correctedFillCount(label: string, typed: string): number;
  clearCorrectedFill(label: string): void;
}

/**
 * Records a blur outcome in state and the run log, and says what the caller may do next:
 * - "reverted": the caller stops the step there, as before.
 * - "corrected": a first correction of this value in this field. The caller must not enter the
 *   fill as filled (no `noteFill`): the field still needs its real value, and marking it entered
 *   is what kept a mistaken fill stuck in the field (hotel_reserve regression on PR #514).
 * - "entered": every other outcome, and a repeat correction of the same value in the same field
 *   (from the second time, entering as filled is what stops the loop, e.g. 99 asked of a max-10
 *   field; the fact stays, so a confirming press is still stopped by the value guard).
 * A kept or reformatted value clears any earlier corrected fact for the field.
 */
export function applyBlurOutcome(args: {
  blur: BlurVerifyResult;
  state: FillOutcomeState;
  recorder: { metric(entry: RunLogEntry): void };
  attempt: number;
  step: number;
  label: string;
}): "reverted" | "corrected" | "entered" {
  const { blur, state, recorder, attempt, step } = args;
  if (blur.reverted && blur.record) {
    state.markRevertedFill(blur.record.label);
    state.clearCorrectedFill(blur.record.label);
    recorder.metric({
      type: "blur_revert",
      attempt,
      step,
      label: blur.record.label,
      reverted_to: blur.record.revertedTo,
    });
    return "reverted";
  }
  if (blur.corrected) {
    state.noteCorrectedFill(blur.corrected);
    const c = blur.corrected;
    recorder.metric({ type: "fill_corrected", attempt, step, label: c.label, typed: c.typed, shown: c.shown });
    return state.correctedFillCount(c.label, c.typed) >= 2 ? "entered" : "corrected";
  }
  if (blur.outcome === "kept" || blur.outcome === "reformatted") state.clearCorrectedFill(args.label);
  return "entered";
}
