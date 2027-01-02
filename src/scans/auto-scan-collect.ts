/**
 * Collect-and-send over a scanned list (press-safety section 6): code reads the goal's numeric
 * conditions, Jev confirms them, ambiguous amounts or mixed currencies stop the send, rows are
 * judged by code, and the fill and submit go through the press gate. Split from auto-scan.ts,
 * which keeps the scanning entry points and re-exports solveCollectList from here.
 */

import { type Actor, READ_ONLY } from "../agent/outcomes.ts";
import type { ScanPressGate } from "../agent/press-scan.ts";
import type { Action, Page, Plan, Policy } from "../core/types.ts";
import { findAct, goAndScroll, type ReadOnlyOutcome, type RefuseFn, roExtra, safeAct } from "./auto-scan-pages.ts";
import { extractRowsScript, type ScannedRow } from "./auto-scan-rows.ts";
import { type ScanResult, scanEntireList } from "./auto-scan-traverse.ts";
import { type CollectNotSentReason, type NumericCondition, parseNumericConditions } from "./collect-conditions.ts";
import {
  collectSendBlock,
  confirmNumericConditions,
  hasUnparsedAmount,
  rowMatchesConditions,
} from "./collect-judge.ts";
import { hasUnreadWording } from "./collect-wording.ts";

export interface SolveCollectResult extends ReadOnlyOutcome {
  ok: boolean;
  matches: string[];
  scan: ScanResult;
  /** Why nothing was sent, when the scan read the list but section 6 stopped the send. */
  notSent?: CollectNotSentReason;
  /** The numeric conditions code read from the goal (press-safety section 6.1). */
  conditions?: NumericCondition[];
}

/** Best-effort clearing of the answer field when the submit is known not to have run (the gate
 *  refused it before pressing, the page went stale so nothing ran, or no submit control remained),
 *  so no filled-but-unsent answer remains. Only the field that was filled is touched. Returns whether
 *  it was cleared. */
async function clearAnswerFill(
  browser: Actor,
  refuse: RefuseFn | null,
  gate: ScanPressGate | undefined,
  input: Action,
): Promise<boolean> {
  try {
    const page = await browser.observe();
    const target = findAct(page, (a) => a.kind === "fill" && (input.id ? a.id === input.id : a.node === input.node));
    return Boolean(target) && (await safeAct(browser, page, target as Action, "", refuse, gate)).ok;
  } catch {
    // Clearing must not turn a refused press into a retry or mask its outcome.
    return false;
  }
}

const clearedNote = (cleared: boolean) =>
  cleared ? "the filled answer was cleared" : "the filled answer could not be cleared and may still be in the field";

/**
 * Collect-and-send (press-safety section 6): code reads the goal's numeric conditions, Jev confirms
 * they are all of them and correct, ambiguous amounts or mixed currencies stop the send, rows are
 * judged by code, and the fill and submit go through the press gate. When the send is stopped here
 * the caller hands the read list to the normal loop; an incomplete scan never reaches this point.
 */
