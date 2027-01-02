/**
 * Pre-perception Layer 3 scan orchestrator with clean priority ordering:
 * 1. Actionable list scans (`lowest_price` / `collect`)
 * 2. Paginated section scans (`reviews` / `orders`)
 * 3. Automatic list-to-detail drilldown (`auto_drilldown` / `aux_drilldown`)
 * 4. Generic `read_list` scan
 * 5. Long-page `findOnLongPage` scroll
 */

import type { Action, Page, Plan } from "../core/types.ts";
import { hasScannableList, readCollectList, readEntireList, solveLowestPrice } from "../scans/auto-scan.ts";
import { coverageNotes, formatScannedList } from "../scans/coverage.ts";
import { type Attempt, needsValue } from "./attempt.ts";
import { drilldownCheckKey, isSummaryPreviewWithFullListLink } from "./auto-drilldown.ts";
import { runAuxAutoDrilldown } from "./aux-drilldown.ts";
import { runSectionScansWithAux, withAuxListExtract } from "./aux-luna.ts";
import { verifyBeforeFinalize } from "./done-gate.ts";
import { valueLabelMatchesField } from "./fill-resolve.ts";
import { findOnLongPage } from "./find.ts";
import { askedScan, asksChange, listOnThisPage } from "./goal-intent.ts";
import { type AgentOptions, type AgentResult, ESCALATE } from "./outcomes.ts";
import { scanPressGate } from "./press-scan.ts";
import type { AgentState } from "./state.ts";

const NAVIGATE_LIST_CUE_RE = /\b(navigate to|go to|open|show)\b/i;
const FILTER_VIEW_CUE_RE = /\b(filter(?:ed|ing)?|label(?:s|ed)?|state|open issues|closed issues)\b/i;
const RETRIEVE_LIST_CUE_RE =
  /\b(get|find|count|extract|report|return|how many|which|list all|collect|price range|cheapest|most expensive|sum|total|average|lowest|highest)\b/i;

/** True when the goal only asks to navigate to / display a filtered list page rather than extract its items. */
export function isPureNavigationFilterGoal(goal: string): boolean {
  return NAVIGATE_LIST_CUE_RE.test(goal) && FILTER_VIEW_CUE_RE.test(goal) && !RETRIEVE_LIST_CUE_RE.test(goal);
}

function hasAnswerForm(page: Page): boolean {
  const actions = (page.actions ?? []) as Action[];
  return (
    actions.some((a) => a.kind === "fill") &&
    actions.some((a) => a.kind === "click" && /submit|send/i.test(String(a.label ?? "")))
  );
}

const PASSWORD_FIELD_RE = /password|passwd|パスワード/i;

/**
 * The answer field to name to the host (never filled here): a non-search field in a submit
 * control's own form when that settles it, else the only non-search field, else the first such.
 */
function collectAnswerField(actions: Action[]): Action | undefined {
  const fills = actions.filter(
    (a) =>
      a.kind === "fill" && !PASSWORD_FIELD_RE.test([a.role, a.type, a.label, a.placeholder].filter(Boolean).join(" ")),
  );
  if (!fills.length) return undefined;
  const isSearch = (a: Action) => /search|検索/i.test(`${a.label ?? ""} ${a.placeholder ?? ""}`);
  const submits = actions.filter(
    (a) => a.kind === "click" && a.role !== "link" && /submit|send/i.test(String(a.label ?? "")),
  );
  const inSubmitForm = fills.filter((a) => !isSearch(a) && submits.some((s) => (a.form ?? "") === (s.form ?? "")));
  if (inSubmitForm.length === 1) return inSubmitForm[0];
  const nonSearch = fills.filter((a) => !isSearch(a));
  if (nonSearch.length === 1) return nonSearch[0];
  return inSubmitForm[0] ?? nonSearch[0] ?? fills[0];
}

function holdsAnswer(plan: Plan, actions: Action[]): boolean {
  const field = collectAnswerField(actions);
  return (
    !!field &&
    (plan.values ?? []).some(
      (v) => v.value.trim() && !plan.stale_values?.includes(v.label) && valueLabelMatchesField(v.label, field),
    )
  );
}

