/** Single-step execution, offscreen reveal, blur verification, deterministic scans, telemetry, and history logging. */

import { quote } from "../core/format.ts";
import { pageEvent, type Recorder, type ScreenshotAfter, safeUrl } from "../core/metrics.ts";
import { type Action, type HistoryEntry, type Page, StalePage, type Value } from "../core/types.ts";
import { dateShape } from "../core/value-shape.ts";
import { hasScannableList, readEntireList, solveCollectList, solveLowestPrice } from "../scans/auto-scan.ts";
import { formatScannedList } from "../scans/auto-scan-rows.ts";
import { type SectionKind, scanPaginatedSectionIfPresent } from "../scans/paginated-section.ts";
import { type Attempt, finalizeDone } from "./attempt.ts";
import { blurVerifyAfterFill } from "./blur-verify.ts";
import { computeLastActionDiff } from "./facts/diff.ts";
import { askedScan, listOnThisPage, readsReviews } from "./goal-intent.ts";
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
  if (downloads.length) step.downloads = downloads;
  history.push(step);
  recorder.event("step", logged(step, action, options.values ?? []));
  onChange(page);
  const asked = browser.ignoredWindows ? await browser.ignoredWindows().catch(() => []) : [];
  const newPage = await browser.observe();
  step.page_changed = !samePage(newPage, page);
  recorder.event("step_result", { step: step.step, page_changed: step.page_changed });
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
  const before = page;
  const execOpts = {
    decidedBy,
    attempt: run.number,
    onChange: run.onChange,
    values,
    memory: options.memory,
    screenshots: options.screenshots,
  };
  let nextPage = await execute(run.browser, before, choice, run.history, run.recorder, execOpts);
  run.throwIfAborted();
  state.cycles.pressed(sig, choice.action);
  const [ran, act, pageUrl] = [run.history[run.history.length - 1], choice.action, String(before.url ?? "")];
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
  } else if (act.kind === "click") state.noteClick(act);
  const postDiff = computeLastActionDiff(before, nextPage);
  state.noteStepDiff(pageUrl, sig, String(act.kind ?? ""), postDiff);
  return { page: nextPage, before, progressed: postDiff.pageChanged || postDiff.newlyAppearedSigs.length > 0 };
}

function hasAnswerForm(page: Page): boolean {
  const actions = (page.actions ?? []) as Action[];
  return (
    actions.some((a) => a.kind === "fill") &&
    actions.some((a) => a.kind === "click" && /submit|send/i.test(String(a.label ?? "")))
  );
}

export async function runDeterministicScans(
  run: Attempt,
  state: AgentState,
  step: number,
  refuse: ((a: Action) => string | null) | null,
): Promise<{ done: AgentResult } | { reobserve: true } | null> {
  const { browser, plan, recorder } = run;
  const pageUrl = String(run.page.url ?? "");
  const listed = () => hasScannableList(browser);
  const mode = state.listScanDone ? null : await askedScan(run.policy, plan.goal, state, listed);
  run.throwIfAborted();
  let actionable = mode === "lowest_price" || (mode === "collect" && hasAnswerForm(run.page));
  if (mode === "read_list" && !state.listCheckedUrls.has(pageUrl)) {
    state.listCheckedUrls.add(pageUrl);
    actionable = await listOnThisPage(run.policy, plan.goal, run.page);
    run.throwIfAborted();
  }
  const key = mode === "read_list" ? `${mode}\n${pageUrl}` : `${mode}\n${plan.goal}`;
  if (mode && actionable && !plan.scanned?.includes(key)) {
    state.listScanDone = true;
    plan.scanned = [...(plan.scanned ?? []), key]; // Before pressing: an uncertain press is never made again.
    const res =
      mode === "lowest_price"
        ? await solveLowestPrice(browser, refuse)
        : mode === "collect"
          ? await solveCollectList(browser, plan.goal, refuse)
          : await readEntireList(browser, refuse);
    if (!res.ok) plan.scanned = plan.scanned.filter((done) => done !== key); // Nothing was pressed or sent.
    run.throwIfAborted();
    const matched = "matches" in res ? res.matches.length : undefined;
    const m = { type: "auto_scan" as const, attempt: run.number, step, mode };
    recorder.metric({
      ...m,
      rows: res.scan.rows.length,
      pages: res.scan.pagesVisited,
      scrolls: res.scan.scrollSteps,
      ...(matched !== undefined ? { matched } : {}),
    });
    if (res.outcome) return { done: run.refuseReadOnly("auto_scan", m.mode, res.detail ?? "read-only") };
    run.page = await browser.observe();
    run.throwIfAborted();
    run.onChange(run.page);
    if (res.ok) {
      const list =
        "list" in res && res.list
          ? res.list
          : formatScannedList(res.scan.rows, res.scan.complete, res.scan.pagesVisited);
      const chosen = "chosen" in res && res.chosen ? `; selected ${res.chosen.name}` : "";
      const detail = `scanned ${list.count} items across ${list.pages} page(s)${chosen}`;
      run.pushNote("recovery", `AUTO_SCAN_${mode.toUpperCase()}`, detail);
      return { done: finalizeDone(run, state, detail, { list }) };
    }
  }
  const checks: [SectionKind, boolean, boolean][] = [
    ["reviews", !state.reviewsScanned && readsReviews(plan.goal), true],
    ["orders", !state.ordersScanned && /\border/i.test(plan.goal) && /order/i.test(pageUrl), false],
  ];
  for (const [kind, runIt, doneAfter] of checks) {
    const scanKey = `${kind}\n${pageUrl}`;
    if (!runIt || plan.scanned?.includes(scanKey)) continue;
    const sec = await scanPaginatedSectionIfPresent(browser, kind, refuse);
    run.throwIfAborted();
    if (sec.readOnlyDetail) return { done: run.refuseReadOnly("auto_scan", kind, sec.readOnlyDetail) };
    if (!sec.scanned) continue;
    plan.scanned = [...(plan.scanned ?? []), scanKey];
    if (kind === "reviews") state.reviewsScanned = true;
    else state.ordersScanned = true;
    const m = { type: "auto_scan" as const, attempt: run.number, step, mode: kind };
    recorder.metric({ ...m, rows: sec.rows, pages: sec.pages, scrolls: 0 });
    const note = `Scanned ${sec.rows} ${kind} across ${sec.pages} pages`;
    run.pushNote("recovery", `AUTO_SCAN_${kind.toUpperCase()}`, note);
    return doneAfter ? { done: finalizeDone(run, state, `scanned ${sec.rows} ${kind}`) } : { reobserve: true };
  }
  return null;
}
