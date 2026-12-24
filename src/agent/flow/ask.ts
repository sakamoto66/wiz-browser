/** The two ways a step advances its item: SCAN reads a whole list, J asks Jev for one operation. */

import type { Decision, Item } from "../../core/types.ts";
import { type AgentResult, ESCALATE, STUCK } from "../outcomes.ts";
import { type Loop, type RunOptions, throwIfAborted } from "./context.ts";

/** A read item is the host agent's to do. */
export function handReadItem({ run, checklist }: Loop, item: Item | undefined): AgentResult | null {
  if (item?.kind !== "read" || !checklist) return null;
  const reason = `checklist item "${item.id}" needs the host to read the page with browser_read`;
  return run.finish(ESCALATE, reason, {
    checklist: checklist.report(),
    pending_items: [item.id],
  });
}

/** SCAN: the item is done only when the scan reached the end of the list. */
export async function runScan({ run, checklist, options }: Loop, item: Item): Promise<AgentResult | null> {
  const scanned = await (options.runChecklistAction as NonNullable<RunOptions["runChecklistAction"]>)(item, run.page);
  run.page = scanned.page;
  throwIfAborted(options.signal);
  run.onChange(run.page);
  if (!scanned.completed) {
    const reason =
      scanned.detail ??
      `checklist scan for item "${item.id}" stopped at ${scanned.stopped ?? "limit"} before the end of the list; call browser_do again to resume it from where it stopped`;
    checklist?.setStop(reason);
    run.recorder.event("checklist_scan", {
      attempt: run.number,
      item: item.id,
      kind: item.kind,
      completed: false,
      stopped: scanned.stopped ?? null,
    });
    return run.finish(STUCK, reason);
  }
  checklist?.completeScan(item.id);
  run.recorder.event("checklist_scan", {
    attempt: run.number,
    item: item.id,
    kind: item.kind,
    completed: true,
  });
  return null;
}

/** J: one request for the operation, its target and value, and the `done_<id>` judgments. */
export async function askJev({ run, checklist, values, options }: Loop, focus: string | null): Promise<Decision> {
  const { history } = run;
  run.decisions += 1;
  options.onDecision?.(run.decisions);
  const active = checklist
    ? {
        ...run.activePlan(),
        marks: checklist.marks(),
        focus,
        ask_done: checklist.askDone(focus),
      }
    : run.activePlan();
  let decision: Decision;
  try {
    decision = await run.policy.choose(values.markPage(run.page), active, history);
  } finally {
    if (active !== run.plan && active.missed_viewport_urls?.length) {
      run.plan.missed_viewport_urls = [
        ...new Set([...(run.plan.missed_viewport_urls ?? []), ...active.missed_viewport_urls]),
      ];
    }
  }
  throwIfAborted(options.signal);
  run.decision = decision;
  run.flushCalls();
  return decision;
}
