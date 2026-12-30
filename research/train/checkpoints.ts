/** What training keeps of a run's checkpoints, and whether a validation run stopped on one. */

import { existsSync, readFileSync } from "node:fs";
import type { PlaybookStep } from "../../src/storage/playbook/format.ts";

/**
 * The passed checkpoints a trained Playbook can keep, as conditions only: nobody approved the host's `reason`, and an
 * absolute URL holds only in the environment of that run.
 */
export function portableCheckpoints(stepSpecs: PlaybookStep[]): PlaybookStep[] {
  return stepSpecs.flatMap((step) => {
    if (step.action !== "checkpoint") return [step];
    const expect = (step.expect ?? []).filter((condition) => !condition.includes("://"));
    if (!expect.length) return [];
    const { reason: _reason, ...rest } = step;
    return [{ ...rest, what: `Checkpoint ${expect.join(", ")}`, expect }];
  });
}

/** True when a log's last `browser_do` reply ended on an unmet checkpoint. */
export function endedOnUnmetCheckpoint(sessions?: { log?: string | null }[] | null): boolean {
  return (sessions ?? []).some(({ log: path }) => {
    if (!path || !existsSync(path)) return false;
    const reply = readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.includes('"host_reply"'))
      .at(-1);
    return /"outcome":"CHECK_(FAILED|INCONCLUSIVE)"/.test(reply ?? "");
  });
}

/** Drops checkpoint steps, leaving the actions a run's facts are about. */
export function stripCheckpoints(stepSpecs: PlaybookStep[]): PlaybookStep[] {
  return stepSpecs.filter((step) => step.action !== "checkpoint");
}
