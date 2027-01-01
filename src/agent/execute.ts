/** Single-step execution, offscreen reveal, blur verification, deterministic scans, telemetry, and history logging. */

import { becameOther } from "../browser/freshness.ts";
import { quote } from "../core/format.ts";
import { pageEvent, type Recorder, type ScreenshotAfter, safeUrl } from "../core/metrics.ts";
import { type Action, type HistoryEntry, type Page, StalePage, type Value } from "../core/types.ts";
import { dateShape } from "../core/value-shape.ts";
import { validateUploadPath } from "../service/upload-path.ts";
import { classifyActionRisk } from "./action-risk.ts";
import type { Attempt } from "./attempt.ts";
import { applyBlurOutcome, blurVerifyAfterFill } from "./blur-verify.ts";
import { actionSig, addedOffscreenText, computeLastActionDiff } from "./facts/diff.ts";
import { actionsIn, samePage } from "./guards.ts";
import { type Actor, type AgentOptions, type AgentResult, STALE } from "./outcomes.ts";
import { refusal } from "./readonly.ts";
import type { AgentState } from "./state.ts";

export type OnChange = (page: Page) => void;
export interface ExecuteChoice {
  operation: string;
  action: Action;
  text?: string | null;
  confidence?: number | null;
}

export async function checkPage(
  browser: Actor,
  recorder: Recorder,
  when: "start" | "escalation",
  attempt: number,
  url: unknown,
): Promise<void> {
  if (!browser.check) return;
  try {
    recorder.event("page_check", { when, attempt, url: safeUrl(url), ...(await browser.check()) });
  } catch (e) {
    recorder.event("page_check_failed", { when, attempt, error: e instanceof Error ? e.message : String(e) });
  }
}

export async function captureScreenshot(
  browser: Actor,
  recorder: Recorder,
  step: number,
  attempt: number,
  after: ScreenshotAfter,
  url: unknown,
  displayStep = step,
  enabled?: boolean,
): Promise<void> {
  if (!(enabled ?? process.env.WIZ_BROWSER_SCREENSHOTS === "1") || !browser.screenshot) return;
  try {
    recorder.screenshot(step, attempt, after, await browser.screenshot(), url, displayStep);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    recorder.event("screenshot_failed", { step, display_step: displayStep, attempt, error });
  }
}

function logged(step: HistoryEntry, action: Action, values: Value[]): Record<string, unknown> {
  const { text, url, ...rest } = step;
  const val = text === null ? null : (values.find((v) => v.value === text)?.label ?? null);
  const region = typeof action.region === "string" ? action.region : null;
  const entry: Record<string, unknown> = { ...rest, region, url: safeUrl(url), value: val };
  if (text !== null) entry.text_chars = [...String(text)].length;
  if (step.kind === "fill") {
    const shape = text === null ? null : dateShape(String(text));
    if (shape) entry.value_shape = shape;
    if (action.placeholder) entry.placeholder = action.placeholder;
    if (action.pattern) entry.pattern = action.pattern;
  }
  return entry;
}

/**
 * Observes after an action that ran. A page still reloading is waited for once more. After that the error is no longer
 * a StalePage: to the loop that means nothing ran, and the same press would be made again.
 */
async function observeAfterAct(browser: Actor): Promise<Page> {
  for (let left = 1; ; left--) {
    try {
      return await browser.observe();
    } catch (error) {
      if (!(error instanceof StalePage)) throw error;
      if (left === 0) throw new Error(error.message, { cause: error });
    }
  }
}

const MUTATING_ACTION_KINDS = new Set(["click", "click_box", "fill", "fill_box", "select", "press", "upload"]);

export async function execute(
  browser: Actor,
  page: Page,
  choice: ExecuteChoice,
  history: HistoryEntry[],
  recorder: Recorder,
  options: {
    decidedBy: string;
    attempt: number;
    onChange?: OnChange;
    values?: Value[];
    memory?: AgentOptions["memory"];
    screenshots?: boolean;
    downloads?: AgentOptions["downloads"];
  },
): Promise<Page> {
  const onChange = options.onChange ?? (() => {});
  const [action, text] = [choice.action, choice.text ?? null];
  await browser.act(action, page, text);
  const base = {
    step: history.length + 1,
    attempt: options.attempt,
    decided_by: options.decidedBy,
    confidence: choice.confidence ?? null,
  };
  const step: HistoryEntry = {
    ...base,
    operation: choice.operation,
    kind: action.kind,
    action: action.label,
    text,
    url: page.url,
    page_changed: null,
  };
  const downloads = (await browser.takeDownloads?.()) ?? [];
  if (downloads.length) {
    step.downloads = downloads;
    options.downloads?.push(...downloads);
  }
  history.push(step);
  recorder.event("step", logged(step, action, options.values ?? []));
  onChange(page);
  const asked = browser.ignoredWindows ? await browser.ignoredWindows().catch(() => []) : [];
  const newPage = await observeAfterAct(browser);
  const sentMutation =
    MUTATING_ACTION_KINDS.has(String(action.kind ?? "")) && Boolean(await browser.sentRequest?.().catch(() => false));
  step.page_changed = !samePage(newPage, page) || sentMutation;
  if (sentMutation) step.sent_request = true;
  recorder.event("step_result", {
    step: step.step,
    page_changed: step.page_changed,
    ...(sentMutation ? { sent_request: true } : {}),
  });
  const rec = { from: page.url, to: newPage.url, kind: String(action.kind ?? ""), label: action.label };
  options.memory?.record({
    ...rec,
    changed: step.page_changed,
    inItem: page.guards?.[String(action.node)]?.[14] === "item",
  });
  if (asked.length)
    recorder.event("window_ignored", { step: step.step, attempt: options.attempt, urls: asked.map(safeUrl) });
  if (step.page_changed) recorder.event("page", pageEvent(newPage, options.attempt));
  const [s, u, d] = [step.step, newPage.url, actionsIn(history, options.attempt).length];
  await captureScreenshot(browser, recorder, s, options.attempt, "action", u, d, options.screenshots);
  onChange(newPage);
  return newPage;
}

