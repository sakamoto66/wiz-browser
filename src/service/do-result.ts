/** The reply of `browser_do`: the status of an outcome, the page, and what changed since the last call. */

import * as agent from "../agent/index.ts";
import type { Hooks } from "../commands/context.ts";
import { BUDGET, CHECK_FAIL, CHECK_INCONCLUSIVE, OK, UNCERTAIN } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { HistoryEntry } from "../core/types.ts";
import type * as session from "../storage/session.ts";
import { computeVerified } from "./do-receipt.ts";
import { compactElements, compactPageText, sessionArtifacts, throwIfOpAborted } from "./runtime.ts";
import { executeSession } from "./session.ts";
import type { CheckItemResult, DoDrilldownResult, DoPageExtractResult, DoResult, DoStatus } from "./types.ts";

const OUTCOME_STATUS: Record<string, DoStatus> = {
  [agent.GOAL_REPORTED]: "done",
  [agent.STOP_CONDITION]: "stopped",
  [agent.CHECK_FAILED]: "check_failed",
  [agent.CHECK_INCONCLUSIVE]: "check_inconclusive",
  [agent.NEEDS_VALUE]: "needs_value",
  [agent.NEEDS_HUMAN]: "needs_human",
  [agent.ESCALATE]: "escalate",
  [agent.STUCK]: "stuck",
  [agent.BLOCKED]: "blocked",
  [agent.READ_ONLY]: "read_only",
  [agent.UNCERTAIN]: "uncertain",
  [agent.ATTEMPT_BUDGET]: "budget",
  [agent.JEV_FAILED]: "jev_failed",
};

/** Remembers which fields this call stopped on, so the next call may correct exactly those. */
export function noteStoppedFields(state: session.State, agentResult: agent.AgentResult): void {
  const labels = [agentResult.field, ...(agentResult.fields ?? [])]
    .map((field) => field?.label)
    .filter((label): label is string => typeof label === "string" && label.length > 0);
  if (labels.length) state.plan.awaiting_value_fields = [...new Set(labels)];
  else delete state.plan.awaiting_value_fields;
}

function summarizeActions(history: HistoryEntry[], sinceIndex: number): string[] {
  return history.slice(sinceIndex).map((h) => {
    const label = h.action ? JSON.stringify(String(h.action).slice(0, 50)) : "";
    const op = String(h.operation ?? h.kind ?? "").toUpperCase();
    const changed = h.page_changed === false ? " (no change)" : "";
    return `${op}${label ? ` ${label}` : ""}${changed}`;
  });
}

/**
 * One verdict per condition of a step: a condition judged again counts by its last verdict, except that only a PASS
 * takes back a FAIL.
 */
export function latestCheckItems(items: CheckItemResult[]): CheckItemResult[] {
  const latest = new Map<string, CheckItemResult>();
  for (const item of items) {
    const key = JSON.stringify([item.step_id, item.step_index, item.check]);
    if (latest.get(key)?.verdict === "FAIL" && item.verdict === "INCONCLUSIVE") continue;
    latest.set(key, item);
  }
  return [...latest.values()];
}

