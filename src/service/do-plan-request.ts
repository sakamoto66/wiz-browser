/** The `needs_plan` reply of `browser_do`: what the host agent needs to write a checklist for a new session. */

import { MAX_ITEMS } from "../agent/checklist.ts";
import * as agent from "../agent/index.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Item, Page } from "../core/types.ts";
import type * as session from "../storage/session.ts";
import { refreshFacts, siteKnowledge } from "./knowledge.ts";
import type { DoResult } from "./types.ts";

/** List-shape evidence read deterministically from the opened page, so the host need not guess how a list loads. */
function pageEvidence(page: Page | null | undefined) {
  const actions: Array<Record<string, unknown>> = Array.isArray(page?.actions) ? page.actions : [];
  const labels = actions.map((action) => (typeof action.label === "string" ? action.label : "")).filter(Boolean);
  const text = typeof page?.text === "string" ? page.text : "";
  const terminalMarkers = text
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        line.length <= 120 &&
        /shown\.?$|scroll down for more|no more|end of (the )?(list|table|results)/i.test(line),
    )
    .slice(0, 5);
  const paginationControls = [
    ...new Set(labels.filter((label) => /next page|previous page|show more|load more|show all/i.test(label))),
  ].slice(0, 5);
  const scroll = (page?.scroll ?? {}) as { height?: number };
  const viewportHeight = typeof page?.h === "number" ? page.h : undefined;
  return {
    scrollable:
      typeof scroll.height === "number" && typeof viewportHeight === "number" && scroll.height > viewportHeight,
    pagination_controls: paginationControls,
    terminal_markers: terminalMarkers,
    visible_actions: actions.length,
  };
}

type PageEvidence = ReturnType<typeof pageEvidence>;

/** A starting skeleton for whole-list goals; the host edits, exempts, or replaces it freely. */
function suggestedItems(goal: string, evidence: PageEvidence, fieldLabels: string[] = []): Item[] | undefined {
  const wholeListGoal =
    /\b(all|every|whole|entire|lowest|highest|cheapest|most|best)\b/i.test(goal) ||
    /全て|すべて|全件|最低|最安|最高|最大|一番/.test(goal);
  const hasList =
    evidence.scrollable || evidence.pagination_controls.length > 0 || evidence.terminal_markers.length > 0;
  // Search-then-act goals: the search term must appear as a case-sensitive predicate (event type,
  // so a later page cannot un-mark it) before Jev judges the search done from a similar heading.
  const searchTerm = goal.match(/search for\s+([A-Z][\w-]*(?:\s+[A-Z][\w-]*)*)/i)?.[1];
  if ((!wholeListGoal || !hasList) && searchTerm && fieldLabels.length > 0) {
    return [
      {
        id: "search_submit",
        what: `Search submitted for ${searchTerm}`,
        done_when: `text:${searchTerm}`,
        kind: "act",
        type: "event",
      },
      {
        id: "goal_state",
        what: "The stopping state described by the goal is shown",
        done_when: "The stopping state described by the goal is visible",
        kind: "condition",
        requires: ["search_submit"],
      },
    ];
  }
  if (!wholeListGoal || !hasList) return undefined;
  const terminal = evidence.terminal_markers[0];
  return [
    {
      id: "collect_all",
      what: "Every entry in the list on this page is loaded, scrolling/loading/paging until no new entries appear",
      done_when: terminal ? `text:${terminal}` : "The end of the list is reached and no new entries load",
      kind: "collect",
      kind_args: {
        criterion: "every entry in the list on this page",
        more: "scroll to the end repeatedly, press the next-page/show-more control when present, until no new entries appear; then report every entry",
        max_pages: 25,
      },
    },
    {
      id: "find_best",
      what: "The entry that best meets the goal is identified from the collected entries",
      done_when: "The best entry and the evidence for it are known from the full collected list",
      kind: "compare",
      requires: ["collect_all"],
      kind_args: { criterion: "the entry that best satisfies the goal over all collected entries" },
    },
    {
      id: "choose_best",
      what: "Act on the identified entry only",
      done_when: "The goal's stopping state is shown after acting on the identified entry",
      kind: "act",
      requires: ["collect_all", "find_best"],
    },
  ];
}

