/** Unit tests for Phase 1 Playbook training (research/train-playbooks.ts and research/train/*). */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACPX_VERSION } from "../research/batch/acpx.ts";
import { register } from "../research/batch/registry.ts";
import type { Deps, RunFile } from "../research/batch/types.ts";
import { distillAndSavePlaybook, normalizeTrainedStartUrl } from "../research/train/distill.ts";
import { parseFactsJson, sanitizeFacts } from "../research/train/facts.ts";
import { oracleForWebArena } from "../research/train/oracle.ts";
import { trainPlaybooks } from "../research/train-playbooks.ts";
import { parsePlaybookFile } from "../src/storage/playbook/format.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const HEAD = "b".repeat(40);

const write = (file: string, ...lines: unknown[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
};

function acpxResponse(text: string): string[] {
  return [
    { jsonrpc: "2.0", id: 1, result: { sessionId: "acp-t" } },
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text } } },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    },
  ].map((line) => JSON.stringify(line));
}

interface FakeCall {
  args: string[];
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  hasMcp: boolean;
}

function fakeDeps(handler: (call: FakeCall) => { verified?: boolean; steps?: number; reply?: string }) {
  const calls: FakeCall[] = [];
  const output: string[] = [];
  const registry = join(tmpPath(), "batches.db");
  const deps: Deps = {
    registry: () => registry,
    async acpx(args, run) {
      const call: FakeCall = {
        args,
        prompt: args.at(-1) as string,
        cwd: run.cwd,
        env: run.env,
        hasMcp: args.includes("--mcp-config"),
      };
      calls.push(call);
      const res = handler(call);
      const task = run.env.WIZ_BROWSER_TASK;
      const home = run.env.WIZ_BROWSER_HOME;
      if (task && home && res.verified !== undefined) {
        const count = res.steps ?? 1;
        const stepLines = Array.from({ length: count }, (_, i) => ({
          type: "step",
          step: i + 1,
          attempt: 1,
          kind: "click",
          action: `Find stays ${i + 1}`,
          url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html?scenario=travel",
          page_changed: true,
        }));
        write(
          join(home, "runs", "now", `${task}.jsonl`),
          {
            type: "run_start",
            goal: "Hotel search",
            url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html?scenario=travel",
          },
          ...stepLines,
          {
            type: "run_end",
            status: res.verified ? "done" : "failed",
            verified: res.verified,
            evidence: { destination_lisbon: res.verified },
          },
        );
      }
      mkdirSync(dirname(run.log), { recursive: true });
      writeFileSync(run.log, `${acpxResponse(res.reply ?? "done").join("\n")}\n`);
      return { code: 0, killed: false };
    },
    runDir(settings, files: RunFile[] | ((dir: string) => RunFile[]) = []) {
      const dir = mkdtempSync(join(tmpdir(), "wiz-browser-train-"));
      const resolved = typeof files === "function" ? files(dir) : files;
      for (const f of resolved) write(join(dir, f.path), f.text);
      if (settings) write(join(dir, ".claude", "settings.json"), settings);
      return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
    },
    researchWeb: async () => ({ base: "http://127.0.0.1:54321", release: async () => {} }),
    acpxVersion: () => ACPX_VERSION,
    warm: () => {},
    which: (cmd) => `/usr/bin/${cmd}`,
    hostVersion: (cmd) => `${cmd} 1.0.0`,
    codexHookHash: async () => "sha256:test",
    progress: () => "PROGRESS",
    sleep: async () => {},
    now: () => 1000,
    defaultAgent: () => "claude",
    parentModel: () => null,
    piDefaultModel: () => null,
    env: process.env,
    webarenaIds: () => [108],
    webarenaTask: (id) => ({
      intent: `Task ${id}`,
      startUrls: ["http://localhost:7780/admin"],
      dataset: "/nonexistent/dataset.json",
      config: null,
      responseFile: "agent_response.json",
    }),
    webarena: () => "",
    git(...args) {
      if (args[0] === "status") return "";
      if (args[0] === "rev-parse") return HEAD;
      return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
    },
    out: (text) => output.push(text),
  };
  return { deps, calls, output };
}