async function executeListScanMode(
  run: Attempt,
  state: AgentState,
  step: number,
  options: AgentOptions,
  refuse: ((a: Action) => string | null) | null,
  mode: "lowest_price" | "collect" | "read_list",
): Promise<{ done: AgentResult } | { reobserve: true } | null> {
  const { browser, plan, recorder } = run;
  const pageUrl = String(run.page.url ?? "");
  const listKey = drilldownCheckKey(pageUrl);
  const key = mode === "read_list" ? `read_list\n${listKey}` : `${mode}\n${plan.goal}`;
  if (plan.scanned?.includes(key)) return null;
  if (mode === "read_list" && (plan.scanned ?? []).filter((s) => s.startsWith("read_list\n")).length >= 2) return null;
  state.listScanDone = true;
  plan.scanned = [...(plan.scanned ?? []), key]; // Before pressing: an uncertain press is never made again.
  // A call that already holds the text for the answer field has nothing to ask the host: the
  // normal loop types it, so a batch item or a first call with values can finish.
  // A list that once could not be read whole is scanned again, held answer or not.
  const unread = plan.unread_lists?.includes(pageUrl);
  if (mode === "collect" && !unread && holdsAnswer(plan, (run.page.actions ?? []) as Action[])) return null;
  const gate = scanPressGate(run, state.gate);
  if (mode === "collect") {
    // Section 6: code reads the whole list and sends nothing. A complete list stops the run
    // with `needs_value` naming the answer field, so the host chooses the rows that meet the
    // goal and the next call fills and submits through the normal loop and press gate. The
    // `plan.scanned` key above is kept, so that next call does not scan and stop again.
    const scan = await readCollectList(browser, refuse, plan.goal, { plan, gate });
    run.throwIfAborted();
    recorder.metric({
      type: "auto_scan" as const,
      attempt: run.number,
      step,
      mode,
      rows: scan.rows.length,
      pages: scan.pagesVisited,
      scrolls: scan.scrollSteps,
    });
    if (scan.outcome) return { done: run.refuseReadOnly("auto_scan", mode, scan.detail ?? "read-only") };
    run.page = await browser.observe();
    run.throwIfAborted();
    run.onChange(run.page);
    const list = formatScannedList(scan.rows, scan.coverage.complete, scan.pagesVisited, {
      reasons: scan.coverage.reasons,
      failed_details: scan.coverage.failed_details ?? [],
    });
    // Where this scan began and ended. Nothing is submitted, so an unread list also forgets the
    // collect scans kept for earlier goals: none of them may skip the next scan.
    const here = [pageUrl, String(run.page.url ?? "")];
    const markUnread = () => {
      plan.scanned = plan.scanned?.filter((done) => !done.startsWith("collect\n"));
      plan.unread_lists = [...new Set([...(plan.unread_lists ?? []), ...here])];
    };
    if (!scan.coverage.complete) {
      markUnread();
      const notes = coverageNotes(scan.coverage)
        .map((note, i) => `${scan.coverage.reasons[i]}: ${note}`)
        .join("; ");
      return {
        done: run.finish(
          ESCALATE,
          `The list was not read to its end (${notes}; ${scan.coverage.rows} rows on ${scan.coverage.pages} page(s)), so choosing or submitting from it would miss rows that were never read.`,
          { list },
        ),
      };
    }
    if (!scan.rows.length) {
      plan.scanned = plan.scanned.filter((done) => done !== key); // Nothing was pressed or sent.
      return null;
    }
    if (list.truncated) {
      markUnread();
      return {
        done: run.finish(
          ESCALATE,
          `The scanned list was read to its end but truncated when returned (${list.items.length} of ${list.count} items kept), ` +
            `so choosing from it would miss rows that were never handed over.`,
          { list },
        ),
      };
    }
    plan.unread_lists = plan.unread_lists?.filter((url) => !here.includes(url)); // Handed over whole.
    const actions = (run.page.actions ?? []) as Action[];
    const target = collectAnswerField(actions);
    if (!target) {
      return {
        done: run.finish(
          ESCALATE,
          `The list was read to its end, but no answer field was found on the page to name for the value to type.`,
          { list },
        ),
      };
    }
    const label = String(target.label ?? "").trim() || null;
    const stop = needsValue(run, target, actions);
    stop.list = list;
    const named = stop.fields?.find((f) => f.kind === target.kind && f.label === label);
    if (named) stop.field = named;
    const featured = list.featured_rows > 0 ? ` ${list.featured_rows} featured row(s) were excluded from list.` : "";
    stop.detail =
      `Scanned the whole list (${list.count} items across ${list.pages} page(s)); code chooses and sends nothing from it. ` +
      `Choose the rows that meet the goal from list and call again with values${label ? ` for "${label}"` : ""} holding the text to type.${featured}`;
    return { done: stop };
  }
  const res =
    mode === "lowest_price"
      ? await solveLowestPrice(browser, refuse, plan.goal, { plan, gate })
      : await readEntireList(browser, refuse, undefined, { plan, goal: plan.goal, gate });
  if (!res.ok && !res.outcome) plan.scanned = plan.scanned.filter((done) => done !== key); // Nothing was pressed or sent.
  run.throwIfAborted();
  const m = { type: "auto_scan" as const, attempt: run.number, step, mode };
  recorder.metric({
    ...m,
    rows: res.scan.rows.length,
    pages: res.scan.pagesVisited,
    scrolls: res.scan.scrollSteps,
  });
  if (res.outcome) return { done: run.refuseReadOnly("auto_scan", m.mode, res.detail ?? "read-only") };
  run.page = await browser.observe();
  run.throwIfAborted();
  run.onChange(run.page);
  if (!res.ok) {
    // The cheapest choice needs every row: a scan that stopped short escalates where it
    // stands instead of handing a partial list back to the loop, where a mutating action
    // could still be pressed on it (obligation 5). A read-only `read_list` that read
    // nothing simply leaves the page to Jev.
    if (mode !== "read_list" && !res.scan.coverage.complete) {
      const list = formatScannedList(res.scan.rows, res.scan.coverage.complete, res.scan.pagesVisited, {
        reasons: res.scan.coverage.reasons,
        failed_details: res.scan.coverage.failed_details ?? [],
      });
      const notes = coverageNotes(res.scan.coverage)
        .map((note, i) => `${res.scan.coverage.reasons[i]}: ${note}`)
        .join("; ");
      return {
        done: run.finish(
          ESCALATE,
          `The list was not read to its end (${notes}; ${res.scan.coverage.rows} rows on ${res.scan.coverage.pages} page(s)), so choosing or submitting from it would miss rows that were never read.`,
          { list },
        ),
      };
    }
    return null;
  }
  const list =
    "list" in res && res.list
      ? res.list
      : formatScannedList(res.scan.rows, res.scan.complete, res.scan.pagesVisited, {
          reasons: res.scan.coverage.reasons,
          failed_details: res.scan.coverage.failed_details ?? [],
        });
  // One row is not a list (a product page read as one, say), so reading it does not finish the goal.
  if (mode === "read_list" && list.count <= 1 && list.pages <= 1) return null;
  const chosen = "chosen" in res && res.chosen ? `; selected ${res.chosen.name}` : "";
  const summary = `scanned ${list.count} items across ${list.pages} page(s)${chosen}`;
  const out = await withAuxListExtract(
    summary,
    mode,
    plan.goal,
    list.items,
    recorder,
    { ...run.aux, signal: run.signal },
    list.complete && !list.truncated,
  );
  run.throwIfAborted();
  run.pushNote("recovery", `AUTO_SCAN_${mode.toUpperCase()}`, out.detail);
  const gated = await verifyBeforeFinalize({
    run,
    state,
    options,
    reason: out.detail,
    extra: { list, ...(out.extracted ? { extracted: out.extracted } : {}) },
  });
  if (gated.retry) return { reobserve: true };
  return gated.done ? { done: gated.done } : null;
}

