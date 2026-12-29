/** Phase 1 CLI: runs tasks, retries failures with oracle hints, distills approved Playbooks + Stage 2 facts. */

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, relative } from "node:path";
import { readJobs, serialSpecs } from "../batch/cli-options.ts";
import { cleanCommit } from "../batch/commit.ts";
import { defaults } from "../batch/deps.ts";
import { AutoParallelController, readMemorySnapshot } from "../batch/local/auto-parallel.ts";
import { cleanLeftSessions } from "../batch/local/run-one.ts";
import { leaseWeb, runTask } from "../batch/local/runner.ts";
import { trySessions } from "../batch/sessions.ts";
import { jsonLines } from "../batch/shared.ts";
import { sourceFor, TASK_SOURCES } from "../batch/tasks/index.ts";
import type { AgentAdapter, Deps, Job, Json, TaskSource } from "../batch/types.ts";
import {
  distillAndSavePlaybook,
  type ManifestEntry,
  mergeManifest,
  peekDistilledSteps,
  playbookIdFor,
  selectSuccessLog,
  type TrainOutcome,
} from "./distill.ts";
import { extractFacts } from "./facts.ts";
import { readTrainOptions, type TrainOptions } from "./options.ts";
import { buildOraclePrompt } from "./oracle.ts";

interface AttemptResult {
  outDir: string;
  home: string;
  row: Json;
  verdict: "ok" | "ng" | "pending";
  sessions: ReturnType<typeof trySessions>;
}

async function runAttempt(
  job: Job,
  source: TaskSource,
  attempt: number,
  options: TrainOptions,
  deps: Deps,
  adapter: AgentAdapter,
): Promise<AttemptResult> {
  const outDir = job.kind === "webarena" ? join(options.out, `attempt${attempt}`) : options.out;
  const home = join(options.out, "homes", `attempt${attempt}-${job.task}-${randomUUID().slice(0, 8)}`);
  const acpxLog = join(options.out, "acpx", `attempt${attempt}-${job.task}.ndjson`);
  mkdirSync(outDir, { recursive: true });
  const web = await leaseWeb(job, source, deps);
  const runOpts = { model: options.model, full: options.full, out: outDir, playbooks: { arm: "off" as const } };
  const row = await runTask(job, source, home, acpxLog, runOpts, adapter, deps, web);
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
  const verifiedRow = sessions ? { ...row, sessions } : row;
  const verdict = source.verify?.(verifiedRow, outDir)?.verdict ?? "pending";
  await cleanLeftSessions(home, deps);
  return { outDir, home, row: verifiedRow, verdict, sessions };
}

function attemptSummary(attempt: AttemptResult) {
  return {
    verified: attempt.row.verified ?? null,
    status: attempt.row.status ?? null,
    end_reason: attempt.row.end_reason ?? null,
    verdict: attempt.verdict,
    log: attempt.row.log ?? null,
    acpx_log: attempt.row.acpx_log ?? null,
    usage: attempt.row.usage ?? null,
  };
}

function onceLaunched(adapter: AgentAdapter): AgentAdapter {
  let kept: ReturnType<AgentAdapter["launch"]> | null = null;
  return {
    ...adapter,
    launch(deps) {
      kept ??= adapter.launch(deps);
      return kept;
    },
  };
}

