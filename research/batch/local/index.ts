/** Runs the batch on this machine: each run is a host started through acpx, taking turns with other batches. */

import type { Executor, Preflight } from "../executor.ts";
import { refreshSessions, saveKey } from "../sessions.ts";
import type { Batch } from "../state.ts";
import { sourceFor } from "../tasks/index.ts";
import type { Job } from "../types.ts";
import { runPending } from "./turn.ts";

function prepare({ adapter, jobs, full, deps }: Preflight): void {
  // Also fetches the pinned acpx before the parallel runs do.
  deps.out(`ACPX ${deps.acpxVersion()}`);
  try {
    const launch = adapter.launch(deps);
    if (launch.pinned) deps.warm(launch.args[1]);
  } catch {
    // Each run records its own launch failure.
  }
  // A host that cannot be given deny rules reads what the guard keeps from a run: the expected answers.
  const guarded = jobs.filter((job) => sourceFor(job.kind).guard);
  if (guarded.length > 0 && !("guard" in adapter.isolation(true, full).applied)) {
    deps.out(
      `WARNING: ${adapter.name} cannot enforce the guard: ${guarded.length} run(s) of tasks with expected answers can read them`,
    );
  }
}

/** Reads every counted run's home again: a host can start a session after its line was written. */
function recordLateSessions(batch: Batch, all: Job[]): void {
  const counted = new Set(all.filter((job) => sourceFor(job.kind).sessions).map((job) => job.task));
  const rows = batch.rows.filter((row) => counted.has(row.task));
  refreshSessions(batch.out, rows, batch.deps.out);
  saveKey(batch.results, rows, "sessions");
}

export const localExecutor: Executor = {
  name: "local",
  prepare,
  async run(batch, all, { queued, exclusiveQueued, later }) {
    await runPending(batch, all, queued, exclusiveQueued, later);
    recordLateSessions(batch, all);
  },
};
