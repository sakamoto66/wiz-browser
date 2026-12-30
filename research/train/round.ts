/** One round of learning a task: a run, retries with the answer, distillation and the validation run. */

import { rmSync } from "node:fs";
import { join } from "node:path";
import type { sourceFor } from "../batch/tasks/index.ts";
import type { Job, TaskSource, UsageCounts } from "../batch/types.ts";
import { type AttemptResult, runAttempt } from "./attempt.ts";
import { endedOnUnmetCheckpoint } from "./checkpoints.ts";
import {
  distillPlaybook,
  type ManifestEntry,
  peekDistilledSteps,
  selectAttemptLog,
  selectSuccessLog,
  type TrainOutcome,
  writeTrained,
} from "./distill.ts";
import { extractFacts } from "./facts.ts";
import { buildOraclePrompt } from "./oracle.ts";
import type { TrainOneContext } from "./runner.ts";
import { makeTrialDir } from "./trial.ts";

export interface RoundContext extends TrainOneContext {
  job: Job;
  source: ReturnType<typeof sourceFor>;
  sites: string[];
  targetId: string;
  isSerial: boolean;
  isExclusive: boolean;
}

interface SavedInfo {
  playbook_id: string | null;
  playbook_path: string | null;
  skipped_playbook?: string;
  validation_error?: string;
  distill_error?: string;
  distill_summary?: unknown;
}

export interface Round {
  outcome: TrainOutcome;
  /** Runs with the answer this round took. */
  retries: number;
  facts: string[];
  factsError?: string;
  factsLogPath?: string;
  factsUsage?: UsageCounts | null;
  savedInfo: SavedInfo;
  entry?: ManifestEntry;
  /** Null when the round produced no Playbook to validate. */
  validated: boolean | null;
  /** The validation run judged the Playbook and it did not hold: worth learning again. */
  relearn: boolean;
}

function reset(context: RoundContext, firstOfKind = false): void {
  const { job, source, options, deps, isSerial: serial, isExclusive: exclusive } = context;
  const { parallel, resetSerial } = options;
  source.beforeRun?.(job, { parallel, serial, exclusive, firstOfKind, resetSerial }, deps);
}

function run(context: RoundContext, source: TaskSource, attempt: number, playbooks: string | null = null) {
  const { job, options, deps, adapter, onStart, sharedBrowserUrl } = context;
  return runAttempt(job, source, attempt, options, deps, adapter, onStart, sharedBrowserUrl, playbooks);
}

async function factCandidates(
  context: RoundContext,
  failed: AttemptResult,
  passed: AttemptResult,
  hint: { failureSummary: string; expectedAnswer: string },
  number: number,
) {
  const { job, source, options, deps, adapter, targetId } = context;
  const log = (from: typeof selectSuccessLog, one: AttemptResult) =>
    from(one.row, one.sessions, source.logs(job, one.home, one.outDir));
  const goal =
    source.goal?.(job) ??
    source.prompt(
      job,
      passed.outDir,
      source.env(job, { model: options.model, full: options.full, out: passed.outDir }),
    );
  const logPath = join(options.out, "acpx", `facts-${job.task}${number > 1 ? `-${number}` : ""}.ndjson`);
  const extracted = await extractFacts({
    adapter,
    model: options.model,
    deps,
    goal,
    failureSummary: hint.failureSummary,
    attempt1Steps: peekDistilledSteps(targetId, log(selectAttemptLog, failed)),
    attempt2Steps: peekDistilledSteps(targetId, log(selectSuccessLog, passed)),
    expectedAnswer: hint.expectedAnswer,
    logPath,
  });
  return {
    facts: extracted.facts,
    factsError: extracted.error,
    factsLogPath: logPath,
    factsUsage: extracted.usage,
  };
}