/** What the host agent needs to write a checklist for a new session: the page, its fields, and the item format. */
export function planRequest(state: session.State): NonNullable<DoResult["plan_request"]> {
  const secret = (action: Record<string, unknown>): boolean =>
    /password|passwd|パスワード/i.test(
      [action.role, action.type, action.label, action.placeholder].filter(Boolean).join(" "),
    );
  const fields = ((state.page?.actions ?? []) as Record<string, unknown>[])
    .filter((action) => ["fill", "select", "upload"].includes(String(action.kind)))
    .filter((action) => !secret(action))
    .map((action) => {
      const field: Record<string, unknown> = { kind: action.kind, label: action.label };
      for (const key of ["role", "placeholder", "pattern", "value", "current_value", "options"]) {
        if (action[key] !== undefined && action[key] !== "") field[key] = action[key];
      }
      return field;
    });
  const evidence = pageEvidence(state.page);
  const fromPlaybook = state.playbook_items;
  const suggested =
    fromPlaybook ??
    suggestedItems(state.plan.goal, evidence, fields.map((field) => String(field.label ?? "")).filter(Boolean));
  refreshFacts(state);
  const knowledge = siteKnowledge(state);
  return {
    goal: state.plan.goal,
    url: String(state.page?.url ?? ""),
    title: String(state.page?.title ?? ""),
    fields,
    page_evidence: evidence,
    ...(suggested ? { suggested_items: suggested } : {}),
    ...(knowledge ? { site_knowledge: knowledge } : {}),
    format: [
      "checklist: [{ id, what, done_when, requires?, kind?, kind_args?, actor?, type? }]",
      "id: 1-32 letters, digits, _ or - (the host agent's own; other items refer to it)",
      "what: what must become true, in words; do not write how",
      "done_when: a check expectation (field:, checked:, count:, url:, title:, text:, no-text:) whenever the goal names a visible state, value, or end-of-list marker; otherwise a sentence Jev judges",
      "requires: an AND of ids; an entry that is an array is an OR of those ids",
      "kind: act (default), condition, compare, collect, or read (read uses the host's browser_read)",
      "compare/collect kind_args: { criterion, more?, max_pages?, max_scrolls? (scan budgets, clamped to 50 pages / 300 scrolls) }",
      "whole-list goals (all/every/lowest/highest over a loaded list): enumeration as a collect item whose kind_args.more tells the scan to scroll/load/page until no new entries appear, then compare/act items that require it; a scan that stops short of the end does not complete the item",
      "page_evidence: list shape detected on this page (scrollable, pagination controls, end-of-list markers); use it to choose collect/compare items and terminal predicates",
      fromPlaybook
        ? "suggested_items: the steps of the approved playbook for this goal; adjust them to the page as it is now, keep the human ones, and send them as checklist"
        : "suggested_items (when present): a starting skeleton for a whole-list goal; edit, exempt, or replace it freely",
      ...(knowledge ? ["site_knowledge: what is known about this site; its note says how far to trust it"] : []),
      "values: supply a value for every field the goal sets, by the labels in fields; omit a label only when the goal gives it no value",
      "actor: agent (default), human (a person acts in the window), host (work outside the browser)",
      "type: state (default, judged again on every page) or event (stays done once seen done)",
      `at most ${MAX_ITEMS} items`,
    ],
  };
}

/** Ends the call without asking Jev: the host agent writes or corrects the checklist. */
export function pauseForPlan(
  recorder: Recorder,
  { state, forcedPlan, invalidItems }: { state: session.State; forcedPlan: boolean; invalidItems: string | null },
): agent.AgentResult {
  const rejections = invalidItems ? (Number(state.checklist_plan_rejections) || 0) + 1 : 0;
  if (invalidItems) state.checklist_plan_rejections = rejections;
  const tooManyRejections = rejections > 2;
  const request = planRequest(state);
  recorder.event("needs_plan", {
    attempt: 1,
    fields: request.fields.length,
    ...(invalidItems ? { rejected: true } : {}),
    ...(invalidItems ? { rejection_count: rejections } : {}),
  });
  return {
    outcome: tooManyRejections ? agent.PLAN_INVALID : agent.NEEDS_PLAN,
    detail: invalidItems
      ? tooManyRejections
        ? `checklist rejected more than 2 times; start a new session after correcting the items: ${invalidItems}`
        : `items were rejected (correction ${rejections} of 2): ${invalidItems}`
      : forcedPlan
        ? "first call on a new session: the page is open; write the checklist for this page from the fields/evidence below and call again with checklist"
        : "write the checklist for this page and call again with checklist",
    page: state.page,
    actions: 0,
    decisions: 0,
    elapsed_ms: 0,
  };
}