export async function trainPlaybooks(argv: string[], deps: Deps = defaults): Promise<void> {
  const options = readTrainOptions(argv, deps);
  const adapter = onceLaunched(options.adapter);
  if (!relative(process.cwd(), options.out).startsWith("..")) {
    try {
      deps.git("check-ignore", "-q", join(options.out, "train-results.jsonl"));
    } catch {
      throw new Error("--out must be outside the repository or ignored by git");
    }
  }
  const commit = cleanCommit(deps, false);
  deps.out(`ACPX ${deps.acpxVersion()}`);
  const all = readJobs(options.specs, 1, deps);
  const serial = serialSpecs(options.serial, all);
  mkdirSync(options.out, { recursive: true });
  const resultsFile = join(options.out, "train-results.jsonl");
  const existing = jsonLines(resultsFile);
  const doneTasks = new Set(existing.map((row) => String(row.task)));

  const queued: Job[] = [];
  const exclusiveQueued: Job[] = [];
  const later: Job[] = [];
  for (const job of all) {
    if (doneTasks.has(job.task)) continue;
    if (serial.has(job.spec)) later.push(job);
    else if (sourceFor(job.kind).mustRunExclusively?.(job, deps)) exclusiveQueued.push(job);
    else queued.push(job);
  }

  const pending = [...queued, ...exclusiveQueued, ...later];
  for (const source of TASK_SOURCES) {
    const jobs = pending.filter((job) => job.kind === source.kind);
    if (jobs.length > 0) source.beforeAll?.(jobs, deps);
  }

  const manifestEntries: Record<string, ManifestEntry> = {};
  const counts = { first_ok: 0, oracle_ok: 0, failed: 0 };
  for (const row of existing) {
    if (row.outcome === "first_ok" || row.outcome === "oracle_ok" || row.outcome === "failed") {
      counts[row.outcome as TrainOutcome] += 1;
    }
  }

  const trainOne = async (job: Job, isSerial: boolean, isExclusive: boolean) => {
    const source = sourceFor(job.kind);
    await source.load?.(job, deps);
    const sites = job.kind === "webarena" ? (deps.webarenaTaskSites?.((job.data as { id: number }).id) ?? []) : [];
    const targetId = playbookIdFor(job, sites);

    deps.out(`TRAIN ${job.task} (attempt 1)`);
    const attempt1 = await runAttempt(job, source, 1, options, deps, adapter);
    let outcome: TrainOutcome = attempt1.verdict === "ok" ? "first_ok" : "failed";
    let winner: AttemptResult | null = attempt1.verdict === "ok" ? attempt1 : null;
    let lastAttempt = attempt1;
    let attempt2: AttemptResult | null = null;
    let facts: string[] = [];
    let factsError: string | undefined;

    for (let attempt = 2; !winner && attempt <= 1 + options.maxOracleRetries; attempt++) {
      if (!source.oracle) break;
      const hint = source.oracle(job, lastAttempt.outDir, lastAttempt.row, deps);
      source.beforeRun?.(
        job,
        { parallel: 1, serial: isSerial, exclusive: isExclusive, firstOfKind: false, resetSerial: options.resetSerial },
        deps,
      );
      const oracleSource: TaskSource = {
        ...source,
        prompt: (j, o, e) => buildOraclePrompt(source.prompt(j, o, e), hint),
      };
      deps.out(`TRAIN ${job.task} (attempt ${attempt}, oracle)`);
      const retried = await runAttempt(job, oracleSource, attempt, options, deps, adapter);
      attempt2 = retried;
      lastAttempt = retried;
      if (retried.verdict === "ok") {
        winner = retried;
        outcome = "oracle_ok";
        if (options.factsEnabled) {
          const a1Log = selectSuccessLog(attempt1.row, attempt1.sessions);
          const a2Log = selectSuccessLog(retried.row, retried.sessions);
          const extracted = await extractFacts({
            adapter,
            model: options.model,
            deps,
            goal: source.prompt(
              job,
              retried.outDir,
              source.env(job, { model: options.model, full: options.full, out: retried.outDir }),
            ),
            failureSummary: hint.failureSummary,
            attempt1Steps: peekDistilledSteps(targetId, a1Log),
            attempt2Steps: peekDistilledSteps(targetId, a2Log),
            logPath: join(options.out, "acpx", `facts-${job.task}.ndjson`),
          });
          facts = extracted.facts;
          factsError = extracted.error;
        }
      }
    }

    let savedInfo: {
      playbook_id: string | null;
      playbook_path: string | null;
      skipped_playbook?: string;
      distill_summary?: unknown;
    } = { playbook_id: null, playbook_path: null };

    if (winner) {
      const successLog = selectSuccessLog(winner.row, winner.sessions);
      const distilled = distillAndSavePlaybook({
        job,
        sites,
        logPath: successLog,
        playbooksOut: options.playbooksOut,
        facts,
      });
      if (distilled.saved) {
        savedInfo = {
          playbook_id: distilled.id,
          playbook_path: distilled.fullPath,
          distill_summary: distilled.summary,
        };
        manifestEntries[distilled.id] = {
          path: distilled.relPath,
          sha256: distilled.sha256,
          outcome: outcome as Exclude<TrainOutcome, "failed">,
          facts_count: facts.length,
        };
      } else {
        savedInfo = {
          playbook_id: null,
          playbook_path: null,
          skipped_playbook: distilled.skippedReason,
          ...(distilled.summary ? { distill_summary: distilled.summary } : {}),
        };
      }
    }

    counts[outcome] += 1;
    const record = {
      task: job.task,
      spec: job.spec,
      commit,
      agent: options.agent,
      model: options.model,
      outcome,
      attempt1: attemptSummary(attempt1),
      ...(attempt2 ? { attempt2: attemptSummary(attempt2) } : {}),
      ...savedInfo,
      facts_count: facts.length,
      ...(factsError ? { facts_error: factsError } : {}),
      usage: winner?.row.usage ?? attempt1.row.usage ?? null,
    };
    appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
    deps.out(
      `  ${job.task} outcome=${outcome} playbook=${savedInfo.playbook_id ?? savedInfo.skipped_playbook ?? "none"} facts=${facts.length}`,
    );
  };

  if (queued.length > 0) {
    const initial = Math.max(1, Math.min(options.parallel, queued.length));
    const max = options.autoParallel ? Math.max(initial, Math.min(options.maxParallel, queued.length)) : initial;
    const controller = new AutoParallelController({ initial, max, startedAt: deps.now() });
    const snapshotFn = deps.memorySnapshot ?? readMemorySnapshot;
    const inFlight = new Set<Promise<void>>();
    while (queued.length > 0 || inFlight.size > 0) {
      if (options.autoParallel && queued.length > 0)
        controller.decide(inFlight.size, queued.length, deps.now(), snapshotFn());
      while (queued.length > 0 && inFlight.size < controller.target) {
        const next = queued.shift() as Job;
        const p = trainOne(next, false, false);
        inFlight.add(p);
        void p.finally(() => inFlight.delete(p));
      }
      if (inFlight.size > 0) await Promise.race(inFlight);
    }
  }
  for (const job of exclusiveQueued) await trainOne(job, false, true);
  for (const job of later) await trainOne(job, true, true);

  if (pending.length > 0 || Object.keys(manifestEntries).length > 0) {
    mergeManifest(options.playbooksOut, {
      commit,
      agent: options.agent,
      model: options.model,
      factsEnabled: options.factsEnabled,
      counts,
      entries: manifestEntries,
    });
  }
  deps.out(
    `TRAIN first_ok=${counts.first_ok} oracle_ok=${counts.oracle_ok} failed=${counts.failed} out=${options.playbooksOut}`,
  );
}