export async function solveCollectList(
  browser: Actor,
  goal: string,
  refuse: RefuseFn | null = null,
  opts: { plan?: Plan | null; gate?: ScanPressGate; policy?: Pick<Policy, "scoreNoul"> | null } = {},
): Promise<SolveCollectResult> {
  const scan = await scanEntireList(browser, 15, refuse, { plan: opts.plan, goal, requiresAll: true, gate: opts.gate });
  if (scan.outcome === READ_ONLY) return { ok: false, matches: [], scan, outcome: READ_ONLY, detail: scan.detail };
  if (!scan.complete) return { ok: false, matches: [], scan };
  if (scan.rows.some((r) => r.priceUnread)) {
    return {
      ok: false,
      matches: [],
      scan,
      notSent: "unreadable_rows",
      detail: "a row shows an amount whose reading is undecidable (such as 1.299,00), so no row can be judged safely",
    };
  }
  const nonFeatured = scan.rows.filter((r) => !r.inFeatured);
  const pool = nonFeatured.length ? nonFeatured : scan.rows;
  const conditions = parseNumericConditions(goal);
  if (hasUnparsedAmount(goal)) {
    return {
      ok: false,
      matches: [],
      scan,
      conditions,
      notSent: "leftover_numbers",
      detail:
        "the goal mentions an amount or storage figure that no read condition uses, so it may state a condition code did not read; nothing is submitted automatically",
    };
  }
  if (conditions.length && hasUnreadWording(goal)) {
    return {
      ok: false,
      matches: [],
      scan,
      conditions,
      notSent: "unread_wording",
      detail:
        "the goal has wording that the read conditions do not carry (such as a superlative, an alternative or an unread comparison), so nothing is submitted automatically",
    };
  }
  if (!conditions.length) {
    return {
      ok: false,
      matches: [],
      scan,
      conditions,
      notSent: "no_conditions",
      detail: "the goal states no numeric condition code can read, so nothing is submitted automatically",
    };
  }
  const block = collectSendBlock(pool, conditions, goal);
  if (block) return { ok: false, matches: [], scan, conditions, notSent: block.notSent, detail: block.detail };
  if (!(await confirmNumericConditions(opts.policy, goal, conditions))) {
    return {
      ok: false,
      matches: [],
      scan,
      conditions,
      notSent: "conditions_unconfirmed",
      detail:
        "the conditions read from the goal were not confirmed as complete and correct, so nothing is submitted automatically",
    };
  }
  const matchedRows = pool.filter((r) => rowMatchesConditions(r, conditions));
  const matches = [...new Set(matchedRows.map((r) => r.name))];
  // An empty answer is never sent: no match can also mean the condition was not understood.
  if (!matches.length) {
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "no_matches",
      detail: "no row meets the confirmed conditions",
    };
  }

  const topRes = await goAndScroll(browser, scan.startUrl, 0, refuse, opts.gate);
  if (!topRes.ok && topRes.outcome === READ_ONLY) return { ok: false, matches, scan, conditions, ...roExtra(topRes) };

  // Reopen each other page a matched row came from and find the same row there again (section 6.4).
  // Rows on the start address were read in the document the scan finished on or returned to, so
  // they need no reopening; a row that cannot be found again stops the send.
  const otherPages = new Map<string, typeof matchedRows>();
  for (const row of matchedRows) {
    if (!row.pageUrl || row.pageUrl === scan.startUrl) continue;
    otherPages.set(row.pageUrl, [...(otherPages.get(row.pageUrl) ?? []), row]);
  }
  for (const [pageUrl, pageRows] of otherPages) {
    const res = await goAndScroll(browser, pageUrl, pageRows[0].scrollY, refuse, opts.gate);
    if (!res.ok && res.outcome === READ_ONLY) return { ok: false, matches, scan, conditions, ...roExtra(res) };
    const shown = (await browser.evaluate?.(extractRowsScript())) as { rows: ScannedRow[] } | null;
    const keys = new Set((shown?.rows ?? []).map((r) => r.key));
    const missing = pageRows.find((r) => !keys.has(r.key));
    if (missing) {
      // The loop takes over from where the scan started, not from the reopened page.
      await goAndScroll(browser, scan.startUrl, 0, refuse, opts.gate);
      return {
        ok: false,
        matches,
        scan,
        conditions,
        notSent: "row_not_found",
        detail: `row "${missing.name}" could not be found again on its page, so nothing is submitted`,
      };
    }
  }
  if (otherPages.size) {
    const backRes = await goAndScroll(browser, scan.startUrl, 0, refuse, opts.gate);
    if (!backRes.ok && backRes.outcome === READ_ONLY)
      return { ok: false, matches, scan, conditions, ...roExtra(backRes) };
  }

  const page = await browser.observe();
  // A link such as "Send feedback" goes somewhere else; it is not a control that submits the answer.
  const isSubmit = (a: Action) => a.kind === "click" && a.role !== "link" && /submit|send/i.test(String(a.label ?? ""));
  const submitBefore = findAct(page, isSubmit);
  // The answer field is the one field in the submit's own form that is not a search box, and the
  // submit is the only submit-like control; anything else would be a guess.
  const oneSubmit = ((page.actions ?? []) as Action[]).filter(isSubmit).length === 1;
  const fills = ((page.actions ?? []) as Action[]).filter((a) => a.kind === "fill");
  // Outside any form, several fields cannot be told apart.
  const answer =
    fills.length > 1 && !submitBefore?.form
      ? []
      : fills.filter(
          (a) =>
            (a.form ?? "") === (submitBefore?.form ?? "") && !/search|検索/i.test(`${a.label} ${submitBefore?.label}`),
        );
  const input = oneSubmit && answer.length === 1 ? answer[0] : undefined;
  if (!input || !submitBefore) {
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "no_form",
      detail: "no single answer field with a submit control was found, so nothing is filled or submitted",
    };
  }
  // A submit this session refuses leaves nothing to fill for.
  const refused = refuse?.(submitBefore);
  if (refused) {
    return { ok: false, matches, scan, conditions, outcome: READ_ONLY, detail: `read-only: ${refused}` };
  }
  const answerText = matches.join(", ");
  const fillRes = await safeAct(browser, page, input, answerText, refuse, opts.gate);
  if (!fillRes.ok) {
    // A stale fill ran nothing (StalePage means nothing was executed), like a gate refusal.
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "press_failed",
      detail: fillRes.stale
        ? "the fill did not run because the page went stale, so nothing was filled"
        : fillRes.gateDetail
          ? `the gate refused the fill before it ran: ${fillRes.gateDetail}`
          : undefined,
      ...roExtra(fillRes),
    };
  }

  let page2: Page;
  try {
    page2 = await browser.observe();
  } catch (error) {
    await clearAnswerFill(browser, refuse, opts.gate, input);
    throw error;
  }
  // Only the control seen before filling: another that says "send" may do something else.
  // A page may draw the same button again on input: then the only submit-like control, with the
  // same label in the same form, is it.
  const submits = ((page2.actions ?? []) as Action[]).filter(isSubmit);
  const only = submits.length === 1 ? submits[0] : undefined;
  const submit =
    submits.find((a) => (submitBefore.node === undefined ? a.id === submitBefore.id : a.node === submitBefore.node)) ??
    (only?.label === submitBefore.label && only?.form === submitBefore.form ? only : undefined);
  // A field drawn again has lost what was typed, so pressing would send an empty answer.
  const kept = findAct(
    page2,
    (a) => a.kind === "fill" && (input.node === undefined ? a.id === input.id : a.node === input.node),
  );
  if (!kept) {
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "press_failed",
      detail: "the answer field was drawn again after filling, so nothing is submitted",
    };
  }
  // The same field emptied or rewritten by the page would send something else than the answer.
  if (typeof kept.value === "string" && kept.value.trim() !== answerText.trim()) {
    const cleared = await clearAnswerFill(browser, refuse, opts.gate, input);
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "press_failed",
      detail: `the answer field does not hold what was typed, so nothing is submitted; ${clearedNote(cleared)}`,
    };
  }
  if (!submit) {
    const cleared = await clearAnswerFill(browser, refuse, opts.gate, input);
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "press_failed",
      detail: `the submit control disappeared after filling; ${clearedNote(cleared)}`,
    };
  }
  const submitRes = await safeAct(browser, page2, submit, null, refuse, opts.gate);
  if (submitRes.ok) return { ok: true, matches, scan, conditions };
  // A gate refusal stops the press before it runs, and a stale result ran nothing either
  // (StalePage means nothing was executed): in both cases nothing was submitted, so the filled
  // answer is cleared.
  if (submitRes.gateDetail || submitRes.stale) {
    const cleared = await clearAnswerFill(browser, refuse, opts.gate, input);
    const why = submitRes.stale
      ? "the submit did not run because the page went stale"
      : "the gate refused the submit before pressing";
    return {
      ok: false,
      matches,
      scan,
      conditions,
      notSent: "press_failed",
      detail: `${why}, so nothing was submitted; ${clearedNote(cleared)}`,
    };
  }
  // A read-only refusal ran nothing either.
  const cleared = await clearAnswerFill(browser, refuse, opts.gate, input);
  const extra = roExtra(submitRes);
  return {
    ok: false,
    matches,
    scan,
    conditions,
    notSent: "press_failed",
    ...extra,
    detail: `${extra.detail ?? "the submit did not run"}; ${clearedNote(cleared)}`,
  };
}