export async function intoView(
  browser: Actor,
  page: Page,
  choice: ExecuteChoice,
  recorder: Recorder,
  attempt: number,
): Promise<{ page: Page; choice: ExecuteChoice }> {
  const action = choice.action;
  await browser.act({ kind: "reveal", node: action.node, label: action.label }, page);
  const next = await browser.observe();
  const same = (next.actions ?? []).find(
    (a: Action) =>
      !a.offscreen && a.node === action.node && a.kind === action.kind && (a.value ?? null) === (action.value ?? null),
  );
  recorder.event("into_view", { attempt, at: action.at ?? null, found: Boolean(same) });
  if (!same) throw new StalePage("Target was not in view after scrolling to it", ["target_unreachable"]);
  if (becameOther(action, page, same, next))
    throw new StalePage("Target changed while scrolling to it", ["target_label"]);
  return {
    page: next,
    choice: {
      operation: choice.operation,
      action: same,
      text: choice.text ?? null,
      confidence: choice.confidence ?? null,
    },
  };
}

export function noteDropped(
  recorder: Recorder,
  attempt: number,
  operation: string | null,
  reason: string,
  changed?: string[],
): void {
  recorder.event("decision_dropped", { attempt, operation, reason, ...(changed ? { changed } : {}) });
}

export function noteRefused(
  recorder: Recorder,
  history: HistoryEntry[],
  choice: ExecuteChoice,
  error: StalePage,
  observed: Page,
  now: Page,
  attempt: number,
): void {
  const page_changed = !samePage(now, observed);
  const msg = `${choice.operation} ${quote(choice.action.label)} did not run: ${error.message}`;
  history.push({
    step: history.length + 1,
    attempt,
    operation: "STALE",
    kind: STALE,
    action: msg,
    text: null,
    url: observed.url,
    page_changed,
  });
  recorder.event("stale", {
    attempt,
    wanted: choice.operation,
    target: choice.action.label,
    reason: error.message,
    changed: error.changed,
    page_changed,
  });
}

/** A dismissed alert is often the only trace of why a press did nothing. */
function noteDialogs(run: Attempt, step: number): void {
  for (const dialog of run.browser.takeDialogs?.() ?? []) {
    run.pushNote("dialog", "DIALOG", dialog, false);
    run.recorder.event("dialog", { attempt: run.number, step, message: dialog });
  }
}

/** Remembers what the action `ran` did (mutation, silent request, diff). Returns whether it moved the page. */
function noteActed(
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

export async function runStepExecution(
  run: Attempt,
  state: AgentState,
  initialChoice: ExecuteChoice,
  sig: string,
  step: number,
  decidedBy: string,
  values: Value[],
  options: AgentOptions,
): Promise<{ page: Page; before: Page; progressed: boolean; refusedResult?: AgentResult }> {
  let choice = initialChoice;
  const refused = options.readOnly ? refusal(choice.action, options.readOnly) : null;
  if (refused)
    return {
      page: run.page,
      before: run.page,
      progressed: false,
      refusedResult: run.refuseReadOnly(choice.action.kind, choice.action.label, `read-only: ${refused}`),
    };
  let page = run.page;
  if (choice.action.offscreen) {
    const moved = await intoView(run.browser, page, choice, run.recorder, run.number);
    run.throwIfAborted();
    [page, choice] = [moved.page, moved.choice];
  }
  if (choice.action.kind === "upload" && choice.text !== null && choice.text !== undefined) {
    choice = { ...choice, text: validateUploadPath(choice.text) };
  }
  const before = page;
  const execOpts = {
    decidedBy,
    attempt: run.number,
    onChange: run.onChange,
    values,
    memory: options.memory,
    screenshots: options.screenshots,
    downloads: run.downloads,
  };
  let nextPage = await execute(run.browser, before, choice, run.history, run.recorder, execOpts);
  run.throwIfAborted();
  state.cycles.pressed(sig, choice.action);
  const [ran, act, pageUrl] = [run.history[run.history.length - 1], choice.action, String(before.url ?? "")];
  noteDialogs(run, step);
  if (act.kind === "fill" && choice.text !== null && choice.text !== undefined) {
    const blur = await blurVerifyAfterFill(run.browser, act, choice.text, step);
    run.throwIfAborted();
    nextPage = blur.page;
    run.onChange(nextPage);
    // A revert stops the step here; a first correction continues but is not entered as filled (see blur-verify).
    const outcome = applyBlurOutcome({
      blur,
      state,
      recorder: run.recorder,
      attempt: run.number,
      step,
      label: String(act.label ?? "").trim(),
    });
    if (outcome === "reverted") {
      if (ran) ran.page_changed = false;
      state.newlyAppearedSigs = new Set(computeLastActionDiff(before, nextPage).newlyAppearedSigs);
      return { page: nextPage, before, progressed: false };
    }
    if (outcome === "entered") state.noteFill(act, blur.observed ?? choice.text, pageUrl);
  } else if (act.kind === "click") state.noteClick(act, pageUrl);
  const progressed = noteActed(run, state, ran, act, sig, before, nextPage);
  return { page: nextPage, before, progressed };
}
