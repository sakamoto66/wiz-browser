/** `research/batch.ts --arms` with a fake acpx and a fake dedicated Chrome: no host, no Jev, no browser. */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ACPX_VERSION } from "../research/batch/acpx.ts";
import { armLines } from "../research/batch/browser-arms.ts";
import type { ArmBrowser, Json, RunFile } from "../research/batch/types.ts";
import { batch, type Deps } from "../research/batch.ts";
import { tmpPath } from "./helpers.ts";

const write = (file: string, ...lines: unknown[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n"));
};

const update = (body: unknown) => ({ method: "session/update", params: { update: body } });

/** A host that leaves a wiz-browser log when the run has the MCP server, and a Chrome that judges as told. */
function fake({ others = 0, passes = true } = {}) {
  const calls: { args: string[]; env: Record<string, string>; files: string[] }[] = [];
  const output: string[] = [];
  const closed: string[] = [];
  let files: RunFile[] = [];
  let time = 0;
  const registry = join(tmpPath(), "batches.db");
  const armBrowser: ArmBrowser = {
    up: async () => true,
    otherChromes: () => others,
    closeTabs: async (_cdp, base) => void closed.push(base),
    verify: async () => ({ verified: passes, tabs: 1, evidence: null }),
  };
  const deps: Deps = {
    armBrowser,
    env: process.env,
    registry: () => registry,
    async acpx(args, run) {
      calls.push({ args, env: run.env, files: files.map((file) => file.text) });
      time += 4_000;
      if (args.includes("--mcp-config")) {
        const log = join(run.env.WIZ_BROWSER_HOME, "runs", "now", "hotel_filter.jsonl");
        write(
          log,
          { type: "call", provider: "typesafe", input_tokens: 1_000_000 },
          { type: "run_end", verified: true },
        );
      }
      write(
        run.log,
        update({ sessionUpdate: "usage_update", cost: { amount: 0.01, currency: "USD" } }),
        update({ sessionUpdate: "tool_call", toolCallId: "1", title: "mcp__claude-in-chrome__javascript_tool" }),
        { id: 3, result: { stopReason: "end_turn", usage: { totalTokens: 1 } } },
      );
      return { code: 0, killed: false };
    },
    runDir(_settings, given = []) {
      const dir = tmpPath();
      files = typeof given === "function" ? given(dir) : given;
      return { dir, remove: () => {} };
    },
    researchWeb: async () => ({ base: "http://127.0.0.1:9", release: async () => {} }),
    acpxVersion: () => ACPX_VERSION,
    warm: () => {},
    which: () => null,
    hostVersion: () => null,
    codexHookHash: async () => null,
    progress: () => "PROGRESS",
    sleep: async () => {},
    now: () => time,
    defaultAgent: () => "claude",
    parentModel: () => null,
    piDefaultModel: () => null,
    webarenaIds: () => [0],
    webarenaTask: () => {
      throw new Error("not used");
    },
    webarena: () => "",
    git(...args) {
      if (args[0] === "status") return "";
      if (args[0] === "rev-parse") return "a".repeat(40);
      return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
    },
    out: (text) => output.push(text),
  };
  return { deps, calls, output, closed };
}

const args = (out: string, ...more: string[]) => ["--tasks", "hotel_filter", "--model", "m", "--out", out, ...more];
const rowsOf = (out: string): Json[] =>
  readFileSync(join(out, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("research/batch.ts --arms", () => {
  beforeEach(() => {
    vi.stubEnv("WIZ_BROWSER_ENGINE", "");
    vi.stubEnv("WIZ_BROWSER_RESEARCH_WEB", "1");
    vi.stubEnv("WIZ_BROWSER_RESEARCH_BASE_URL", "");
  });

  it("gives both arms one request and host, differing in the browser tool, and swaps their order", async () => {
    const host = fake();
    const out = tmpPath();
    await batch(args(out, "--arms", "wiz,chrome", "--repeat", "2"), host.deps);

    expect(rowsOf(out).map((row) => row.arm)).toEqual(["wiz", "chrome", "chrome", "wiz"]);
    const [wiz, chrome] = host.calls;
    expect(wiz.args.at(-1)).toBe(chrome.args.at(-1));
    expect(wiz.args.at(-1)).not.toMatch(/wiz-browser/);
    expect(wiz.args).toContain("--mcp-config");
    expect(chrome.args).not.toContain("--mcp-config");
    expect(chrome.env.CLAUDE_CODE_EXECUTABLE).toMatch(/bin\/claude-arm$/);
    expect(chrome.files.join()).toContain("--tools ToolSearch --chrome");
    expect(wiz.files.join()).not.toContain("--chrome");
    expect(host.closed).toHaveLength(4);
  });

  it("judges chrome on the dedicated Chrome, and sums each arm's cost with Jev's", async () => {
    const host = fake({ passes: false });
    const out = tmpPath();
    await batch(args(out, "--arms", "wiz,chrome"), host.deps);

    const [wiz, chrome] = rowsOf(out);
    expect(wiz.verified).toBe(true);
    expect(wiz.cost_usd).toBeCloseTo(0.052);
    expect(chrome).toMatchObject({ verified: false, end_reason: "host_exit", page_script_calls: 1, cost_usd: 0.01 });
    const lines = host.output.join("\n");
    expect(lines).toContain("ARM wiz cost=$0.0520 cost_per_ok=$0.0520 ok=1/1");
    expect(lines).toContain("ARM chrome cost=$0.0100 cost_per_ok=n/a ok=0/1");
    expect(lines).toContain("VERIFY ok=1 ng=1 pending=0");
  });

  it("looks for the tabs on the task's own site when it is not on the research server", async () => {
    const host = fake();
    await batch(["--tasks", "hotel_reserve", "--model", "m", "--out", tmpPath(), "--arms", "chrome"], host.deps);
    expect(host.closed).toEqual(["https://hotel-example-site.takeyaqa.dev"]);
  });

  it("stops before a chrome run while another Chrome is running", async () => {
    const host = fake({ others: 1 });
    await expect(batch(args(tmpPath(), "--arms", "chrome"), host.deps)).rejects.toThrow(/Another Chrome/);
    expect(host.calls).toHaveLength(0);
  });

  it("refuses what an arm comparison cannot hold equal", async () => {
    const run = (...more: string[]) => batch(args(tmpPath(), ...more), fake().deps);
    await expect(run("--arms", "wiz,other")).rejects.toThrow(/usage/);
    await expect(run("--arms", "wiz,chrome", "--parallel", "2")).rejects.toThrow(/--parallel/);
    await expect(run("--arms", "wiz", "--agent", "codex")).rejects.toThrow(/--agent codex/);
    await expect(run("--cdp", "http://127.0.0.1:1")).rejects.toThrow(/only for --arms/);
    const out = tmpPath();
    await batch(args(out, "--arms", "wiz"), fake().deps);
    await expect(batch(args(out), fake().deps)).rejects.toThrow(/with --arms/);
  });

  it("does not total an arm's cost when a run has none", () => {
    const [line] = armLines([{ arm: "wiz", verified: true, duration_ms: 1000 }]);
    expect(line).toContain("cost=n/a (1 run(s) without cost)");
  });
});
