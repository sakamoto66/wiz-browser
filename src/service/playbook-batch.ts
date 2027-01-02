/**
 * `browser_playbook(action: "run_batch")`: runs N parameter sets of one approved Playbook,
 * or a suite of approved Playbooks (e.g. E2E suite), inside a single MCP call to minimize host LLM cost.
 * Never retries `uncertain` mutations and always closes leftover sessions cleanly.
 */

import { randomBytes } from "node:crypto";
import { CliExit } from "../commands/context.ts";
import { listPlaybooks, loadPlaybook } from "../storage/playbook.ts";
import * as sessionStore from "../storage/session.ts";
import { executeDo } from "./do.ts";
import { pressSummaryFor } from "./press-summary.ts";
import { registerInteractiveAbort } from "./runtime.ts";
import { executeSession } from "./session.ts";
import type {
  DoResult,
  PlaybookBatchItemResult,
  PlaybookBatchSummary,
  PlaybookInput,
  PlaybookResult,
} from "./types.ts";

interface BatchTarget {
  id: string;
  params: Record<string, string>;
}

function resolveBatchTargets(input: PlaybookInput): BatchTarget[] {
  const targets: BatchTarget[] = [];
  const playbookId = input.id ?? input.playbook;
  if (playbookId && input.items?.length) {
    for (const params of input.items) targets.push({ id: playbookId, params: params ?? {} });
  } else if (input.playbooks?.length) {
    for (const entry of input.playbooks) targets.push({ id: entry.id, params: entry.params ?? {} });
  } else if (input.site) {
    const wantedKind = input.playbook_kind ?? (input.kind === "workflow" || input.kind === "e2e" ? input.kind : "e2e");
    const matching = listPlaybooks().filter(
      (pb) => pb.status === "approved" && pb.id.startsWith(`${input.site}/`) && pb.kind === wantedKind,
    );
    if (!matching.length) {
      throw new CliExit(`No approved "${wantedKind}" playbooks found under site "${input.site}".`);
    }
    for (const pb of matching) targets.push({ id: pb.id, params: {} });
  } else {
    throw new CliExit(
      'action="run_batch" requires (`id` + `items`), `playbooks`, or `site` (approved playbooks only).',
    );
  }

  // Upfront validation: all referenced playbooks must exist and be approved (never run drafts in batch).
  for (const t of targets) {
    const pb = loadPlaybook(t.id);
    if (!pb) throw new CliExit(`Playbook not found: ${t.id}`);
    if (pb.status !== "approved") {
      throw new CliExit(`Playbook "${t.id}" is still draft. Approve it before running in a batch.`);
    }
  }
  return targets;
}

type Tally = Pick<
  PlaybookBatchSummary,
  | "passed"
  | "stopped"
  | "check_failed"
  | "check_inconclusive"
  | "exec_failed"
  | "uncertain"
  | "needs_human"
  | "regressions"
  | "total_fast_path_steps"
  | "total_jev_calls"
>;

/** How `browser_session` closes an item that left its session open. */
function closeStatusFor(status: DoResult["status"]) {
  if (status === "uncertain") return "abandoned";
  if (status === "budget") return "budget";
  if (status === "stopped") return "stopped";
  if (status === "check_failed") return "failed";
  return status === "done" ? "done" : "blocked";
}

async function runTarget(input: PlaybookInput, target: BatchTarget, sid: string, tally: Tally): Promise<DoResult> {
  const res = await executeDo({
    session: sid,
    playbook: target.id,
    params: target.params,
    mode: input.mode,
    profile: input.profile,
    auth: input.auth,
    headed: input.headed,
    browser: input.browser,
    aux: input.aux,
    aux_vision: input.aux_vision,
    close: true,
  });

  tally.total_fast_path_steps += res.stats?.fast_path_steps ?? 0;
  tally.total_jev_calls += res.stats?.jev_calls ?? 0;

  // Ensure no Chrome session leaks when an item stopped non-done or kept temp files open.
  if (!res.closed) {
    const status = closeStatusFor(res.status);
    await executeSession({ action: "close", session: sid, status, reason: "batch cleanup" }).catch(() => {});
  }
  return res;
}

interface Counted {
  item: PlaybookBatchItemResult;
  passed: boolean;
}

