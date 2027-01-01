/** research/batch.ts with a fake acpx: no host, no Jev, no browser. */

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACPX_VERSION,
  acpxArgs,
  carried,
  childEnv,
  EXIT,
  endsWithQuestion,
  LIMIT_S,
  makeRunDir,
  readAcpxLog,
  redactLine,
  removeLiveRunDirs,
  totalUsage,
} from "../research/batch/acpx.ts";
import { redactedWriter, runAcpx, stopGroup } from "../research/batch/acpx-run.ts";
import { CLAUDE_ADAPTER, claudeSettings } from "../research/batch/agents/claude/index.ts";
import { CODEX_ADAPTER, CODEX_MCP_ENV_VARS, codexMcpEnvVars } from "../research/batch/agents/codex/index.ts";
import { pi, piDefaultModel } from "../research/batch/agents/pi/index.ts";
import { cleanCommit } from "../research/batch/commit.ts";
import { defaults } from "../research/batch/deps.ts";
import { AutoParallelController, parseMemAvailable, parsePsiSomeAvg10 } from "../research/batch/local/auto-parallel.ts";
import { isLiveMcpLine, usageAndModel, waitForOpenMcpShutdown } from "../research/batch/local/runner.ts";
import { SHARED_BROWSER_NAME, sharedBrowserConfig } from "../research/batch/local/shared-browser.ts";
import { computePlaybooksHash, preparePlaybooks } from "../research/batch/playbooks.ts";
import { MAX_RUNNING, readBatches, register } from "../research/batch/registry.ts";
import { runCleanOf, taskVerifiedOf } from "../research/batch/sessions.ts";
import type { Json, RunFile } from "../research/batch/types.ts";
import { batch, type Deps, detectCallerAgent } from "../research/batch.ts";
import { batchSessions } from "../research/batch-sessions.ts";
import { listTasks, loadTask } from "../research/tasks.ts";
import { acquireResearchWeb, downResearchWeb } from "../research/web.ts";
import { SITES } from "../research/webarena/sites.ts";
import { createWebArenaMcpHooks } from "../research/webarena-wiz-browser.ts";
import { createResearchMcpHooks, RESEARCH_DISABLED_TOOLS } from "../research/wiz-browser-mcp.ts";
import { parsePlaybookFile, parseSiteFile, validateSiteId } from "../src/storage/playbook/format.ts";
import { matchPlaybooks } from "../src/storage/playbook.ts";
import { idleProcess, inDirectory, processAlive, processGone, readEvents, tmpPath } from "./helpers.ts";

const write = (file: string, ...lines: unknown[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n"));
};

const HEAD = "a".repeat(40);

/** What the host's last answer says, in acpx's `--format json` lines. */
function acpxLog(text: string, stopReason = "end_turn", usage: Record<string, number> | null = null): string[] {
  const update = (body: unknown) => ({ jsonrpc: "2.0", method: "session/update", params: { update: body } });
  return [
    { jsonrpc: "2.0", id: 1, result: { sessionId: "acp-1" } },
    // The account line holds the email and organization of the login; the real acpx writes it, the batch drops it.
    { jsonrpc: "2.0", method: "_auth/status_update", params: { authStatus: { account: { email: "me@example.com" } } } },
    update({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "earlier" } }),
    update({
      sessionUpdate: "agent_message_chunk",
      messageId: "m2",
      content: { type: "text", text: text.slice(0, 3) },
    }),
    update({ sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: text.slice(3) } }),
    {
      jsonrpc: "2.0",
      id: 3,
      result: {
        stopReason,
        usage: usage ?? {
          inputTokens: 2,
          outputTokens: 9,
          cachedReadTokens: 20,
          cachedWriteTokens: 5,
          totalTokens: 36,
        },
      },
    },
  ].map((line) => JSON.stringify(line));
}

/** What a finished run leaves behind: the run log with run_end, in the place the task's source reads. */
function leaveRun(env: Record<string, string>, home: string, verified: Record<string, boolean>): void {
  const { WIZ_BROWSER_WEBARENA_TASK: id, WIZ_BROWSER_WEBARENA_OUT: out } = env;
  const task = env.WIZ_BROWSER_TASK as string;
  if (id && out) {
    const log = join(out, id, "wiz-browser.jsonl");
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
    write(log, ...lines, { type: "run_end", status: "done", attempts: 1 });
  } else if (task in verified) {
    const end = { type: "run_end", verified: verified[task], attempts: 2 };
    write(join(home, "runs", "now", `${task}.jsonl`), { type: "run_start" }, end, '{"type":');
  }
}

/** One call of the fake acpx, with the working directory's settings as they were when it was called. */
interface Call {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  log: string;
  limitMs: number;
  settings: Json | null;
  /** The files the run's working directory was given besides its settings, by path. */
  files: Record<string, string>;
  prompt: string;
  home: string;
}

/** What the fake acpx does for a run: how it ends, and what the host said last. */
interface Behavior {
  code?: number | null;
  killed?: boolean;
  error?: string;
  /** Why the log of a launched run was not kept. */
  logError?: string;
  text?: string;
  /** The usage acpx's result reports; the default when absent. */
  usage?: Record<string, number>;
}

/** Deps whose acpx finishes at once, leaving run_end for the tasks `verified` names (and every WebArena task). */
function fake(verified: Record<string, boolean>, behave: (call: Call) => Behavior = () => ({})) {
  const calls: Call[] = [];
  const output: string[] = [];
  const scored: string[][] = [];
  const dirs: string[] = [];
  const dirFiles = new Map<string, Record<string, string>>();
  const warmed: string[] = [];
  let time = 0;
  const registry = join(tmpPath(), "batches.db");
  const deps: Deps = {
    registry: () => registry,
    async acpx(args, run) {
      const settingsFile = join(run.cwd, ".claude", "settings.json");
      const prompt = args.at(-1) as string;
      const call: Call = {
        args,
        ...run,
        settings: existsSync(settingsFile) ? JSON.parse(readFileSync(settingsFile, "utf8")) : null,
        files: dirFiles.get(run.cwd) ?? {},
        prompt,
        home: run.env.WIZ_BROWSER_HOME,
      };
      calls.push(call);
      const how = behave(call);
      if (how.error) return { code: null, killed: false, error: how.error };
      time += 5_000;
      leaveRun(run.env, call.home, verified);
      mkdirSync(dirname(run.log), { recursive: true });
      writeFileSync(run.log, `${acpxLog(how.text ?? "done", "end_turn", how.usage ?? null).join("\n")}\n`);
      const logError = how.logError ? { logError: how.logError } : {};
      return { code: how.code === undefined ? 0 : how.code, killed: how.killed ?? false, ...logError };
    },
    runDir(settings, files: RunFile[] | ((dir: string) => RunFile[]) = []) {
      const dir = mkdtempSync(join(tmpdir(), "wiz-browser-run-"));
      dirs.push(dir);
      const resolved = typeof files === "function" ? files(dir) : files;
      dirFiles.set(dir, Object.fromEntries(resolved.map((file) => [file.path, file.text])));
      if (settings) write(join(dir, ".claude", "settings.json"), settings);
      return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
    },
    researchWeb: async () => ({ base: "http://127.0.0.1:9", release: async () => {} }),
    acpxVersion: () => ACPX_VERSION,
    warm: (command) => warmed.push(command),
    which: (command) => `/opt/bin/${command}`,
    hostVersion: (command) => `${command} 1.2.3`,
    codexHookHash: async () => "sha256:test",
    progress: () => "PROGRESS",
    sleep: async (ms) => {
      time += ms;
      // Yields like a timer: a waiting batch must let another's file reads finish.
      await new Promise((done) => setImmediate(done));
    },
    now: () => time,
    defaultAgent: () => "claude",
    parentModel: () => null,
    piDefaultModel: () => null,
    env: process.env,
    webarenaIds: () => [0, 11, 423],
    webarenaTask: (id) => ({
      intent: `Intent of task ${id}`,
      startUrls: ["http://127.0.0.1:7780/admin"],
      dataset: "/data/webarena-verified.json",
      config: "/data/config.json",
      responseFile: "agent_response.json",
    }),
    webarena(args) {
      scored.push(args);
      return `${args[0]} done`;
    },
    // A clean tree on HEAD, whatever the checkout running the tests holds; only the ignore rules are real.
    git(...args) {
      if (args[0] === "status") return "";
      if (args[0] === "rev-parse") return HEAD;
      return execFileSync("git", args, { encoding: "utf8", stdio: "pipe" });
    },
    out: (text) => output.push(text),
  };
  return { deps, calls, output, scored, dirs, warmed, commands: () => calls };
}

const args = (out: string, ...more: string[]) => ["--tasks", "hotel_filter", "--model", "m", "--out", out, ...more];