describe("research/train-playbooks.ts", () => {
  it("saves an approved portable Playbook immediately on first_ok without retrying", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    const host = fakeDeps(() => ({ verified: true, steps: 2 }));

    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--model", "m"],
      host.deps,
    );

    expect(host.calls).toHaveLength(1);
    const pbFile = join(pbOut, "research", "hotel_filter.toml");
    expect(existsSync(pbFile)).toBe(true);
    const pb = parsePlaybookFile(pbFile, pbOut, "user", pbOut);
    expect(pb?.status).toBe("approved");
    expect(pb?.start_url).toBe("tasks/fixtures/hotel.html");
    expect(pb?.domains).toEqual([]);
    expect(pb?.steps).toHaveLength(2);

    const [row] = readEvents(join(out, "train-results.jsonl"));
    expect(row.outcome).toBe("first_ok");
    expect(row.playbook_id).toBe("research/hotel_filter");
    const manifest = JSON.parse(readFileSync(join(pbOut, "manifest.json"), "utf8"));
    expect(manifest.counts).toEqual({ first_ok: 1, oracle_ok: 0, failed: 0 });
    expect(manifest.playbooks["research/hotel_filter"].path).toBe("research/hotel_filter.toml");
  });

  it("retries with oracle hint on NG, extracts sanitized Stage 2 facts, and saves on oracle_ok", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    let attempt = 0;
    const host = fakeDeps((call) => {
      if (!call.hasMcp) {
        return {
          reply: JSON.stringify({
            facts: [
              "Press Find stays after typing the destination.",
              "Press Find stays after typing the destination.",
              "Email admin@example.com for access",
              "Visit https://evil.example/path",
              "Order ID 123456789 is invalid",
              "x".repeat(141),
              "Toggle Free cancellation only once.",
            ],
          }),
        };
      }
      attempt += 1;
      return { verified: attempt === 2, steps: 2 };
    });

    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--model", "m"],
      host.deps,
    );

    expect(host.calls).toHaveLength(3);
    expect(host.calls[1].prompt).toContain("destination_lisbon");
    expect(host.calls[1].prompt).toContain("verify()");
    expect(host.calls[1].prompt).toContain("<untrusted_failure_summary>");
    expect(host.calls[2].hasMcp).toBe(false);
    expect(host.calls[2].prompt).toContain("<untrusted_failure_summary>");
    expect(host.calls[2].prompt).not.toContain("file://");
    expect(host.calls[2].prompt).not.toContain("task_type");

    const pbFile = join(pbOut, "research", "hotel_filter.toml");
    const pb = parsePlaybookFile(pbFile, pbOut, "user", pbOut);
    expect(pb?.status).toBe("approved");
    expect(pb?.facts).toEqual([
      "Press Find stays after typing the destination.",
      "Toggle Free cancellation only once.",
    ]);
    const [row] = readEvents(join(out, "train-results.jsonl"));
    expect(row.outcome).toBe("oracle_ok");
    expect(row.facts_count).toBe(2);
    expect(row.attempts).toHaveLength(2);
    expect(row.attempts.map((a: { attempt: number; verdict: string }) => [a.attempt, a.verdict])).toEqual([
      [1, "ng"],
      [2, "ok"],
    ]);
  });

  it("skips Stage 2 facts extraction when --facts off is passed", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    let attempt = 0;
    const host = fakeDeps(() => ({ verified: ++attempt === 2, steps: 1 }));

    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--facts", "off", "--model", "m"],
      host.deps,
    );

    expect(host.calls).toHaveLength(2);
    const [row] = readEvents(join(out, "train-results.jsonl"));
    expect(row.outcome).toBe("oracle_ok");
    expect(row.facts_count).toBe(0);
  });

  it("preserves existing playbooks on retrain failure and merges manifest entries across runs", async () => {
    const pbOut = tmpPath();
    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", tmpPath(), "--playbooks-out", pbOut, "--model", "m"],
      fakeDeps(() => ({ verified: true, steps: 1 })).deps,
    );
    const pbFile = join(pbOut, "research", "hotel_filter.toml");
    const before = readFileSync(pbFile, "utf8");

    const outFail = tmpPath();
    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", outFail, "--playbooks-out", pbOut, "--model", "m"],
      fakeDeps(() => ({ verified: false, steps: 1 })).deps,
    );

    expect(readFileSync(pbFile, "utf8")).toBe(before);
    const [row] = readEvents(join(outFail, "train-results.jsonl"));
    expect(row.outcome).toBe("failed");
    expect(row.playbook_id).toBeNull();
    const manifest = JSON.parse(readFileSync(join(pbOut, "manifest.json"), "utf8"));
    expect(manifest.playbooks["research/hotel_filter"]).toBeDefined();
    expect(manifest.counts.failed).toBe(1);
  });

  it("records skipped_playbook=no_steps for 0-action successful logs without writing an empty TOML", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--model", "m"],
      fakeDeps(() => ({ verified: true, steps: 0 })).deps,
    );
    expect(existsSync(join(pbOut, "research", "hotel_filter.toml"))).toBe(false);
    const [row] = readEvents(join(out, "train-results.jsonl"));
    expect(row.outcome).toBe("first_ok");
    expect(row.skipped_playbook).toBe("no_steps");
  });

  it("resumes an existing train-results.jsonl by skipping already completed tasks", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    const host1 = fakeDeps(() => ({ verified: true, steps: 1 }));
    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--model", "m"],
      host1.deps,
    );
    expect(host1.calls).toHaveLength(1);

    const host2 = fakeDeps(() => ({ verified: true, steps: 1 }));
    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--model", "m"],
      host2.deps,
    );
    expect(host2.calls).toHaveLength(0);
  });

  it("records all attempts when --max-oracle-retries >= 2 and picks up Attempt 1 session log without run_end", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    let attempt = 0;
    const base = fakeDeps((call) => {
      if (!call.hasMcp) return { reply: '{"facts": ["Wait after submit."]}' };
      attempt += 1;
      return { verified: attempt === 3 ? true : undefined, steps: 2 };
    });
    const deps: Deps = {
      ...base.deps,
      async acpx(args, run) {
        const res = await base.deps.acpx(args, run);
        if (args.includes("--mcp-config") && attempt < 3) {
          // Failed attempt with step events but no run_end: row.log is null, session log still exists.
          write(
            join(run.env.WIZ_BROWSER_HOME, "runs", "now", `${run.env.WIZ_BROWSER_TASK}.jsonl`),
            { type: "run_start", goal: "Hotel search", url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html" },
            {
              type: "step",
              step: 1,
              attempt: 1,
              kind: "click",
              action: "Early button",
              url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html",
              page_changed: true,
            },
          );
        }
        return res;
      },
    };

    await trainPlaybooks(
      ["--tasks", "hotel_filter", "--out", out, "--playbooks-out", pbOut, "--max-oracle-retries", "2", "--model", "m"],
      deps,
    );

    const [row] = readEvents(join(out, "train-results.jsonl"));
    expect(row.outcome).toBe("oracle_ok");
    expect(row.attempts).toHaveLength(3);
    expect(row.attempts.map((a: { attempt: number; verdict: string }) => [a.attempt, a.verdict])).toEqual([
      [1, "ng"],
      [2, "ng"],
      [3, "ok"],
    ]);
    const factsCall = base.calls.find((c) => !c.hasMcp);
    expect(factsCall?.prompt).toContain('Click "Early button"');
  });

  it("calls beforeRun on Attempt 1 for sequential WebArena tasks, passes clean intent to facts, and honors batches.db queue", async () => {
    const out = tmpPath();
    const pbOut = tmpPath();
    const events: string[] = [];
    const base = fakeDeps(() => ({}));
    const regFile = base.deps.registry();
    const active = register(
      regFile,
      { out: tmpPath(), cwd: process.cwd(), agent: "claude", model: "m", browser: "chrome", commit: HEAD, parallel: 1 },
      [{ task: "other", n: 1, kind: "research", serial: false }],
    );
    let sleepCount = 0;
    let callsFor108 = 0;
    const deps: Deps = {
      ...base.deps,
      webarenaIds: () => [108, 109],
      webarenaTaskSites: () => ["shopping_admin"],
      webarenaTask: (id) => ({
        intent: `Clean intent for ${id}`,
        startUrls: ["http://localhost:7780/admin"],
        dataset: "/nonexistent/dataset.json",
        config: null,
        responseFile: "agent_response.json",
      }),
      resetWebArenaBookmarks: () => {
        events.push("resetBookmarks");
        return { container: "c", deleted: 1 };
      },
      sleep: async () => {
        sleepCount += 1;
        active.end("finished");
      },
      webarena(args) {
        const outDir = args[args.indexOf("--output-dir") + 1];
        const id = args[args.indexOf("--task-ids") + 1];
        const pass = id === "109" || callsFor108 >= 2;
        write(join(outDir, id, "eval_result.json"), {
          task_id: Number(id),
          status: pass ? "success" : "failure",
          score: pass ? 1 : 0,
        });
        return "eval ok";
      },
      async acpx(args, run) {
        const res = await base.deps.acpx(args, run);
        if (!args.includes("--mcp-config")) {
          writeFileSync(run.log, `${acpxResponse('{"facts": ["Wait for Magento grid reload."]}').join("\n")}\n`);
          return res;
        }
        const id = run.env.WIZ_BROWSER_WEBARENA_TASK;
        const waOut = run.env.WIZ_BROWSER_WEBARENA_OUT;
        if (id === "108") callsFor108 += 1;
        write(
          join(waOut, id, "wiz-browser.jsonl"),
          { type: "run_start", goal: `Task ${id}`, url: "http://localhost:7780/admin" },
          {
            type: "step",
            step: 1,
            attempt: 1,
            kind: "click",
            action: "Search",
            url: "http://localhost:7780/admin",
            page_changed: true,
          },
          { type: "run_end", status: "done" },
        );
        return res;
      },
    };

    try {
      await trainPlaybooks(["--webarena", "108,109", "--out", out, "--playbooks-out", pbOut, "--model", "m"], deps);
    } finally {
      active.end("finished");
    }

    expect(sleepCount).toBe(1);
    expect(base.output.some((line) => line.startsWith("WAIT:"))).toBe(true);
    // beforeAll (1) + task 108 attempt 2 (1) + task 109 attempt 1 (1) = 3 bookmark resets.
    expect(events.filter((e) => e === "resetBookmarks")).toHaveLength(3);
    const factsCall = base.calls.find((c) => !c.hasMcp);
    expect(factsCall?.prompt).toContain("Task goal: Clean intent for 108");
    expect(factsCall?.prompt).not.toContain("task_type");
    expect(factsCall?.prompt).not.toContain("End your last message with the answer");
  });
});