export function buildDoResult(
  state: session.State,
  sid: string,
  beforeCount: number,
  agentResult: agent.AgentResult,
  extras: { drilldown?: DoDrilldownResult; page_extract?: DoPageExtractResult } = {},
): DoResult {
  const status: DoStatus = OUTCOME_STATUS[agentResult.outcome] ?? "error";
  const needElements = status !== "done";
  const hasNeeds = Boolean(agentResult.detail || agentResult.field || agentResult.fields?.length);
  return {
    status,
    session: sid,
    url: String(state.page?.url ?? ""),
    title: String(state.page?.title ?? ""),
    attempt: state.plan.attempt ?? 1,
    actions: summarizeActions(state.history, beforeCount),
    ...(agentResult.extracted ? { extracted: agentResult.extracted } : { text: compactPageText(state.page) }),
    ...(needElements ? { elements: compactElements(state.page).items } : {}),
    ...(status !== "done" && hasNeeds
      ? {
          needs: {
            ...(agentResult.detail ? { why: agentResult.detail } : {}),
            ...(agentResult.field ? { field: agentResult.field } : {}),
            ...(agentResult.fields?.length ? { fields: agentResult.fields } : {}),
          },
        }
      : {}),
    ...(agentResult.stopped_by ? { stopped_by: agentResult.stopped_by } : {}),
    ...(agentResult.check_items?.length
      ? { checks: agentResult.check_items, verified: computeVerified(agentResult.check_items) }
      : {}),
    ...(agentResult.downloads?.length ? { downloads: agentResult.downloads } : {}),
    ...(agentResult.list ? { list: agentResult.list } : {}),
    ...(extras.drilldown ? { drilldown: extras.drilldown } : {}),
    ...(agentResult.visual ? { visual: agentResult.visual } : {}),
    ...(extras.page_extract ? { page_extract: extras.page_extract } : {}),
    ...(state.playbook ? { matched_playbook: state.playbook } : {}),
    ...(state.site ? { matched_site: state.site } : {}),
    log: state.log,
    ...sessionArtifacts(state),
    exit_code:
      status === "uncertain"
        ? UNCERTAIN
        : status === "budget"
          ? BUDGET
          : status === "check_failed"
            ? CHECK_FAIL
            : status === "check_inconclusive"
              ? CHECK_INCONCLUSIVE
              : OK,
  };
}

/** What the session held before this call, to report only what changed. */
export function snapshotSession(state: session.State) {
  return {
    actions: state.history.length,
    // A continuation call on an unchanged page need not resend its text.
    hadSession: state.history.length > 0,
    url: typeof state.page?.url === "string" ? state.page.url : null,
    text: typeof state.page?.text === "string" ? state.page.text : null,
  };
}

/** Adds the delta of a repeat call, and drops the page text and elements when the text is unchanged. */
export function addDelta(result: DoResult, before: ReturnType<typeof snapshotSession>, state: session.State): void {
  if (!before.hadSession) return;
  const textChanged = before.text === null || typeof state.page?.text !== "string" || state.page.text !== before.text;
  result.delta = {
    page_url_changed: before.url !== null && state.page?.url !== before.url,
    page_text_changed: textChanged,
    ...(!textChanged ? { text_unchanged: true } : {}),
  };
  if (!textChanged) {
    delete result.text;
    delete result.elements;
  }
}

/** Records on the session and in the log what the loop left behind. */
export async function noteLoopResult(
  state: session.State,
  res: agent.AgentResult,
  attemptDeps: { driver: import("../browser/driver.ts").Driver; recorder: Recorder; signal: AbortSignal },
): Promise<void> {
  const { driver, recorder, signal } = attemptDeps;
  throwIfOpAborted(signal);
  state.page = res.page;
  state.ran = true;
  if (agent.CHECKED_OUTCOMES.includes(res.outcome)) {
    await agent.checkPage(driver, recorder, "escalation", state.plan.attempt ?? 1, state.page.url);
    throwIfOpAborted(signal);
  }
  if (res.jev) recorder.event("jev_failed", { attempt: state.plan.attempt ?? 1, ...res.jev });
}

/** Closes the session for `close: true` and carries the close's log and artifacts into the result. */
export async function closeSession(
  result: DoResult,
  sid: string,
  reason: string,
  hooks: Hooks,
  keepResults = false,
): Promise<void> {
  const closed = await executeSession(
    {
      action: "close",
      session: sid,
      status: "done",
      reason,
      unconfirmed: true,
      ...(keepResults ? { keep_results: true } : {}),
    },
    hooks,
  );
  if (closed.status !== "already_closed") {
    result.closed = true;
  }
  result.log = closed.log ?? result.log;
  if (closed.har) result.har = closed.har;
  if (closed.review) result.review = closed.review;
  if (closed.screenshots) result.screenshots = closed.screenshots;
}
