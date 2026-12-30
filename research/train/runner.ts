/** Per-task training runner: Attempt 1, oracle retries, Stage 2 facts extraction, and Playbook distillation. */

import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serializePlaybook } from "../../src/storage/playbook/serialize.ts";
import { totalUsage } from "../batch/acpx.ts";
import { cleanCommit } from "../batch/commit.ts";
import { cleanLeftSessions } from "../batch/local/run-one.ts";
import { leaseWeb, runTask } from "../batch/local/runner.ts";
import { trySessions } from "../batch/sessions.ts";
import { sourceFor } from "../batch/tasks/index.ts";
import type { AgentAdapter, Deps, Job, Json, TaskSource, UsageCounts } from "../batch/types.ts";
import {
  distillAndSavePlaybook,
  type ManifestEntry,
  peekDistilledSteps,
  playbookIdFor,
  selectAttemptLog,
  selectSuccessLog,
  type TrainOutcome,
} from "./distill.ts";
import { extractFacts } from "./facts.ts";
import type { TrainOptions } from "./options.ts";
import { buildOraclePrompt } from "./oracle.ts";

interface AttemptResult {
  attempt: number;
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

function attemptSummary(attempt: AttemptResult) {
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

function sumUsages(items: Array<UsageCounts | null | undefined>): UsageCounts | null {
  const valid = items.filter((u): u is UsageCounts => Boolean(u && Object.keys(u).length > 0));
  if (valid.length === 0) return null;
  return totalUsage(valid.map((usage) => ({ usage })));
}

export interface TrainOneContext {
  options: TrainOptions;
  adapter: AgentAdapter;
  deps: Deps;
  commit: string;
  resultsFile: string;
  firstOfKind: Set<string>;
  manifestEntries: Record<string, ManifestEntry>;
  counts: { first_ok: number; oracle_ok: number; failed: number };
  onStart: (home: string) => void;
  onFinish: () => void;
  onSaved: () => void;
  sharedBrowserUrl: string | null;
}

/** Runs one task through Attempt 1, optional oracle retries, Stage 2 facts, distillation, and JSONL recording. */
export async function trainOneTask(
  job: Job,
  isSerial: boolean,
  isExclusive: boolean,
  ctx: TrainOneContext,
): Promise<void> {
  const {
    options,
    adapter,
    deps,
    commit,
    resultsFile,
    firstOfKind,
    manifestEntries,
    counts,
    onStart,
    onFinish,
    onSaved,
    sharedBrowserUrl,
  } = ctx;
  if (cleanCommit(deps, false) !== commit) {
    throw new Error(`HEAD moved from ${commit} during training. Stopped.`);
  }
  const source = sourceFor(job.kind);
  const first = !firstOfKind.has(job.kind);
  firstOfKind.add(job.kind);
  source.beforeRun?.(
    job,
    {
      parallel: options.parallel,
      serial: isSerial,
      exclusive: isExclusive,
      firstOfKind: first,
      resetSerial: options.resetSerial,
    },
    deps,
  );
  await source.load?.(job, deps);
  const sites = job.kind === "webarena" ? (deps.webarenaTaskSites?.((job.data as { id: number }).id) ?? []) : [];
  const targetId = playbookIdFor(job, sites);

  deps.out(`TRAIN ${job.task} (attempt 1)`);
  const attempt1 = await runAttempt(job, source, 1, options, deps, adapter, onStart, sharedBrowserUrl);
  const attempts: AttemptResult[] = [attempt1];
  let outcome: TrainOutcome = attempt1.verdict === "ok" ? "first_ok" : "failed";
  let winner: AttemptResult | null = attempt1.verdict === "ok" ? attempt1 : null;
  let lastAttempt = attempt1;
  let facts: string[] = [];
  let factsError: string | undefined;
  let factsLogPath: string | undefined;
  let factsUsage: UsageCounts | null | undefined;
  let validated: boolean | null = null;

  for (let attempt = 2; !winner && lastAttempt.verdict === "ng" && attempt <= 1 + options.maxOracleRetries; attempt++) {
    if (!source.oracle) break;
    const prevFailed = lastAttempt;
    const hint = source.oracle(job, prevFailed.outDir, prevFailed.row, deps);
    source.beforeRun?.(
      job,
      {
        parallel: options.parallel,
        serial: isSerial,
        exclusive: isExclusive,
        firstOfKind: false,
        resetSerial: options.resetSerial,
      },
      deps,
    );
    const oracleSource: TaskSource = {
      ...source,
      prompt: (j, o, e) => buildOraclePrompt(source.prompt(j, o, e), hint),
    };
    deps.out(`TRAIN ${job.task} (attempt ${attempt}, oracle)`);
    const retried = await runAttempt(job, oracleSource, attempt, options, deps, adapter, onStart, sharedBrowserUrl);
    attempts.push(retried);
    lastAttempt = retried;
    if (retried.verdict === "ok") {
      winner = retried;
      outcome = "oracle_ok";
      if (options.factsEnabled) {
        const failedLog = selectAttemptLog(
          prevFailed.row,
          prevFailed.sessions,
          source.logs(job, prevFailed.home, prevFailed.outDir),
        );
        const successLog = selectSuccessLog(
          retried.row,
          retried.sessions,
          source.logs(job, retried.home, retried.outDir),
        );
        const goal =
          source.goal?.(job) ??
          source.prompt(
            job,
            retried.outDir,
            source.env(job, { model: options.model, full: options.full, out: retried.outDir }),
          );
        factsLogPath = join(options.out, "acpx", `facts-${job.task}.ndjson`);
        const extracted = await extractFacts({
          adapter,
          model: options.model,
          deps,
          goal,
          failureSummary: hint.failureSummary,
          attempt1Steps: peekDistilledSteps(targetId, failedLog),
          attempt2Steps: peekDistilledSteps(targetId, successLog),
          expectedAnswer: hint.expectedAnswer,
          logPath: factsLogPath,
        });
        facts = extracted.facts;
        factsError = extracted.error;
        factsUsage = extracted.usage;
      }
    }
  }

  let savedInfo: {
    playbook_id: string | null;
    playbook_path: string | null;
    skipped_playbook?: string;
    distill_error?: string;
    distill_summary?: unknown;
  } = { playbook_id: null, playbook_path: null };

  if (winner) {
    const successLog = selectSuccessLog(winner.row, winner.sessions, source.logs(job, winner.home, winner.outDir));
    const taskEnv = source.env(job, { model: options.model, full: options.full, out: winner.outDir });
    const target = join(options.playbooksOut, `${targetId}.toml`);
    const previous = existsSync(target) ? readFileSync(target, "utf8") : null;
    const distilled = distillAndSavePlaybook({
      job,
      sites,
      logPath: successLog,
      playbooksOut: options.playbooksOut,
      goal: source.goal?.(job),
      webarenaConfigPath: taskEnv.WEBARENA_CONFIG ?? null,
    });
    let validationError: string | undefined;
    if (distilled.saved) {
      // Learnt only if a run that is given the playbook and the candidate facts, but no answer, passes verify().
      const trial = mkdtempSync(join(tmpdir(), "wiz-browser-validate-"));
      try {
        const file = join(trial, distilled.relPath);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, serializePlaybook({ ...distilled.spec, facts: [...distilled.facts, ...facts] }));
        source.beforeRun?.(
          job,
          {
            parallel: options.parallel,
            serial: isSerial,
            exclusive: isExclusive,
            firstOfKind: false,
            resetSerial: options.resetSerial,
          },
          deps,
        );
        deps.out(`TRAIN ${job.task} (validation)`);
        const n = attempts.length + 1;
        const check = await runAttempt(job, source, n, options, deps, adapter, onStart, sharedBrowserUrl, trial);
        attempts.push(check);
        lastAttempt = check;
        validated = check.verdict === "ok";
      } catch (error) {
        // A validation run that fails to start must not leave the unvalidated playbook behind or stop the batch.
        validated = false;
        validationError = error instanceof Error ? error.message : String(error);
      } finally {
        rmSync(trial, { recursive: true, force: true });
      }
      if (!validated) {
        outcome = "failed";
        if (previous === null) rmSync(distilled.fullPath, { force: true });
        else writeFileSync(distilled.fullPath, previous);
      }
    }
    if (distilled.saved && validated) {
      savedInfo = {
        playbook_id: distilled.id,
        playbook_path: distilled.fullPath,
        distill_summary: distilled.summary,
      };
      manifestEntries[distilled.id] = {
        path: distilled.relPath,
        sha256: distilled.sha256,
        outcome: outcome as Exclude<TrainOutcome, "failed">,
        facts_count: distilled.facts.length,
      };
    } else {
      savedInfo = {
        playbook_id: null,
        playbook_path: null,
        skipped_playbook: distilled.saved ? "validation_failed" : distilled.skippedReason,
        ...(!distilled.saved && distilled.error ? { distill_error: distilled.error } : {}),
        ...(validationError ? { validation_error: validationError } : {}),
        ...(distilled.summary ? { distill_summary: distilled.summary } : {}),
      };
    }
  }

  counts[outcome] += 1;
  const factsCount = manifestEntries[savedInfo.playbook_id ?? ""]?.facts_count ?? 0;
  const record = {
    task: job.task,
    spec: job.spec,
    commit,
    agent: options.agent,
    model: options.model,
    facts_enabled: options.factsEnabled,
    outcome,
    home: lastAttempt.home,
    attempts: attempts.map(attemptSummary),
    ...savedInfo,
    facts_count: factsCount,
    fact_candidates: facts,
    validated,
    ...(factsLogPath ? { facts_log: factsLogPath } : {}),
    ...(factsError ? { facts_error: factsError } : {}),
    usage: sumUsages([...attempts.map((a) => a.row.usage as UsageCounts | null | undefined), factsUsage]),
  };
  appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
  onSaved();
  onFinish();
  deps.out(
    `  ${job.task} outcome=${outcome} playbook=${savedInfo.playbook_id ?? savedInfo.skipped_playbook ?? "none"} facts=${factsCount}`,
  );
  if (facts.length) {
    deps.out(`  ${job.task} fact candidates (not used until a person adds them to the Playbook's facts):`);
    for (const fact of facts) deps.out(`    - ${fact}`);
  }
}
