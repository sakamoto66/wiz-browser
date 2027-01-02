/** What an executed action left behind: dialogs, mutations, silent requests and the step diff. */

export const MUTATING_ACTION_KINDS = new Set(["click", "click_box", "fill", "fill_box", "select", "press", "upload"]);

import type { Action, HistoryEntry, Page } from "../core/types.ts";
import { classifyActionRisk } from "./action-risk.ts";
import type { Attempt } from "./attempt.ts";
import { actionSig, addedOffscreenText, computeLastActionDiff } from "./facts/diff.ts";
import type { AgentState } from "./state.ts";

/** A dismissed alert is often the only trace of why a press did nothing. */
export function noteDialogs(run: Attempt, step: number): void {
  for (const dialog of run.browser.takeDialogs?.() ?? []) {
    run.pushNote("dialog", "DIALOG", dialog, false);
    run.recorder.event("dialog", { attempt: run.number, step, message: dialog });
  }
}

/** Remembers what the action `ran` did (mutation, silent request, diff). Returns whether it moved the page. */
export function noteActed(
  run: Attempt,
  state: AgentState,
  ran: HistoryEntry | undefined,
  act: Action,
  sig: string,
  before: Page,
  after: Page,
): boolean {
  const kind = String(act.kind ?? "");
  const pageUrl = String(before.url ?? "");
  const rawDiff = computeLastActionDiff(before, after);
  if (ran?.sent_request) state.gate?.noteObservedSend();
  const ranMutated =
    Boolean(ran?.sent_request) ||
    ["fill", "fill_box", "select", "upload"].includes(kind) ||
    (Boolean(ran?.page_changed) && classifyActionRisk(act) === 2);
  if (ranMutated) state.mutationsExecuted += 1;
  // A press Vision made is remembered as a press of the control it landed on, as in `AgentState.noteStepDiff`.
  const pressSig = sig.replace(/^click_box:/, "click:");
  const clickKey = `${pageUrl}|${pressSig}`;
  // Background POSTs (e.g. GraphQL) without visible DOM change must never be clicked a second time on the same URL.
  const silentMutationClick =
    (kind === "click" || kind === "click_box") && Boolean(ran?.page_changed) && !rawDiff.pageChanged;
  if (silentMutationClick) state.noteSilentMutationClick(pageUrl, pressSig);
  const repeatSilentClick = silentMutationClick && (state.clickedOnce.get(clickKey) ?? 0) >= 1;
  if (repeatSilentClick && ran) ran.page_changed = false;
  const added = ran?.page_changed && MUTATING_ACTION_KINDS.has(kind) ? addedOffscreenText(before, after) : null;
  if (added) run.pushNote("recovery", "OFFSCREEN_UPDATE", added);
  const scrollDelta = typeof act.delta === "number" ? act.delta : undefined;
  const postDiff =
    ran?.page_changed && !rawDiff.pageChanged
      ? { ...rawDiff, pageChanged: true, domChanged: false, scrollDelta }
      : { ...rawDiff, domChanged: rawDiff.pageChanged && !added, scrollDelta };
  state.noteStepDiff(pageUrl, sig, kind, postDiff);
  return postDiff.pageChanged || postDiff.newlyAppearedSigs.length > 0;
}

/** The same memory for an action the Vision fallback ran on `run.page`'s predecessor. */
export function noteVisionActed(run: Attempt, state: AgentState, act: Action, before: Page): void {
  const ran = run.history[run.history.length - 1]; // Before the notes about alerts, which follow it.
  noteDialogs(run, run.history.length);
  noteActed(run, state, ran, act, actionSig(act), before, run.page);
}