/** Appends every run to `attempts`, whose length numbers them across rounds. */
export async function learnRound(context: RoundContext, attempts: AttemptResult[], number: number): Promise<Round> {
  const { job, source, sites, options, deps } = context;
  if (number > 1) reset(context);

  deps.out(`TRAIN ${job.task} (attempt ${attempts.length + 1}${number > 1 ? ", learning again" : ""})`);
  let last = await run(context, source, attempts.length + 1);
  attempts.push(last);
  const round: Round = {
    outcome: last.verdict === "ok" ? "first_ok" : "failed",
    retries: 0,
    facts: [],
    savedInfo: { playbook_id: null, playbook_path: null },
    validated: null,
    relearn: false,
  };
  let winner = last.verdict === "ok" ? last : null;

  while (!winner && last.verdict === "ng" && round.retries < options.maxOracleRetries && source.oracle) {
    const failed = last;
    const hint = source.oracle(job, failed.outDir, failed.row, deps);
    reset(context);
    const oracleSource: TaskSource = {
      ...source,
      prompt: (j, o, e) => buildOraclePrompt(source.prompt(j, o, e), hint),
    };
    deps.out(`TRAIN ${job.task} (attempt ${attempts.length + 1}, oracle)`);
    last = await run(context, oracleSource, attempts.length + 1);
    attempts.push(last);
    round.retries += 1;
    if (last.verdict !== "ok") continue;
    winner = last;
    round.outcome = "oracle_ok";
    if (options.factsEnabled) Object.assign(round, await factCandidates(context, failed, last, hint, number));
  }
  if (!winner) return round;

  const successLog = selectSuccessLog(winner.row, winner.sessions, source.logs(job, winner.home, winner.outDir));
  const taskEnv = source.env(job, { model: options.model, full: options.full, out: winner.outDir });
  const distilled = distillPlaybook({
    job,
    sites,
    logPath: successLog,
    playbooksOut: options.playbooksOut,
    goal: source.goal?.(job),
    webarenaConfigPath: taskEnv.WEBARENA_CONFIG ?? null,
  });
  if (!distilled.saved) {
    round.savedInfo = {
      ...round.savedInfo,
      skipped_playbook: distilled.skippedReason,
      ...(distilled.error ? { distill_error: distilled.error } : {}),
      ...(distilled.summary ? { distill_summary: distilled.summary } : {}),
    };
    return round;
  }

  // Do not write to options.playbooksOut until validation passes so interrupts can never leave unvalidated files.
  const trial = makeTrialDir(distilled, options.playbooksOut);
  let validationError: string | undefined;
  try {
    reset(context);
    deps.out(`TRAIN ${job.task} (validation)`);
    const check = await run(context, source, attempts.length + 1, trial);
    attempts.push(check);
    // verify() can pass although the Playbook's own checkpoint stops the run: that one is not learnt.
    const validationLogs = check.sessions ?? source.logs(job, check.home, check.outDir).map((log) => ({ log }));
    if (endedOnUnmetCheckpoint(validationLogs)) validationError = "checkpoint_unmet";
    round.validated = check.verdict === "ok" && !validationError;
    round.relearn = !round.validated && (check.verdict === "ng" || Boolean(validationError));
  } catch (error) {
    // A validation run that fails to start must not leave an unvalidated playbook behind or stop the batch.
    round.validated = false;
    validationError = error instanceof Error ? error.message : String(error);
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }

  if (!round.validated) {
    round.outcome = "failed";
    round.savedInfo = {
      ...round.savedInfo,
      skipped_playbook: "validation_failed",
      ...(validationError ? { validation_error: validationError } : {}),
      distill_summary: distilled.summary,
    };
    return round;
  }
  writeTrained(distilled.fullPath, distilled.toml);
  round.savedInfo = {
    playbook_id: distilled.id,
    playbook_path: distilled.fullPath,
    distill_summary: distilled.summary,
  };
  round.entry = {
    path: distilled.relPath,
    sha256: distilled.sha256,
    outcome: round.outcome as Exclude<TrainOutcome, "failed">,
    facts_count: distilled.facts.length,
  };
  return round;
}
