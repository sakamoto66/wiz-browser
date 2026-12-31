/**
 * How a recorded batch's runs came out, from its results.jsonl: a run has the line written from its home. Every run
 * carries the same verify() verdict — ok, ng or pending (no line yet, or not judged yet); how a source judges its
 * runs is its own verify(), and this file never branches on the source.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BatchRecord, RunRecord } from "./registry.ts";
import { runCleanOf } from "./sessions.ts";
import { jsonLines } from "./shared.ts";
import { sourceFor } from "./tasks/index.ts";
import type { Json, Verdict } from "./types.ts";

type Result = Verdict;

export interface Outcome {
  run: RunRecord;
  /** The host and model that made it, or were to. */
  host: string;
  result: Result;
  /** Whether every recorded task session ended done and verified; null when session logs were not read. */
  clean: boolean | null;
  /** The run's line of results.jsonl. */
  row: Json;
}

export interface Summary {
  outcomes: Outcome[];
  total: number;
  /** The runs with a line. */
  done: number;
  ok: number;
  ng: number;
  /** Runs not judged yet: no line, or their verifier has not judged them. */
  pending: number;
  clean: number;
  cleanChecked: number;
  cleanUnchecked: number;
  /** Set when runs are done but results.jsonl is not there any more. */
  missing: boolean;
}

function resultOf(out: string, run: RunRecord, row: Json): Result {
  if (!row) return "pending";
  return sourceFor(run.kind).verify?.(row, out)?.verdict ?? "pending";
}

function cleanOf(run: RunRecord, row: Json): boolean | null {
  if (!row || run.kind === "webarena") return null;
  return runCleanOf(row);
}

function trainResultOf(row: Json): Result {
  if (!row) return "pending";
  if (row.outcome === "first_ok" || row.outcome === "oracle_ok") return "ok";
  if (row.outcome === "failed") return "ng";
  return "pending";
}

const outcomesOf = (batch: BatchRecord, claimedLegacyTrain: Set<string>): Outcome[] => {
  const host = `${batch.agent}/${batch.model ?? "-"}`;
  const resultsPath = join(batch.out, "results.jsonl");
  const trainPath = join(batch.out, "train-results.jsonl");
  if (!existsSync(resultsPath) && existsSync(trainPath)) {
    const byHome = new Map<string, Json>();
    const legacyByTask = new Map<string, Json>();
    for (const row of jsonLines(trainPath)) {
      if (typeof row?.home === "string" && row.home) byHome.set(row.home, row);
      else if (row?.task !== undefined) legacyByTask.set(String(row.task), row);
    }
    return batch.runs.map((run) => {
      let row: Json = (run.home && byHome.get(run.home)) || null;
      if (!row && legacyByTask.has(run.task)) {
        const claimKey = `${batch.out}\0${run.task}`;
        if (!claimedLegacyTrain.has(claimKey)) {
          claimedLegacyTrain.add(claimKey);
          row = legacyByTask.get(run.task) ?? null;
        }
      }
      return { run, host, row, result: trainResultOf(row), clean: null };
    });
  }
  const lines = new Map<string, Json>(jsonLines(resultsPath).map((row) => [row.home, row]));
  return batch.runs.map((run) => {
    const row = (run.home && lines.get(run.home)) || null;
    return { run, host, row, result: resultOf(batch.out, run, row), clean: cleanOf(run, row) };
  });
};

/**
 * The runs of one batch, or of the starts of one folder given latest first. Every line counts, since a start makes no
 * run that has one (a second line of a task and repeat is a run with another model or profile). A run without a line
 * counts once, as its latest start had it, and not when an earlier or later start has its line. A start plans a task
 * and repeat more than once only for the arms of --arms, each a run of its own.
 */
export function summarize(...starts: BatchRecord[]): Summary {
  const claimedLegacyTrain = new Set<string>();
  const byStart = starts.map((batch) => outcomesOf(batch, claimedLegacyTrain));
  const all = byStart.flat();
  const keyOf = (one: Outcome) => JSON.stringify([one.host, one.run.task, one.run.n]);
  /** How many runs of each key are still to count without a line: the most one start planned, less those with one. */
  const left = new Map<string, number>();
  for (const planned of byStart) {
    const counts = new Map<string, number>();
    for (const key of planned.map(keyOf)) counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const [key, count] of counts) left.set(key, Math.max(left.get(key) ?? 0, count));
  }
  for (const one of all) if (one.row) left.set(keyOf(one), (left.get(keyOf(one)) ?? 0) - 1);
  const outcomes = all.filter((one) => {
    if (one.row) return true;
    const count = left.get(keyOf(one)) ?? 0;
    left.set(keyOf(one), count - 1);
    return count > 0;
  });
  const count = (result: Result) => outcomes.filter((one) => one.result === result).length;
  const cleanChecked = outcomes.filter((one) => one.clean !== null);
  return {
    outcomes,
    total: outcomes.length,
    done: outcomes.filter((one) => one.row).length,
    ok: count("ok"),
    ng: count("ng"),
    pending: count("pending"),
    clean: cleanChecked.filter((one) => one.clean === true).length,
    cleanChecked: cleanChecked.length,
    cleanUnchecked: outcomes.filter((one) => one.row && one.run.kind !== "webarena" && one.clean === null).length,
    missing: starts.some(
      (batch) =>
        batch.runs.some((run) => run.state === "done") &&
        !existsSync(join(batch.out, "results.jsonl")) &&
        !existsSync(join(batch.out, "train-results.jsonl")),
    ),
  };
}