/** Runs all pre-perception scans in priority order before invoking Layer 2 Jev `perceive`. */
export async function runPrePerceptionScans(
  run: Attempt,
  state: AgentState,
  step: number,
  options: AgentOptions,
  refuse: ((a: Action) => string | null) | null,
): Promise<{ done: AgentResult } | { reobserve: true } | null> {
  const { browser, plan } = run;
  const pageUrl = String(run.page.url ?? "");
  const listed = () => hasScannableList(browser, plan.goal);
  const mode = state.listScanDone ? null : await askedScan(run.policy, plan.goal, state, listed);
  run.throwIfAborted();

  if (mode === "lowest_price" || (mode === "collect" && hasAnswerForm(run.page))) {
    const out = await executeListScanMode(run, state, step, options, refuse, mode);
    if (out) return out;
  }

  const sec = await runSectionScansWithAux(run, state, browser, refuse, pageUrl, step);
  if (sec) {
    if (sec.readOnly) return { done: run.refuseReadOnly("auto_scan", sec.readOnly.kind, sec.readOnly.detail) };
    if (sec.doneAfter) {
      const gated = await verifyBeforeFinalize({
        run,
        state,
        options,
        reason: sec.detail ?? "",
        extra: sec.extracted ? { extracted: sec.extracted } : undefined,
      });
      if (gated.retry) return { reobserve: true };
      if (gated.done) return { done: gated.done };
    }
    return { reobserve: true };
  }

  const ddOut = await runAuxAutoDrilldown(run, state, step, options.allowedDomains, {}, options);
  if (ddOut) return ddOut;

  const listCheckKey = drilldownCheckKey(pageUrl);
  if (
    !state.listScanDone &&
    state.scanMode === "read_list" &&
    !state.listCheckedUrls.has(listCheckKey) &&
    !isPureNavigationFilterGoal(plan.goal) &&
    !asksChange(plan.goal) &&
    !isSummaryPreviewWithFullListLink(plan.goal, pageUrl, run.page)
  ) {
    state.listCheckedUrls.add(listCheckKey);
    const actionable = await listOnThisPage(run.policy, plan.goal, run.page);
    run.throwIfAborted();
    if (actionable) {
      const listOut = await executeListScanMode(run, state, step, options, refuse, "read_list");
      if (listOut) return listOut;
    }
  }

  if (await findOnLongPage(run, state.searched)) return { reobserve: true };
  return null;
}