describe("train helpers", () => {
  it("strips top-level checks, stop_if, per-step checks, and assert-only steps during training distillation", () => {
    const dir = tmpPath();
    const pbOut = tmpPath();
    const logWithChecks = join(dir, "with-checks.jsonl");
    write(
      logWithChecks,
      {
        type: "run_start",
        goal: "Hotel search",
        url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html",
        stop_if: [{ when: ["text:Payment"], reason: "stop" }],
      },
      {
        type: "step",
        step: 1,
        attempt: 1,
        kind: "click",
        action: "Find stays",
        url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html",
        page_changed: true,
      },
      { type: "assert", step: 1, attempt: 1, checks: ["text:Wrong guess"], verdict: "FAIL" },
      { type: "verify", attempt: 1, scope: "final", checks: ["text:Casa Flora", "text:Wrong"], verified: false },
      { type: "run_end", status: "done", verified: true },
    );
    const saved = distillAndSavePlaybook({
      job: { spec: "hotel_filter", task: "hotel_filter", kind: "research", data: {} },
      logPath: logWithChecks,
      playbooksOut: pbOut,
    });
    expect(saved.saved).toBe(true);
    if (saved.saved) {
      expect(saved.spec.checks).toEqual([]);
      expect(saved.spec.stop_if).toEqual([]);
      expect(saved.spec.step_specs?.every((s) => s.action !== "assert" && !s.checks?.length)).toBe(true);
      const parsed = parsePlaybookFile(saved.fullPath, pbOut, "user", pbOut);
      expect(parsed?.checks).toEqual([]);
      expect(parsed?.stop_if).toEqual([]);
    }

    const assertOnlyLog = join(dir, "assert-only.jsonl");
    write(
      assertOnlyLog,
      { type: "run_start", goal: "Assert only", url: "http://127.0.0.1:54321/tasks/fixtures/hotel.html" },
      { type: "assert", step: 1, attempt: 1, checks: ["text:Ready"], verdict: "PASS" },
      { type: "run_end", status: "done", verified: true },
    );
    const skipped = distillAndSavePlaybook({
      job: { spec: "hotel_filter", task: "hotel_filter", kind: "research", data: {} },
      logPath: assertOnlyLog,
      playbooksOut: pbOut,
    });
    expect(skipped).toMatchObject({ saved: false, skippedReason: "no_steps" });
  });
  it("normalizes local fixture URLs, preserves external URLs, and replaces WebArena origins", () => {
    expect(
      normalizeTrainedStartUrl("research", "http://127.0.0.1:43210/tasks/fixtures/hotel.html", ["127.0.0.1:43210"]),
    ).toEqual({ startUrl: "tasks/fixtures/hotel.html", domains: [] });

    expect(
      normalizeTrainedStartUrl("research", "https://hotel-example-site.takeyaqa.dev/ja/reserve.html", [
        "hotel-example-site.takeyaqa.dev",
      ]),
    ).toEqual({
      startUrl: "https://hotel-example-site.takeyaqa.dev/ja/reserve.html",
      domains: ["hotel-example-site.takeyaqa.dev"],
    });

    expect(
      normalizeTrainedStartUrl("webarena", "http://custom-admin:9980/admin/sales/order", ["custom-admin:9980"], {
        webarenaConfig: {
          environments: { shopping_admin: { urls: ["http://custom-admin:9980/admin"], active_url_idx: 0 } },
          agent_response_file_name: "agent_response.json",
          trace_file_name: "network.har",
          eval_result_file_name: "eval_result.json",
        },
      }),
    ).toEqual({ startUrl: "__SHOPPING_ADMIN__/sales/order", domains: [] });
  });

  it("extracts WebArena eval details for oracle retry", () => {
    const dir = tmpPath();
    const dataset = join(dir, "dataset.json");
    write(dataset, [
      {
        task_id: 108,
        eval: { eval_types: ["program_html"], reference_answers: { exact_match: "ok" } },
      },
    ]);
    write(join(dir, "108", "eval_result.json"), { task_id: 108, status: "FAIL", score: 0 });
    const hint = oracleForWebArena(108, dir, { status: "done" }, dataset);
    expect(hint.failureSummary).toContain('"score": 0');
    expect(hint.expectedAnswer).toContain("program_html");
  });

  it("sanitizes and parses facts JSON strictly", () => {
    expect(sanitizeFacts(["  A  ", "a", "b@c.com", "https://x.io", "12345", "B", "C", "D", "E", "F"])).toEqual([
      "A",
      "B",
      "C",
      "D",
      "E",
    ]);
    expect(parseFactsJson('Here you go:\n```json\n{"facts": ["Wait for list reload."]}\n```')).toEqual([
      "Wait for list reload.",
    ]);
    expect(parseFactsJson("No json here")).toEqual([]);
  });
});
