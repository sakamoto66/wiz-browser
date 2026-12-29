/** Scores a batch's runs as they finish, and stops the batch once --max-ng of them are NG. */

import type { Batch } from "../state.ts";
import { sourceFor, TASK_SOURCES } from "../tasks/index.ts";

/** Scores the runs made since the last time, so a weak batch shows early; a failed eval does not stop the batch. */
export function evalNow(batch: Batch): void {
  const { out, deps } = batch;
  const jobs = batch.pendingEval.splice(0);
  for (const source of TASK_SOURCES) {
    const some = jobs.filter((job) => job.kind === source.kind);
    if (some.length === 0 || !source.evalSome) continue;
    try {
      source.evalSome(some, out, deps);
    } catch (error) {
      deps.out(
        `WARNING: could not score ${source.label} runs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const { ok, ng, pending } = tally(batch);
  deps.out(`EVAL ${batch.made.length} run(s): ok=${ok} ng=${ng} pending=${pending}`);
}

/** OK, NG and not-yet-verified runs among those this batch has made, by each source's verify(). */
function tally(batch: Batch) {
  const results = batch.made.map(({ job, row }) => sourceFor(job.kind).verify?.(row, batch.out)?.verdict ?? "pending");
  return {
    ok: results.filter((one) => one === "ok").length,
    ng: results.filter((one) => one === "ng").length,
    pending: results.filter((one) => one === "pending").length,
  };
}

/** Stops starting runs once --max-ng runs of this batch are NG; runs under way finish. */
export function checkNg(batch: Batch): void {
  if (batch.maxNg === null || batch.stop) return;
  const { ng } = tally(batch);
  if (ng < batch.maxNg) return;
  batch.stop = `${ng} NG run(s) reached --max-ng ${batch.maxNg}`;
  batch.deps.out(`STOP: ${batch.stop}; no more runs start`);
}