describe("research/batch.ts", () => {
  beforeEach(() => vi.unstubAllEnvs());

  it("runs a research task as a plain wiz-browser request: the task is in the environment, not the prompt", async () => {
    const host = fake({ hotel_filter: true });
    await batch(args(tmpPath()), host.deps);
    const [call] = host.calls;
    expect(call.prompt).not.toMatch(/wiz-browser-research|--task|session: new/);
    expect(call.env.WIZ_BROWSER_TASK).toBe("hotel_filter");
  });

  it("keys the fixtures' site memory by name, since their server's port changes", async () => {
    const host = fake({ hotel_filter: true });
    await batch(args(tmpPath()), host.deps);
    expect(host.calls[0].env.WIZ_BROWSER_MEMORY_SITE).toBe("research-fixtures");
    expect(host.calls[0].env.WIZ_BROWSER_MEMORY_USE).toBeUndefined();
  });

  it("copies the caller's aux.json into each run's isolated WIZ_BROWSER_HOME", async () => {
    const callerHome = tmpPath();
    const auxContent = JSON.stringify({ default: "mini", models: { mini: { protocol: "openai-chat", model: "m" } } });
    writeFileSync(join(callerHome, "aux.json"), auxContent);
    const host = fake({ hotel_filter: true });
    host.deps.env = { ...process.env, WIZ_BROWSER_HOME: callerHome };
    await batch(args(tmpPath()), host.deps);
    const copied = join(host.calls[0].home, "aux.json");
    expect(existsSync(copied)).toBe(true);
    expect(readFileSync(copied, "utf8")).toBe(auxContent);

    const emptyHome = tmpPath();
    const hostWithoutAux = fake({ hotel_filter: true });
    hostWithoutAux.deps.env = { ...process.env, WIZ_BROWSER_HOME: emptyHome };
    await batch(args(tmpPath()), hostWithoutAux.deps);
    expect(existsSync(join(hostWithoutAux.calls[0].home, "aux.json"))).toBe(false);
  });

  it("defaults to --playbooks off with no playbooks or site memory carried, and includes the neutral playbook prompt", async () => {
    const host = fake({ hotel_filter: true });
    const out = tmpPath();
    await batch(args(out), host.deps);
    expect(host.calls[0].prompt).toContain(
      "If approved playbooks are available for this site, check and use them via browser_playbook / browser_do.",
    );
    expect(existsSync(join(host.calls[0].home, "playbooks"))).toBe(false);
    expect(existsSync(join(host.calls[0].home, "memory"))).toBe(false);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row.playbooks).toBe("off");
    expect(row.playbooks_hash).toBeUndefined();
    expect(row.memory).toBeUndefined();
  });

  it("allows read-only browser_playbook (list/get) in restricted research and WebArena MCP runs and blocks mutating actions", async () => {
    expect(RESEARCH_DISABLED_TOOLS.has("browser_verify")).toBe(true);
    expect(RESEARCH_DISABLED_TOOLS.has("browser_playbook")).toBe(false);
    for (const hooks of [
      createResearchMcpHooks("hotel_filter", { restricted: true }),
      createWebArenaMcpHooks("108", tmpPath(), { restricted: true }),
    ]) {
      await expect(hooks.beforeTool?.("browser_playbook", { action: "list" })).resolves.toEqual({
        args: { action: "list" },
      });
      await expect(
        hooks.beforeTool?.("browser_playbook", { action: "get", id: "research/hotel_filter" }),
      ).resolves.toEqual({
        args: { action: "get", id: "research/hotel_filter" },
      });
      for (const action of ["save", "approve", "delete", "run_batch", "record_start"]) {
        await expect(hooks.beforeTool?.("browser_playbook", { action })).rejects.toThrow(/not available in this run/);
      }
      await expect(hooks.beforeTool?.("browser_session", { action: "profile_login" })).rejects.toThrow(
        /not available in this run/,
      );
    }
  });

  it("--playbooks DIR gives a run its site's folder only, without other versions of its task, and preserves stop_if/fallback/wait_ms", async () => {
    const pbDir = tmpPath();
    write(
      join(pbDir, "forma", "hotel_filter.toml"),
      [
        'id = "forma/hotel_filter"',
        'title = "Hotel filter"',
        'status = "approved"',
        'start_url = "tasks/fixtures/hotel.html"',
        'fallback = "none"',
        "wait_ms = 1500",
        'facts = ["Press Find stays"]',
        'steps = ["Click \\"Find stays\\""]',
        "",
        "[[stop_if]]",
        'id = "sold_out"',
        'when = ["text:Sold out"]',
        'reason = "Sold out"',
        "",
      ].join("\n"),
    );
    write(
      join(pbDir, "forma", "hotel_other.toml"),
      'id = "forma/hotel_other"\ntitle = "Hotel filter"\nstatus = "approved"\nstart_url = "tasks/fixtures/hotel.html"\nfacts = ["Must not leak"]\nsteps = ["Click \\"Other\\""]\n',
    );
    write(
      join(pbDir, "fieldnote-shop", "date_format.toml"),
      'id = "fieldnote-shop/date_format"\ntitle = "Date format"\nstatus = "approved"\nstart_url = "tasks/fixtures/date_format.html"\nfacts = ["Unrelated fact"]\nsteps = ["Click \\"Submit\\""]\n',
    );
    vi.stubEnv("WIZ_BROWSER_RESEARCH_WEB", "1");
    let copiedFiles: string[] = [];
    const observed: {
      match: ReturnType<typeof matchPlaybooks> | null;
      pb: ReturnType<typeof parsePlaybookFile>;
    } = { match: null, pb: null };
    const host = fake({ hotel_filter: true }, (call) => {
      const target = join(call.home, "playbooks", "forma");
      copiedFiles = existsSync(target) ? readdirSync(target).sort() : [];
      observed.pb = parsePlaybookFile(
        join(target, "hotel_filter.toml"),
        join(call.home, "playbooks"),
        "user",
        call.home,
      );
      const prevHome = process.env.WIZ_BROWSER_HOME;
      process.env.WIZ_BROWSER_HOME = call.home;
      try {
        observed.match = matchPlaybooks("http://127.0.0.1:9/tasks/fixtures/hotel.html?scenario=travel");
      } finally {
        if (prevHome === undefined) delete process.env.WIZ_BROWSER_HOME;
        else process.env.WIZ_BROWSER_HOME = prevHome;
      }
      return {};
    });
    const out = tmpPath();
    await batch(args(out, "--playbooks", pbDir), host.deps);
    expect(copiedFiles).toEqual(["hotel_filter.toml"]);
    expect(observed.pb?.fallback).toBe("none");
    expect(observed.pb?.wait_ms).toBe(1500);
    expect(observed.pb?.stop_if).toEqual([{ id: "sold_out", when: ["text:Sold out"], reason: "Sold out" }]);
    expect(observed.match?.matched?.id).toBe("forma/hotel_filter");
    expect(observed.match?.domainFacts).toEqual(["Press Find stays"]);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row.playbooks).toBe(pbDir);
    expect(row.playbooks_hash).toBe(computePlaybooksHash(pbDir));
  });

  it("refuses deprecated --memory/--memory-from, empty/invalid --playbooks, and mixed playbooks arm (including legacy rows) or hash", async () => {
    await expect(batch(args(tmpPath(), "--memory", "cold"), fake({ hotel_filter: true }).deps)).rejects.toThrow();
    await expect(
      batch(args(tmpPath(), "--memory-from", tmpPath()), fake({ hotel_filter: true }).deps),
    ).rejects.toThrow();
    await expect(batch(args(tmpPath(), "--playbooks", ""), fake({}).deps)).rejects.toThrow(/--playbooks requires/);
    await expect(batch(args(tmpPath(), "--playbooks", join(tmpPath(), "yes")), fake({}).deps)).rejects.toThrow(
      /is not a directory/,
    );
    const pbDir = tmpPath();
    write(join(pbDir, "forma", "hotel_filter.toml"), 'id = "forma/hotel_filter"\nstatus = "approved"\n');
    const legacyOut = tmpPath();
    write(join(legacyOut, "results.jsonl"), {
      agent: "claude",
      task: "hotel_filter",
      n: 1,
      profile: "lean",
      model: "m",
      commit: HEAD,
    });
    await expect(batch(args(legacyOut, "--playbooks", pbDir), fake({ hotel_filter: true }).deps)).rejects.toThrow(
      /playbooks arm/,
    );
    const out = tmpPath();
    await batch(args(out, "--playbooks", pbDir), fake({ hotel_filter: true }).deps);
    await expect(batch(args(out), fake({ hotel_filter: true }).deps)).rejects.toThrow(/playbooks arm/);
    write(
      join(pbDir, "forma", "hotel_filter.toml"),
      'id = "forma/hotel_filter"\nstatus = "approved"\nfacts = ["Changed"]\n',
    );
    await expect(batch(args(out, "--playbooks", pbDir), fake({ hotel_filter: true }).deps)).rejects.toThrow(
      /playbooks hash/,
    );
  });

  it("preparePlaybooks keeps the sites of tasks/ out of WebArena, expands _site.toml/goto/multi-site domains, and rewrites old fixture ports", () => {
    const pbDir = tmpPath();
    write(
      join(pbDir, "forma", "hotel_filter.toml"),
      'id = "forma/hotel_filter"\ntitle = "Hotel"\nstatus = "approved"\nstart_url = "http://127.0.0.1:43210/tasks/fixtures/hotel.html"\nsteps = ["Click \\"Find stays\\""]\n',
    );
    write(
      join(pbDir, "shopping_admin", "_site.toml"),
      'site = "shopping_admin"\ntitle = "Admin"\nstatus = "approved"\nbase_url = "__SHOPPING_ADMIN__"\nfacts = ["Site fact"]\n\n[login]\nrequired = true\nurl = "__SHOPPING_ADMIN__/login"\n\n[[pages]]\nurl = "__SHOPPING_ADMIN__/sales/order"\npurpose = "Orders"\n',
    );
    write(
      join(pbDir, "shopping_admin", "webarena_108.toml"),
      'id = "shopping_admin/webarena_108"\ntitle = "Admin task"\nstatus = "approved"\ndomains = ["extra.test:9000"]\nstart_url = "__SHOPPING_ADMIN__/sales/order"\nfacts = ["Wait for grid"]\n\n[[steps]]\nwhat = "Open orders"\naction = "goto"\nvalue = "__SHOPPING_ADMIN__/sales/order"\n',
    );
    write(
      join(pbDir, "shopping_admin", "foo_site.toml"),
      'id = "shopping_admin/foo_site"\ntitle = "Not a site profile"\nstatus = "approved"\nstart_url = "__SHOPPING_ADMIN__/foo"\nsteps = ["Click \\"Go\\""]\n',
    );
    const home = tmpPath();
    const copied = preparePlaybooks({
      home,
      playbooks: { arm: "dir", dir: pbDir, tracked: false },
      job: { spec: "webarena/108", task: "webarena_108", kind: "webarena", data: { id: 108 } },
      webarenaConfig: {
        environments: { shopping_admin: { urls: ["http://admin.test:8880/admin"], active_url_idx: 0 } },
        agent_response_file_name: "agent_response.json",
        trace_file_name: "network.har",
        eval_result_file_name: "eval_result.json",
      },
    });
    // Excludes forma/hotel_filter.toml; includes _site.toml, webarena_108.toml, and foo_site.toml.
    expect(copied).toBe(3);
    expect(existsSync(join(home, "playbooks", "forma", "hotel_filter.toml"))).toBe(false);
    const expandedSite = parseSiteFile(
      join(home, "playbooks", "shopping_admin", "_site.toml"),
      "shopping_admin",
      "user",
      home,
    );
    expect(expandedSite?.base_url).toBe("http://admin.test:8880/admin");
    expect(expandedSite?.login?.url).toBe("http://admin.test:8880/admin/login");
    expect(expandedSite?.pages[0]?.url).toBe("http://admin.test:8880/admin/sales/order");
    expect(expandedSite?.domains).toEqual(["admin.test:8880"]);
    const expandedPb = parsePlaybookFile(
      join(home, "playbooks", "shopping_admin", "webarena_108.toml"),
      join(home, "playbooks"),
      "user",
      home,
    );
    expect(expandedPb?.domains).toEqual(["admin.test:8880", "extra.test:9000"]);
    expect(expandedPb?.step_specs[0]?.value).toBe("http://admin.test:8880/admin/sales/order");
    expect(existsSync(join(home, "playbooks", "shopping_admin", "foo_site.toml"))).toBe(true);

    // Research run rewrites old localhost fixture ports to the new dynamic base.
    const researchHome = tmpPath();
    expect(
      preparePlaybooks({
        home: researchHome,
        playbooks: { arm: "dir", dir: pbDir, tracked: false },
        job: { spec: "hotel_filter", task: "hotel_filter", kind: "research", data: {} },
        site: { id: "forma", startUrl: "tasks/fixtures/hotel.html?scenario=travel" },
        base: "http://127.0.0.1:59999",
      }),
    ).toBe(1);
    const rewrittenResearch = parsePlaybookFile(
      join(researchHome, "playbooks", "forma", "hotel_filter.toml"),
      join(researchHome, "playbooks"),
      "user",
      researchHome,
    );
    expect(rewrittenResearch?.start_url).toBe("http://127.0.0.1:59999/tasks/fixtures/hotel.html?scenario=travel");
    expect(rewrittenResearch?.domains).toEqual(["127.0.0.1:59999"]);

    const prevHome = process.env.WIZ_BROWSER_HOME;
    process.env.WIZ_BROWSER_HOME = home;
    try {
      const res = matchPlaybooks("http://admin.test:8880/admin/dashboard");
      expect(res.domainFacts).toEqual(["Site fact", "Wait for grid"]);
    } finally {
      if (prevHome === undefined) delete process.env.WIZ_BROWSER_HOME;
      else process.env.WIZ_BROWSER_HOME = prevHome;
    }
  });

  it("applies a tasks/ site profile at the run's address, and opens the run's version of a changed site", () => {
    const pbDir = tmpPath();
    const start = "tasks/fixtures/menu_v/menu_home.html";
    write(
      join(pbDir, "fieldnote", "_site.toml"),
      `site = "fieldnote"\ntitle = "Fieldnote"\nstatus = "approved"\nbase_url = "${start}"\nfacts = ["Site fact"]\n`,
    );
    write(
      join(pbDir, "fieldnote", "menu_invoice_v1.toml"),
      `id = "fieldnote/menu_invoice_v1"\ntitle = "Invoice"\nstatus = "approved"\nstart_url = "${start}?v=1"\nsteps = ["Click \\"More\\""]\n`,
    );
    write(
      join(pbDir, "kinari", "_site.toml"),
      'site = "kinari"\ntitle = "Kinari"\nstatus = "approved"\nbase_url = "tasks/fixtures/kn_parcel.html"\nfacts = ["Other site"]\n',
    );
    const home = tmpPath();
    // Learnt on v1, run on v2: the task has no Playbook of its own, so it gets the site's.
    preparePlaybooks({
      home,
      playbooks: { arm: "dir", dir: pbDir, tracked: false },
      job: { spec: "menu_invoice_v2", task: "menu_invoice_v2", kind: "research", data: {} },
      site: { id: "fieldnote", startUrl: `${pathToFileURL(resolve(`${start}`)).href}?v=2` },
      base: "http://127.0.0.1:59999",
    });
    vi.stubEnv("WIZ_BROWSER_HOME", home);
    const res = matchPlaybooks("http://127.0.0.1:59999/tasks/fixtures/menu_v/menu_more.html?v=2");
    expect(res.matchedSite?.site).toBe("fieldnote");
    expect(res.domainFacts).toEqual(["Site fact"]);
    expect(res.matched?.id).toBe("fieldnote/menu_invoice_v1");
    expect(res.matched?.start_url).toBe(`http://127.0.0.1:59999/${start}?v=2`);
  });

  it("every task names its site, and every tracked playbook is in the folder of its task's site", async () => {
    const siteOf = new Map<string, string>();
    for (const name of listTasks()) siteOf.set(name, validateSiteId((await loadTask(name)).SITE));
    for (const site of siteOf.values()) expect(SITES.some((one) => one.id === site)).toBe(false);
    const root = "research/playbooks";
    const ids = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".toml") && !file.endsWith("_site.toml"))
      .map((file) => file.slice(0, -5).replaceAll("\\", "/"));
    expect(ids.sort()).toEqual(
      [...siteOf.keys()]
        .sort()
        .map((task) => `${siteOf.get(task)}/${task}`)
        .sort(),
    );
    for (const id of ids) {
      const [site, task] = id.split("/");
      expect(site).toBe(siteOf.get(task));
      expect(parsePlaybookFile(join(root, `${id}.toml`), root, "user", root)?.id).toBe(id);
    }
    expect(parseSiteFile(join(root, "kinari", "_site.toml"), "kinari", "user", root)?.facts).toHaveLength(4);
  });

  it("names a start URL on the research web server, which it releases when the run is over", async () => {
    vi.stubEnv("WIZ_BROWSER_RESEARCH_WEB", "1");
    const host = fake({ hotel_filter: true });
    const release = vi.fn(async () => {});
    await batch(args(tmpPath()), { ...host.deps, researchWeb: async () => ({ base: "http://127.0.0.1:9", release }) });
    const [call] = host.calls;
    expect(call.prompt).toContain("Start page: http://127.0.0.1:9/tasks/fixtures/");
    expect(call.env.WIZ_BROWSER_RESEARCH_BASE_URL).toBe("http://127.0.0.1:9");
    expect(release).toHaveBeenCalledOnce();
    expect(call.env.PATH.startsWith(`${call.cwd}/bin:`)).toBe(true);
    expect(call.env.CLAUDE_ENV_FILE).toBe(`${call.cwd}/bin/env.sh`);
  });

  it("leaves no skills in the run's directory when MCP-only, and writes a wiz-browser command and deny rules", () => {
    const workspace = { skills: [], command: "research/wiz-browser.ts", deny: ["Read(./tasks/**)"] };
    const run = makeRunDir(process.cwd(), { permissions: { deny: ["Read(//x)"] } }, [], workspace);
    try {
      expect(existsSync(join(run.dir, ".claude", "skills"))).toBe(false);
      expect(existsSync(join(run.dir, ".agents", "skills"))).toBe(false);
      expect(existsSync(join(process.cwd(), ".agents", "skills", "wiz-browser-research", "SKILL.md"))).toBe(true);
      const settings = JSON.parse(readFileSync(join(run.dir, ".claude", "settings.json"), "utf8"));
      expect(settings.permissions.deny).toEqual(["Read(//x)", "Read(./tasks/**)"]);
      const tasks = execFileSync(join(run.dir, "bin", "wiz-browser"), ["tasks"], { cwd: run.dir, encoding: "utf8" });
      expect(tasks).toContain("hotel_filter");
    } finally {
      run.remove();
    }
  });

  it("records via='mcp' and detects wrapper_bypassed with a WARNING when untracked do.jsonl is written", async () => {
    const out = tmpPath();
    const host = fake({}, (call) => {
      write(
        join(call.home, "runs", "20261215T000000-abcdef", "do.jsonl"),
        { type: "run_start", task: null },
        { type: "run_end", status: "done", verified: null },
      );
      return {};
    });
    await batch(args(out), host.deps);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row.via).toBe("mcp");
    expect(row.verified).toBeNull();
    expect(row.end_reason).toBe("wrapper_bypassed");
    expect(row.untracked_logs).toEqual([join(row.home, "runs", "20261215T000000-abcdef", "do.jsonl")]);
    expect(
      host.output.some((line) => line.includes("WARNING:") && line.includes("bypassed the research wrapper")),
    ).toBe(true);
  });

  it("records one line per run: acpx's exit, stop reason and usage, and the versions that started the host", async () => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true });
    await batch(args(out, "--repeat", "2"), host.deps);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => [row.n, row.verified, row.attempts, row.end_reason, row.profile])).toEqual([
      [1, true, 2, "run_end", "lean"],
      [2, true, 2, "run_end", "lean"],
    ]);
    expect(rows[0]).toMatchObject({
      via: "mcp",
      agent: "claude",
      commit: HEAD,
      acpx_version: ACPX_VERSION,
      adapter: CLAUDE_ADAPTER,
      adapter_pinned: true,
      agent_launch: `--agent npx -y ${CLAUDE_ADAPTER}`,
      agent_confirmed: true,
      batch_node_version: process.version,
      exit_code: 0,
      stop_reason: "end_turn",
      acp_session_id: "acp-1",
      usage: { inputTokens: 2, outputTokens: 9, cachedReadTokens: 20, cachedWriteTokens: 5, totalTokens: 36 },
    });
    expect(rows[0].acpx_log).toBe(join(out, "acpx", "hotel_filter-1.ndjson"));
    expect(rows[0].isolation.applied).toHaveProperty("user_settings");
    expect(rows[0].isolation.not_applied).toHaveProperty("permission_mode");
    for (const gone of ["blocked", "tokens", "auto_answers", "session_id", "restarts"])
      expect(rows[0]).not.toHaveProperty(gone);
    expect(host.output).toContain(`ACPX ${ACPX_VERSION}`);
    expect(host.output).toContain("VERIFY ok=2 ng=0 pending=0 (2 run(s))");
    expect(host.output).toContain(
      "USAGE inputTokens=4 outputTokens=18 cachedReadTokens=40 cachedWriteTokens=10 totalTokens=72",
    );
    // The dashboard's table is printed after each run.
    expect(host.output.filter((line) => line === "PROGRESS")).toHaveLength(2);
  });

  it("starts the host as `acpx exec` in a working directory of its own, removed when the run is over", async () => {
    const host = fake({ hotel_filter: true });
    await batch(args(tmpPath()), host.deps);
    const [call] = host.calls;
    expect(call.args).toEqual([
      "--approve-all",
      "--format",
      "json",
      "--timeout",
      "1200",
      "--mcp-config",
      join(call.cwd, ".wiz-browser-mcp.json"),
      "--cwd",
      call.cwd,
      "--model",
      "m",
      "--agent",
      `npx -y ${CLAUDE_ADAPTER}`,
      "exec",
      expect.stringMatching(/^Use wiz-browser\. .+ Start page: \S+ Use a new temporary session\./),
    ]);
    // The batch waits for acpx's own limit and then a while, so that exit 3 comes from acpx.
    expect(call.limitMs).toBeGreaterThan(1200 * 1000);
    expect(host.dirs.map((dir) => existsSync(dir))).toEqual([false]);
  });

  it("gives the child every *_API_KEY and the Jev key, and no license key or caller session marker", async () => {
    // The batch passes every *_API_KEY on, so the ones of the shell that runs the tests are dropped first.
    for (const key of Object.keys(process.env)) if (key.endsWith("_API_KEY")) vi.stubEnv(key, undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", "key-value-anthropic");
    vi.stubEnv("OPENAI_API_KEY", "key-value-openai");
    vi.stubEnv("GEMINI_API_KEY", "key-value-gemini");
    vi.stubEnv("CLOAKBROWSER_LICENSE_KEY", "cb_test_key");
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("OPENCODE_SESSION_ID", "ses_1");
    vi.stubEnv("TYPESAFE_API_KEY", "jev");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/cfg");
    const host = fake({ hotel_filter: true });
    const out = tmpPath();
    await batch(args(out), host.deps);
    const { env } = host.calls[0];
    // The key values reach the child, and nowhere the batch writes or prints.
    expect(env.OPENAI_API_KEY).toBe("key-value-openai");
    expect(readFileSync(join(out, "results.jsonl"), "utf8")).not.toContain("key-value");
    expect(host.output.join("\n")).not.toContain("key-value");
    expect(
      Object.keys(env)
        .filter((key) => /API_KEY|LICENSE|CLAUDECODE|OPENCODE/.test(key))
        .sort(),
    ).toEqual(["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "TYPESAFE_API_KEY"]);
    expect(env).toMatchObject({
      TYPESAFE_API_KEY: "jev",
      CLAUDE_CONFIG_DIR: "/cfg",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    });
    expect(env.WIZ_BROWSER_HOME).toContain(join("homes", "hotel_filter-1-"));
    expect(JSON.stringify(env)).not.toContain("cb_test_key");
    expect(env.PATH.endsWith(`:${process.env.PATH}`)).toBe(true);
  });

  it("writes the Claude Code settings into the working directory: lighter unless --full, no hook, no user files", async () => {
    const lean = fake({ hotel_filter: true });
    await batch(args(tmpPath()), lean.deps);
    const full = fake({ hotel_filter: true });
    await batch(args(tmpPath(), "--full"), full.deps);
    const { env, permissions, ...lighter } = lean.calls[0].settings;
    expect(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    // The guard's deny rules land in permissions.deny; the workspace deny is merged into the written settings.
    expect(permissions.deny).toContain(`Read(/${resolve("tasks")}/**)`);
    expect(permissions.deny).toContain(`Read(/${resolve("research")}/**)`);
    expect(permissions.deny).toContain("Bash(*tasks/*)");
    expect(permissions.deny).toContain("Bash(*research/*)");
    const shared = {
      claudeMdExcludes: [join(homedir(), ".claude", "**")],
      skillOverrides: { "auto-mode-setup": "off" },
    };
    expect(lighter).toEqual({ ...shared, disableBundledSkills: true });
    const { env: _, permissions: _permissions, ...whole } = full.calls[0].settings;
    expect(whole).toEqual(shared);
  });

  it.each([
    ["exit 3", { code: 3 }, "timeout"],
    ["a kill by the batch", { code: null, killed: true }, "timeout"],
    ["exit 130", { code: 130 }, "interrupted"],
    ["exit 5", { code: 5 }, "permission_denied"],
    ["exit 1", { code: 1 }, "acpx_error"],
    ["exit 0 without run_end", { code: 0 }, "no_run_end"],
    ["a question as the last words", { code: 0, text: "Which size do you want?" }, "needs_input"],
    ["a question in the other mark", { code: 0, text: "どちらにしますか？" }, "needs_input"],
    ["a statement as the last words", { code: 0, text: "Done. Why? Because." }, "no_run_end"],
    ["a launch that failed", { error: "spawn npx ENOENT" }, "launch_failed"],
  ] as [string, Behavior, string][])("records %s as %s, with no verdict", async (_name, how, reason) => {
    const out = tmpPath();
    const host = fake({}, () => how);
    await batch(args(out), host.deps);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row).toMatchObject({ verified: null, status: null, end_reason: reason, exit_code: how.code ?? null });
    expect(host.output).toContain("VERIFY ok=0 ng=1 pending=0 (1 run(s))");
    expect(host.output.some((line) => line.startsWith("NEEDS_INPUT"))).toBe(reason === "needs_input");
  });

  it("keeps why a launched run ended when its log was not kept, and records the reason", async () => {
    const out = tmpPath();
    const host = fake({}, () => ({ code: null, killed: true, logError: "the acpx log was removed" }));
    await batch(args(out), host.deps);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row).toMatchObject({ end_reason: "timeout", error: "the acpx log was removed" });
  });

  it("takes a host run_end as the end whatever the exit code says, and keeps acpx's error", async () => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true }, () => ({ code: 1 }));
    await batch(args(out), host.deps);
    expect(readEvents(join(out, "results.jsonl"))[0]).toMatchObject({
      end_reason: "run_end",
      exit_code: 1,
      verified: true,
    });
  });

  it.each([
    [
      "shutdown fallback on timeout keeps timeout end_reason",
      { status: "shutdown", verified: false },
      { code: 3, killed: true },
      "timeout",
      false,
    ],
    [
      "shutdown fallback on question stop keeps needs_input end_reason",
      { status: "shutdown", verified: null },
      { code: 0, text: "Which hotel?" },
      "needs_input",
      true,
    ],
    [
      "shutdown fallback on acpx error keeps acpx_error end_reason",
      { status: "shutdown", verified: null },
      { code: 1 },
      "acpx_error",
      false,
    ],
    [
      "shutdown fallback on normal exit records shutdown end_reason while preserving verified",
      { status: "shutdown", verified: true },
      { code: 0, text: "Booked." },
      "shutdown",
      false,
    ],
    [
      "shutdown fallback with verified=true and trailing question records shutdown end_reason without NEEDS_INPUT",
      { status: "shutdown", verified: true },
      { code: 0, text: "Booked! Anything else you need?" },
      "shutdown",
      false,
    ],
    [
      "closed_by_page fallback on normal exit records closed_by_page end_reason",
      { status: "closed_by_page", verified: null },
      { code: 0, text: "Tab closed." },
      "closed_by_page",
      false,
    ],
  ] as const)("for %s", async (_label, endFields, how, expectedReason, expectNeedsInput) => {
    const out = tmpPath();
    const base = fake({}, () => how);
    const depsWithFallback: Deps = {
      ...base.deps,
      async acpx(argv, run) {
        const res = await base.deps.acpx(argv, run);
        write(join(run.env.WIZ_BROWSER_HOME, "runs", "now", "hotel_filter.jsonl"), {
          type: "run_end",
          attempts: 1,
          ...endFields,
        });
        return res;
      },
    };
    await batch(args(out), depsWithFallback);
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row).toMatchObject({
      status: endFields.status,
      verified: endFields.verified,
      end_reason: expectedReason,
    });
    expect(base.output.some((line) => line.startsWith("NEEDS_INPUT"))).toBe(expectNeedsInput);
    if (endFields.verified === true) {
      expect(base.output).toContain("VERIFY ok=1 ng=0 pending=0 (1 run(s))");
      expect(base.output).toContain("RUN_CLEAN 0/1 (all sessions ended done and verified)");
    }
  });

  it("records a failure before the launch and goes on to the next run", async () => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true });
    const deps: Deps = {
      ...host.deps,
      acpx() {
        throw new Error("no npx");
      },
    };
    await batch(args(out, "--repeat", "2"), deps);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => [row.n, row.verified, row.end_reason, row.exit_code])).toEqual([
      [1, null, "launch_failed", null],
      [2, null, "launch_failed", null],
    ]);
    expect(rows[0]).toMatchObject({ error: "no npx" });
    // The working directories are removed whatever happened.
    expect(host.dirs.map((dir) => existsSync(dir))).toEqual([false, false]);
  });

  it("stops before any run when the pinned acpx cannot run", async () => {
    const host = fake({ hotel_filter: true });
    const deps: Deps = {
      ...host.deps,
      acpxVersion() {
        throw new Error("acpx 0.99.0 ran, not the pinned 0.24.0");
      },
    };
    const out = tmpPath();
    await expect(batch(args(out), deps)).rejects.toThrow("pinned");
    expect(host.calls).toEqual([]);
    expect(existsSync(join(out, "results.jsonl"))).toBe(false);
  });

  it("releases the research web leases of sessions left without finish, after the run has ended", async () => {
    const root = tmpPath();
    mkdirSync(join(root, "tasks"));
    writeFileSync(
      join(root, "tasks", "hotel_filter.ts"),
      'export const GOAL = "g";\nexport const startUrl = () => "about:blank";\n',
    );
    const out = tmpPath();
    // What two `start --task` commands in each of two runs hold when none of them finishes.
    const leases = [
      await acquireResearchWeb(root),
      await acquireResearchWeb(root),
      await acquireResearchWeb(root),
      await acquireResearchWeb(root),
    ];
    const { pid } = leases[0];
    const other = await acquireResearchWeb(root); // Another batch's run on the same server.
    const sessions: string[] = [];
    const host = fake({});
    const left = [...leases];
    const aliveAtEnd: boolean[] = [];
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        const state = join(run.env.WIZ_BROWSER_HOME, "state");
        for (const name of ["session.json", "session-2.json"]) {
          const lease = left.shift() as (typeof leases)[number];
          write(join(state, name), { task: name, meta: { research_web: { pid: lease.pid, base: lease.base } } });
          sessions.push(join(state, name));
        }
        write(join(state, "session-broken.json"), "{");
        const result = await host.deps.acpx(call, run);
        aliveAtEnd.push(processAlive(pid));
        return result;
      },
    };
    try {
      await inDirectory(root, () => batch(args(out, "--repeat", "2", "--parallel", "1"), deps));
      // A later finish of these sessions finds no lease to release a second time.
      expect(sessions.map((file) => JSON.parse(readFileSync(file, "utf8")))).toEqual(
        ["session.json", "session-2.json", "session.json", "session-2.json"].map((task) => ({ task, meta: {} })),
      );
      expect(processAlive(pid)).toBe(true);
      await other.release();
      await processGone(pid);
      expect(aliveAtEnd).toEqual([true, true]);
      expect(readEvents(join(out, "results.jsonl")).map((row) => row.end_reason)).toEqual(["no_run_end", "no_run_end"]);
      expect(host.output.filter((line) => line.startsWith("WARNING: could not release"))).toHaveLength(2);
    } finally {
      await downResearchWeb(root);
    }
  });

  it("stops the browser of a session left without finish, and no other process", async () => {
    const profile = tmpPath();
    const mine = await idleProcess(`--user-data-dir=${profile}`);
    // The pid of another session now belongs to a process that is not its browser.
    const reused = await idleProcess(`--user-data-dir=${profile}-another`);
    const host = fake({});
    const records: [string, string][] = [];
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        const state = join(run.env.WIZ_BROWSER_HOME, "state");
        for (const [name, pid] of [
          ["session.json", mine],
          ["session-2.json", reused],
        ] as const) {
          const record = JSON.stringify({ pid, profile });
          write(join(state, name), record);
          records.push([join(state, name), record]);
        }
        return host.deps.acpx(call, run);
      },
    };
    try {
      await batch(args(tmpPath()), deps);
      await processGone(mine);
      expect(processAlive(reused)).toBe(true);
      expect(existsSync(profile)).toBe(false);
      // The session records stay as the run left them.
      expect(records.map(([file]) => readFileSync(file, "utf8"))).toEqual(records.map(([, record]) => record));
      expect(host.output.filter((line) => line.startsWith("WARNING"))).toEqual([]);
    } finally {
      for (const pid of [mine, reused]) if (processAlive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  /** Fakes on one queue; `order` is what their acpx runs and bookmark resets did. */
  function sharing(count: number) {
    const registry = join(tmpPath(), "batches.db");
    const order: string[] = [];
    const fakes = Array.from({ length: count }, (_, i) => {
      const one = fake({ hotel_filter: true });
      const acpx = one.deps.acpx;
      one.deps.registry = () => registry;
      one.deps.acpx = (call, run) => {
        order.push(`${i}`);
        return acpx(call, run);
      };
      return one;
    });
    return { fakes, order };
  }

  it("runs one batch at a time, in the order they started", async () => {
    const { fakes, order } = sharing(3);
    for (const [i, one] of fakes.entries()) {
      one.deps.resetWebArenaBookmarks = () => {
        order.push(`reset${i}`);
        return { container: "c", deleted: 0 };
      };
    }
    await Promise.all([
      batch(args(tmpPath(), "--repeat", "5"), fakes[0].deps),
      batch(["--webarena", "0", "--model", "m", "--out", tmpPath()], fakes[1].deps),
      batch(args(tmpPath()), fakes[2].deps),
    ]);
    expect(order).toEqual(["0", "0", "0", "0", "0", "reset1", "1", "2"]);
    expect(fakes.map((one) => one.output.filter((line) => line.startsWith("WAIT:")).length)).toEqual([0, 1, 1]);
    expect(fakes[2].output).toContain("VERIFY ok=1 ng=0 pending=0 (1 run(s))");
  });

  it("does not count the time in the queue as the run's", async () => {
    const { fakes } = sharing(2);
    const out = tmpPath();
    await Promise.all([batch(args(tmpPath(), "--repeat", "6"), fakes[0].deps), batch(args(out), fakes[1].deps)]);
    expect(readEvents(join(out, "results.jsonl"))[0].duration_ms).toBe(5_000);
  });

  it("gives the turn on when a batch stops on an error, or while it waits", async () => {
    const { fakes } = sharing(3);
    const [first, second, third] = fakes;
    // The first stops during its turn; the second while it waits.
    let heads = 0;
    const git = first.deps.git;
    first.deps.git = (...command) => (command[0] === "rev-parse" && ++heads > 1 ? "b".repeat(40) : git(...command));
    second.deps.sleep = async () => {
      throw new Error("stopped while waiting");
    };
    const results = await Promise.allSettled([
      batch(args(tmpPath()), first.deps),
      batch(args(tmpPath()), second.deps),
      batch(args(tmpPath()), third.deps),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "fulfilled"]);
    expect(second.calls).toEqual([]);
  });

  it("refuses a --out whose batch has not ended, also when there is nothing left to run", async () => {
    const out = tmpPath();
    await batch(args(out), fake({ hotel_filter: true }).deps);
    const host = fake({ hotel_filter: true });
    const other = register(
      host.deps.registry(),
      { out, cwd: "/", agent: "claude", model: "m", browser: null, commit: HEAD, parallel: 3 },
      [{ task: "hotel_filter", n: 2, kind: "research", serial: false }],
    );
    const before = readFileSync(join(out, "results.jsonl"), "utf8");
    await expect(batch(args(out), host.deps)).rejects.toThrow("running or waiting");
    expect(readFileSync(join(out, "results.jsonl"), "utf8")).toBe(before);
    other.end("finished");
  });

  it("runs --parallel at the asked number, even above MAX_RUNNING", async () => {
    const host = fake({ hotel_filter: true });
    let under = 0;
    let most = 0;
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        most = Math.max(most, ++under);
        await new Promise((done) => setTimeout(done, 5));
        const result = await host.deps.acpx(call, run);
        under--;
        return result;
      },
    };
    const asked = MAX_RUNNING + 2;
    await batch(args(tmpPath(), "--repeat", String(asked), "--parallel", String(asked)), deps);
    expect(host.calls).toHaveLength(asked);
    expect(most).toBe(asked);
  });

  it("runs --parallel at a time, then the --serial ones one by one", async () => {
    const out = tmpPath();
    const host = fake({});
    const events: string[] = [];
    const deps: Deps = {
      ...host.deps,
      out(text) {
        if (text !== "PROGRESS") events.push(text.trim().split(" ").slice(0, 2).join(" "));
      },
    };
    await batch(["--webarena", "423,0,11", "--serial", "423", "--model", "m", "--out", out, "--parallel", "2"], deps);
    expect(events.slice(0, 7)).toEqual([
      "ACPX 0.24.0",
      "RUN webarena_0",
      "RUN webarena_11",
      "webarena_0 #1",
      "webarena_11 #1",
      "RUN webarena_423",
      "webarena_423 #1",
    ]);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => [row.task, row.status, row.serial, row.verified])).toEqual([
      ["webarena_0", "done", false, null],
      ["webarena_11", "done", false, null],
      ["webarena_423", "done", true, null],
    ]);
    expect(host.scored.map((args) => args[0])).toEqual(["eval", "report"]);
    expect(events).toContain("RUNS 3/3");

    // RUNS X/Y reached run_end excludes shutdown / closed_by_page fallback statuses.
    const waFallbackOut = tmpPath();
    const waHost = fake({});
    let waIndex = 0;
    const waEvents: string[] = [];
    const waDeps: Deps = {
      ...waHost.deps,
      out(text) {
        waEvents.push(text.trim());
      },
      async acpx(argv, run) {
        const res = await waHost.deps.acpx(argv, run);
        const taskId = run.env.WIZ_BROWSER_WEBARENA_TASK;
        const logPath = join(waFallbackOut, String(taskId), "wiz-browser.jsonl");
        mkdirSync(dirname(logPath), { recursive: true });
        const status = waIndex++ === 0 ? "shutdown" : "closed_by_page";
        write(logPath, { type: "run_end", status, verified: null, attempts: 1 });
        return res;
      },
    };
    await batch(["--webarena", "0,11", "--model", "m", "--out", waFallbackOut], waDeps);
    expect(waEvents).toContain("RUNS 0/2 reached run_end");
  });

  it("keeps a WebArena run from the answer files with permissions.deny in its settings, and asks nothing", async () => {
    const out = tmpPath();
    const host = fake({});
    await batch(["--webarena", "0", "--model", "m", "--out", out], host.deps);
    const [call] = host.calls;
    expect(call.prompt).toMatch(
      /^Use wiz-browser\. Intent of task 0 Start page: http:\/\/127\.0\.0\.1:7780\/admin Use a new/,
    );
    expect(call.prompt).toContain("Use a new temporary session and close it when you finish.");
    expect(call.prompt).not.toMatch(/webarena|--task|--out-dir|session: new/);
    expect(call.env).toMatchObject({
      WIZ_BROWSER_WEBARENA_TASK: "0",
      WIZ_BROWSER_WEBARENA_OUT: out,
      WEBARENA_DATASET: "/data/webarena-verified.json",
      WEBARENA_CONFIG: "/data/config.json",
    });
    expect(call.settings?.permissions.deny).toContain(`Read(/${out}/**)`);
    expect(call.settings?.permissions.deny).toContain("Bash(*eval_result.json*)");
    expect(call.settings).not.toHaveProperty("hooks");
    const [row] = readEvents(join(out, "results.jsonl"));
    expect(row.isolation.applied.guard).toContain("permissions.deny");
  });

  it("writes the response the host ends its message with, and none when it gives none", async () => {
    const response = (id: number, out: string) => join(out, String(id), "agent_response.json");
    const out = tmpPath();
    const said = 'Done.\n{"task_type": "RETRIEVE", "status": "SUCCESS", "retrieved_data": ["a"]}';
    await batch(
      ["--webarena", "0,11", "--model", "m", "--out", out],
      fake({}, (call) => ({ text: call.env.WIZ_BROWSER_WEBARENA_TASK === "0" ? said : "No answer" })).deps,
    );
    expect(JSON.parse(readFileSync(response(0, out), "utf8"))).toEqual({
      task_type: "RETRIEVE",
      status: "SUCCESS",
      retrieved_data: ["a"],
    });
    expect(existsSync(response(11, out))).toBe(false);
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.answered)).toEqual([true, false]);
  });

  it.each([
    [["--webarena", "7"], "Unknown WebArena task ID"],
    [["--tasks", "webarena/7"], "Unknown WebArena task ID"],
    [["--tasks", "foo/1"], "Unknown task kind"],
    [["--webarena", "0", "--repeat", "2"], "--repeat is not for WebArena"],
    [["--tasks", "webarena/0", "--repeat", "2"], "--repeat is not for WebArena"],
    [["--webarena", "0,0"], "twice"],
    [["--tasks", "webarena/0,webarena/0"], "twice"],
    [["--webarena", "0", "--serial", "11"], "not run"],
    [["--tasks", "hotel_filter", "--serial", "webarena/11"], "not run"],
    [["--tasks", ","], "usage:"],
    [["--webarena", ","], "usage:"],
    [["--webarena", "0", "--parallel", "0"], "usage:"],
  ])("refuses %j", async (more, message) => {
    const { deps, calls } = fake({});
    await expect(batch([...more, "--model", "m", "--out", tmpPath()], deps)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it("passes the engine, screenshot, HAR and Obscura settings to each run only when the caller set them", async () => {
    vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "");
    vi.stubEnv("WIZ_BROWSER_HAR", "");
    const off = fake({ hotel_filter: true });
    await batch(args(tmpPath()), off.deps);
    expect(off.calls[0].env).not.toHaveProperty("WIZ_BROWSER_SCREENSHOTS");
    expect(off.calls[0].env).not.toHaveProperty("WIZ_BROWSER_HAR");
    vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "1");
    vi.stubEnv("WIZ_BROWSER_HAR", "1");
    vi.stubEnv("WIZ_BROWSER_ENGINE", "obscura");
    const on = fake({ hotel_filter: true });
    await batch(args(tmpPath()), on.deps);
    expect(on.calls[0].env).toMatchObject({
      WIZ_BROWSER_SCREENSHOTS: "1",
      WIZ_BROWSER_HAR: "1",
      WIZ_BROWSER_ENGINE: "obscura",
    });
  });

  it("manages CloakBrowser in the parent process when WIZ_BROWSER_CLOAKBROWSER_URL is unset and never leaks license keys", async () => {
    vi.stubEnv("WIZ_BROWSER_ENGINE", "docker:cloakbrowser");
    vi.stubEnv("WIZ_BROWSER_CLOAKBROWSER_ARGS", "--memory=2g");
    vi.stubEnv("CLOAKBROWSER_LICENSE_KEY", "cb_test_key");
    vi.stubEnv("WIZ_BROWSER_STARTUP_MS", "30000");
    let started = 0;
    let stopped = 0;
    const host = fake({ hotel_filter: true });
    host.deps.startCloakBrowser = async () => {
      started++;
      return {
        url: "http://127.0.0.1:19222",
        fixtureBaseUrl: "http://127.0.0.1:18080",
        stop: async () => {
          stopped++;
        },
      };
    };
    await batch(args(tmpPath()), host.deps);
    expect(started).toBe(1);
    expect(stopped).toBe(1);
    const { env } = host.calls[0];
    expect(env).toMatchObject({
      WIZ_BROWSER_ENGINE: "docker:cloakbrowser",
      WIZ_BROWSER_CLOAKBROWSER_URL: "http://127.0.0.1:19222",
      WIZ_BROWSER_RESEARCH_BASE_URL: "http://127.0.0.1:18080",
      WIZ_BROWSER_CLOAKBROWSER_ARGS: "--memory=2g",
      WIZ_BROWSER_STARTUP_MS: "30000",
    });
    expect(JSON.stringify(host.calls[0])).not.toContain("cb_test_key");
    expect(JSON.stringify(host.calls[0])).not.toContain("CLOAKBROWSER_LICENSE_KEY");

    vi.stubEnv("WIZ_BROWSER_CLOAKBROWSER_URL", "http://127.0.0.1:9222");
    let startedWithPresetUrl = 0;
    const external = fake({ hotel_filter: true });
    external.deps.startCloakBrowser = async () => {
      startedWithPresetUrl++;
      return { url: "http://127.0.0.1:19223", stop: async () => {} };
    };
    await batch(args(tmpPath()), external.deps);
    expect(startedWithPresetUrl).toBe(0);
    expect(external.calls[0].env.WIZ_BROWSER_CLOAKBROWSER_URL).toBe("http://127.0.0.1:9222");
    expect(JSON.stringify(external.calls[0])).not.toContain("cb_test_key");
  });

  it("refuses an empty model, an unknown agent, an unknown task, and an --out that git would track", async () => {
    const { deps, calls } = fake({});
    await expect(batch(["--tasks", "hotel_filter", "--model", "", "--out", tmpPath()], deps)).rejects.toThrow("usage:");
    await expect(batch(args(tmpPath(), "--agent", "gemini"), deps)).rejects.toThrow("usage:");
    await expect(batch(["--tasks", "nope", "--model", "m", "--out", tmpPath()], deps)).rejects.toThrow("Unknown task");
    await expect(batch(args("docs/batch-out"), deps)).rejects.toThrow("ignored by git");
    expect(calls).toEqual([]);
  });

  describe("hosts", () => {
    /** What `exec` is told to start for one agent, and the row it leaves. */
    async function started(agent: string, more: string[] = []) {
      const out = tmpPath();
      const host = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--agent", agent, "--out", out, ...more], host.deps);
      const [call] = host.calls;
      const at = call.args.indexOf("exec");
      return {
        call,
        before: call.args.slice(call.args.indexOf("--cwd") + 2, at),
        row: readEvents(join(out, "results.jsonl"))[0],
      };
    }

    it("starts claude through the adapter pinned to an exact version, with a default model and --mcp-config", async () => {
      const { call, before, row } = await started("claude");
      expect(before).toEqual(["--model", "haiku", "--agent", `npx -y ${CLAUDE_ADAPTER}`]);
      expect(CLAUDE_ADAPTER).toMatch(/@\d+\.\d+\.\d+$/);
      expect(call.args).toContain("--mcp-config");
      expect(JSON.parse(call.files[".wiz-browser-mcp.json"])).toEqual({
        mcpServers: [{ name: "wiz-browser", command: join(call.cwd, "bin", "wiz-browser"), args: ["mcp"], env: [] }],
      });
      expect(row).toMatchObject({ via: "mcp", model: "haiku", adapter_pinned: true, agent_confirmed: true });
      expect(row.isolation.applied.wiz_browser_mcp).toContain("--mcp-config");
      expect(row.isolation.applied.skills_scope).toContain("MCP-only");
    });

    it("starts agy by its own ACP command, which acpx's name for it cannot, with --mcp-config", async () => {
      const { before, row, call } = await started("agy");
      expect(before).toEqual(["--model", "gemini-4-hydrogen", "--agent", "agy acp"]);
      expect(call.settings).toBeNull();
      expect(call.args).toContain("--mcp-config");
      expect(JSON.parse(call.files[".wiz-browser-mcp.json"])).toEqual({
        mcpServers: [{ name: "wiz-browser", command: join(call.cwd, "bin", "wiz-browser"), args: ["mcp"], env: [] }],
      });
      expect(row).toMatchObject({
        via: "mcp",
        agent: "agy",
        adapter_pinned: false,
        agent_version: "agy 1.2.3",
        agent_confirmed: false,
      });
      expect(row.isolation.applied.wiz_browser_mcp).toContain("--mcp-config");
      expect(row.isolation.applied.guard).toContain("PreToolUse hook");
    });

    it("says so, in the row and in a warning, when the host cannot be kept from a task's answer files", async () => {
      // No host cannot now; the warning stays for a host that is added without a guard.
      for (const agent of ["claude", "codex", "agy", "opencode", "pi"]) {
        const other = fake({});
        await batch(["--webarena", "0", "--agent", agent, "--out", tmpPath()], other.deps);
        expect(other.output.some((line) => line.startsWith(`WARNING: ${agent} cannot`))).toBe(false);
      }
    });

    describe("the guard of the hosts that read it from their working directory", () => {
      async function guarded(agent: string) {
        const out = tmpPath();
        const host = fake({});
        await batch(["--webarena", "0", "--agent", agent, "--out", out], host.deps);
        const [row] = readEvents(join(out, "results.jsonl"));
        return { call: host.calls[0], row, out };
      }

      it("gives agy a PreToolUse hook that reads the rules from a file beside the run's hooks", async () => {
        const { call, row } = await guarded("agy");
        const hooks = JSON.parse(call.files[".agents/hooks.json"]);
        const [{ command }] = hooks["wiz-browser-guard"].PreToolUse[0].hooks;
        expect(hooks["wiz-browser-guard"].PreToolUse[0].matcher).toBe("*");
        expect(command).toContain("agents/agy/guard.ts");
        // The hook runs from the folder of hooks.json, `.agents`.
        expect(command).toContain("'../.wiz-browser-guard/rules.json'");
        expect(JSON.parse(call.files[".wiz-browser-guard/rules.json"]).patterns).toContain("eval_result\\.json");
        expect(row.isolation.applied.guard).toContain("PreToolUse hook");
        expect(row.isolation.not_applied).not.toHaveProperty("guard");
      });

      it("gives opencode deny rules and MCP server pinning in opencode.json without --mcp-config", async () => {
        const { call, row, out } = await guarded("opencode");
        expect(call.args).not.toContain("--mcp-config");
        const { permission, mcp } = JSON.parse(call.files["opencode.json"]);
        expect(permission.read[`${out}/*`]).toBe("deny");
        expect(permission.read["*eval_result.json"]).toBe("deny");
        expect(permission.bash["*eval_result.json*"]).toBe("deny");
        expect(permission.external_directory[`${out}/*`]).toBe("deny");
        // Only denials: a rule that allows would override what OpenCode asks about by default.
        for (const rules of Object.values<Record<string, string>>(permission)) {
          expect(new Set(Object.values(rules))).toEqual(new Set(["deny"]));
        }
        expect(mcp).toEqual({
          servers: {
            "wiz-browser": { type: "local", command: [join(call.cwd, "bin", "wiz-browser"), "mcp"] },
          },
        });
        expect(row.isolation.applied.guard).toContain("opencode.json");
        expect(row.isolation.applied.wiz_browser_mcp).toContain("opencode.json");
      });

      it("gives codex a trusted PreToolUse hook and MCP server in CODEX_CONFIG without --mcp-config", async () => {
        const { call, row } = await guarded("codex");
        expect(call.args).not.toContain("--mcp-config");
        expect(call.env.INITIAL_AGENT_MODE).toBe("agent-full-access");
        const { hooks, mcp_servers } = JSON.parse(call.env.CODEX_CONFIG);
        expect(hooks.PreToolUse[0].matcher).toBe(".*");
        const [{ command }] = hooks.PreToolUse[0].hooks;
        expect(command).toContain("agents/codex/guard.ts");
        expect(command).toMatch(/\/wiz-browser-run-[^/]+\/\.wiz-browser-guard\/rules\.json'$/);
        expect(hooks.state["/<session-flags>/config.toml:pre_tool_use:0:0"]).toEqual({
          trusted_hash: "sha256:test",
        });
        expect(mcp_servers["wiz-browser"]).toEqual({
          command: join(call.cwd, "bin", "wiz-browser"),
          args: ["mcp"],
          env_vars: codexMcpEnvVars(process.env),
        });
        for (const key of ["WIZ_BROWSER_PLAN_KNOWLEDGE", "WIZ_BROWSER_MEMORY_SITE", "WIZ_BROWSER_REVIEW"]) {
          expect(CODEX_MCP_ENV_VARS).toContain(key);
        }
        expect(JSON.parse(call.files[".wiz-browser-guard/rules.json"]).patterns).toContain("eval_result\\.json");
        expect(row.isolation.applied.guard).toContain("PreToolUse hook");
        expect(row.isolation.applied.wiz_browser_mcp).toContain("CODEX_CONFIG");
        expect(row.isolation.not_applied).not.toHaveProperty("guard");
      });

      it("records a codex run as failed, not unguarded, when codex reports no hash for its hook", async () => {
        const out = tmpPath();
        const host = fake({});
        await batch(["--webarena", "0", "--agent", "codex", "--out", out], {
          ...host.deps,
          codexHookHash: async () => null,
        });
        const [row] = readEvents(join(out, "results.jsonl"));
        expect(row.end_reason).toBe("launch_failed");
        expect(row.error).toContain("hash");
        expect(host.calls).toHaveLength(0);
      });

      it("makes pi start through a script of the run that loads the guard extension", async () => {
        const { call, row } = await guarded("pi");
        expect(call.env.PI_ACP_PI_COMMAND).toMatch(/\/wiz-browser-run-[^/]+\/\.wiz-browser-guard\/pi$/);
        expect(call.files[".wiz-browser-guard/pi"]).toMatch(/exec pi -e '.*agents\/pi\/guard\.ts' "\$@"/);
        expect(call.files[".wiz-browser-guard/pi"]).toContain('WIZ_BROWSER_GUARD="$here/rules.json"');
        expect(row.isolation.applied.guard).toContain("PI_ACP_PI_COMMAND");
      });

      it("guards a research task for the hosts that read rules from their working directory, and leaves claude's guard to its settings", async () => {
        for (const agent of ["agy", "pi"]) {
          const { call, row } = await started(agent);
          expect(Object.keys(call.files)).toContain(".wiz-browser-guard/rules.json");
          expect(Object.keys(call.files)).toContain(".wiz-browser-mcp.json");
          const rules = JSON.parse(call.files[".wiz-browser-guard/rules.json"]);
          expect(rules.paths).toContain(resolve("tasks"));
          expect(rules.paths).toContain(resolve("research"));
          expect(rules.paths).toContain(resolve(call.cwd, "tasks"));
          expect(rules.paths).toContain(resolve(call.cwd, "research"));
          expect(rules.patterns).toEqual([]);
          expect(rules.commandPatterns.some((p: string) => p.includes("tasks"))).toBe(true);
          expect(rules.commandPatterns.some((p: string) => p.includes("research"))).toBe(true);
          expect(row.isolation.applied.guard).toBeDefined();
          expect(row.isolation.not_applied).not.toHaveProperty("guard");
          if (agent === "pi") expect(call.env.PI_ACP_PI_COMMAND).toBeDefined();
        }
        const oc = await started("opencode");
        const ocConfig = JSON.parse(oc.call.files["opencode.json"]);
        expect(ocConfig.permission.read["tasks/**"]).toBe("deny");
        expect(ocConfig.permission.read["research/**"]).toBe("deny");
        expect(ocConfig.permission.read[`${resolve(oc.call.cwd, "tasks")}/**`]).toBe("deny");
        expect(ocConfig.permission.read[`${resolve(oc.call.cwd, "research")}/**`]).toBe("deny");
        expect(ocConfig.permission.bash["*tasks/*"]).toBe("deny");
        expect(ocConfig.permission.bash["*research/*"]).toBe("deny");
        expect(ocConfig.mcp.servers["wiz-browser"]).toEqual({
          type: "local",
          command: [join(oc.call.cwd, "bin", "wiz-browser"), "mcp"],
        });
        expect(oc.row.isolation.applied.guard).toContain("opencode.json");

        const { call } = await guarded("claude");
        expect(Object.keys(call.files)).toEqual([".wiz-browser-mcp.json"]);
        expect(call.settings?.permissions.deny.length).toBeGreaterThan(0);
      });
    });

    it("starts opencode by the path of its binary, with no model unless the caller names one", async () => {
      const { before, row } = await started("opencode");
      expect(before).toEqual(["--agent", "/opt/bin/opencode acp"]);
      expect(row).toMatchObject({ agent: "opencode", model: null, agent_version: "opencode 1.2.3" });
      const named = await started("opencode", ["--model", "provider/model"]);
      expect(named.before).toEqual(["--model", "provider/model", "--agent", "/opt/bin/opencode acp"]);
    });

    it("uses the parent's selected model for opencode unless --model is given", async () => {
      const out = tmpPath();
      const host = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--agent", "opencode", "--out", out], {
        ...host.deps,
        parentModel: () => "opencode/big-pickle",
      });
      expect(host.calls[0].args).toContain("opencode/big-pickle");
      expect(readEvents(join(out, "results.jsonl"))[0].model).toBe("opencode/big-pickle");
      const explicit = fake({ hotel_filter: true });
      await batch(args(tmpPath(), "--agent", "opencode", "--model", "x/y"), {
        ...explicit.deps,
        parentModel: () => "opencode/big-pickle",
      });
      expect(explicit.calls[0].args).not.toContain("opencode/big-pickle");
    });

    it("uses pi's configured default model for pi unless --model is given", async () => {
      const out = tmpPath();
      const host = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--agent", "pi", "--out", out], {
        ...host.deps,
        piDefaultModel: () => "openai/gpt-6-luna",
      });
      expect(host.calls[0].args).toContain("openai/gpt-6-luna");
      expect(readEvents(join(out, "results.jsonl"))[0].model).toBe("openai/gpt-6-luna");
      const explicit = fake({ hotel_filter: true });
      await batch(args(tmpPath(), "--agent", "pi", "--model", "x/y"), {
        ...explicit.deps,
        piDefaultModel: () => "openai/gpt-6-luna",
      });
      expect(explicit.calls[0].args).not.toContain("openai/gpt-6-luna");
      expect(explicit.calls[0].args).toContain("x/y");
    });

    it("reads pi's configured default model from its settings file", () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-settings-"));
      try {
        const env = { PI_CODING_AGENT_DIR: dir };
        expect(piDefaultModel(env)).toBeNull();
        writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "gpt-6-luna" }));
        expect(piDefaultModel(env)).toBeNull();
        writeFileSync(
          join(dir, "settings.json"),
          JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-6-luna" }),
        );
        expect(piDefaultModel(env)).toBe("openai/gpt-6-luna");
        expect(pi.callerModel?.({ ...defaults, env })).toBe("openai/gpt-6-luna");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("sums pi session usage and cost, and reads its model, from the session file", () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-sessions-"));
      const sessions = join(dir, "sessions");
      const env = { PI_CODING_AGENT_DIR: dir };
      const project = join(sessions, "proj");
      try {
        expect(pi.sessionRecord?.(null, env)).toBeNull();
        expect(pi.sessionRecord?.("missing", env)).toBeNull();

        write(join(project, "2026-01-01_empty.jsonl"), { type: "session" });
        expect(pi.sessionRecord?.("empty", env)).toEqual({ usage: null, model: null });

        write(
          join(project, "2026-01-01_abc.jsonl"),
          { type: "session" },
          {
            message: {
              role: "assistant",
              provider: "openai",
              model: "gpt-6-luna",
              usage: {
                input: 10,
                output: 5,
                cacheRead: 20,
                cacheWrite: 3,
                reasoning: 2,
                totalTokens: 38,
                cost: {
                  input: 0.1,
                  output: 0.2,
                  cacheRead: 0.01,
                  cacheWrite: 0,
                  total: 0.31,
                  totalFromProvider: false,
                },
              },
            },
          },
          // Omits totalTokens: falls back to input + output + cacheRead + cacheWrite (not reasoning). Carries no cost.
          {
            message: {
              role: "assistant",
              provider: "openai",
              model: "gpt-6-mini",
              usage: { input: 4, output: 6, cacheRead: 1, reasoning: 3 },
            },
          },
        );
        expect(pi.sessionRecord?.("abc", env)).toEqual({
          usage: {
            inputTokens: 14,
            outputTokens: 11,
            cachedReadTokens: 21,
            cachedWriteTokens: 3,
            thoughtTokens: 5,
            costTotal: 0.31,
            totalTokens: 49,
          },
          // The last reply's model is the session's.
          model: "openai/gpt-6-mini",
        });

        // A reply with a provider but no model, or a model with an empty provider, names no model.
        write(
          join(project, "2026-01-01_partial.jsonl"),
          { message: { provider: "openai", usage: { input: 1 } } },
          { message: { provider: "", model: "gpt-6-luna" } },
        );
        expect(pi.sessionRecord?.("partial", env)).toEqual({ usage: { inputTokens: 1, totalTokens: 1 }, model: null });

        // A directory matching _<id>.jsonl triggers EISDIR on readFileSync and must return null.
        mkdirSync(join(project, "2026-01-01_dirmatch.jsonl"), { recursive: true });
        expect(pi.sessionRecord?.("dirmatch", env)).toBeNull();

        // An unreadable subdirectory triggers EACCES during listing and must return null.
        const locked = join(sessions, "locked");
        mkdirSync(locked, { recursive: true });
        chmodSync(locked, 0o000);
        try {
          expect(pi.sessionRecord?.("missing", env)).toBeNull();
        } finally {
          chmodSync(locked, 0o700);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps acpx's counts when one is above zero, adds the session's other keys, and otherwise uses the session", () => {
      const record = { usage: { inputTokens: 7, costTotal: 0.5 }, model: "openai/gpt-6-luna" };
      expect(usageAndModel({ inputTokens: 2, outputTokens: 0 }, record)).toEqual({
        usage: { inputTokens: 2, costTotal: 0.5, outputTokens: 0 },
        session_model: "openai/gpt-6-luna",
      });
      // A zero in a partial acpx usage report must not overwrite a positive session count.
      expect(
        usageAndModel(
          { inputTokens: 0, outputTokens: 60, totalTokens: 60 },
          {
            usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, costTotal: 0.5 },
            model: "openai/gpt-6-luna",
          },
        ),
      ).toEqual({
        usage: { inputTokens: 100, outputTokens: 60, totalTokens: 60, costTotal: 0.5 },
        session_model: "openai/gpt-6-luna",
      });
      expect(usageAndModel({ inputTokens: 0, outputTokens: 0 }, record)).toEqual({
        usage: { inputTokens: 7, costTotal: 0.5 },
        session_model: "openai/gpt-6-luna",
      });
      expect(usageAndModel({ inputTokens: 0 }, null)).toEqual({ usage: { inputTokens: 0 } });
      expect(usageAndModel(null, null)).toEqual({ usage: null });
      expect(usageAndModel(null, { usage: null, model: null })).toEqual({ usage: null });
    });

    it("uses pi's session usage and model in a row when acpx reports zeros, and keeps cost beside acpx's counts", async () => {
      const dir = mkdtempSync(join(tmpdir(), "pi-zero-"));
      try {
        write(join(dir, "sessions", "proj", "2026-01-01_acp-1.jsonl"), {
          message: {
            role: "assistant",
            provider: "openai",
            model: "gpt-6-luna",
            usage: { input: 7, output: 3, totalTokens: 10, cost: { total: 0.5 } },
          },
        });
        const zeros = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        const host = fake({ hotel_filter: true }, () => ({ usage: zeros }));
        host.deps.env = { PI_CODING_AGENT_DIR: dir };
        const out = tmpPath();
        await batch(["--tasks", "hotel_filter", "--agent", "pi", "--out", out], host.deps);
        const row = readEvents(join(out, "results.jsonl"))[0];
        expect(row).toMatchObject({
          usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, costTotal: 0.5 },
          session_model: "openai/gpt-6-luna",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("writes pi by acpx's name with --mcp-config and marks it unconfirmed and unpinned", async () => {
      const { call, row } = await started("pi");
      expect(call.args.slice(call.args.indexOf("--cwd") + 2, call.args.indexOf("exec"))).toEqual(["pi"]);
      expect(call.args).toContain("--mcp-config");
      expect(JSON.parse(call.files[".wiz-browser-mcp.json"])).toEqual({
        mcpServers: [{ name: "wiz-browser", command: join(call.cwd, "bin", "wiz-browser"), args: ["mcp"], env: [] }],
      });
      expect(row).toMatchObject({ agent: "pi", adapter_pinned: false, agent_confirmed: false, model: null });
      expect(row.adapter).toContain("unpinned");
      expect(call.prompt).toMatch(/^Use wiz-browser\. /);
    });

    it("starts codex through its adapter at an exact version, in full access, with MCP pinning and its guard hook", async () => {
      vi.stubEnv("TYPESAFE_API_KEY", "secret-jev-key-never-in-config");
      const { call, row } = await started("codex");
      expect(call.args.slice(call.args.indexOf("--cwd") + 2, call.args.indexOf("exec"))).toEqual([
        "--agent",
        `npx -y ${CODEX_ADAPTER}`,
      ]);
      expect(call.args).not.toContain("--mcp-config");
      expect(row).toMatchObject({ agent: "codex", adapter: CODEX_ADAPTER, adapter_pinned: true, model: null });
      expect(call.env.INITIAL_AGENT_MODE).toBe("agent-full-access");
      expect(call.env.CODEX_CONFIG).not.toContain("secret-jev-key");
      const cfg = JSON.parse(call.env.CODEX_CONFIG);
      expect(cfg.hooks.PreToolUse[0].matcher).toBe(".*");
      expect(cfg.mcp_servers["wiz-browser"]).toEqual({
        command: join(call.cwd, "bin", "wiz-browser"),
        args: ["mcp"],
        env_vars: codexMcpEnvVars(process.env),
      });
      expect(Object.keys(call.files)).toEqual([".wiz-browser-guard/rules.json"]);
      expect(row.isolation.applied.wiz_browser_mcp).toContain("CODEX_CONFIG");
      expect(row.isolation.not_applied.sandbox).toContain("agent-full-access");
    });

    it("records a host that cannot be launched as a failed run, not as a stop of the batch", async () => {
      const out = tmpPath();
      const host = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--agent", "opencode", "--out", out], {
        ...host.deps,
        which: () => null,
      });
      expect(readEvents(join(out, "results.jsonl"))[0]).toMatchObject({
        end_reason: "launch_failed",
        error: "opencode is not on PATH",
        adapter: null,
      });
      expect(host.calls).toEqual([]);
    });

    it("refuses mixing agents in the same --out, and skips legacy rows of claude on resume", async () => {
      const outLegacy = tmpPath();
      write(join(outLegacy, "results.jsonl"), {
        task: "hotel_filter",
        n: 1,
        profile: "lean",
        model: "haiku",
        commit: HEAD,
        verified: true,
      });
      const other = fake({ hotel_filter: true });
      await expect(batch(args(outLegacy, "--agent", "agy"), other.deps)).rejects.toThrow(
        "has a run of agent claude, not agy",
      );
      expect(other.calls).toEqual([]);
      const resumed = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--out", outLegacy], resumed.deps);
      expect(resumed.calls).toHaveLength(0);
    });

    it("uses deps.defaultAgent() when --agent is omitted, and lets an explicit --agent override it", async () => {
      const out = tmpPath();
      const host = fake({ hotel_filter: true });
      await batch(args(out), { ...host.deps, defaultAgent: () => "agy" });
      expect(readEvents(join(out, "results.jsonl"))[0].agent).toBe("agy");
      const override = tmpPath();
      const explicit = fake({ hotel_filter: true });
      await batch(args(override, "--agent", "claude"), { ...explicit.deps, defaultAgent: () => "agy" });
      expect(readEvents(join(override, "results.jsonl"))[0].agent).toBe("claude");
    });

    it("uses each agent's default model when --model is omitted, and skips it on resume", async () => {
      const out = tmpPath();
      const first = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--out", out], first.deps);
      expect(readEvents(join(out, "results.jsonl"))[0].model).toBe("haiku");
      const resumed = fake({ hotel_filter: true });
      await batch(["--tasks", "hotel_filter", "--out", out], resumed.deps);
      expect(resumed.calls).toHaveLength(0);
    });
  });

  it("resumes from the runs that have no line, without retrying failures", async () => {
    const out = tmpPath();
    await batch(args(out), fake({ hotel_filter: false }).deps);
    const host = fake({ hotel_filter: true });
    await batch(args(out, "--repeat", "2"), host.deps);
    expect(host.commands()).toHaveLength(1);
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.verified)).toEqual([false, true]);
    expect(host.output).toContain("VERIFY ok=1 ng=1 pending=0 (2 run(s))");
  });

  /** The fake deps with another answer to one git command. */
  const withGit = (deps: Deps, command: string, answer: () => string): Deps => ({
    ...deps,
    git: (...args) => (args[0] === command ? answer() : deps.git(...args)),
  });

  it("stops on an --out holding another commit's run, without reusing or adding a line", async () => {
    const out = tmpPath();
    await batch(args(out), fake({ hotel_filter: true }).deps);
    const host = fake({ hotel_filter: true });
    const deps = withGit(host.deps, "rev-parse", () => "b".repeat(40));
    await expect(batch(args(out, "--repeat", "2"), deps)).rejects.toThrow("Use a new --out");
    await expect(batch(args(out), deps)).rejects.toThrow(HEAD);
    expect(host.calls).toEqual([]);
    expect(readEvents(join(out, "results.jsonl"))).toHaveLength(1);
  });

  it("refuses to start with uncommitted or untracked files", async () => {
    const host = fake({ hotel_filter: true });
    const deps = withGit(host.deps, "status", () => "?? tasks/new.ts");
    await expect(batch(args(tmpPath()), deps)).rejects.toThrow("?? tasks/new.ts");
    expect(host.calls).toEqual([]);
  });

  it.each([
    ["?? docs/notes.md"],
    ['?? "docs/\\345\\255\\246.md"'],
    [" M AGENTS.md\n?? tests/new.test.ts"],
    ["R  docs/old.md -> docs/new.md"],
    // As the real git and its trimmed output deliver it: the first line lost its leading status space.
    ["M docs/notes.md"],
    ["M AGENTS.md"],
  ])("does not stop for changes a run's directory does not carry: %s", async (status) => {
    const host = fake({ hotel_filter: true });
    const deps = withGit(host.deps, "status", () => status);
    await batch(args(tmpPath()), deps);
    expect(host.commands()).toHaveLength(1);
  });

  it.each([["?? README.md"], ["R  docs/old.md -> src/new.ts"], ["?? docs/a.md\n M research/batch.ts"]])(
    "still stops for a change a run's directory carries: %s",
    async (status) => {
      const host = fake({ hotel_filter: true });
      const deps = withGit(host.deps, "status", () => status);
      await expect(batch(args(tmpPath()), deps)).rejects.toThrow("Commit, stash or ignore");
      expect(host.calls).toEqual([]);
    },
  );

  it.each([
    ["rev-parse", "b".repeat(40), "HEAD moved"],
    ["status", " M research/batch.ts", "research/batch.ts"],
  ])("stops before the next run when git %s changes during the batch", async (command, changed, message) => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true });
    const before = host.deps.git(command);
    const deps = withGit(host.deps, command, () => (host.commands().length ? changed : before));
    await expect(batch(args(out, "--repeat", "2"), deps)).rejects.toThrow(message);
    expect(host.commands()).toHaveLength(1);
    expect(readEvents(join(out, "results.jsonl"))).toHaveLength(1);
  });

  it("runs tasks/ and WebArena tasks from one list, and --tasks and --webarena together", async () => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true });
    await batch(
      [
        "--tasks",
        "hotel_filter,webarena/0",
        "--webarena",
        "11",
        "--serial",
        "webarena/11",
        "--parallel",
        "2",
        "--model",
        "m",
        "--out",
        out,
      ],
      host.deps,
    );
    const rows = readEvents(join(out, "results.jsonl"));
    const byTask = Object.fromEntries(rows.map((row) => [row.task, row]));
    expect(byTask.hotel_filter).toMatchObject({ verified: true, status: null });
    expect(byTask.webarena_0).toMatchObject({ verified: null, status: "done", serial: false });
    expect(byTask.webarena_11).toMatchObject({ verified: null, status: "done", serial: true });
    expect(host.scored.map((args) => args[0])).toEqual(["eval", "report"]);
    expect(host.scored[0].at(-1)).toBe("0,11");
    expect(host.output).toContain("VERIFY ok=1 ng=0 pending=2 (3 run(s))");
    expect(host.output).toContain("RUNS 2/2 reached run_end");
    // The WebArena runs and the research run are all kept from the answer files.
    const guarded = host.calls.filter((call) => call.settings?.permissions);
    expect(guarded).toHaveLength(3);
    expect(guarded.some((call) => call.settings?.permissions.deny.includes(`Read(/${out}/**)`))).toBe(true);
  });

  it("scores WebArena runs every --eval-every runs, then all at the end", async () => {
    const out = tmpPath();
    const host = fake({});
    await batch(
      ["--webarena", "0,11,423", "--parallel", "1", "--eval-every", "2", "--model", "m", "--out", out],
      host.deps,
    );
    expect(host.scored.map((args) => [args[0], args.at(-1)])).toEqual([
      ["eval", "0,11"],
      ["eval", "0,11,423"],
      ["report", out],
    ]);
    expect(host.output).toContain("EVAL 2 run(s): ok=0 ng=0 pending=2");
  });

  it("scores WebArena runs only at the end with --eval-every 0", async () => {
    const host = fake({});
    await batch(["--webarena", "0,11", "--eval-every", "0", "--model", "m", "--out", tmpPath()], host.deps);
    expect(host.scored.map((args) => args[0])).toEqual(["eval", "report"]);
  });

  it("starts no more runs once --max-ng WebArena runs are scored NG", async () => {
    const out = tmpPath();
    const host = fake({});
    const deps: Deps = {
      ...host.deps,
      webarena(args) {
        if (args[0] === "eval") {
          for (const id of (args.at(-1) as string).split(",")) {
            write(join(out, id, "eval_result.json"), { score: 0, status: "failure" });
          }
        }
        return host.deps.webarena(args);
      },
    };
    await batch(
      ["--webarena", "0,11,423", "--parallel", "1", "--eval-every", "1", "--max-ng", "2", "--model", "m", "--out", out],
      deps,
    );
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.task)).toEqual(["webarena_0", "webarena_11"]);
    expect(host.output).toContain("STOP: 2 NG run(s) reached --max-ng 2; no more runs start");
    expect(host.output.at(-1)).toMatch(/^STOPPED: 2 NG run\(s\) reached --max-ng 2; 2 run\(s\) made/);
  });

  it("stops tasks/ runs on --max-ng without waiting for an eval, and never without it", async () => {
    const stopped = tmpPath();
    await batch(args(stopped, "--repeat", "3", "--parallel", "1", "--max-ng", "1"), fake({ hotel_filter: false }).deps);
    expect(readEvents(join(stopped, "results.jsonl"))).toHaveLength(1);
    const all = tmpPath();
    await batch(args(all, "--repeat", "3", "--parallel", "1"), fake({ hotel_filter: false }).deps);
    expect(readEvents(join(all, "results.jsonl"))).toHaveLength(3);
  });

  it.each([
    ["--eval-every", "1.5"],
    ["--eval-every", "x"],
    ["--max-ng", "0"],
  ])("refuses %s %s", async (flag, value) => {
    await expect(batch(args(tmpPath(), flag, value), fake({}).deps)).rejects.toThrow(/usage/);
  });

  it("does not take an earlier run's end for a WebArena task run again", async () => {
    const out = tmpPath();
    write(join(out, "0", "wiz-browser.jsonl"), { type: "run_end", status: "error", attempts: 3 });
    await batch(["--webarena", "0", "--model", "m", "--out", out], fake({}).deps);
    expect(readEvents(join(out, "results.jsonl"))[0]).toMatchObject({ status: "done", attempts: 1 });
  });

  it("resets Magento ui_bookmarks before WebArena batches and between serial or parallel=1 runs, never for --tasks", async () => {
    const resets: string[] = [];
    const host1 = fake({});
    await batch(["--webarena", "423,0,11", "--serial", "423", "--model", "m", "--out", tmpPath()], {
      ...host1.deps,
      resetWebArenaBookmarks: () => {
        resets.push("serial");
        return { container: "webarena_verified_shopping_admin", deleted: 2 };
      },
      out: (text) => {
        if (text.startsWith("RESET_BOOKMARKS")) resets.push(text);
      },
    });
    expect(resets).toEqual([
      "serial",
      "RESET_BOOKMARKS container=webarena_verified_shopping_admin deleted=2",
      "serial",
      "RESET_BOOKMARKS container=webarena_verified_shopping_admin deleted=2",
    ]);

    const seqResets: number[] = [];
    const host2 = fake({});
    await batch(["--webarena", "0,11", "--parallel", "1", "--model", "m", "--out", tmpPath()], {
      ...host2.deps,
      resetWebArenaBookmarks: () => {
        seqResets.push(1);
        return { container: "c", deleted: 0 };
      },
    });
    expect(seqResets).toHaveLength(2);

    const taskResets: number[] = [];
    const host3 = fake({});
    await batch(["--tasks", "hotel_filter", "--model", "m", "--out", tmpPath()], {
      ...host3.deps,
      resetWebArenaBookmarks: () => {
        taskResets.push(1);
        return { container: "c", deleted: 1 };
      },
    });
    expect(taskResets).toHaveLength(0);
  });

  it("serializes shopping_admin tasks even without --serial and resets bookmarks before each", async () => {
    const out = tmpPath();
    const host = fake({});
    const events: string[] = [];
    let bookmarkResets = 0;
    const sitesByTask: Record<number, string[]> = {
      0: ["reddit"],
      11: ["shopping_admin"],
      12: ["shopping_admin"],
      423: ["shopping_admin"],
    };
    const deps: Deps = {
      ...host.deps,
      webarenaIds: () => [0, 11, 12, 423],
      webarenaTaskSites: (id) => sitesByTask[id] ?? [],
      resetWebArenaBookmarks: () => {
        bookmarkResets += 1;
        events.push("RESET_BOOKMARKS");
        return { container: "webarena_verified_shopping_admin", deleted: 1 };
      },
      out: (text) => {
        if (text.startsWith("NOTE:") || text.startsWith("RUN ") || text.startsWith("  webarena_")) {
          events.push(text.trim());
        }
      },
    };
    await batch(
      ["--webarena", "423,0,11,12", "--serial", "423", "--parallel", "2", "--model", "m", "--out", out],
      deps,
    );
    expect(events).toContain(
      "NOTE: running shopping_admin tasks sequentially to prevent Magento ui_bookmark cross-contamination",
    );
    const runOrder = events.filter((line) => line.startsWith("RUN ") || line.startsWith("webarena_"));
    expect(runOrder).toEqual([
      "RUN webarena_0 #1 (lean)",
      "webarena_0 #1 status=done end_reason=run_end exit=0",
      "RUN webarena_11 #1 (lean)",
      "webarena_11 #1 status=done end_reason=run_end exit=0",
      "RUN webarena_12 #1 (lean)",
      "webarena_12 #1 status=done end_reason=run_end exit=0",
      "RUN webarena_423 #1 (lean)",
      "webarena_423 #1 status=done end_reason=run_end exit=0",
    ]);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => [row.task, row.serial])).toEqual([
      ["webarena_0", false],
      ["webarena_11", false],
      ["webarena_12", false],
      ["webarena_423", true],
    ]);
    // beforeAll + before each of the 3 shopping_admin tasks (11, 12, 423).
    expect(bookmarkResets).toBe(4);
  });

  it("serializes gitlab tasks (single and multi-site) without --serial and warns on unused running containers", async () => {
    const out = tmpPath();
    const host = fake({});
    const events: string[] = [];
    const sitesByTask: Record<number, string[]> = {
      0: ["reddit"],
      11: ["gitlab"],
      12: ["reddit", "gitlab"],
    };
    const deps: Deps = {
      ...host.deps,
      webarenaIds: () => [0, 11, 12],
      webarenaTaskSites: (id) => sitesByTask[id] ?? [],
      listRunningWebArenaSites: () => ["shopping", "reddit"],
      out: (text) => {
        if (
          text.startsWith("NOTE:") ||
          text.startsWith("WARNING:") ||
          text.startsWith("RUN ") ||
          text.startsWith("  webarena_")
        ) {
          events.push(text.trim());
        }
      },
    };
    await batch(["--webarena", "11,0,12", "--parallel", "2", "--model", "m", "--out", out], deps);
    expect(events).toContain(
      "WARNING: unused WebArena container(s) running (shopping); stop them to free RAM: node research/webarena.ts stop-site --unused --keep gitlab,reddit",
    );
    expect(events).toContain("NOTE: running gitlab tasks sequentially to avoid memory pressure on heavy containers");
    const runOrder = events.filter((line) => line.startsWith("RUN ") || line.startsWith("webarena_"));
    expect(runOrder).toEqual([
      "RUN webarena_0 #1 (lean)",
      "webarena_0 #1 status=done end_reason=run_end exit=0",
      "RUN webarena_11 #1 (lean)",
      "webarena_11 #1 status=done end_reason=run_end exit=0",
      "RUN webarena_12 #1 (lean)",
      "webarena_12 #1 status=done end_reason=run_end exit=0",
    ]);
  });

  it("logs WARNING and continues when resetWebArenaBookmarks returns null", async () => {
    const out = tmpPath();
    const host = fake({});
    const deps: Deps = {
      ...host.deps,
      resetWebArenaBookmarks: () => null,
    };
    await batch(["--webarena", "0,11", "--parallel", "1", "--model", "m", "--out", out], deps);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => [row.task, row.status])).toEqual([
      ["webarena_0", "done"],
      ["webarena_11", "done"],
    ]);
    expect(host.output.some((line) => line.startsWith("WARNING: could not reset Magento ui_bookmark"))).toBe(true);
  });

  it("starts each WebArena site once when the batch's turn comes, warning and continuing when one cannot start", async () => {
    const out = tmpPath();
    const host = fake({});
    const sitesByTask: Record<number, string[]> = {
      0: ["reddit"],
      11: ["shopping_admin"],
      423: ["shopping_admin", "gitlab"],
    };
    const startCalls: string[] = [];
    const deps: Deps = {
      ...host.deps,
      webarenaTaskSites: (id) => sitesByTask[id] ?? [],
      startWebArenaSite: (site) => {
        startCalls.push(site);
        if (site === "gitlab") throw new Error("docker start failed");
      },
    };
    await batch(["--webarena", "0,11,423", "--model", "m", "--out", out], deps);
    expect(startCalls).toEqual(["reddit", "shopping_admin", "gitlab"]);
    expect(host.output).toContain("START_SITE site=reddit");
    expect(host.output).toContain("START_SITE site=shopping_admin");
    expect(host.output.some((line) => line.startsWith("WARNING: could not start gitlab before the runs"))).toBe(true);
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.status)).toEqual(["done", "done", "done"]);
  });

  it("resets site containers before --serial runs only when --reset-serial is specified", async () => {
    const sitesByTask: Record<number, string[]> = {
      0: ["reddit"],
      11: ["shopping_admin"],
      423: ["shopping_admin", "gitlab"],
    };

    const withResetOut = tmpPath();
    const withReset = fake({});
    const resetCalls: string[] = [];
    await batch(
      [
        "--webarena",
        "423,0,11",
        "--serial",
        "423",
        "--reset-serial",
        "--parallel",
        "2",
        "--model",
        "m",
        "--out",
        withResetOut,
      ],
      {
        ...withReset.deps,
        webarenaTaskSites: (id) => sitesByTask[id] ?? [],
        resetWebArenaSite: (site) => {
          resetCalls.push(site);
        },
      },
    );
    expect(resetCalls).toEqual(["shopping_admin", "gitlab"]);
    expect(withReset.output).toContain("RESET_SITE site=shopping_admin");
    expect(withReset.output).toContain("RESET_SITE site=gitlab");

    const withoutResetOut = tmpPath();
    const withoutReset = fake({});
    const skippedCalls: string[] = [];
    await batch(
      ["--webarena", "423,0,11", "--serial", "423", "--parallel", "2", "--model", "m", "--out", withoutResetOut],
      {
        ...withoutReset.deps,
        webarenaTaskSites: (id) => sitesByTask[id] ?? [],
        resetWebArenaSite: (site) => {
          skippedCalls.push(site);
        },
      },
    );
    expect(skippedCalls).toEqual([]);
    expect(withoutReset.output.some((line) => line.startsWith("RESET_SITE"))).toBe(false);

    // Read-only static sites (wikipedia, map) are skipped during --reset-serial on multi-site tasks.
    const multiOut = tmpPath();
    const multi = fake({});
    const multiResets: string[] = [];
    await batch(["--webarena", "423", "--serial", "423", "--reset-serial", "--model", "m", "--out", multiOut], {
      ...multi.deps,
      webarenaTaskSites: () => ["gitlab", "wikipedia", "map"],
      resetWebArenaSite: (site) => {
        multiResets.push(site);
      },
    });
    expect(multiResets).toEqual(["gitlab"]);
    expect(multi.output).toContain("RESET_SITE site=gitlab");
    expect(multi.output).not.toContain("RESET_SITE site=wikipedia");
    expect(multi.output).not.toContain("RESET_SITE site=map");
  });

  it("stops the batch when resetWebArenaSite throws during --reset-serial and skips remaining serial runs", async () => {
    const out = tmpPath();
    const host = fake({});
    const resetCalls: string[] = [];
    const sitesByTask: Record<number, string[]> = {
      0: ["reddit"],
      11: ["shopping_admin"],
      423: ["gitlab"],
    };
    const deps: Deps = {
      ...host.deps,
      webarenaTaskSites: (id) => sitesByTask[id] ?? [],
      resetWebArenaSite: (site) => {
        resetCalls.push(site);
        if (site === "shopping_admin") throw new Error("docker stop failed");
      },
    };
    await expect(
      batch(
        [
          "--webarena",
          "0,11,423",
          "--serial",
          "11,423",
          "--reset-serial",
          "--parallel",
          "2",
          "--model",
          "m",
          "--out",
          out,
        ],
        deps,
      ),
    ).rejects.toThrow("docker stop failed");
    expect(resetCalls).toEqual(["shopping_admin"]);
    expect(host.commands()).toHaveLength(1);
    expect(readEvents(join(out, "results.jsonl")).map((row) => row.task)).toEqual(["webarena_0"]);
  });

  it("refuses a batch with no tasks", async () => {
    const { deps, calls } = fake({});
    await expect(batch(["--model", "m", "--out", tmpPath()], deps)).rejects.toThrow("usage:");
    expect(calls).toEqual([]);
  });

  it("writes the HTML report of a WebArena batch with screenshots", async () => {
    for (const [value, commands] of [
      ["", ["eval", "report"]],
      ["1", ["eval", "report", "html"]],
    ] as const) {
      vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", value);
      const host = fake({});
      await batch(["--webarena", "0", "--model", "m", "--out", tmpPath()], host.deps);
      expect(host.scored.map((args) => args[0])).toEqual(commands);
    }
    vi.unstubAllEnvs();
  });
});