/** Counts one finished item and describes it for the summary. */
function countResult(res: DoResult, index: number, playbook: string, tally: Tally): Counted {
  const isReg = res.regression === "REGRESSION";
  if (isReg) tally.regressions += 1;
  const head = (status: string) => ({
    index,
    playbook,
    status,
    ...(res.verified !== undefined ? { verified: res.verified } : {}),
    ...(res.regression ? { regression: res.regression } : {}),
    ...(res.presses?.length ? { presses: res.presses } : {}),
  });

  if (res.status === "done" && res.verified !== false && res.verified !== null && !isReg) {
    tally.passed += 1;
    const item = {
      ...head("done"),
      ...(res.output ? { output: res.output } : {}),
      ...(res.unconfirmed ? { unconfirmed: res.unconfirmed } : {}),
    };
    return { item, passed: true };
  }
  if (res.status === "uncertain") tally.uncertain += 1;
  else if (res.status === "needs_human") tally.needs_human += 1;
  else if (res.status === "stopped") tally.stopped += 1;
  else if (res.status === "check_failed" || isReg || res.verified === false) tally.check_failed += 1;
  else if (res.status === "check_inconclusive" || res.verified === null) tally.check_inconclusive += 1;
  else tally.exec_failed += 1;
  const failedChecks = res.checks?.filter((c) => c.verdict !== "PASS");
  const item = {
    ...head(res.status),
    ...(res.needs?.why ? { why: res.needs.why } : {}),
    ...(failedChecks?.length ? { checks: failedChecks } : {}),
    ...(res.log ? { log: res.log } : {}),
  };
  return { item, passed: false };
}

/** The `stopped_early` reason when the batch must not go on after this item, else undefined. */
function stopReasonFor({ item, passed }: Counted, input: PlaybookInput): string | undefined {
  if (passed) return undefined;
  if (item.status === "uncertain" && (input.stop_on_uncertain ?? true)) return "uncertain";
  if (item.status === "needs_human") return "needs_human";
  if (item.status === "stopped") return input.stop_on_stopped ? "stopped" : undefined;
  return input.stop_on_error ? item.status : undefined;
}

export async function handleRunBatch(input: PlaybookInput): Promise<PlaybookResult> {
  const targets = resolveBatchTargets(input);
  const started = performance.now();
  const batchTag = randomBytes(3).toString("hex");

  const results: PlaybookBatchItemResult[] = [];
  const tally: Tally = {
    passed: 0,
    stopped: 0,
    check_failed: 0,
    check_inconclusive: 0,
    exec_failed: 0,
    uncertain: 0,
    needs_human: 0,
    regressions: 0,
    total_fast_path_steps: 0,
    total_jev_calls: 0,
  };
  let stoppedEarly: string | undefined;

  // A shutdown ends only the sessions that are open: the loop must not open the next one behind it.
  let shuttingDown = false;
  const unregisterAbort = registerInteractiveAbort(() => {
    shuttingDown = true;
  });

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const sid = `batch-${process.pid}-${batchTag}-${i + 1}`;
    try {
      const counted = countResult(await runTarget(input, target, sid, tally), i, target.id, tally);
      results.push(counted.item);
      stoppedEarly = stopReasonFor(counted, input);
    } catch (error) {
      tally.exec_failed += 1;
      const why = error instanceof Error ? error.message : String(error);
      const leftover = sessionStore.load(sid);
      const presses = leftover ? pressSummaryFor(leftover) : [];
      await executeSession({ action: "close", session: sid, status: "error", reason: "batch error cleanup" }).catch(
        () => {},
      );
      results.push({
        index: i,
        playbook: target.id,
        status: "error",
        why,
        ...(presses.length ? { presses } : {}),
      });
      if (input.stop_on_error) stoppedEarly = "error";
    }
    if (shuttingDown && i + 1 < targets.length) stoppedEarly ??= "shutdown";
    if (stoppedEarly) break;
  }
  unregisterAbort();

  const batch: PlaybookBatchSummary = {
    total: targets.length,
    ran: results.length,
    passed: tally.passed,
    stopped: tally.stopped,
    check_failed: tally.check_failed,
    check_inconclusive: tally.check_inconclusive,
    exec_failed: tally.exec_failed,
    failed: tally.check_failed + tally.exec_failed,
    uncertain: tally.uncertain,
    needs_human: tally.needs_human,
    regressions: tally.regressions,
    total_fast_path_steps: tally.total_fast_path_steps,
    total_jev_calls: tally.total_jev_calls,
    elapsed_ms: Math.round(performance.now() - started),
    ...(stoppedEarly ? { stopped_early: stoppedEarly } : {}),
    results,
  };

  return { action: "run_batch", batch };
}
