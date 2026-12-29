/** The batch command line: validates the options, resumes a DIR, and works through the runs. */

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readJobs, readOptions, serialSpecs } from "./cli-options.ts";
import { defaults } from "./deps.ts";
import type { Executor } from "./executor.ts";
import { localExecutor } from "./local/index.ts";
import { checkResults, planRuns } from "./plan.ts";
import { computePlaybooksHash, playbooksLabel, playbooksTracked } from "./playbooks.ts";
import { checkOut } from "./registry.ts";
import { claudeCloudExecutor } from "./remote/index.ts";
import { report } from "./report.ts";
import type { Batch } from "./state.ts";
import type { AgentAdapter, Deps } from "./types.ts";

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
    playbooks,
    sharedBrowser,
    arms,
    remote,
  } = options;
  const executor: Executor = remote ? claudeCloudExecutor(remote.workers) : localExecutor;
  const all = readJobs(options.specs, repeat, deps);
  const serial = serialSpecs(options.serial, all);
  const out = resolve(options.out);
  const results = join(out, "results.jsonl");
  const playbooksHash = playbooks.arm === "dir" ? computePlaybooksHash(playbooks.dir) : undefined;
  const { commit, existing } = checkResults(
    out,
    results,
    agent,
    playbooksLabel(playbooks),
    playbooksHash,
    playbooksTracked(playbooks),
    sharedBrowser,
    Boolean(arms),
    executor.name,
    deps,
  );
  executor.prepare({ adapter, jobs: all, full, commit, deps });
  checkOut(deps.registry(), out); // Also for a batch with nothing to run, which rewrites results.jsonl all the same.
  mkdirSync(out, { recursive: true });
  const profile = adapter.profile(full);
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
    playbooks,
    playbooksHash,
    sharedBrowser,
    sharedBrowserUrl: null,
    arms,
    made: [],
    pendingEval: [],
    stop: null,
  };
  await executor.run(state, all, { queued, exclusiveQueued, later });
  report(state, all);
  if (state.stop) {
    deps.out(
      `STOPPED: ${state.stop}; ${state.made.length} run(s) made, the rest not started (the same --out runs them)`,
    );
  }
}
