/** The batch command line: validates the options, resumes a DIR, and works through the runs. */

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { totalUsage } from "./acpx.ts";
import { armLines } from "./browser-arms.ts";
import { readJobs, readOptions, serialSpecs } from "./cli-options.ts";
import { defaults } from "./deps.ts";
import { checkResults, planRuns } from "./plan.ts";
import { checkOut } from "./registry.ts";
import { refreshSessions, saveKey } from "./sessions.ts";
import type { Batch } from "./state.ts";
import { sourceFor, TASK_SOURCES } from "./tasks/index.ts";
import { runPending } from "./turn.ts";
import type { AgentAdapter, Deps, Job } from "./types.ts";

/** The adapter whose `launch` is read once for the batch: its host's version is asked for once, not for every run. */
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

/** Reads every counted run's home again: a host can start a session after its line was written. */
function recordLateSessions(batch: Batch, all: Job[]): void {
  const counted = new Set(all.filter((job) => sourceFor(job.kind).sessions).map((job) => job.task));
  const rows = batch.rows.filter((row) => counted.has(row.task));
  refreshSessions(batch.out, rows, batch.deps.out);
  saveKey(batch.results, rows, "sessions");
}

/** Each source's own summary, the one verify() tally over every run of the batch, then the tokens. */
function report(batch: Batch, all: Job[]): void {
  const { rows, out, deps } = batch;
  for (const line of batch.arms ? armLines(rows) : []) deps.out(line);
  for (const source of TASK_SOURCES) {
    const jobs = all.filter((job) => job.kind === source.kind);
    // A source's summary reads wiz-browser's sessions, which an arm of another tool has none of.
    if (jobs.length === 0 || batch.arms) continue;
    for (const line of source.afterAll?.(jobs, rows, out, deps) ?? []) deps.out(line);
  }
  const kindOfTask = new Map(all.map((job) => [job.task, job.kind]));
  const verdicts = rows
    .filter((row) => kindOfTask.has(row.task))
    .map((row) => sourceFor(kindOfTask.get(row.task) as string).verify?.(row, out)?.verdict ?? "pending");
  const count = (verdict: string) => verdicts.filter((one) => one === verdict).length;
  deps.out(`VERIFY ok=${count("ok")} ng=${count("ng")} pending=${count("pending")} (${verdicts.length} run(s))`);
  const total = totalUsage(rows);
  deps.out(
    `USAGE ${
      Object.entries(total)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ") || "none reported"
    }`,
  );
  const missing = rows.filter((row) => !row.usage).length;
  if (missing > 0) deps.out(`USAGE missing for ${missing} run(s)`);
  const needInput = rows.filter((row) => row.end_reason === "needs_input").length;
  if (needInput > 0)
    deps.out(`NEEDS_INPUT ${needInput} run(s): the host asked a question and stopped; not counted as a success`);
}

export async function batch(argv: string[], deps: Deps = defaults): Promise<void> {
  const read = readOptions(argv, deps);
  const options = { ...read, adapter: onceLaunched(read.adapter) };
  const {
    adapter,
    agent,
    model,
    full,
    repeat,
    parallel,
    maxParallel,
    autoParallel,
    resetSerial,
    evalEvery,
    maxNg,
    memory,
    playbooks,
    sharedBrowser,
    arms,
  } = options;
  const all = readJobs(options.specs, repeat, deps);
  const serial = serialSpecs(options.serial, all);
  const out = resolve(options.out);
  const results = join(out, "results.jsonl");
  const { commit, existing } = checkResults(
    out,
    results,
    agent,
    memory?.arm ?? "none",
    playbooks,
    sharedBrowser,
    Boolean(arms),
    deps,
  );
  // Stops here, with nothing recorded, when the pinned acpx cannot run; also fetches it before the parallel runs do.
  deps.out(`ACPX ${deps.acpxVersion()}`);
  try {
    const launch = adapter.launch(deps);
    if (launch.pinned) deps.warm(launch.args[1]);
  } catch {
    // Each run records its own launch failure.
  }
  checkOut(deps.registry(), out); // Also for a batch with nothing to run, which rewrites results.jsonl all the same.
  mkdirSync(out, { recursive: true });
  const profile = adapter.profile(full);
  // A host that cannot be given deny rules reads what the guard keeps from a run: the expected answers.
  const guarded = all.filter((job) => sourceFor(job.kind).guard);
  if (guarded.length > 0 && !("guard" in adapter.isolation(true, full).applied)) {
    deps.out(
      `WARNING: ${agent} cannot enforce the guard: ${guarded.length} run(s) of tasks with expected answers can read them`,
    );
  }
  const { rows, queued, exclusiveQueued, later } = planRuns(
    all,
    repeat,
    serial,
    existing,
    { agent, profile, model },
    arms?.names ?? null,
    deps,
  );
  const state: Batch = {
    adapter,
    model,
    full,
    parallel,
    maxParallel,
    autoParallel,
    resetSerial,
    out,
    results,
    commit,
    profile,
    rows,
    deps,
    evalEvery,
    maxNg,
    memory,
    playbooks,
    sharedBrowser,
    sharedBrowserUrl: null,
    arms,
    made: [],
    pendingEval: [],
    stop: null,
  };
  await runPending(state, all, queued, exclusiveQueued, later);
  recordLateSessions(state, all);
  report(state, all);
  if (state.stop) {
    deps.out(
      `STOPPED: ${state.stop}; ${state.made.length} run(s) made, the rest not started (the same --out runs them)`,
    );
  }
}