describe("research/batch.ts sessions of a run", () => {
  const step = { type: "step" };
  const session = (home: string, stamp: string, ...lines: unknown[]) =>
    write(join(home, "runs", stamp, "hotel_filter.jsonl"), { type: "run_start" }, ...lines);
  const end = (verified: boolean, actions: number) => ({ type: "run_end", status: "done", verified, actions });

  it("counts task verification and clean sessions independently", () => {
    const recovered = {
      verified: false,
      sessions: [
        { status: "abandoned", verified: false, actions: 0, run_end: true },
        { status: "done", verified: true, actions: 6, run_end: true },
      ],
    };
    const clean = {
      verified: true,
      sessions: [{ status: "done", verified: true, actions: 2, run_end: true }],
    };
    const verifiedButBlocked = {
      verified: true,
      sessions: [{ status: "blocked", verified: true, actions: 3, run_end: true }],
    };
    const unchecked = { verified: true };

    expect(taskVerifiedOf(recovered)).toBe(true);
    expect(runCleanOf(recovered)).toBe(false);
    expect(taskVerifiedOf(clean)).toBe(true);
    expect(runCleanOf(clean)).toBe(true);
    expect(taskVerifiedOf(verifiedButBlocked)).toBe(true);
    expect(runCleanOf(verifiedButBlocked)).toBe(false);
    expect(taskVerifiedOf(unchecked)).toBe(true);
    expect(runCleanOf(unchecked)).toBeNull();
  });

  /** A batch whose runs leave one finished session, then what `more` adds while the host runs or after the line. */
  async function run(out: string, at: "run" | "close", more: (home: string) => void) {
    const host = fake({});
    let home = "";
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        home = run.env.WIZ_BROWSER_HOME;
        session(home, "1", step, end(false, 1));
        if (at === "run") more(home);
        return host.deps.acpx(call, run);
      },
      // After the run's line is written and its leftovers are cleaned.
      progress() {
        if (at === "close" && home) more(home);
        home = "";
        return "";
      },
    };
    await batch(args(out), deps);
    return { row: readEvents(join(out, "results.jsonl"))[0], output: host.output };
  }

  it("keeps the result of the first run_end and records every session of the task", async () => {
    const out = tmpPath();
    const { row, output } = await run(out, "run", (home) => {
      session(home, "2", step, step, end(true, 2));
      write(join(home, "runs", "3", "adhoc.jsonl"), { type: "run_start" }, end(true, 0));
    });
    expect(row).toMatchObject({
      verified: false,
      status: "done",
      log: join(row.home, "runs", "1", "hotel_filter.jsonl"),
    });
    expect(row.sessions).toEqual([
      { log: row.log, status: "done", verified: false, actions: 1, run_end: true },
      {
        log: join(row.home, "runs", "2", "hotel_filter.jsonl"),
        status: "done",
        verified: true,
        actions: 2,
        run_end: true,
      },
    ]);
    expect(output).toContain("VERIFY ok=1 ng=0 pending=0 (1 run(s))");
    expect(output).toContain("RUN_CLEAN 0/1 (all sessions ended done and verified)");
    expect(output).toContain("RUN_CLEAN_UNCHECKED 0/1");
    expect(output).toContain("RUN_NOT_CLEAN 1: hotel_filter #1");
    expect(output.join("\n")).toContain("MULTI_SESSION 1/1");
    expect(output.join("\n")).toContain(
      "task_verified=true run_clean=false: done verified=false actions=1 | done verified=true actions=2",
    );
  });

  it("takes the first run_end as the result when the host abandons a session and starts over", async () => {
    const out = tmpPath();
    const host = fake({});
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        const home = run.env.WIZ_BROWSER_HOME;
        session(home, "1", { type: "run_end", status: "abandoned", verified: false, actions: 0 });
        session(home, "2", step, end(true, 1));
        return host.deps.acpx(call, run);
      },
    };
    await batch(args(out), deps);
    const row = readEvents(join(out, "results.jsonl"))[0];
    expect(row).toMatchObject({ status: "abandoned", end_reason: "run_end" });
    expect(row.sessions[1]).toMatchObject({ status: "done", verified: true, run_end: true });
  });

  it("records a session without run_end that starts after the line was written", async () => {
    const { row, output } = await run(tmpPath(), "close", (home) => session(home, "2", step));
    expect(row.verified).toBe(false);
    expect(row.sessions[1]).toMatchObject({ status: null, verified: null, actions: 1, run_end: false });
    expect(output.join("\n")).toContain("MULTI_SESSION 1/1");
    expect(output.join("\n")).toContain("no run_end actions=1");
  });

  it("does not count wiz-browser query's adhoc.jsonl as a session", async () => {
    const { row, output } = await run(tmpPath(), "run", (home) =>
      write(join(home, "runs", "2", "adhoc.jsonl"), { type: "run_start" }),
    );
    expect(row.sessions).toHaveLength(1);
    expect(output.join("\n")).toContain("MULTI_SESSION 0/1");
  });

  it("gives each repeated run the sessions of its own home", async () => {
    const out = tmpPath();
    const host = fake({ hotel_filter: true });
    let runs = 0;
    const deps: Deps = {
      ...host.deps,
      async acpx(call, run) {
        if (++runs === 2) session(run.env.WIZ_BROWSER_HOME, "z", end(true, 1));
        return host.deps.acpx(call, run);
      },
    };
    await batch(args(out, "--repeat", "2", "--parallel", "1"), deps);
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows.map((row) => row.sessions.map((one: { log: string }) => one.log))).toEqual([
      [join(rows[0].home, "runs", "now", "hotel_filter.jsonl")],
      [join(rows[1].home, "runs", "now", "hotel_filter.jsonl"), join(rows[1].home, "runs", "z", "hotel_filter.jsonl")],
    ]);
    expect(host.output.join("\n")).toContain("MULTI_SESSION 1/2");
  });

  it.each(["run", "close"] as const)(
    "writes the line and counts the run as unchecked when a log added at %s cannot be read",
    async (at) => {
      const { row, output } = await run(tmpPath(), at, (home) =>
        write(join(home, "runs", "2", "hotel_filter.jsonl"), "null"),
      );
      expect(row.home).toBeTruthy();
      expect(row).not.toHaveProperty("sessions");
      expect(output.join("\n")).toContain("WARNING: could not read the sessions of");
      expect(output.join("\n")).toContain("MULTI_SESSION 0/0");
      expect(output).toContain("SESSIONS_UNCHECKED 1 run(s): no session log read");
    },
  );

  it("does not guess a home that two old rows could have run in", () => {
    const out = tmpPath();
    session(join(out, "homes", "hotel_filter-1-0000000a"), "1", end(true, 1));
    const old = { task: "hotel_filter", n: 1, log: null };
    write(join(out, "results.jsonl"), { ...old, model: "a" }, { ...old, model: "b" });
    const output: string[] = [];
    batchSessions([out], (text) => output.push(text));
    expect(output.join("\n")).toContain("MULTI_SESSION 0/0");
    expect(output).toContain("SESSIONS_UNCHECKED 2 run(s): no session log read");
  });

  it("keeps the sessions a line holds after their logs are removed", async () => {
    const out = tmpPath();
    const { row } = await run(out, "run", (home) => session(home, "2", end(true, 1)));
    rmSync(join(row.home, "runs"), { recursive: true });
    const output: string[] = [];
    batchSessions([out], (text) => output.push(text));
    expect(output.join("\n")).toContain("MULTI_SESSION 1/1");
  });

  it("reads a finished folder again without writing it, counting what it cannot read as unchecked", async () => {
    const out = tmpPath();
    const { row } = await run(out, "run", () => {});
    session(row.home, "2", end(true, 0)); // After the batch ended.
    const old = (task: string, n: number, log: string | null) => ({ task, n, model: "m", verified: null, log });
    const home = (name: string) => join(out, "homes", name);
    // Rows from before `home`: found by the log's path, by the only folder of that name, or not at all.
    session(home("hotel_filter-2-0000000a"), "1", end(true, 1));
    session(home("hotel_filter-3-0000000b"), "1", end(true, 1));
    session(home("hotel_filter-3-0000000b"), "2", end(true, 1));
    for (const name of ["hotel_filter-4-0000000c", "hotel_filter-4-0000000d"]) session(home(name), "1", end(true, 1));
    const results = join(out, "results.jsonl");
    const lines = [
      row,
      // A log path from before the folder was moved.
      old("hotel_filter", 2, "/moved/homes/hotel_filter-2-0000000a/runs/1/hotel_filter.jsonl"),
      old("hotel_filter", 3, null),
      old("hotel_filter", 4, null),
      old("webarena_0", 1, null),
    ];
    write(results, ...lines);
    const before = readFileSync(results, "utf8");
    const output: string[] = [];
    batchSessions([out], (text) => output.push(text));
    expect(output.join("\n")).toContain("MULTI_SESSION 2/3");
    expect(output).toContain("SESSIONS_UNCHECKED 1 run(s): no session log read");
    expect(output).toContain("WEBARENA_SKIPPED 1 run(s): their sessions are not counted");
    expect(readFileSync(results, "utf8")).toBe(before);
    expect(() => batchSessions([tmpPath()], () => {})).toThrow("No results.jsonl");
  });
});

