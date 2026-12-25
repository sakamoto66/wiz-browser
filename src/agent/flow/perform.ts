/** G guards the chosen action, and X runs it. */

import type { Action, Decision } from "../../core/types.ts";
import { execute, intoView } from "../execute.ts";
import { missingValue } from "../guards.ts";
import { type AgentResult, NEEDS_HUMAN, NEEDS_VALUE, READ_ONLY, REPEATED_CLICK, STUCK } from "../outcomes.ts";
import { refusal } from "../readonly.ts";
import { credentialRefusal } from "../value-guard.ts";
import { type Loop, throwIfAborted } from "./context.ts";
import { fieldReverted } from "./leave.ts";

/** Applies Jev's `done_<id>` answers and records them, so a run log shows how each item was judged. */
export function applyItemVerdicts(loop: Loop, verdicts: Decision["itemVerdicts"]): void {
  if (!loop.checklist || !verdicts?.size) return;
  loop.checklist.applyVerdicts(verdicts);
  loop.run.recorder.event("item_verdicts", {
    attempt: loop.run.number,
    verdicts: Object.fromEntries(verdicts),
  });
}

/**
 * While an enumeration scan (collect/compare) is still open, do not commit: choosing/submitting from a partial list
 * is how a wrong entry gets acted on before the scan has seen every row. True when the action was refused.
 */
function refusedByOpenScan({ run, checklist }: Loop, action: Action): boolean {
  const openScan = checklist?.openItems().find((item) => item.kind === "collect" || item.kind === "compare");
  if (
    !openScan ||
    action.kind !== "click" ||
    !/\b(choose|submit|send|pay|checkout|buy|order|delete|remove|subscribe)\b/i.test(action.label ?? "")
  ) {
    return false;
  }
  const detail =
    `Refused "${action.label}" while enumeration item "${openScan.id}" is not done: ` +
    `finish the scan (collect/compare) before committing to an entry.`;
  run.recorder.event("scan_guard", { attempt: run.number, kind: "scan", target: action.label, refused: true });
  run.tacticalHints.push(detail);
  run.history.push({
    step: run.history.length + 1,
    attempt: run.number,
    kind: "verify",
    operation: "SCAN_GUARD",
    action: detail,
    text: null,
    url: run.page.url,
    page_changed: true,
  });
  run.onChange(run.page);
  return true;
}

/**
 * G: what forbids the chosen action — the plan, the session, its values, or an earlier click that did nothing.
 * "pass" runs it; "refused" drops this choice only; a result ends the attempt; null goes back to E after a recovery.
 */
async function guardAction(loop: Loop, decision: Decision): Promise<AgentResult | "pass" | "refused" | null> {
  const { run, noEffect, options } = loop;
  const { plan, recorder, number: attempt } = run;
  const action = decision.action as Action;
  const missing = missingValue(decision, run.page, plan.values ?? []);
  if (missing) {
    recorder.event("needs_value", {
      attempt,
      fields: missing.fields.length,
    });
    return run.finish(NEEDS_VALUE, missing.detail, {
      ...(missing.fields[0] ? { field: missing.fields[0] } : {}),
      fields: missing.fields,
    });
  }
  const refused = options.readOnly ? refusal(action, options.readOnly) : null;
  if (refused) {
    recorder.event("read_only_refused", { attempt, kind: action.kind, target: action.label });
    return run.finish(READ_ONLY, `read-only: ${refused}`);
  }
  if (noEffect.repeats(action, run.page)) {
    recorder.event("repeat_refused", { attempt, target: action.label });
    return run.finish(STUCK, REPEATED_CLICK);
  }
  const guarded = await loop.values.check(decision);
  if (guarded) return guarded;
  const credential = credentialRefusal(action, plan);
  if (credential) {
    recorder.event("value_guard", { attempt, kind: "credential", target: action.label, refused: true });
    return run.finish(NEEDS_HUMAN, credential.detail);
  }
  return refusedByOpenScan(loop, action) ? "refused" : "pass";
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
function revealedNewContent(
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

/** X: scrolls the target into view when needed, runs the action once, and judges the items against what followed. */
async function executeAction(loop: Loop, chosenDecision: Decision): Promise<void> {
  const { run, noEffect, options } = loop;
  const { browser, policy, plan, recorder, history, number: attempt } = run;
  let decision = chosenDecision;
  const verdicts = decision.itemVerdicts;
  if ((decision.action as Action).offscreen) {
    const moved = await intoView(browser, run.page, decision, recorder, attempt);
    throwIfAborted(options.signal);
    run.page = moved.page;
    decision = moved.decision;
    run.decision = decision;
  }
  const chosen = decision.action as Action;
  throwIfAborted(options.signal);
  const before = run.page;
  run.page = await execute(browser, run.page, decision, history, recorder, {
    decidedBy: policy.name,
    attempt,
    onChange: run.onChange,
    values: [...plan.values, ...(plan.files ?? [])],
    memory: options.memory,
    screenshots: options.screenshots,
  });
  throwIfAborted(options.signal);
  applyItemVerdicts(loop, verdicts);
  loop.checklist?.evaluate(run.page);
  const ran = history[history.length - 1];
  if (
    (chosen.kind === "scroll" || chosen.kind === "scroll_element") &&
    ran.page_changed &&
    revealedNewContent(before, run.page)
  ) {
    loop.checklist?.releaseLastFocus();
  }
  // Asked only when it matters: a click that left the page as it was.
  const sent = chosen.kind === "click" && !ran.page_changed && Boolean(await browser.sentRequest?.());
  throwIfAborted(options.signal);
  noEffect.note(chosen, ran, before, sent);
}

/** G → X. A result ends the attempt; null goes on. */
export async function perform(loop: Loop, decision: Decision): Promise<AgentResult | null> {
  const guarded = await guardAction(loop, decision);
  if (guarded === "pass") {
    const reverted = await fieldReverted(loop, decision);
    if (reverted) return reverted === "refused" ? null : reverted;
    await executeAction(loop, decision);
    return null;
  }
  return guarded === "refused" ? null : guarded;
}
