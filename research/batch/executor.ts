/**
 * Where a batch's runs are made. Everything else (the options, the jobs, what results.jsonl already holds, the report)
 * is the same for every executor: each one leaves its runs as lines of OUT/results.jsonl with their folders in OUT.
 */

import type { Plan } from "./plan.ts";
import type { Batch } from "./state.ts";
import type { AgentAdapter, Deps, Job } from "./types.ts";

export interface Preflight {
  adapter: AgentAdapter;
  jobs: Job[];
  full: boolean;
  commit: string;
  deps: Deps;
}

export interface Executor {
  /** Recorded on each row of an executor other than local, so that one DIR never mixes them. */
  name: "local" | "claude-cloud";
  /** Stops here, with nothing recorded, when the runs cannot be made. */
  prepare(preflight: Preflight): void;
  /** Makes the planned runs, adding each one's row to `batch.rows`, `batch.made` and results.jsonl. */
  run(batch: Batch, all: Job[], plan: Plan): Promise<void>;
}
