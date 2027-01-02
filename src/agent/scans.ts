/**
 * Pre-perception Layer 3 scan orchestrator with clean priority ordering:
 * 1. Actionable list scans (`lowest_price` / `collect`)
 * 2. Paginated section scans (`reviews` / `orders`)
 * 3. Automatic list-to-detail drilldown (`auto_drilldown` / `aux_drilldown`)
 * 4. Generic `read_list` scan
 * 5. Long-page `findOnLongPage` scroll
 */

import type { Action, Page } from "../core/types.ts";
import { hasScannableList, readEntireList, solveCollectList, solveLowestPrice } from "../scans/auto-scan.ts";
import { coverageNotes, formatScannedList } from "../scans/coverage.ts";
import type { Attempt } from "./attempt.ts";
import { drilldownCheckKey, isSummaryPreviewWithFullListLink } from "./auto-drilldown.ts";
import { runAuxAutoDrilldown } from "./aux-drilldown.ts";
import { runSectionScansWithAux, withAuxListExtract } from "./aux-luna.ts";
import { verifyBeforeFinalize } from "./done-gate.ts";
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
  const gate = scanPressGate(run, state.gate);
  const res =
    mode === "lowest_price"
      ? await solveLowestPrice(browser, refuse, plan.goal, { plan, gate })
      : mode === "collect"
        ? await solveCollectList(browser, plan.goal, refuse, { plan, gate, policy: run.policy })
        : await readEntireList(browser, refuse, undefined, { plan, goal: plan.goal, gate });
  if (!res.ok && !res.outcome) plan.scanned = plan.scanned.filter((done) => done !== key); // Nothing was pressed or sent.
  run.throwIfAborted();
  const matched = "matches" in res ? res.matches.length : undefined;
  const notSent = "notSent" in res ? res.notSent : undefined;
  const m = { type: "auto_scan" as const, attempt: run.number, step, mode };
  recorder.metric({
    ...m,
    rows: res.scan.rows.length,
    pages: res.scan.pagesVisited,
    scrolls: res.scan.scrollSteps,
    ...(matched !== undefined ? { matched } : {}),
    ...(notSent ? { not_sent: notSent } : {}),
  });
  if (res.outcome) return { done: run.refuseReadOnly("auto_scan", m.mode, res.detail ?? "read-only") };
  run.page = await browser.observe();
  run.throwIfAborted();
  run.onChange(run.page);
  if (!res.ok) {
    // The cheapest choice and collect-and-send need every row: a scan that stopped short
    // escalates where it stands instead of handing a partial list back to the loop, where a
    // mutating action could still be pressed on it (obligation 5). A read-only `read_list`
    // that read nothing simply leaves the page to Jev.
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
    // Collect read the whole list but section 6 stopped the automatic send (unconfirmed or
    // unreadable conditions, ambiguous amounts, mixed currencies): hand the read list to the
    // normal loop instead of submitting or escalating (press-safety section 6).
    if (mode === "collect" && res.scan.coverage.complete && res.scan.rows.length) {
      const list = formatScannedList(res.scan.rows, res.scan.coverage.complete, res.scan.pagesVisited, {
        reasons: res.scan.coverage.reasons,
        failed_details: res.scan.coverage.failed_details ?? [],
      });
      const reason = "notSent" in res && res.notSent ? res.notSent : "not_sent";
      const detail =
        "detail" in res && res.detail ? res.detail : "the conditions were not confirmed for automatic submission";
      // The detail carries the stop reason verbatim (for example that a stale submit ran nothing
      // and was cleared), so the hint records why the automatic submission stopped.
      run.tacticalHints.push(
        `Collect scan read the whole list, but the automatic submission stopped here (${detail}). ` +
          `Scanned list (${list.count} items): ${list.items.join("; ").slice(0, 1200)}`,
      );
      run.pushNote("recovery", "AUTO_SCAN_COLLECT_NOT_SENT", `${reason}: ${detail}`);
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
