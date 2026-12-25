/**
 * Before a button is pressed right after typing: leaves the field first, as the press would anyway, to see whether the
 * page keeps what was typed. A field that puts its value back only when it is left still shows the typed value up to
 * the press, so the checks pass and the press sends the old value.
 */

import type { Action, Decision } from "../../core/types.ts";
import { type Loop, throwIfAborted } from "./context.ts";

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
  return { label: label.trim().slice(0, 80), typed, shown: field.value };
})()`;

type Reverted = { label: string; typed: string; shown: string };

/** True when the field put its value back: the press is dropped, and Jev chooses again on the page as it is now. */
export async function fieldReverted(loop: Loop, decision: Decision): Promise<boolean> {
  const { run, options } = loop;
  const { browser, recorder, history, number: attempt } = run;
  const action = decision.action as Action;
  const last = history[history.length - 1];
  if (action.kind !== "click" || action.role !== "button" || last?.kind !== "fill" || last.attempt !== attempt) {
    return false;
  }
  const reverted = (await browser.evaluate?.(LEAVE_FIELD)) as Reverted | null | undefined;
  throwIfAborted(options.signal);
  if (!reverted) return false;
  const detail =
    `"${reverted.label}" did not keep the typed value: it shows ${reverted.shown} once left, not ${reverted.typed}. ` +
    "Typing does not set it; change it with the page's other controls.";
  recorder.event("field_reverted", { attempt, label: reverted.label, target: action.label });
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
  run.page = await browser.observe();
  run.onChange(run.page);
  return true;
}
