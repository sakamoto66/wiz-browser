/**
 * Before a button is pressed right after typing: leaves the field first, as the press would anyway, to see whether the
 * page keeps what was typed. A field that puts its value back only when it is left still shows the typed value up to
 * the press, so the checks pass and the press sends the old value.
 */

import { quote } from "../../core/format.ts";
import type { Action, Decision, HistoryEntry } from "../../core/types.ts";
import { type AgentResult, ESCALATE } from "../outcomes.ts";
import { type Loop, throwIfAborted } from "./context.ts";

/** Refused presses per attempt before a field that keeps reverting is handed to Claude. */
const MAX_REVERTED = 2;

/** Cap on field text copied into hints and history. */
const MAX_TEXT = 80;

/**
 * Leaves a plain text field that has the focus, and says what it showed before and after when that differs. A field with
 * suggestions or a popup is not left: leaving it can close the list the next press is aimed at.
 */
export const LEAVE_FIELD = `(() => {
  const field = document.activeElement;
  if (field?.tagName !== "INPUT" || !["text", "number", "tel"].includes(field.type) || field.list) return null;
  const popup = ["aria-autocomplete", "aria-haspopup", "aria-controls", "aria-expanded"];
  if (field.getAttribute("role") === "combobox" || popup.some((name) => field.hasAttribute(name))) return null;
  const typed = field.value;
  field.blur();
  if (field.value === typed) return null;
  const label = field.getAttribute("aria-label") || field.labels?.[0]?.innerText || field.name || "the field";
  return { label: label.trim().slice(0, 80), typed: typed.slice(0, 80), shown: field.value.slice(0, 80) };
})()`;

type Reverted = { label: string; typed: string; shown: string };

/** Prior FIELD_REVERTED refusals in this attempt since the host's last answer. */
function revertedInAttempt(history: HistoryEntry[], attempt: number): number {
  let count = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if ((entry.attempt ?? 1) !== attempt) continue;
    if (entry.kind === "answer") break;
    if (entry.operation === "FIELD_REVERTED") count += 1;
  }
  return count;
}

/** null: press it. "refused": not pressed, Jev chooses again on the page as it is now. A result: handed to Claude. */
export async function fieldReverted(loop: Loop, decision: Decision): Promise<AgentResult | "refused" | null> {
  const { run, options } = loop;
  const { browser, recorder, history, number: attempt } = run;
  const action = decision.action as Action;
  const last = history[history.length - 1];
  if (action.kind !== "click" || action.role !== "button" || last?.kind !== "fill" || last.attempt !== attempt) {
    return null;
  }
  const reverted = (await browser.evaluate?.(LEAVE_FIELD)) as Reverted | null | undefined;
  throwIfAborted(options.signal);
  if (!reverted) return null;
  const label = reverted.label.trim().slice(0, MAX_TEXT);
  const shown = reverted.shown.slice(0, MAX_TEXT);
  const typed = reverted.typed.slice(0, MAX_TEXT);
  const summary = `"${label}" did not keep the typed value: it shows ${shown} once left, not ${typed}`;
  const detail = `${summary}. Typing does not set it; change it with the page's other controls.`;
  recorder.event("field_reverted", { attempt, label, target: action.label });
  run.page = await browser.observe();
  throwIfAborted(options.signal);
  run.onChange(run.page);
  if (revertedInAttempt(history, attempt) >= MAX_REVERTED) {
    return run.finish(ESCALATE, `${quote(String(action.label))} was not pressed: ${summary}`);
  }
  run.tacticalHints.push(detail);
  history.push({
    step: history.length + 1,
    attempt,
    kind: "verify",
    operation: "FIELD_REVERTED",
    action: detail,
    text: null,
    url: run.page.url,
    page_changed: true,
  });
  return "refused";
}
