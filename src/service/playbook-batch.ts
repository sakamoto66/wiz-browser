/**
 * `browser_playbook(action: "run_batch")`: runs N parameter sets of one approved Playbook,
 * or a suite of approved Playbooks (e.g. E2E suite), inside a single MCP call to minimize host LLM cost.
 * Never retries `uncertain` mutations and always closes leftover sessions cleanly.
 */

import { randomBytes } from "node:crypto";
import { CliExit } from "../commands/context.ts";
import { listPlaybooks, loadPlaybook } from "../storage/playbook.ts";
import { executeDo } from "./do.ts";
import { executeSession } from "./session.ts";
import type { PlaybookBatchItemResult, PlaybookBatchSummary, PlaybookInput, PlaybookResult } from "./types.ts";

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

export async function handleRunBatch(input: PlaybookInput): Promise<PlaybookResult> {
  const targets = resolveBatchTargets(input);
  const stopOnUncertain = input.stop_on_uncertain ?? true;
  const stopOnError = input.stop_on_error ?? false;
  const stopOnStopped = input.stop_on_stopped ?? false;
  const started = performance.now();
  const batchTag = randomBytes(3).toString("hex");

  const results: PlaybookBatchItemResult[] = [];
  let passed = 0;
  let stopped = 0;
  let checkFailed = 0;
  let checkInconclusive = 0;
  let execFailed = 0;
  let uncertain = 0;
  let needsHuman = 0;
  let regressions = 0;
  let totalFastPath = 0;
  let totalJevCalls = 0;
  let stoppedEarly: string | undefined;

  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    const sid = `batch-${batchTag}-${i + 1}`;
    try {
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

      totalFastPath += res.stats?.fast_path_steps ?? 0;
      totalJevCalls += res.stats?.jev_calls ?? 0;

      // Ensure no Chrome session leaks when an item stopped non-done or kept temp files open.
      if (!res.closed) {
        const closeStatus =
          res.status === "uncertain"
            ? "abandoned"
            : res.status === "budget"
              ? "budget"
              : res.status === "stopped"
                ? "stopped"
                : res.status === "check_failed"
                  ? "failed"
                  : res.status === "done"
                    ? "done"
                    : "blocked";
        await executeSession({ action: "close", session: sid, status: closeStatus, reason: "batch cleanup" }).catch(
          () => {},
        );
      }

      const isReg = res.regression === "REGRESSION";
      if (isReg) regressions += 1;
      const ok = res.status === "done" && res.verified !== false && res.verified !== null && !isReg;

      if (ok) {
        passed += 1;
        results.push({
          index: i,
          playbook: target.id,
          status: "done",
          ...(res.verified !== undefined ? { verified: res.verified } : {}),
          ...(res.regression ? { regression: res.regression } : {}),
          ...(res.output ? { output: res.output } : {}),
          ...(res.unconfirmed ? { unconfirmed: res.unconfirmed } : {}),
        });
      } else {
        if (res.status === "uncertain") uncertain += 1;
        else if (res.status === "needs_human") needsHuman += 1;
        else if (res.status === "stopped") stopped += 1;
        else if (res.status === "check_failed" || isReg || res.verified === false) checkFailed += 1;
        else if (res.status === "check_inconclusive" || res.verified === null) checkInconclusive += 1;
        else execFailed += 1;
        const failedChecks = res.checks?.filter((c) => c.verdict !== "PASS");
        results.push({
          index: i,
          playbook: target.id,
          status: res.status,
          ...(res.verified !== undefined ? { verified: res.verified } : {}),
          ...(res.regression ? { regression: res.regression } : {}),
          ...(res.needs?.why ? { why: res.needs.why } : {}),
          ...(failedChecks?.length ? { checks: failedChecks } : {}),
          ...(res.log ? { log: res.log } : {}),
        });
        if (res.status === "uncertain" && stopOnUncertain) {
          stoppedEarly = "uncertain";
          break;
        }
        if (res.status === "needs_human") {
          stoppedEarly = "needs_human";
          break;
        }
        if (res.status === "stopped" && stopOnStopped) {
          stoppedEarly = "stopped";
          break;
        }
        if (stopOnError && res.status !== "stopped") {
          stoppedEarly = res.status;
          break;
        }
      }
    } catch (error) {
      execFailed += 1;
      await executeSession({ action: "close", session: sid, status: "error", reason: "batch error cleanup" }).catch(
        () => {},
      );
      results.push({
        index: i,
        playbook: target.id,
        status: "error",
        why: error instanceof Error ? error.message : String(error),
      });
      if (stopOnError) {
        stoppedEarly = "error";
        break;
      }
    }
  }

  const batch: PlaybookBatchSummary = {
    total: targets.length,
    ran: results.length,
    passed,
    stopped,
    check_failed: checkFailed,
    check_inconclusive: checkInconclusive,
    exec_failed: execFailed,
    failed: checkFailed + execFailed,
    uncertain,
    needs_human: needsHuman,
    regressions,
    total_fast_path_steps: totalFastPath,
    total_jev_calls: totalJevCalls,
    elapsed_ms: Math.round(performance.now() - started),
    ...(stoppedEarly ? { stopped_early: stoppedEarly } : {}),
    results,
  };

  return { action: "run_batch", batch };
}