describe("research/batch/acpx.ts", () => {
  it("drops the account line, whose email and organization name the login, and masks any other email", () => {
    const [auth, other] = acpxLog("a")
      .slice(1, 2)
      .concat(['{"text":"write to me@example.com or you@corp.example.org"}']);
    expect(redactLine(auth)).toBeNull();
    expect(redactLine(other)).toBe('{"text":"write to [email] or [email]"}');
    expect(redactLine('{"id":1}')).toBe('{"id":1}');
    // A key that a host prints is masked; a short word that starts like one is not.
    const key = `sk-ant-${"a1B2".repeat(8)}`;
    expect(redactLine(`{"text":"key ${key} and AIza${"x9".repeat(20)}"}`)).toBe('{"text":"key [key] and [key]"}');
    expect(redactLine('{"text":"sk-short and task-list-item"}')).toBe('{"text":"sk-short and task-list-item"}');
    // A package and its version are not an address.
    expect(redactLine(`run ${CLAUDE_ADAPTER} and x@1.2.3-beta`)).toBe(`run ${CLAUDE_ADAPTER} and x@1.2.3-beta`);
  });

  it("reads the session, the stop reason, the usage and the last message of a log", () => {
    const file = join(tmpPath(), "log.ndjson");
    write(file, ...acpxLog("Which one?"), "{ half a line");
    expect(readAcpxLog(file)).toEqual({
      sessionId: "acp-1",
      stopReason: "end_turn",
      usage: { inputTokens: 2, outputTokens: 9, cachedReadTokens: 20, cachedWriteTokens: 5, totalTokens: 36 },
      error: null,
      lastText: "Which one?",
    });
    expect(readAcpxLog(join(tmpPath(), "missing"))).toMatchObject({ sessionId: null, usage: null, lastText: "" });
  });

  it("reads acpx's own error, and no usage when the host reports none", () => {
    const file = join(tmpPath(), "log.ndjson");
    write(
      file,
      { id: 3, result: { stopReason: "end_turn" } },
      { error: { code: -32070, message: "Timed out after 3000ms", data: { acpxCode: "TIMEOUT" } } },
    );
    expect(readAcpxLog(file)).toMatchObject({
      usage: null,
      stopReason: "end_turn",
      error: { code: "TIMEOUT", message: "Timed out after 3000ms" },
    });
  });

  it.each([
    ["Which size?", true],
    ["どちらにしますか？", true],
    ["Which size? (a or b?)", true],
    ["Which size?\n\n", true],
    ["Done. Which? Nothing.", false],
    ["", false],
  ])("tells whether %j ends by asking", (text, asks) => {
    expect(endsWithQuestion(text)).toBe(asks);
  });

  it("keeps the system, the Jev key and every *_API_KEY of the environment, and no token or session marker", () => {
    const base = {
      PATH: "/bin",
      HOME: "/home/x",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/c",
      https_proxy: "http://p",
      TYPESAFE_API_KEY: "jev",
      ANTHROPIC_API_KEY: "a",
      ANTHROPIC_AUTH_TOKEN: "t",
      OPENAI_API_KEY: "o",
      GEMINI_API_KEY: "g",
      CODEX_API_KEY: "c",
      CLOUDFLARE_API_TOKEN: "cf",
      GITHUB_TOKEN: "gh",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "s",
      OPENCODE_SESSION_ID: "s",
      PI_CODING_AGENT: "true",
    };
    expect(childEnv(base, { WIZ_BROWSER_HOME: "/h" })).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      LC_ALL: "C",
      XDG_CONFIG_HOME: "/c",
      https_proxy: "http://p",
      TYPESAFE_API_KEY: "jev",
      ANTHROPIC_API_KEY: "a",
      OPENAI_API_KEY: "o",
      GEMINI_API_KEY: "g",
      CODEX_API_KEY: "c",
      WIZ_BROWSER_HOME: "/h",
    });
  });

  it("builds the deny rules of the guard, and a lighter profile unless full", () => {
    const guard = {
      files: ["/data/set.json"],
      folders: ["/runs"],
      commandFolders: [],
      commands: [{ regex: "eval_result\\.json", glob: "eval_result.json" }],
    };
    expect(claudeSettings({ A: "1" }, guard, false)).toMatchObject({
      env: { A: "1" },
      permissions: { deny: ["Read(//data/set.json)", "Read(//runs/**)", "Bash(*eval_result.json*)"] },
      disableBundledSkills: true,
    });
    expect(claudeSettings({}, null, true)).not.toHaveProperty("permissions");
    expect(claudeSettings({}, null, true)).not.toHaveProperty("disableBundledSkills");
  });

  it("makes a working directory from a copy of the checkout, with its skills, without its instruction files", () => {
    const repo = tmpPath();
    write(join(repo, "research", "wiz-browser.ts"), "x");
    write(join(repo, ".claude", "skills", "one", "SKILL.md"), "s");
    write(join(repo, ".claude", "settings.local.json"), "{}");
    write(join(repo, ".agents", "skills", "one", "SKILL.md"), "s");
    write(join(repo, "AGENTS.md"), "rules");
    write(join(repo, "CLAUDE.md"), "rules");
    write(join(repo, "tests", "a.test.ts"), "t");
    write(join(repo, "state", "secret.json"), "x");
    write(join(repo, "node_modules", "pkg", "index.js"), "m");
    const run = makeRunDir(repo, { claudeMdExcludes: [] });
    try {
      const has = (name: string) => existsSync(join(run.dir, name));
      expect(has("research/wiz-browser.ts")).toBe(true);
      expect(has(".claude/skills/one/SKILL.md")).toBe(true);
      expect(has(".agents/skills/one/SKILL.md")).toBe(true);
      expect(has("node_modules/pkg/index.js")).toBe(true);
      for (const gone of ["AGENTS.md", "CLAUDE.md", "tests", "state", ".claude/settings.local.json"])
        expect(has(gone)).toBe(false);
      expect(JSON.parse(readFileSync(join(run.dir, ".claude", "settings.json"), "utf8"))).toEqual({
        claudeMdExcludes: [],
      });
    } finally {
      run.remove();
    }
    expect(existsSync(run.dir)).toBe(false);
    // The checkout, which node_modules was linked from, is whole.
    expect(existsSync(join(repo, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  it("makes no settings file for a host that does not read one", () => {
    const repo = tmpPath();
    write(join(repo, "package.json"), "{}");
    const run = makeRunDir(repo, null);
    try {
      expect(existsSync(join(run.dir, ".claude", "settings.json"))).toBe(false);
    } finally {
      run.remove();
    }
  });

  it("names exit 3 as acpx's time limit and puts the run's limit in seconds on the command line", () => {
    expect(EXIT.timeout).toBe(3);
    expect(acpxArgs(["codex"], null, "/p x", "/cwd")).toEqual([
      "--approve-all",
      "--format",
      "json",
      "--timeout",
      String(LIMIT_S),
      "--cwd",
      "/cwd",
      "codex",
      "exec",
      "/p x",
    ]);
  });

  it("sums the usage the runs reported, key by key, and skips the runs that reported none", () => {
    expect(totalUsage([{ usage: { a: 1, b: 2 } }, { usage: null }, { usage: { a: 3 } }, {}])).toEqual({ a: 4, b: 2 });
  });
});

describe("detectCallerAgent", () => {
  const fromTable = (table: Record<number, { comm: string; ppid: number } | null>) => (pid: number) =>
    table[pid] ?? null;

  it("prefers ANTIGRAVITY_SOURCE_METADATA and Claude env vars before walking processes", () => {
    const neverCalled = vi.fn(() => null);
    expect(detectCallerAgent({ ANTIGRAVITY_SOURCE_METADATA: "1", CLAUDECODE: "1" }, neverCalled, 100)).toBe("agy");
    expect(detectCallerAgent({ CLAUDECODE: "1" }, neverCalled, 100)).toBe("claude");
    expect(detectCallerAgent({ CLAUDE_CODE_SESSION_ID: "sess-1" }, neverCalled, 100)).toBe("claude");
    expect(detectCallerAgent({ AI_AGENT: "pi" }, neverCalled, 100)).toBe("pi");
    expect(detectCallerAgent({ PI_CODING_AGENT: "true" }, neverCalled, 100)).toBe("pi");
    expect(neverCalled).not.toHaveBeenCalled();
  });

  it.each([
    ["agy", "agy"],
    ["  agy.js  ", "agy"],
    ["antigravity", "agy"],
    ["antigravity-cli", "agy"],
    ["claude", "claude"],
    ["claude-code", "claude"],
    ["pi", "pi"],
    ["pi-coding-agent", "pi"],
  ] as const)("detects %s from process comm as %s", (comm, expected) => {
    const read = fromTable({ 50: { comm: "node", ppid: 40 }, 40: { comm: "bash", ppid: 30 }, 30: { comm, ppid: 1 } });
    expect(detectCallerAgent({}, read, 50)).toBe(expected);
  });

  it("checks ANTIGRAVITY_AGENTAPI_EXE after ancestor processes and falls back to claude", () => {
    const plain = fromTable({ 50: { comm: "zsh", ppid: 1 } });
    expect(detectCallerAgent({ ANTIGRAVITY_AGENTAPI_EXE: "/usr/bin/agy-api" }, plain, 50)).toBe("agy");
    expect(detectCallerAgent({}, plain, 50)).toBe("claude");

    const underClaude = fromTable({ 50: { comm: "claude", ppid: 1 } });
    expect(detectCallerAgent({ ANTIGRAVITY_AGENTAPI_EXE: "/usr/bin/agy-api" }, underClaude, 50)).toBe("claude");
  });

  it("handles ps failures, pid boundaries, self/cycle ppid, and the 10-hop depth limit safely", () => {
    expect(
      detectCallerAgent(
        {},
        () => {
          throw new Error("ps failed");
        },
        50,
      ),
    ).toBe("claude");

    const readNull = vi.fn(() => null);
    expect(detectCallerAgent({}, readNull, 50)).toBe("claude");
    expect(readNull).toHaveBeenCalledTimes(1);

    const readZero = vi.fn(() => ({ comm: "agy", ppid: 1 }));
    expect(detectCallerAgent({}, readZero, 0)).toBe("claude");
    expect(detectCallerAgent({}, readZero, 1)).toBe("claude");
    expect(readZero).not.toHaveBeenCalled();

    const selfLoop = vi.fn(() => ({ comm: "bash", ppid: 50 }));
    expect(detectCallerAgent({}, selfLoop, 50)).toBe("claude");
    expect(selfLoop).toHaveBeenCalledTimes(1);

    const cycle = vi.fn(fromTable({ 100: { comm: "node", ppid: 200 }, 200: { comm: "bash", ppid: 100 } }));
    expect(detectCallerAgent({}, cycle, 100)).toBe("claude");
    expect(cycle).toHaveBeenCalledTimes(2);

    const deepTable: Record<number, { comm: string; ppid: number }> = {};
    for (let i = 0; i < 10; i++) {
      deepTable[100 - i] = { comm: "bash", ppid: 100 - i - 1 };
    }
    deepTable[90] = { comm: "agy", ppid: 1 };
    const deepRead = vi.fn(fromTable(deepTable));
    expect(detectCallerAgent({}, deepRead, 100)).toBe("claude");
    expect(deepRead).toHaveBeenCalledTimes(10);

    // 10th node itself (index 9) is still checked.
    deepTable[91] = { comm: "agy", ppid: 90 };
    expect(detectCallerAgent({}, fromTable(deepTable), 100)).toBe("agy");
  });
});

describe("research/batch/acpx.ts run directories", () => {
  it("does not copy .env files, in any folder", () => {
    const repo = tmpPath();
    write(join(repo, "package.json"), "{}");
    write(join(repo, ".env"), "SECRET=1");
    write(join(repo, ".env.local"), "SECRET=2");
    write(join(repo, "research", ".env"), "SECRET=3");
    const run = makeRunDir(repo, null);
    try {
      expect(existsSync(join(run.dir, "package.json"))).toBe(true);
      for (const name of [".env", ".env.local", "research/.env"]) expect(existsSync(join(run.dir, name))).toBe(false);
    } finally {
      run.remove();
    }
  });

  it("removes a directory it could not fill, and every live one when the batch stops", () => {
    const before = readdirSyncTmp();
    expect(() => makeRunDir(join(tmpPath(), "missing"), null)).toThrow();
    expect(readdirSyncTmp()).toEqual(before);
    const one = makeRunDir(tmpPath(), null);
    const two = makeRunDir(tmpPath(), null);
    removeLiveRunDirs();
    expect([one.dir, two.dir].map((dir) => existsSync(dir))).toEqual([false, false]);
  });

  it("warms the pinned adapter once, and asks the host's version once for the batch", async () => {
    const host = fake({ hotel_filter: true });
    let versions = 0;
    await batch(["--tasks", "hotel_filter", "--agent", "agy", "--out", tmpPath(), "--repeat", "3"], {
      ...host.deps,
      hostVersion: () => {
        versions++;
        return "1";
      },
    });
    expect(versions).toBe(1);
    expect(host.warmed).toEqual([]);
    const claude = fake({ hotel_filter: true });
    await batch(args(tmpPath()), claude.deps);
    expect(claude.warmed).toEqual([`npx -y ${CLAUDE_ADAPTER}`]);
  });

  it("is kept from starting acpx by the test setup", () => {
    expect(() => defaults.acpx([], { cwd: "/", env: {}, log: "/x", limitMs: 1 })).toThrow("Tests never start acpx");
    expect(() => defaults.acpxVersion()).toThrow("Tests never start acpx");
  });
});

const readdirSyncTmp = () =>
  readdirSync(tmpdir())
    .filter((name) => name.startsWith("wiz-browser-run-"))
    .sort();

describe("research/batch/acpx-run.ts", () => {
  const read = (file: string) => readFileSync(file, "utf8");

  it("keeps a character and a line that a chunk splits, and writes the last line without a newline", async () => {
    const file = join(tmpPath(), "log");
    const writer = redactedWriter(file);
    const bytes = Buffer.from('{"t":"日本語"}\n{"t":"me@example.com"}\n{"last":1}');
    // Cut inside the three bytes of 日 and inside the second line.
    writer.write(bytes.subarray(0, 8));
    writer.write(bytes.subarray(8, 25));
    writer.write(bytes.subarray(25));
    await writer.end();
    expect(read(file)).toBe('{"t":"日本語"}\n{"t":"[email]"}\n{"last":1}\n');
  });

  it("drops the account line and starts the file again for each run", async () => {
    const file = join(tmpPath(), "log");
    write(file, "an earlier run");
    const writer = redactedWriter(file);
    writer.write('{"method":"_auth/status_update"}\n{"id":1}\n');
    await writer.end();
    expect(read(file)).toBe('{"id":1}\n');
  });

  /** A child that the test ends by hand; `kills` are the signals sent to its group. */
  function fakeChild() {
    const child = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    return child;
  }

  it("writes stdout and stderr to the log and its sibling, and returns the exit code", async () => {
    const child = fakeChild();
    const file = join(tmpPath(), "log");
    const spawned: unknown[] = [];
    const done = runAcpx(["exec"], { cwd: "/", env: { A: "1" }, log: file, limitMs: 60_000 }, ((...call: unknown[]) => {
      spawned.push(call);
      return child;
    }) as never);
    child.stdout.emit("data", Buffer.from('{"id":1}\n'));
    child.stderr.emit("data", Buffer.from("warn me@example.com\n"));
    child.emit("close", 3);
    expect(await done).toEqual({ code: 3, killed: false });
    expect(read(file)).toBe('{"id":1}\n');
    expect(read(`${file}.stderr`)).toBe("warn [email]\n");
    // Its own process group.
    expect((spawned[0] as unknown[])[2]).toMatchObject({ detached: true, cwd: "/", env: { A: "1" } });
  });

  it("masks an address in the log and returns the last message as the host wrote it", async () => {
    const child = fakeChild();
    const file = join(tmpPath(), "log");
    const done = runAcpx(["exec"], { cwd: "/", env: {}, log: file, limitMs: 60_000 }, (() => child) as never);
    const update = { sessionUpdate: "agent_message_chunk", messageId: "m", content: { text: "a@example.com" } };
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({ params: { update } })}\n`));
    child.emit("close", 0);
    expect(await done).toEqual({ code: 0, killed: false, said: "a@example.com" });
    expect(read(file)).toContain("[email]");
    expect(read(file)).not.toContain("a@example.com");
  });

  it("reports a process that did not start", async () => {
    const child = fakeChild();
    const done = runAcpx(
      [],
      { cwd: "/", env: {}, log: join(tmpPath(), "log"), limitMs: 60_000 },
      (() => child) as never,
    );
    child.emit("error", new Error("spawn npx ENOENT"));
    expect(await done).toEqual({ code: null, killed: false, error: "spawn npx ENOENT" });
  });

  it("stops the whole process group after the limit: SIGTERM, then SIGKILL, and answers when the child has closed", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
      const done = runAcpx(
        [],
        { cwd: "/", env: {}, log: join(tmpPath(), "log"), limitMs: 1000 },
        (() => child) as never,
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(kill).toHaveBeenCalledWith(-4242, "SIGTERM");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
      child.emit("close", null);
      expect(await done).toEqual({ code: null, killed: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no SIGKILL once the child has closed, and ignores a group that is gone", () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      const kill = ((_pid: number, name: string) => {
        sent.push(name);
        throw new Error("ESRCH");
      }) as never;
      const cancel = stopGroup({ pid: 7 } as never, kill);
      cancel();
      vi.advanceTimersByTime(20_000);
      expect(sent).toEqual(["SIGTERM"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForOpenMcpShutdown waits for live MCP process even after session.json is deleted, and runTask defers cleanup until it exits", async () => {
    const out = tmpPath();
    const order: string[] = [];
    let mcpChecks = 0;
    const base = fake({ hotel_filter: true });
    const depsWithLiveMcp: Deps = {
      ...base.deps,
      runDir(settings, files) {
        const created = base.deps.runDir(settings, files);
        return {
          dir: created.dir,
          remove: () => {
            order.push("dir.remove");
            created.remove();
          },
        };
      },
      researchWeb: async () => ({
        base: "http://127.0.0.1:9",
        release: async () => {
          order.push("web.release");
        },
      }),
      hasLiveMcpForRunDir: () => {
        mcpChecks++;
        order.push(`mcpCheck:${mcpChecks}`);
        return mcpChecks < 3;
      },
    };
    vi.stubEnv("WIZ_BROWSER_RESEARCH_WEB", "1");
    await batch(args(out), depsWithLiveMcp);
    // MCP was still running on checks 1 and 2 (after acpx ended and session.json was never present/already cleared),
    // so dir.remove and web.release only ran after check 3 saw MCP exit.
    expect(order).toEqual(["mcpCheck:1", "mcpCheck:2", "mcpCheck:3", "dir.remove", "web.release"]);

    // Direct test matching both `mcp` and `mcp-worker` lines and rejecting unrelated commands.
    const runDir = tmpPath();
    expect(isLiveMcpLine(`/usr/bin/node ${runDir}/bin/wiz-browser mcp`, runDir)).toBe(true);
    expect(isLiveMcpLine(`/usr/bin/node ${runDir}/bin/wiz-browser mcp-worker`, runDir)).toBe(true);
    expect(isLiveMcpLine(`/usr/bin/node ${runDir}/bin/wiz-browser mcp-worker --flag`, runDir)).toBe(true);
    expect(isLiveMcpLine(`/usr/bin/node ${runDir}/bin/wiz-browser mcp-other`, runDir)).toBe(false);
    expect(isLiveMcpLine(`/usr/bin/node /other/dir/bin/wiz-browser mcp-worker`, runDir)).toBe(false);
    expect(isLiveMcpLine(`/usr/bin/node ${runDir}/bin/wiz-browser do`, runDir)).toBe(false);

    // Direct test with real idleProcess matching `<runDir>/bin/wiz-browser mcp-worker`, verifying maxMs cap and ps detection.
    const fakeMcp = await idleProcess(`${runDir}/bin/wiz-browser`, "mcp-worker");
    try {
      let time = 0;
      await waitForOpenMcpShutdown(runDir, {
        maxMs: 250,
        sleep: async (ms) => {
          time += ms;
        },
        now: () => time,
      });
      expect(time).toBe(300);
    } finally {
      if (processAlive(fakeMcp)) process.kill(fakeMcp, "SIGKILL");
      await processGone(fakeMcp);
    }
  });

  it("sharedBrowserConfig defines a local shared CDP entry with allowed_domains enabled", () => {
    expect(sharedBrowserConfig("http://127.0.0.1:43210")).toEqual({
      default: SHARED_BROWSER_NAME,
      browsers: {
        [SHARED_BROWSER_NAME]: {
          type: "local",
          command: "google-chrome",
          url: "http://127.0.0.1:43210",
          allowed_domains: true,
        },
      },
    });
  });

  it("--shared-browser starts one shared browser, writes home/browsers.json per run, records shared_browser, and stops it on exit", async () => {
    vi.stubEnv("WIZ_BROWSER_ENGINE", "");
    const out = tmpPath();
    const events: string[] = [];
    const seenConfigs: Json[] = [];
    const base = fake({ hotel_filter: true, cookie_wall: true }, (call) => {
      events.push(`run:${call.env.WIZ_BROWSER_TASK}`);
      seenConfigs.push(JSON.parse(readFileSync(join(call.home, "browsers.json"), "utf8")));
      return {};
    });
    const depsWithShared: Deps = {
      ...base.deps,
      startSharedBrowser: async () => {
        events.push("shared:start");
        return {
          url: "http://127.0.0.1:45555",
          pid: 99999,
          stop: async () => {
            events.push("shared:stop");
          },
        };
      },
    };
    await batch(
      ["--tasks", "hotel_filter,cookie_wall", "--model", "m", "--out", out, "--parallel", "2", "--shared-browser"],
      depsWithShared,
    );
    expect(events[0]).toBe("shared:start");
    expect(events.at(-1)).toBe("shared:stop");
    expect(events.filter((e) => e === "shared:start")).toHaveLength(1);
    expect(seenConfigs).toHaveLength(2);
    for (const cfg of seenConfigs) {
      expect(cfg).toEqual(sharedBrowserConfig("http://127.0.0.1:45555"));
    }
    const rows = readEvents(join(out, "results.jsonl"));
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.shared_browser === true)).toBe(true);
    expect(
      base.output.some((line) => line.includes(`SHARED_BROWSER ${SHARED_BROWSER_NAME} http://127.0.0.1:45555`)),
    ).toBe(true);
  });

  it("--shared-browser stops the shared browser when a run throws and rejects arm mixing or WIZ_BROWSER_ENGINE", async () => {
    vi.stubEnv("WIZ_BROWSER_ENGINE", "");
    const outFail = tmpPath();
    let stopped = 0;
    const baseFail = fake({ hotel_filter: true });
    const failingDeps: Deps = {
      ...baseFail.deps,
      startSharedBrowser: async () => ({
        url: "http://127.0.0.1:45556",
        stop: async () => {
          stopped++;
        },
      }),
      acpx: async () => {
        throw new Error("boom");
      },
    };
    // runner catches acpx errors and records launch_failed; make runQueued fail via cleanCommit moving after start.
    let gitCalls = 0;
    const movingDeps: Deps = {
      ...failingDeps,
      git: (...gitArgs) => {
        if (gitArgs[0] === "rev-parse" && ++gitCalls >= 2) return "b".repeat(40);
        return baseFail.deps.git(...gitArgs);
      },
    };
    await expect(batch([...args(outFail), "--shared-browser"], movingDeps)).rejects.toThrow("HEAD moved");
    expect(stopped).toBe(1);

    const outMix = tmpPath();
    const baseMix = fake({ hotel_filter: true });
    await batch(args(outMix), baseMix.deps);
    await expect(batch([...args(outMix), "--shared-browser"], baseMix.deps)).rejects.toThrow("shared_browser=false");

    vi.stubEnv("WIZ_BROWSER_ENGINE", "headless-shell");
    await expect(batch([...args(tmpPath()), "--shared-browser"], baseMix.deps)).rejects.toThrow(
      "WIZ_BROWSER_ENGINE=headless-shell",
    );
  });

  it("parses Linux MemAvailable and memory PSI some avg10 cleanly", () => {
    expect(parseMemAvailable("MemTotal:        7837100 kB\nMemAvailable:    5103664 kB\n")).toBe(5103664 * 1024);
    expect(parseMemAvailable("MemTotal: 1000 kB\n")).toBeNull();
    expect(parsePsiSomeAvg10("some avg10=1.25 avg60=0.50 avg300=0.01 total=100\n")).toBe(1.25);
    expect(parsePsiSomeAvg10("full avg10=0.00\n")).toBeNull();
  });

  it("AutoParallelController holds during warmup, scales out slowly on headroom, and scales in softly on pressure", () => {
    const GiB = 1024 ** 3;
    const ctrl = new AutoParallelController({
      initial: 2,
      max: 4,
      startedAt: 0,
      reserveBytes: 1.5 * GiB,
      taskBytes: 1.2 * GiB,
      scaleOutCooldownMs: 30_000,
      scaleInCooldownMs: 5_000,
    });
    const roomy = { availableBytes: 4 * GiB, psiSomeAvg10: 0.2 };
    // Holds during initial warmup cooldown.
    expect(ctrl.decide(2, 5, 10_000, roomy)).toBeNull();
    expect(ctrl.target).toBe(2);
    // Scales out +1 once cooldown elapsed and headroom > reserve + taskBytes.
    expect(ctrl.decide(2, 5, 30_000, roomy)?.action).toBe("out");
    expect(ctrl.target).toBe(3);
    // Does not scale out again before next cooldown or while active < target.
    expect(ctrl.decide(3, 5, 40_000, roomy)).toBeNull();
    expect(ctrl.decide(2, 5, 70_000, roomy)).toBeNull();
    // Refuses scale-out with null MemAvailable or elevated PSI.
    expect(ctrl.decide(3, 5, 70_000, { availableBytes: null, psiSomeAvg10: 0 })).toBeNull();
    expect(ctrl.decide(3, 5, 70_000, { availableBytes: 4 * GiB, psiSomeAvg10: 5 })).toBeNull();
    // Scales out to max (4), then caps at max.
    expect(ctrl.decide(3, 5, 70_000, roomy)?.to).toBe(4);
    expect(ctrl.decide(4, 5, 120_000, roomy)).toBeNull();
    // Scales in on low MemAvailable, respects scaleInCooldownMs, then scales in on high PSI.
    expect(ctrl.decide(4, 5, 121_000, { availableBytes: 1.0 * GiB, psiSomeAvg10: 0 })?.action).toBe("in");
    expect(ctrl.target).toBe(3);
    expect(ctrl.decide(3, 5, 123_000, { availableBytes: 1.0 * GiB, psiSomeAvg10: 0 })).toBeNull();
    expect(ctrl.decide(3, 5, 126_000, { availableBytes: 4 * GiB, psiSomeAvg10: 12 })?.to).toBe(2);
    // Holds after scale-in until scaleOutCooldownMs passes.
    expect(ctrl.decide(2, 5, 140_000, roomy)).toBeNull();
    expect(ctrl.decide(2, 5, 156_000, roomy)?.to).toBe(3);
  });

  it("batch defaults to auto-parallel, scales out when headroom allows, and keeps explicit --parallel fixed", async () => {
    const GiB = 1024 ** 3;
    const tasks = ["hotel_filter", "cookie_wall", "date_format", "qty_stepper", "carousel_next"];
    const verified = Object.fromEntries(tasks.map((t) => [t, true]));
    const releases: (() => void)[] = [];
    let gateOpen = false;
    let running = 0;
    let peakRunning = 0;
    let clock = 0;
    const openGate = () => {
      gateOpen = true;
      while (releases.length) releases.shift()?.();
    };
    const base = fake(verified);
    const outAuto = tmpPath();
    const depsAuto: Deps = {
      ...base.deps,
      now: () => clock,
      sleep: async (ms) => {
        // Yield briefly so launched runs finish setup and enter acpx before virtual clock advances.
        await new Promise((r) => setTimeout(r, 10));
        clock += ms;
        if (peakRunning >= 4 || clock >= 120_000) openGate();
      },
      memorySnapshot: () => ({ availableBytes: 5 * GiB, psiSomeAvg10: 0 }),
      acpx: async (acpxArgv, run) => {
        running++;
        peakRunning = Math.max(peakRunning, running);
        if (peakRunning >= 4) openGate();
        if (!gateOpen) await new Promise<void>((resolve) => releases.push(resolve));
        running--;
        return base.deps.acpx(acpxArgv, run);
      },
    };
    await batch(["--tasks", tasks.join(","), "--model", "m", "--out", outAuto, "--max-parallel", "4"], depsAuto);
    expect(peakRunning).toBeGreaterThanOrEqual(Math.min(4, tasks.length));
    expect(readEvents(join(outAuto, "results.jsonl"))).toHaveLength(tasks.length);
    if (MAX_RUNNING < 4) {
      expect(base.output.some((line) => line.startsWith(`AUTO_PARALLEL start=${MAX_RUNNING} max=4`))).toBe(true);
      expect(base.output.some((line) => line.startsWith("SCALE out "))).toBe(true);
      expect(readBatches(base.deps.registry())[0]?.parallel).toBe(4);
    }

    // Explicit --parallel rejects --max-parallel and never probes OS memory.
    let probed = 0;
    const baseFixed = fake({ hotel_filter: true });
    const depsFixed: Deps = {
      ...baseFixed.deps,
      memorySnapshot: () => {
        probed++;
        return { availableBytes: 5 * GiB, psiSomeAvg10: 0 };
      },
    };
    await expect(batch([...args(tmpPath()), "--parallel", "2", "--max-parallel", "4"], depsFixed)).rejects.toThrow(
      "--max-parallel cannot be combined with --parallel",
    );
    await batch([...args(tmpPath()), "--parallel", "1"], depsFixed);
    expect(probed).toBe(0);
  });
});

describe("the clean check and the run copy", () => {
  it("decides what a run carries by one rule, so an unrelated edit never stops a batch", () => {
    expect(carried("src/a.ts", false)).toBe(true);
    for (const gone of [
      ".git/config",
      "docs/d.md",
      "tests/t.ts",
      "AGENTS.md",
      "state/x.json",
      "experiments/x.json",
      ".env",
      "pkg/.env.local",
      ".claude/settings.local.json",
      ".claude/worktrees/w/x",
      ".wiz-browser/memory/site.json",
      ".wiz-browser/playbooks-state/x.json",
      ".wiz-browser/playbooks/p.toml",
      "research/playbooks/research/p.toml",
    ])
      expect(carried(gone, false), gone).toBe(false);
    expect(carried(".wiz-browser/playbooks/p.toml", true)).toBe(false);
    expect(carried("research/playbooks/research/p.toml", true)).toBe(true);
    expect(carried(".claude/settings.json", false)).toBe(true);
  });

  it("refuses only the changes a run carries, and copies exactly those", () => {
    const repo = tmpPath();
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trimEnd();
    git("init", "-q");
    write(join(repo, "src", "a.ts"), "a");
    write(join(repo, "docs", "d.md"), "d");
    write(join(repo, ".claude", "skills", "one", "SKILL.md"), "s");
    git("add", "-A");
    git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "init");
    const head = git("rev-parse", "HEAD");
    const deps = { git } as unknown as Deps;

    // Edits no run carries: docs, tests, site memory, settings.local, env files, worktrees, .wiz-browser/playbooks,
    // and research/playbooks when playbooks are off.
    write(join(repo, "docs", "d.md"), "changed");
    write(join(repo, "tests", "new.ts"), "t");
    write(join(repo, ".wiz-browser", "memory", "site.json"), "{}");
    write(join(repo, ".claude", "settings.local.json"), "{}");
    write(join(repo, ".env.local"), "S=1");
    write(join(repo, ".claude", "worktrees", "w", "x"), "x");
    write(join(repo, ".wiz-browser", "playbooks", "p.toml"), "x");
    write(join(repo, "research", "playbooks", "research", "p.toml"), "x");
    expect(cleanCommit(deps, false)).toBe(head);
    expect(() => cleanCommit(deps, true)).toThrow("Commit, stash or ignore these files first");
    rmSync(join(repo, "research", "playbooks"), { recursive: true, force: true });
    expect(cleanCommit(deps, true)).toBe(head);

    // A change a run carries stops the batch, and only that file is named.
    write(join(repo, "src", "b.ts"), "b");
    let message = "";
    try {
      cleanCommit(deps, false);
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain("src/b.ts");
    expect(message).not.toMatch(/docs|tests|settings|memory|env/);
    rmSync(join(repo, "src", "b.ts"));

    // The copy holds what the check does not refuse, and nothing else.
    write(join(repo, "research", "playbooks", "research", "p.toml"), "x");
    const run = makeRunDir(repo, null, [], undefined, true);
    try {
      const has = (name: string) => existsSync(join(run.dir, name));
      expect(has("src/a.ts")).toBe(true);
      expect(has("research/playbooks/research/p.toml")).toBe(true);
      for (const gone of [
        "docs",
        "tests",
        ".env.local",
        ".claude/settings.local.json",
        ".claude/worktrees",
        ".wiz-browser/memory",
        ".wiz-browser/playbooks",
      ])
        expect(has(gone), gone).toBe(false);
    } finally {
      run.remove();
    }
  });
});
