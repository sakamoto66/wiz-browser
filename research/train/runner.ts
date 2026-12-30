import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { totalUsage } from "../batch/acpx.ts";
import { cleanCommit } from "../batch/commit.ts";
import { sourceFor } from "../batch/tasks/index.ts";
import type { AgentAdapter, Deps, Job, UsageCounts } from "../batch/types.ts";
import { type AttemptResult, attemptSummary } from "./attempt.ts";
import { type ManifestEntry, playbookIdFor } from "./distill.ts";
import type { TrainOptions } from "./options.ts";
import { learnRound, type RoundContext } from "./round.ts";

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
  const { options, deps, commit, resultsFile, firstOfKind, manifestEntries, counts, onFinish, onSaved } = ctx;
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
  const taskSite = source.site?.(job).id;
  const sites = taskSite ? [taskSite] : (deps.webarenaTaskSites?.((job.data as { id: number }).id) ?? []);
  const targetId = playbookIdFor(job, sites);

  const round: RoundContext = { job, source, sites, targetId, isSerial, isExclusive, ...ctx };
  const attempts: AttemptResult[] = [];
  const rounds = [await learnRound(round, attempts, 1)];
  // A Playbook that fails its validation run is learnt again from the start, once: the same one is not retried.
  if (rounds[0].relearn) rounds.push(await learnRound(round, attempts, 2));
  const last = rounds[rounds.length - 1];
  // A second round that never got to a Playbook leaves the first one's reason for saving nothing.
  const { savedInfo, validated } = last.validated === null && rounds.length > 1 ? rounds[0] : last;
  const { outcome, factsError, factsLogPath } = last;
  const facts = [...new Set(rounds.flatMap((one) => one.facts))];
  if (outcome !== "failed" && savedInfo.playbook_id)
    manifestEntries[savedInfo.playbook_id] = last.entry as ManifestEntry;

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
    home: attempts[attempts.length - 1].home,
    attempts: attempts.map(attemptSummary),
    ...savedInfo,
    facts_count: factsCount,
    fact_candidates: facts,
    validated,
    learn_rounds: rounds.length,
    oracle_retries: last.retries,
    ...(factsLogPath ? { facts_log: factsLogPath } : {}),
    ...(factsError ? { facts_error: factsError } : {}),
    usage: sumUsages([
      ...attempts.map((a) => a.row.usage as UsageCounts | null | undefined),
      ...rounds.map((one) => one.factsUsage),
    ]),
  };
  appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
  onSaved();
  onFinish();
  deps.out(
    `  ${job.task} outcome=${outcome} playbook=${savedInfo.playbook_id ?? savedInfo.skipped_playbook ?? "none"} facts=${factsCount}`,
  );
  if (facts.length) {
    deps.out(
      `  ${job.task} fact candidates (not used until a person adds them to the facts of ${dirname(targetId)}/_site.toml):`,
    );
    for (const fact of facts) deps.out(`    - ${fact}`);
  }
}
