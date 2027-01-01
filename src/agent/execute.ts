/** Single-step execution, offscreen reveal, blur verification, deterministic scans, telemetry, and history logging. */

import { becameOther } from "../browser/freshness.ts";
import { quote } from "../core/format.ts";
import { pageEvent, type Recorder, type ScreenshotAfter, safeUrl } from "../core/metrics.ts";
import { type Action, type HistoryEntry, type Page, StalePage, type Value } from "../core/types.ts";
import { dateShape } from "../core/value-shape.ts";
import { validateUploadPath } from "../service/upload-path.ts";
import type { Attempt } from "./attempt.ts";
import { blurVerifyAfterFill } from "./blur-verify.ts";
import { computeLastActionDiff } from "./facts/diff.ts";
import { actionsIn, samePage } from "./guards.ts";
import { type Actor, type AgentOptions, type AgentResult, STALE } from "./outcomes.ts";
import { type GateHints, GateRefused, isMutatingKind, type PressGate } from "./press-gate.ts";
import { refusal } from "./readonly.ts";
import type { AgentState } from "./state.ts";

export type OnChange = (page: Page) => void;
export interface ExecuteChoice {
  operation: string;
  action: Action;
  text?: string | null;
  confidence?: number | null;
  /** What the choosing path knows about this press, for the press gate. */
  gate?: GateHints;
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

import { MUTATING_ACTION_KINDS, noteActed, noteDialogs } from "./execute-notes.ts";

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
    /** The press gate and the run it judges for; absent in tests that drive execute() directly. */
    gate?: PressGate;
    run?: Attempt;
  },
): Promise<Page> {
  const onChange = options.onChange ?? (() => {});
  const [action, text] = [choice.action, choice.text ?? null];
  const ticket =
    options.gate && options.run && isMutatingKind(action.kind)
      ? await options.gate.beforePress(options.run, action, page, text, choice.gate ?? {})
      : undefined;
  try {
    await browser.act(action, page, text, ticket?.token);
  } catch (error) {
    if (ticket && options.gate) {
      // StalePage from the freshness check means nothing ran; anything else may have.
      if (error instanceof StalePage) options.gate.markNotSent(ticket.seq, ticket.token, browser);
      else options.gate.markUnknown(ticket.seq);
    }
    throw error;
  }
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
  let newPage: Page;
  try {
    newPage = await observeAfterAct(browser);
  } catch (error) {
    if (ticket && options.gate) options.gate.markUnknown(ticket.seq); // it ran, but the result was not seen
    throw error;
  }
  const sentMutation =
    MUTATING_ACTION_KINDS.has(String(action.kind ?? "")) && Boolean(await browser.sentRequest?.().catch(() => false));
  step.page_changed = !samePage(newPage, page) || sentMutation;
  if (sentMutation) step.sent_request = true;
  if (ticket && options.gate)
    options.gate.afterPress(ticket.seq, { sent: sentMutation, changed: !samePage(newPage, page) });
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
    recorder.event("window_ignored", {
      step: step.step,
      attempt: options.attempt,
      urls: asked.map((url) => safeUrl(url)),
    });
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
    gate: state.gate,
    run,
  };
  let nextPage: Page;
  try {
    nextPage = await execute(run.browser, before, choice, run.history, run.recorder, execOpts);
  } catch (error) {
    if (error instanceof GateRefused) {
      return {
        page: run.page,
        before,
        progressed: false,
        refusedResult: run.finish(error.outcome, error.detail),
      };
    }
    throw error;
  }
  run.throwIfAborted();
  state.cycles.pressed(sig, choice.action);
  const [ran, act, pageUrl] = [run.history[run.history.length - 1], choice.action, String(before.url ?? "")];
  noteDialogs(run, step);
  if (act.kind === "fill" && choice.text !== null && choice.text !== undefined) {
    const blur = await blurVerifyAfterFill(run.browser, act, choice.text, step);
    run.throwIfAborted();
    nextPage = blur.page;
    run.onChange(nextPage);
    if (blur.reverted && blur.record) {
      state.markRevertedFill(blur.record.label);
      const { label, revertedTo: reverted_to } = blur.record;
      run.recorder.metric({ type: "blur_revert", attempt: run.number, step, label, reverted_to });
      if (ran) ran.page_changed = false;
      state.newlyAppearedSigs = new Set(computeLastActionDiff(before, nextPage).newlyAppearedSigs);
      return { page: nextPage, before, progressed: false };
    }
    state.noteFill(act, choice.text, pageUrl);
  } else if (act.kind === "click") state.noteClick(act, pageUrl);
  const progressed = noteActed(run, state, ran, act, sig, before, nextPage);
  return { page: nextPage, before, progressed };
}
