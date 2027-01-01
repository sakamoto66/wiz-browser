/** Regression tests for round 2 of the fourth audit: research runs from the command line to the number, and releases. */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ACPX_VERSION } from "../research/batch/acpx.ts";
import { type BatchRecord, type RunRecord, readBatches } from "../research/batch/registry.ts";
import { summarize } from "../research/batch/summary.ts";
import type { Deps } from "../research/batch/types.ts";
import { batch } from "../research/batch.ts";
import { trainPlaybooks } from "../research/train-playbooks.ts";
import { classifyPrRisk } from "../scripts/review/risk.ts";
import { readEvents, tmpPath } from "./helpers.ts";

afterEach(() => vi.unstubAllEnvs());

const HEAD = "c".repeat(40);
const jsonl = (lines: object[]) => `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Deps whose acpx does `run` and says `reply`. */
function fake(run: (env: Record<string, string>) => string, more: Partial<Deps> = {}) {
  const output: string[] = [];
  const registry = join(tmpPath(), "batches.db");
  const deps: Deps = {
    registry: () => registry,
    async acpx(_args, { env, log }) {
      const update = {
        sessionUpdate: "agent_message_chunk",
        messageId: "m",
        content: { type: "text", text: run(env) },
      };
      write(log, jsonl([{ params: { update } }, { result: { stopReason: "end_turn" } }]));
      return { code: 0, killed: false };
    },
    runDir() {
      // Nested under a per-test tmp dir, not the shared tmpdir root: research-batch.test.ts snapshots
      // "wiz-browser-run-*" in the root and a dir created here mid-snapshot fails it (file-parallel race).
      const dir = mkdtempSync(join(tmpPath(), "wiz-browser-run-"));
      return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
    },
    researchWeb: async () => ({ base: "http://127.0.0.1:9", release: async () => {} }),
    acpxVersion: () => ACPX_VERSION,
    warm: () => {},
    which: (command) => `/usr/bin/${command}`,
    hostVersion: () => "1",
    codexHookHash: async () => null,
    progress: () => "",
    sleep: async () => {},
    now: () => 1000,
    defaultAgent: () => "claude",
    parentModel: () => null,
    piDefaultModel: () => null,
    env: {},
    webarenaIds: () => [5],
    webarenaTask: () => ({
      intent: "Find it",
      startUrls: ["http://127.0.0.1:7780/admin"],
      dataset: "/data/webarena-verified.json",
      config: null,
      responseFile: "agent_response.json",
    }),
    webarena: () => "done",
    hasLiveMcpForRunDir: () => false,
    git: (...args) => (args[0] === "rev-parse" ? HEAD : ""),
    out: (text) => void output.push(text),
    ...more,
  };
  return { deps, output, registry };
}

describe("a WebArena task run again in the folder of an earlier run", () => {
  const ANSWER = '{"task_type": "NAVIGATE", "status": "SUCCESS", "retrieved_data": null}';
  const args = (out: string, model: string) => ["--webarena", "5", "--model", model, "--parallel", "1", "--out", out];
  /** The evaluator scores only a run that left an answer. */
  const evaluator = (out: string) => (command: string[]) => {
    if (command[0] === "eval" && existsSync(join(out, "5", "agent_response.json")))
      write(join(out, "5", "eval_result.json"), '{"status": "success", "score": 1}');
    return "done";
  };

  test("is refused for another model, whose answer and score would replace the first ones", async () => {
    const out = tmpPath();
    const { deps, output } = fake(() => ANSWER, { webarena: evaluator(out) });
    await batch(args(out, "first"), deps);
    expect(output).toContain("VERIFY ok=1 ng=0 pending=0 (1 run(s))");
    await expect(batch(args(out, "second"), deps)).rejects.toThrow(/holds one run\. Use a new --out/);
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.model)).toEqual(["first"]);
    // The same model again makes no run and reports the one there is.
    await batch(args(out, "first"), deps);
    expect(output.filter((line) => line.startsWith("RUN webarena_5"))).toHaveLength(1);
  });

  test("does not keep the earlier score when it gives no answer", async () => {
    const out = tmpPath();
    write(join(out, "5", "eval_result.json"), '{"status": "success", "score": 1}');
    const { deps, output } = fake(() => "I could not find it.", { webarena: evaluator(out) });
    await batch(args(out, "m"), deps);
    expect(output).toContain("VERIFY ok=0 ng=0 pending=1 (1 run(s))");
  });
});

describe("the counts of a batch with --arms", () => {
  const run = (seq: number, state: RunRecord["state"], home: string | null = null): RunRecord => ({
    seq,
    task: "hotel_filter",
    n: 1,
    kind: "research",
    serial: false,
    state,
    home,
    startedAt: null,
  });
  const start = (id: number, out: string, runs: RunRecord[]) =>
    ({ id, out, agent: "claude", model: "m", runs }) as unknown as BatchRecord;

  test("the arms of a task are two runs, also before they have a line", () => {
    const out = tmpPath();
    write(join(out, "results.jsonl"), jsonl([{ task: "hotel_filter", n: 1, arm: "wiz", home: "wiz", verified: true }]));
    expect(summarize(start(1, out, [run(0, "waiting"), run(1, "waiting")]))).toMatchObject({ total: 2, pending: 2 });
    const half = start(1, out, [run(0, "done", "wiz"), run(1, "interrupted", "lost")]);
    expect(summarize(half)).toMatchObject({ total: 2, done: 1, ok: 1, pending: 1 });
    // A start that makes the missing arm again does not add a third run, with or without its line.
    expect(summarize(start(2, out, [run(0, "running", "chrome")]), half)).toMatchObject({ total: 2, done: 1 });
    write(
      join(out, "results.jsonl"),
      jsonl([
        { task: "hotel_filter", n: 1, arm: "wiz", home: "wiz", verified: true },
        { task: "hotel_filter", n: 1, arm: "chrome", home: "chrome", verified: false },
      ]),
    );
    expect(summarize(start(2, out, [run(0, "done", "chrome")]), half)).toMatchObject({ total: 2, ok: 1, ng: 1 });
  });
});

test("a training task whose validation run could not start is counted as failed, not as unjudged", async () => {
  const out = tmpPath();
  vi.stubEnv("WIZ_BROWSER_RESEARCH_WEB", "");
  vi.stubEnv("WIZ_BROWSER_RESEARCH_BASE_URL", "");
  let leases = 0;
  const { deps, registry } = fake(
    (env) => {
      const url = "http://127.0.0.1:9/tasks/fixtures/hotel.html";
      const step = { type: "step", step: 1, attempt: 1, kind: "click", action: "Find stays", url, page_changed: true };
      const end = { type: "run_end", status: "done", verified: true };
      const log = join(env.WIZ_BROWSER_HOME, "runs", "now", "hotel_filter.jsonl");
      write(log, jsonl([{ type: "run_start", goal: "Search", url }, step, end]));
      return "done";
    },
    {
      researchWeb: async () => {
        leases += 1;
        if (leases > 1) throw new Error("no web server");
        return { base: "http://127.0.0.1:9", release: async () => {} };
      },
    },
  );
  await trainPlaybooks(["--tasks", "hotel_filter", "--out", out, "--playbooks-out", tmpPath(), "--model", "m"], deps);
  const [row] = readEvents(join(out, "train-results.jsonl"));
  expect(row).toMatchObject({ outcome: "failed", validation_error: "no web server" });
  expect(summarize(...readBatches(registry))).toMatchObject({ total: 1, done: 1, ng: 1, pending: 0 });
});

test("a release pull request is not low risk, so auto-merge does not get ahead of the release script's question", () => {
  const before = readFileSync("package.json", "utf8");
  const files = ["package.json", "package-lock.json"].map((path) => ({
    path,
    status: "modified" as const,
    additions: 1,
    deletions: 1,
  }));
  const classify = (after: string) =>
    classifyPrRisk({ author: "sakamoto66", files, packageJsonBefore: before, packageJsonAfter: after });
  expect(classify(before.replace(/"version": "[^"]+"/, '"version": "99.0.0"')).risk).toBe("high");
  // A safe dependency update still is.
  expect(classify(before.replace(/("vitest": "\^\d+\.\d+\.)\d+/, "$199")).risk).toBe("low");
});
