/** The summary printed when a batch ends, the same whichever executor made the runs. */

import { totalUsage } from "./acpx.ts";
import { armLines } from "./browser-arms.ts";
import type { Batch } from "./state.ts";
import { sourceFor, TASK_SOURCES } from "./tasks/index.ts";
import type { Job } from "./types.ts";

/** Each source's own summary, the one verify() tally over every run of the batch, then the tokens. */
export function report(batch: Batch, all: Job[]): void {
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
