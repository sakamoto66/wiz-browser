/** The long-list tasks: compare the items, find the control for more of them, and collect the matching ones. */

import type { Page, Plan } from "../../core/types.ts";
import { MATCH, NO, type Row } from "../../scans/collect.ts";
import { type Best, type Candidate, describeBest, KEEP, NONE } from "../../scans/compare.ts";
import { modelState } from "../base.ts";
import { type Json, validateChoice } from "../jev-client.ts";
import { COLLECT_RULES, COMPARE_RULES, MORE_RULES } from "../prompts.ts";
import { candidateCriterion, taskBrief } from "./brief.ts";

/**
 * The comparison's state: the plan only, not the page. With the page in the state, Jev favoured an item on
 * screen over a better best that had scrolled away. Each item's own text is in the question.
 */
export function compareState(page: Page, plan: Plan): Record<string, unknown> {
  const { page: _page, elements: _elements, action_history: _history, ...state } = modelState(page, [], plan);
  return state;
}

/** The comparison question: items in view, and the best one so far or NONE. */
export function buildCompare(
  plan: Plan,
  criterion: string,
  best: Best | null,
  candidates: Candidate[],
): Record<string, unknown> {
  const criteria = new Map<string, string>();
  for (const item of candidates) criteria.set(item.key, candidateCriterion(item));
  if (best) criteria.set(KEEP, `Keep the current best: ${describeBest(best)}`);
  else criteria.set(NONE, "No listed item fits the criterion");
  return {
    compare: {
      type: "choice",
      criteria,
      instructions: { ...taskBrief(plan), criterion, current_best: describeBest(best), rules: COMPARE_RULES },
    },
  };
}

export function parseCompare(answers: Json, best: Best | null, candidates: Candidate[]): string {
  const keys = [...candidates.map((item) => item.key), best ? KEEP : NONE];
  return validateChoice(answers.compare ?? {}, keys).choice;
}

/** The question that finds Claude's control for more items among the elements in view, or NONE. */
export function buildMore(control: string, candidates: Candidate[]): Record<string, unknown> {
  const criteria = new Map<string, string>();
  for (const item of candidates) criteria.set(item.key, candidateCriterion(item));
  criteria.set(NONE, "The host agent's control is not listed, or it is disabled");
  return { more: { type: "choice", criteria, instructions: { control, rules: MORE_RULES } } };
}

export function parseMore(answers: Json, candidates: Candidate[]): string {
  const keys = [...candidates.map((item) => item.key), NONE];
  return validateChoice(answers.more ?? {}, keys).choice;
}

/**
 * The collection's state: the plan, and the criterion with its rules once, for all the item questions of a batch.
 * Each question repeating them cost about 150 tokens an item.
 */
export function collectState(page: Page, plan: Plan, criterion: string): Record<string, unknown> {
  return { ...compareState(page, plan), collect_task: { criterion, rules: COLLECT_RULES } };
}

/** The collection questions: one per item, MATCH or NO. The criterion and rules are in the state. */
export function buildCollect(criterion: string, rows: Row[]): Record<string, unknown> {
  const questions: Record<string, unknown> = {};
  for (const row of rows) {
    questions[`item_${row.key}`] = {
      type: "choice",
      criteria: new Map([
        [MATCH, `It meets the criterion: ${criterion}`],
        [NO, "It does not, its text does not show it, or it is not an item of the list"],
      ]),
      instructions: { item: row.text },
    };
  }
  return questions;
}

/** The keys answered MATCH, of one MATCH-or-NO question per item named `<prefix>_<key>`. */
export function parseMatches(answers: Json, prefix: string, items: { key: string }[]): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (validateChoice(answers[`${prefix}_${item.key}`] ?? {}, [MATCH, NO]).choice === MATCH) keys.add(item.key);
  }
  return keys;
}
