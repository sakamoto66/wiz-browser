/** One host run of a training task, judged by the task's `verify()`. */

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cleanLeftSessions } from "../batch/local/run-one.ts";
import { leaseWeb, runTask } from "../batch/local/runner.ts";
import { trySessions } from "../batch/sessions.ts";
import type { AgentAdapter, Deps, Job, Json, TaskSource } from "../batch/types.ts";
import type { TrainOptions } from "./options.ts";

export interface AttemptResult {
  attempt: number;
  outDir: string;
  home: string;
  row: Json;
  verdict: "ok" | "ng" | "pending";
  sessions: ReturnType<typeof trySessions>;
}

export async function runAttempt(
  job: Job,
  source: TaskSource,
  attempt: number,
  options: TrainOptions,
  deps: Deps,
  adapter: AgentAdapter,
  onStart?: (home: string) => void,
  sharedBrowserUrl: string | null = null,
  playbooksDir: string | null = null,
): Promise<AttemptResult> {
  const outDir = job.kind === "webarena" ? join(options.out, `attempt${attempt}`) : options.out;
  const home = join(options.out, "homes", `attempt${attempt}-${job.task}-${randomUUID().slice(0, 8)}`);
  const acpxLog = join(options.out, "acpx", `attempt${attempt}-${job.task}.ndjson`);
  if (job.kind === "webarena") {
    // Clear any partial files left by an earlier interrupted run before writing a fresh attempt.
    rmSync(join(outDir, String((job.data as { id: number }).id)), { recursive: true, force: true });
  }
  mkdirSync(outDir, { recursive: true });
  onStart?.(home);
  const web = await leaseWeb(job, source, deps);
  const runOpts = {
    model: options.model,
    full: options.full,
    out: outDir,
    playbooks: playbooksDir ? { arm: "dir" as const, dir: playbooksDir, tracked: false } : { arm: "off" as const },
  };
  const row = await runTask(job, source, home, acpxLog, runOpts, adapter, deps, web, sharedBrowserUrl);
  const readSessions = source.sessions;
  const sessions = readSessions ? trySessions(() => readSessions(job, home), home, deps.out) : null;
  if (job.kind === "webarena") {
    try {
      const id = String((job.data as { id: number }).id);
      deps.webarena(["eval", "--output-dir", outDir, "--task-ids", id]);
    } catch (error) {
      deps.out(
        `WARNING: eval failed for ${job.task} attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const verifiedRow = { task: job.task, ...row, ...(sessions ? { sessions } : {}) };
  const verdict = source.verify?.(verifiedRow, outDir)?.verdict ?? "pending";
  await cleanLeftSessions(home, deps);
  return { attempt, outDir, home, row: verifiedRow, verdict, sessions };
}

export function attemptSummary(attempt: AttemptResult) {
  return {
    attempt: attempt.attempt,
    verified: attempt.row.verified ?? null,
    status: attempt.row.status ?? null,
    end_reason: attempt.row.end_reason ?? null,
    verdict: attempt.verdict,
    log: attempt.row.log ?? null,
    acpx_log: attempt.row.acpx_log ?? null,
    usage: attempt.row.usage ?? null,
  };
}
