/** The last step of the required `test` job in check.yml: it decides whether the jobs before it did their part. */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const gate = /\n {10}SHARD_RESULT: [^\n]*\n {8}run: \|\n((?: {10}.*\n)+)/.exec(
  readFileSync(".github/workflows/check.yml", "utf8"),
)?.[1];

function passes(MODE_RESULT: string, MODE: string, SHARD_RESULT: string): boolean {
  // GitHub runs a step without `shell` as `bash -e`.
  const env = { PATH: process.env.PATH, MODE_RESULT, MODE, SHARD_RESULT };
  return spawnSync("bash", ["-e", "-c", gate ?? "exit 127"], { env }).status === 0;
}

describe("the test job's gate", () => {
  test.each([
    ["success", "full", "success"],
    ["success", "unit", "skipped"],
    ["success", "skip", "skipped"],
  ])("passes: mode job %s, mode %s, shards %s", (modeResult, mode, shards) => {
    expect(passes(modeResult, mode, shards)).toBe(true);
  });

  test.each([
    ["failure", "", "skipped"],
    ["cancelled", "", "skipped"],
    ["success", "full", "failure"],
    ["success", "full", "cancelled"],
    ["success", "full", "skipped"],
    // A mode lost on the way (a renamed output) runs no test at all.
    ["success", "", "skipped"],
    ["success", "fulll", "skipped"],
  ])("fails: mode job %s, mode '%s', shards %s", (modeResult, mode, shards) => {
    expect(passes(modeResult, mode, shards)).toBe(false);
  });
});
