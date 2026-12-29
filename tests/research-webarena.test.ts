import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { lastMessage } from "../research/batch/acpx.ts";
import { webarenaSource } from "../research/batch/tasks/webarena.ts";
import type { Deps } from "../research/batch/types.ts";
import { answerOf } from "../research/webarena/answer.ts";
import { classifyTaskCohort, loadCohortIndex, parseStudiedTasksMarkdown } from "../research/webarena/cohorts.ts";
import {
  COMMANDS,
  listRunningWebArenaSites,
  maybeResetShoppingAdminBookmarks,
  prepareWebArenaSession,
  resetShoppingAdminBookmarks,
  resetSiteContainer,
  startSiteContainer,
  stopSiteContainer,
  stopUnusedSiteContainers,
  stripTaskSuppliedStartOptions,
} from "../research/webarena/commands.ts";
import { loadConfig, resolveAutoLoginTargets } from "../research/webarena/config.ts";
import {
  activeRunHarFiles,
  displayHarFile,
  materializeHar,
  newestHarFile,
  recordRunHarFile,
  uniqueHarPath,
} from "../research/webarena/har.ts";
import { writeHtmlReport } from "../research/webarena/html.ts";
import { formatReportMarkdown, summarizeRunDir } from "../research/webarena/report.ts";
import { WebArenaError } from "../research/webarena/sites.ts";
import { run as runWebArenaWizBrowser } from "../research/webarena-wiz-browser.ts";
import { UsageError } from "../src/args.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

describe("loadConfig", () => {
  test("falls back to the committed config with the public shopping_admin header login", () => {
    vi.stubEnv("WEBARENA_CONFIG", "");
    const { config, path } = loadConfig(null);
    expect(path?.endsWith(join("research", "webarena", "config.json"))).toBe(true);
    expect(config.environments.wikipedia?.urls).toEqual(["http://localhost:8888"]);
    expect(config.environments.map?.urls).toEqual(["http://localhost:3000"]);
    expect(resolveAutoLoginTargets(config, ["shopping_admin"])).toEqual([
      {
        mode: "header",
        site: "shopping_admin",
        url: "http://localhost:7780/admin",
        header: { name: "X-M2-Admin-Auto-Login", value: "admin:admin1234" },
      },
    ]);
  });

  test("WEBARENA_CONFIG overrides the committed config", () => {
    const override = join(tmpPath(), "config.json");
    writeFileSync(
      override,
      JSON.stringify({
        environments: { shopping_admin: { urls: ["http://127.0.0.1:7780/admin"], use_header_login: false } },
      }),
    );
    vi.stubEnv("WEBARENA_CONFIG", override);
    const { config, path } = loadConfig(null);
    expect(path).toBe(override);
    expect(resolveAutoLoginTargets(config, ["shopping_admin"])).toEqual([]);
  });
});

describe("stripTaskSuppliedStartOptions", () => {
  test("preserves clean start arguments without ignored flags", () => {
    const clean = ["--step", "Open home", "--value", "x", "--run"];
    expect(stripTaskSuppliedStartOptions(clean)).toEqual({
      args: clean,
      ignored: [],
    });
  });

  test("strips space-separated and =-separated --goal, --url, and --har while keeping remaining flags", () => {
    const input = [
      "--goal",
      "Custom goal",
      "--step",
      "Filter orders",
      "--url=https://example.invalid/",
      "--value",
      "pending",
      "--har",
      "custom.har",
      "--id",
      "sess-1",
      "--run",
    ];
    expect(stripTaskSuppliedStartOptions(input)).toEqual({
      args: ["--step", "Filter orders", "--value", "pending", "--id", "sess-1", "--run"],
      ignored: ["--goal", "--url", "--har"],
    });
  });

  test("strips a single empty task-supplied flag", () => {
    expect(stripTaskSuppliedStartOptions(["--goal=", "--run"])).toEqual({
      args: ["--run"],
      ignored: ["--goal"],
    });
  });
});

describe("resetShoppingAdminBookmarks", () => {
  test("deletes current ui_bookmark rows and parses ROW_COUNT", () => {
    let called: { file: string; args: string[] } | null = null;
    const result = resetShoppingAdminBookmarks({
      container: "custom_admin",
      exec: (file, args) => {
        called = { file, args };
        return "2\n";
      },
    });
    expect(called).toEqual({
      file: "docker",
      args: [
        "exec",
        "custom_admin",
        "mysql",
        "-N",
        "-B",
        "-u",
        "magentouser",
        "-pMyPassword",
        "magentodb",
        "-e",
        "DELETE FROM ui_bookmark WHERE identifier = 'current'; SELECT ROW_COUNT();",
      ],
    });
    expect(result).toEqual({ container: "custom_admin", deleted: 2 });
  });

  test("returns null and notifies onWarning when allowMissing is true and docker fails", () => {
    const warnings: string[] = [];
    const result = resetShoppingAdminBookmarks({
      container: "missing_admin",
      allowMissing: true,
      exec: () => {
        throw new Error("No such container");
      },
      onWarning: (msg) => {
        warnings.push(msg);
      },
    });
    expect(result).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("missing_admin");
    expect(warnings[0]).toContain("No such container");
  });

  test("throws WebArenaError when allowMissing is false and docker fails", () => {
    expect(() =>
      resetShoppingAdminBookmarks({
        container: "missing_admin",
        allowMissing: false,
        exec: () => {
          throw new Error("No such container");
        },
      }),
    ).toThrow(WebArenaError);
  });
});

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      out: (text: string) => {
        out.push(text);
      },
      err: (text: string) => {
        err.push(text);
      },
    },
    out,
    err,
  };
}

describe("maybeResetShoppingAdminBookmarks", () => {
  test("resets bookmarks and writes RESET_BOOKMARKS when deleted > 0", () => {
    const { io, out, err } = captureIO();
    let calls = 0;
    const result = maybeResetShoppingAdminBookmarks(["shopping_admin"], io, (opts) => {
      calls++;
      expect(opts?.allowMissing).toBe(true);
      return { container: "webarena_verified_shopping_admin", deleted: 3 };
    });
    expect(calls).toBe(1);
    expect(result).toEqual({ container: "webarena_verified_shopping_admin", deleted: 3 });
    expect(out).toEqual(["RESET_BOOKMARKS container=webarena_verified_shopping_admin deleted=3\n"]);
    expect(err).toEqual([]);
  });

  test("skips RESET_BOOKMARKS output when deleted is 0", () => {
    const { io, out, err } = captureIO();
    const result = maybeResetShoppingAdminBookmarks(["__SHOPPING_ADMIN__"], io, () => ({
      container: "webarena_verified_shopping_admin",
      deleted: 0,
    }));
    expect(result).toEqual({ container: "webarena_verified_shopping_admin", deleted: 0 });
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });

  test("emits WARNING without throwing when reset fails", () => {
    const { io, out, err } = captureIO();
    const result = maybeResetShoppingAdminBookmarks(["shopping_admin"], io, (opts) =>
      resetShoppingAdminBookmarks({
        ...opts,
        container: "missing_admin",
        exec: () => {
          throw new Error("Container not running");
        },
      }),
    );
    expect(result).toBeNull();
    expect(out).toEqual([]);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^WARNING: .*missing_admin.*Container not running\n$/);
  });

  test("does not call resetFn for non-shopping_admin sites", () => {
    const { io, out, err } = captureIO();
    let calls = 0;
    const result = maybeResetShoppingAdminBookmarks(["shopping", "reddit"], io, () => {
      calls++;
      return { container: "unexpected", deleted: 1 };
    });
    expect(calls).toBe(0);
    expect(result).toBeNull();
    expect(out).toEqual([]);
    expect(err).toEqual([]);
  });
});

describe("resetSiteContainer", () => {
  test("inherits --port and --env-ctrl-port from docker inspect and runs stop then start", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = resetSiteContainer("__SHOPPING_ADMIN__", {
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker" && args[0] === "inspect") {
          return JSON.stringify({
            "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "7780" }],
            "8877/tcp": [{ HostIp: "0.0.0.0", HostPort: "7781" }],
          });
        }
        return "";
      },
    });
    expect(result).toEqual({
      site: "shopping_admin",
      container: "webarena_verified_shopping_admin",
      port: 7780,
      envCtrlPort: 7781,
    });
    expect(calls).toEqual([
      {
        file: "docker",
        args: ["inspect", "--format", "{{json .HostConfig.PortBindings}}", "webarena_verified_shopping_admin"],
      },
      {
        file: "uvx",
        args: ["webarena-verified", "env", "stop", "--site", "shopping_admin"],
      },
      {
        file: "uvx",
        args: [
          "webarena-verified",
          "env",
          "start",
          "--site",
          "shopping_admin",
          "--port",
          "7780",
          "--env-ctrl-port",
          "7781",
        ],
      },
    ]);
  });

  test("continues without port options when docker inspect fails", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = resetSiteContainer("reddit", {
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker") throw new Error("No such object");
        return "";
      },
    });
    expect(result).toEqual({
      site: "reddit",
      container: "webarena_verified_reddit",
    });
    expect(calls).toEqual([
      {
        file: "docker",
        args: ["inspect", "--format", "{{json .HostConfig.PortBindings}}", "webarena_verified_reddit"],
      },
      {
        file: "uvx",
        args: ["webarena-verified", "env", "stop", "--site", "reddit"],
      },
      {
        file: "uvx",
        args: ["webarena-verified", "env", "start", "--site", "reddit"],
      },
    ]);
  });

  test("prefers 80/tcp over earlier non-8877/tcp port bindings such as 22/tcp", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = resetSiteContainer("shopping_admin", {
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker" && args[0] === "inspect") {
          return JSON.stringify({
            "22/tcp": [{ HostIp: "0.0.0.0", HostPort: "2222" }],
            "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "7780" }],
            "8877/tcp": [{ HostIp: "0.0.0.0", HostPort: "7781" }],
          });
        }
        return "";
      },
    });
    expect(result).toEqual({
      site: "shopping_admin",
      container: "webarena_verified_shopping_admin",
      port: 7780,
      envCtrlPort: 7781,
    });
    expect(calls[2]).toEqual({
      file: "uvx",
      args: [
        "webarena-verified",
        "env",
        "start",
        "--site",
        "shopping_admin",
        "--port",
        "7780",
        "--env-ctrl-port",
        "7781",
      ],
    });
  });

  test("falls back to config active URL port when docker inspect fails", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = resetSiteContainer("shopping_admin", {
      config: {
        environments: {
          shopping_admin: {
            urls: ["http://localhost:7780/admin", "http://localhost:7790/admin"],
            active_url_idx: 1,
          },
        },
        agent_response_file_name: "agent_response.json",
        trace_file_name: "network.har",
        eval_result_file_name: "eval_result.json",
      },
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker") throw new Error("No such object");
        return "";
      },
    });
    expect(result).toEqual({
      site: "shopping_admin",
      container: "webarena_verified_shopping_admin",
      port: 7790,
    });
    expect(calls[2]).toEqual({
      file: "uvx",
      args: ["webarena-verified", "env", "start", "--site", "shopping_admin", "--port", "7790"],
    });
  });

  test("throws WebArenaError on unknown site without invoking exec", () => {
    let called = false;
    expect(() =>
      resetSiteContainer("unknown_site", {
        exec: () => {
          called = true;
          return "";
        },
      }),
    ).toThrow(WebArenaError);
    expect(called).toBe(false);
  });

  test("throws WebArenaError when uvx env stop fails and does not invoke env start", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    expect(() =>
      resetSiteContainer("shopping", {
        exec: (file, args) => {
          calls.push({ file, args });
          if (file === "uvx" && args[2] === "stop") throw new Error("stop failed");
          return "";
        },
      }),
    ).toThrow(WebArenaError);
    expect(calls.map((c) => `${c.file}:${c.args.slice(0, 3).join(" ")}`)).toEqual([
      "docker:inspect --format {{json .HostConfig.PortBindings}}",
      "uvx:webarena-verified env stop",
    ]);
  });

  test("throws WebArenaError when uvx env start fails", () => {
    expect(() =>
      resetSiteContainer("shopping", {
        exec: (file, args) => {
          if (file === "uvx" && args[2] === "start") throw new Error("start failed");
          return "{}";
        },
      }),
    ).toThrow(WebArenaError);
  });
});

describe("startSiteContainer", () => {
  test("runs env start only, preserving ports the container already binds", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = startSiteContainer("shopping_admin", {
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker" && args[0] === "inspect") {
          return JSON.stringify({
            "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "7780" }],
            "8877/tcp": [{ HostIp: "0.0.0.0", HostPort: "7781" }],
          });
        }
        return "";
      },
    });
    expect(result).toEqual({
      site: "shopping_admin",
      container: "webarena_verified_shopping_admin",
      port: 7780,
      envCtrlPort: 7781,
    });
    expect(calls).toEqual([
      {
        file: "docker",
        args: ["inspect", "--format", "{{json .HostConfig.PortBindings}}", "webarena_verified_shopping_admin"],
      },
      {
        file: "uvx",
        args: [
          "webarena-verified",
          "env",
          "start",
          "--site",
          "shopping_admin",
          "--port",
          "7780",
          "--env-ctrl-port",
          "7781",
        ],
      },
    ]);
  });

  test("parses 8080/tcp HTTP port, 8874/tcp env-ctrl port, and /data mount for wikipedia containers", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const result = startSiteContainer("wikipedia", {
      exec: (file, args) => {
        calls.push({ file, args });
        if (file === "docker" && args[0] === "inspect" && args[2] === "{{json .HostConfig.PortBindings}}") {
          return JSON.stringify({
            "8874/tcp": [{ HostIp: "0.0.0.0", HostPort: "8889" }],
            "8080/tcp": [{ HostIp: "0.0.0.0", HostPort: "8888" }],
          });
        }
        if (file === "docker" && args[0] === "inspect" && args[2] === "{{json .Mounts}}") {
          return JSON.stringify([{ Destination: "/data", Source: "/srv/webarena/wikipedia" }]);
        }
        return "";
      },
    });
    expect(result).toEqual({
      site: "wikipedia",
      container: "webarena_verified_wikipedia",
      port: 8888,
      envCtrlPort: 8889,
      dataDir: "/srv/webarena/wikipedia",
    });
    expect(calls[2]).toEqual({
      file: "uvx",
      args: [
        "webarena-verified",
        "env",
        "start",
        "--site",
        "wikipedia",
        "--port",
        "8888",
        "--env-ctrl-port",
        "8889",
        "--data-dir",
        "/srv/webarena/wikipedia",
      ],
    });
  });

  test("resolves wikipedia --data-dir from env or config.extra and fails fast before stop/start when missing", () => {
    const startCalls: Array<{ file: string; args: string[] }> = [];
    const viaEnv = startSiteContainer("wikipedia", {
      env: { WEBARENA_WIKIPEDIA_DATA_DIR: "/data/wiki-env" },
      exec: (file, args) => {
        startCalls.push({ file, args });
        if (file === "docker") throw new Error("no container");
        return "";
      },
    });
    expect(viaEnv.dataDir).toBe("/data/wiki-env");
    expect(startCalls.at(-1)?.args).toContain("--data-dir");
    expect(startCalls.at(-1)?.args).toContain("/data/wiki-env");

    const viaExtra = startSiteContainer("wikipedia", {
      env: {},
      config: {
        environments: {
          wikipedia: { urls: ["http://localhost:8888"], extra: { data_dir: "/data/wiki-cfg" } },
        },
        agent_response_file_name: "agent_response.json",
        trace_file_name: "network.har",
        eval_result_file_name: "eval_result.json",
      },
      exec: (file) => {
        if (file === "docker") throw new Error("no container");
        return "";
      },
    });
    expect(viaExtra.dataDir).toBe("/data/wiki-cfg");

    const missingCalls: Array<{ file: string; args: string[] }> = [];
    expect(() =>
      resetSiteContainer("wikipedia", {
        env: {},
        exec: (file, args) => {
          missingCalls.push({ file, args });
          if (file === "docker") throw new Error("no container");
          return "";
        },
      }),
    ).toThrow(/requires --data-dir/);
    expect(missingCalls.some((c) => c.file === "uvx")).toBe(false);
  });

  test("throws WebArenaError on unknown site without invoking exec", () => {
    let called = false;
    expect(() =>
      startSiteContainer("unknown_site", {
        exec: () => {
          called = true;
          return "";
        },
      }),
    ).toThrow(WebArenaError);
    expect(called).toBe(false);
  });

  test("throws WebArenaError when uvx env start fails", () => {
    expect(() =>
      startSiteContainer("shopping", {
        exec: (file, args) => {
          if (file === "uvx" && args[2] === "start") throw new Error("start failed");
          return "{}";
        },
      }),
    ).toThrow(WebArenaError);
  });
});

describe("start-site command validation", () => {
  test("throws UsageError when --site is missing or extra positional args are given", async () => {
    const { io } = captureIO();
    await expect(COMMANDS["start-site"]([], io)).rejects.toThrow(UsageError);
    await expect(COMMANDS["start-site"](["--site", "shopping", "extra"], io)).rejects.toThrow(UsageError);
  });
});

describe("reset-site command validation", () => {
  test("throws UsageError when --site is missing or extra positional args are given", async () => {
    const { io } = captureIO();
    await expect(COMMANDS["reset-site"]([], io)).rejects.toThrow(UsageError);
    await expect(COMMANDS["reset-site"](["--site", "shopping", "extra"], io)).rejects.toThrow(UsageError);
  });
});

describe("writeHtmlReport", () => {
  test("shows who chose each step as the log says, claude in logs of earlier versions", () => {
    const dir = tmpPath();
    mkdirSync(join(dir, "1"));
    const step = { type: "step", attempt: 1, operation: "CLICK", action: "Search" };
    const lines = [
      { ...step, step: 1, decided_by: "claude" },
      { ...step, step: 2, decided_by: "host" },
    ];
    writeFileSync(join(dir, "1", "wiz-browser.jsonl"), lines.map((x) => `${JSON.stringify(x)}\n`).join(""));
    writeHtmlReport(dir, {
      environments: {},
      agent_response_file_name: "agent_response.json",
      trace_file_name: "network.har",
      eval_result_file_name: "eval_result.json",
    });
    const html = readFileSync(join(dir, "1", "1.html"), "utf8");
    expect(html).toContain("Chosen by: claude /");
    expect(html).toContain("Chosen by: host /");
  });
});

describe("answerOf", () => {
  test.each([
    ['{"task_type":"MUTATE","status":"SUCCESS","retrieved_data":[]}', { task_type: "MUTATE", status: "SUCCESS" }],
    [
      'Result:\n```json\n{\n  "task_type": "RETRIEVE",\n  "status": "NOT_FOUND_ERROR",\n  "retrieved_data": null\n}\n```',
      { task_type: "RETRIEVE", status: "NOT_FOUND_ERROR" },
    ],
    ['`{"task_type":"navigate","status":"success"}`', { task_type: "NAVIGATE", status: "SUCCESS" }],
    // A multi-line object with no fence, and one after prose on the same line.
    ['Final:\n{\n  "task_type": "MUTATE",\n  "status": "SUCCESS"\n}', { task_type: "MUTATE", status: "SUCCESS" }],
    ['Answer: {"task_type":"NAVIGATE","status":"SUCCESS"} (done)', { task_type: "NAVIGATE", status: "SUCCESS" }],
    // Braces and escaped quotes inside a string do not end the object early.
    ['{"task_type":"MUTATE","status":"SUCCESS","note":"a \\"} b {"}', { task_type: "MUTATE", status: "SUCCESS" }],
    // The last valid answer wins over an earlier one.
    [
      '{"task_type":"MUTATE","status":"SUCCESS"}\n{"task_type":"NAVIGATE","status":"SUCCESS"}',
      { task_type: "NAVIGATE", status: "SUCCESS" },
    ],
  ])("reads %j", (said, answer) => {
    expect(answerOf(said)).toEqual(answer);
  });

  test.each([
    "done",
    "{}",
    '{"task_type":"GUESS","status":"SUCCESS"}',
    '{"task_type":"RETRIEVE","status":"SUCCESS"}',
    // Not an answer: no task_type at the top level, or one only nested inside another object.
    '{"status":"SUCCESS","retrieved_data":["x"]}',
    'Tool output: {"result":{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["x"]}}',
    // A broken object is not read, and a fragment of it is not taken either.
    '{"task_type":"MUTATE","status":"SUCCESS",}',
    // An invalid final task_type object does not fall back to an earlier valid answer.
    '{"task_type":"MUTATE","status":"SUCCESS"}\n{"task_type":"GUESS","status":"SUCCESS"}',
    '{"task_type":"MUTATE","status":"SUCCESS"}\n{"task_type":"RETRIEVE","status":"SUCCESS"}',
    // A nested task_type inside a malformed balanced outer object is not extracted.
    '{"result":{"task_type":"RETRIEVE","status":"SUCCESS","retrieved_data":["x"]},}',
    '{bad: {"task_type":"MUTATE","status":"SUCCESS"}}',
  ])("is null for %j", (said) => {
    expect(answerOf(said)).toBeNull();
  });

  test("finds the answer in the message before a short closing line", () => {
    const message = lastMessage();
    const chunk = (messageId: string, text: string) =>
      message.add({ params: { update: { sessionUpdate: "agent_message_chunk", messageId, content: { text } } } });
    chunk("a", '{"task_type":"MUTATE",');
    chunk("a", '"status":"SUCCESS"}');
    chunk("b", "Thanks!");
    expect(message.text()).toBe("Thanks!");
    expect(answerOf(message.recent())).toEqual({ task_type: "MUTATE", status: "SUCCESS" });
  });
});

describe("webarena afterRun", () => {
  const deps = { webarenaTask: () => ({ responseFile: "agent_response.json" }) } as unknown as Deps;
  const job = webarenaSource.parse("11", new Set(["11"]), deps);

  test("writes the answer whole with mode 0600, and removes an earlier answer when this run has none", async () => {
    const out = tmpPath();
    await webarenaSource.load?.(job, deps);
    const path = join(out, "11", "agent_response.json");
    webarenaSource.afterRun?.(job, out, 'Done.\n{"task_type":"MUTATE","status":"SUCCESS"}');
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ task_type: "MUTATE", status: "SUCCESS" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(out, "11"))).toEqual(["agent_response.json"]);
    expect(webarenaSource.afterRun?.(job, out, "no answer here")).toEqual({ answered: false });
    expect(existsSync(path)).toBe(false);
  });
});

describe("per-run HAR files", () => {
  test("uniqueHarPath stays in the task folder with a run-unique network name", () => {
    const dir = tmpPath();
    const first = uniqueHarPath(dir, "network.har");
    const second = uniqueHarPath(dir, "network.har");
    expect(first.startsWith(dir)).toBe(true);
    expect(first).not.toBe(second);
    expect(first).toMatch(/\/network-[^/]+\.har$/);
  });

  test("materializeHar copies the newest per-run file by start timestamp onto the canonical trace name with mode 0600", () => {
    const dir = tmpPath();
    const olderStart = join(dir, "network-20260101-000000-aaaaaa.har");
    const newerStart = join(dir, "network-20260101-000001-bbbbbb.har");
    writeFileSync(olderStart, "old");
    writeFileSync(newerStart, "new");
    // Simulate an older run flushed later (e.g. by session-reaper 30 min later): newer start timestamp still wins.
    utimesSync(newerStart, new Date("2026-01-01T00:00:02Z"), new Date("2026-01-01T00:00:02Z"));
    utimesSync(olderStart, new Date("2026-01-01T00:30:00Z"), new Date("2026-01-01T00:30:00Z"));
    expect(newestHarFile(dir, "network.har")).toBe(newerStart);
    expect(materializeHar(dir, "network.har")).toBe(join(dir, "network.har"));
    expect(readFileSync(join(dir, "network.har"), "utf8")).toBe("new");
    expect(statSync(join(dir, "network.har")).mode & 0o777).toBe(0o600);
    // Even if canonical network.har exists with a newer mtime, the per-run file wins.
    utimesSync(join(dir, "network.har"), new Date("2026-01-01T01:00:00Z"), new Date("2026-01-01T01:00:00Z"));
    expect(newestHarFile(dir, "network.har")).toBe(newerStart);
    // The newest per-run file is copied again, so a canonical file with a newer mtime does not replace it.
    expect(materializeHar(dir, "network.har")).toBe(join(dir, "network.har"));
    expect(readFileSync(join(dir, "network.har"), "utf8")).toBe("new");
    expect(materializeHar(tmpPath(), "network.har")).toBe(null);

    // Legacy folder with only canonical network.har still falls back to it.
    const legacyDir = tmpPath();
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "network.har"), "legacy");
    expect(newestHarFile(legacyDir, "network.har")).toBe(join(legacyDir, "network.har"));

    // Non-timestamped files like network-backup.har must not beat canonical network.har.
    const backupDir = tmpPath();
    mkdirSync(backupDir, { recursive: true });
    writeFileSync(join(backupDir, "network.har"), "canonical");
    writeFileSync(join(backupDir, "network-backup.har"), "backup");
    utimesSync(
      join(backupDir, "network-backup.har"),
      new Date("2026-01-01T02:00:00Z"),
      new Date("2026-01-01T02:00:00Z"),
    );
    expect(newestHarFile(backupDir, "network.har")).toBe(join(backupDir, "network.har"));

    // uniqueHarPath formats UTC timestamps deterministically regardless of local timezone, and materializeHar leaves no temp files.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-01T01:30:45.678Z"));
      const utcPath = uniqueHarPath(backupDir, "network.har");
      expect(utcPath).toMatch(/\/network-20261101T013045-678-[0-9a-f]{6}\.har$/);
      writeFileSync(utcPath, "utc-run");
      expect(materializeHar(backupDir, "network.har")).toBe(join(backupDir, "network.har"));
      expect(readFileSync(join(backupDir, "network.har"), "utf8")).toBe("utc-run");
      expect(statSync(join(backupDir, "network.har")).mode & 0o777).toBe(0o600);
      expect(readdirSync(backupDir).some((n) => n.includes(".tmp-"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("materializeHar merges multiple HARs recorded in the same run_id and ignores stale manifests", () => {
    const dir = tmpPath();
    mkdirSync(dir, { recursive: true });
    const har1 = join(dir, "network-20260101T000001-000-aaaaaa.har");
    const har2 = join(dir, "network-20260101T000002-000-bbbbbb.har");
    const har3 = join(dir, "network-20260101T000003-000-cccccc.har");
    const makeHar = (url: string, pageId: string) =>
      JSON.stringify({
        log: {
          version: "1.2",
          pages: [{ id: pageId, title: pageId }],
          entries: [{ request: { method: "POST", url }, response: { status: 200 } }],
        },
      });
    writeFileSync(har1, makeHar("http://shop.test/step1", "page_1"));
    writeFileSync(har2, makeHar("http://shop.test/step2", "page_2"));
    recordRunHarFile(dir, "run-A", har1);
    recordRunHarFile(dir, "run-A", har2);

    expect(activeRunHarFiles(dir, "network.har")).toEqual([har1, har2]);
    const canonical = join(dir, "network.har");
    expect(materializeHar(dir, "network.har")).toBe(canonical);
    expect(displayHarFile(dir, "network.har")).toBe(canonical);
    const merged = JSON.parse(readFileSync(canonical, "utf8")) as {
      log: { entries: { request: { url: string } }[]; pages: { id: string }[] };
    };
    expect(merged.log.entries.map((e) => e.request.url)).toEqual(["http://shop.test/step1", "http://shop.test/step2"]);
    expect(merged.log.pages.map((p) => p.id)).toEqual(["page_1", "page_2"]);

    // A newer HAR from an unrecorded CLI rerun supersedes the stale run-A manifest without merging old entries.
    writeFileSync(har3, makeHar("http://shop.test/rerun", "page_3"));
    expect(activeRunHarFiles(dir, "network.har")).toEqual([har3]);
    materializeHar(dir, "network.har");
    const rerun = JSON.parse(readFileSync(canonical, "utf8")) as {
      log: { entries: { request: { url: string } }[] };
    };
    expect(rerun.log.entries.map((e) => e.request.url)).toEqual(["http://shop.test/rerun"]);

    // Starting a new run_id replaces the old manifest instead of accumulating across runs.
    recordRunHarFile(dir, "run-B", har3);
    expect(activeRunHarFiles(dir, "network.har")).toEqual([har3]);
    expect(displayHarFile(dir, "network.har")).toBe(har3);
  });

  test("summarizeRunDir and writeHtmlReport resolve per-run HAR paths and render page_closed events", () => {
    const outDir = tmpPath();
    const taskDir = join(outDir, "12");
    mkdirSync(taskDir, { recursive: true });
    const perRunHar = join(taskDir, "network-20261215T110000-123-abcdef.har");
    writeFileSync(perRunHar, "{}");
    writeFileSync(
      join(taskDir, "wiz-browser.jsonl"),
      [
        JSON.stringify({ type: "run_start", goal: "Close test" }),
        JSON.stringify({ type: "page_closed", url: "https://shop.test/done", remaining_tabs: 0 }),
        JSON.stringify({ type: "run_end", status: "closed_by_page", reason: "Page closed itself", attempts: 1 }),
      ].join("\n"),
    );
    const { config } = loadConfig(null);
    const summary = summarizeRunDir(outDir, config);
    expect(summary.tasks[0]?.har_path).toBe(perRunHar);
    expect(summary.tasks[0]?.status).toBe("closed_by_page");

    writeHtmlReport(outDir, config);
    const taskHtml = readFileSync(join(taskDir, "12.html"), "utf8");
    expect(taskHtml).toContain("network-20261215T110000-123-abcdef.har");
    expect(taskHtml).toContain("Page closed itself: https://shop.test/done (remaining tabs: 0)");
  });

  test("reverse-order finish/abandoned close keeps the newest per-run HAR instead of reverting to older meta.har_file_name", async () => {
    const outDir = tmpPath();
    const taskDir = join(outDir, "15");
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    const olderHar = "network-20261215T100000-000-aaaaaa.har";
    const newerHar = "network-20261215T110000-000-bbbbbb.har";
    writeFileSync(join(taskDir, olderHar), "older-har");
    writeFileSync(join(taskDir, newerHar), "newer-har");
    writeFileSync(join(taskDir, "network.har"), "newer-har");

    const seedWaSession = (id: string, harFileName: string) => {
      session.use(id);
      session.save(
        {
          id,
          engine: "chrome",
          start_url: "http://127.0.0.1:7780/",
          page: { url: "http://127.0.0.1:7780/", title: "WA", text: "ok", w: 1280, h: 720, actions: [] },
          plan: { goal: "WA", steps: [], values: [], notes: [], attempt: 1 },
          history: [],
          decisions: 0,
          max_attempts: 2,
          max_actions: 30,
          max_decisions: 60,
          log: join(taskDir, "wiz-browser.jsonl"),
          meta: {
            webarena: {
              task_id: 15,
              out_dir: outDir,
              task_dir: taskDir,
              sites: ["shopping"],
              start_urls: ["http://127.0.0.1:7780/"],
              config_path: null,
              agent_response_file_name: "agent_response.json",
              eval_result_file_name: "eval_result.json",
              trace_file_name: "network.har",
              har_file_name: harFileName,
            },
          },
        },
        id,
      );
    };

    const { io } = captureIO();
    seedWaSession("old-abandoned", olderHar);
    expect(await COMMANDS.finish(["--id", "old-abandoned", "--status", "abandoned"], io)).toBe(0);
    expect(readFileSync(join(taskDir, "network.har"), "utf8")).toBe("newer-har");

    seedWaSession("old-finish", olderHar);
    expect(await COMMANDS.finish(["--id", "old-finish", "--task-type", "NAVIGATE", "--wa-status", "SUCCESS"], io)).toBe(
      0,
    );
    expect(readFileSync(join(taskDir, "network.har"), "utf8")).toBe("newer-har");
  });

  test("research CLI wrappers format SessionError cleanly without stack trace", () => {
    for (const entry of ["research/wiz-browser.ts", "research/webarena-wiz-browser.ts"]) {
      const res = spawnSync(process.execPath, [entry, "finish", "--id", "bad/id"], {
        encoding: "utf8",
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Expected --id");
      expect(res.stderr).not.toContain("\n    at ");
    }
  });

  test("Round 3 hardening: 0600 overwrite enforcement, startStampKey suffix boundary, and webarena-wiz-browser finish & stale-HAR protection", async () => {
    const outDir = tmpPath();
    const taskDir = join(outDir, "15");
    mkdirSync(taskDir, { recursive: true });

    // 1. Pre-existing 0644 files are tightened to 0600 on overwrite/legacy canonical materializeHar.
    const metaPath = join(outDir, "run_meta.json");
    const responsePath = join(taskDir, "agent_response.json");
    const legacyHar = join(taskDir, "network.har");
    writeFileSync(metaPath, "{}", { mode: 0o644 });
    chmodSync(metaPath, 0o644);
    writeFileSync(responsePath, "{}", { mode: 0o644 });
    chmodSync(responsePath, 0o644);
    writeFileSync(legacyHar, "legacy", { mode: 0o644 });
    chmodSync(legacyHar, 0o644);

    expect(materializeHar(taskDir, "network.har")).toBe(legacyHar);
    expect(statSync(legacyHar).mode & 0o777).toBe(0o600);

    // 2. startStampKey does not misread leading 3 digits of a 6-hex legacy suffix as milliseconds.
    const noMsWithDigits = join(taskDir, "network-20261215T010203-999abc.har");
    const withMs = join(taskDir, "network-20261215T010203-100-abcdef.har");
    writeFileSync(noMsWithDigits, "no-ms");
    writeFileSync(withMs, "with-ms");
    expect(newestHarFile(taskDir, "network.har")).toBe(withMs);

    // 3. COMMANDS.finish overwrites pre-existing 0644 agent_response.json with 0600 mode.
    const datasetPath = join(tmpPath(), "dataset.json");
    const configPath = join(tmpPath(), "config.json");
    writeFileSync(
      datasetPath,
      JSON.stringify([
        {
          task_id: 15,
          sites: ["shopping"],
          start_urls: ["http://127.0.0.1:7780/"],
          intent: "Check",
          intent_template_id: 1,
          eval: [],
        },
      ]),
    );
    writeFileSync(configPath, JSON.stringify({ environments: { shopping: { urls: ["http://127.0.0.1:7780/"] } } }));
    vi.stubEnv("WEBARENA_DATASET", datasetPath);
    vi.stubEnv("WEBARENA_CONFIG", configPath);

    prepareWebArenaSession("15", outDir, { dataset: datasetPath, config: configPath, io: captureIO().io });
    expect(statSync(metaPath).mode & 0o777).toBe(0o600);

    session.use("wa-perm-test");
    session.save(
      {
        id: "wa-perm-test",
        engine: "chrome",
        start_url: "http://127.0.0.1:7780/",
        page: { url: "http://127.0.0.1:7780/", title: "WA", text: "ok", w: 1280, h: 720, actions: [] },
        plan: { goal: "WA", steps: [], values: [], notes: [], attempt: 1 },
        history: [],
        decisions: 0,
        max_attempts: 2,
        max_actions: 30,
        max_decisions: 60,
        log: join(taskDir, "wiz-browser.jsonl"),
        meta: {
          webarena: {
            task_id: 15,
            out_dir: outDir,
            task_dir: taskDir,
            sites: ["shopping"],
            start_urls: ["http://127.0.0.1:7780/"],
            config_path: configPath,
            agent_response_file_name: "agent_response.json",
            eval_result_file_name: "eval_result.json",
            trace_file_name: "network.har",
            har_file_name: "network-20261215T010203-100-abcdef.har",
          },
        },
      },
      "wa-perm-test",
    );
    const { io } = captureIO();
    expect(
      await COMMANDS.finish(["--id", "wa-perm-test", "--task-type", "NAVIGATE", "--wa-status", "SUCCESS"], io),
    ).toBe(0);
    expect(statSync(responsePath).mode & 0o777).toBe(0o600);
    expect(statSync(metaPath).mode & 0o777).toBe(0o600);

    // 4. research/webarena-wiz-browser.ts `finish` translates cleanly to `session close` and materializes HAR.
    writeFileSync(legacyHar, "stale");
    const newerHar = join(taskDir, "network-20261215T020000-000-111111.har");
    writeFileSync(newerHar, "from-finish-cli");
    session.use("wa-finish-cli");
    session.save(
      {
        id: "wa-finish-cli",
        engine: "chrome",
        start_url: "http://127.0.0.1:7780/",
        page: { url: "http://127.0.0.1:7780/", title: "WA", text: "ok", w: 1280, h: 720, actions: [] },
        plan: { goal: "WA", steps: [], values: [], notes: [], attempt: 1 },
        history: [],
        decisions: 0,
        max_attempts: 2,
        max_actions: 30,
        max_decisions: 60,
        log: join(taskDir, "wiz-browser.jsonl"),
        meta: {
          webarena: {
            task_id: 15,
            out_dir: outDir,
            task_dir: taskDir,
            sites: ["shopping"],
            start_urls: ["http://127.0.0.1:7780/"],
            config_path: configPath,
            agent_response_file_name: "agent_response.json",
            eval_result_file_name: "eval_result.json",
            trace_file_name: "network.har",
            har_file_name: "network-20261215T020000-000-111111.har",
          },
        },
      },
      "wa-finish-cli",
    );
    expect(await runWebArenaWizBrowser(["finish", "--id", "wa-finish-cli", "--status", "abandoned"], io)).toBe(0);
    expect(readFileSync(legacyHar, "utf8")).toBe("from-finish-cli");

    // 5. Failed new-session do --close (missing TYPESAFE_API_KEY) does NOT overwrite canonical network.har with stale HAR.
    writeFileSync(legacyHar, "keep-untouched");
    const staleInTask = join(taskDir, "network-20261215T030000-000-222222.har");
    writeFileSync(staleInTask, "stale-earlier-run");
    vi.stubEnv("TYPESAFE_API_KEY", "");
    vi.stubEnv("WIZ_BROWSER_WEBARENA_TASK", "15");
    vi.stubEnv("WIZ_BROWSER_WEBARENA_OUT", outDir);
    await expect(runWebArenaWizBrowser(["do", "--id", "wa-fail-start", "--close"], io)).rejects.toThrow(
      /TYPESAFE_API_KEY/,
    );
    expect(readFileSync(legacyHar, "utf8")).toBe("keep-untouched");
    expect(existsSync(legacyHar)).toBe(true);
  });

  test("listRunningWebArenaSites, stopSiteContainer, and stopUnusedSiteContainers manage site containers", () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    const exec = (file: string, args: string[]) => {
      calls.push({ file, args });
      if (file === "docker" && args[0] === "ps") {
        return "webarena_verified_shopping\nother_container\nwebarena_verified_gitlab\nwebarena_verified_unknown\n";
      }
      return "";
    };

    expect(listRunningWebArenaSites({ exec })).toEqual(["shopping", "gitlab"]);

    const single = stopSiteContainer("REDDIT", { exec });
    expect(single).toEqual({ site: "reddit", container: "webarena_verified_reddit" });
    expect(calls.at(-1)).toEqual({ file: "uvx", args: ["webarena-verified", "env", "stop", "--site", "reddit"] });

    calls.length = 0;
    const stopped = stopUnusedSiteContainers(["gitlab"], { exec });
    expect(stopped).toEqual([{ site: "shopping", container: "webarena_verified_shopping" }]);
    expect(calls).toEqual([
      { file: "docker", args: ["ps", "--format", "{{.Names}}"] },
      { file: "uvx", args: ["webarena-verified", "env", "stop", "--site", "shopping"] },
    ]);

    expect(() => stopSiteContainer("nonexistent", { exec })).toThrow(WebArenaError);
  });

  test("cohorts classify excluded, studied (by task or template), and unseen tasks in reports", () => {
    const studiedMd = [
      "# Tasks whose expected answer was read",
      "| Date | Task | Intent template | Change |",
      "|---|---|---|---|",
      "| 2026-12-13 | 2 | 279 | rank kinds |",
      "| 2026-12-13 | 423 | 237 | none yet |",
      "",
      "## Left out of improvement targets",
      "| Date | Task | Reason |",
      "|---|---|---|",
      "| 2026-12-13 | 423 | ungradable |",
    ].join("\n");
    const parsed = parseStudiedTasksMarkdown(studiedMd);
    expect([...parsed.studiedTasks]).toEqual([2, 423]);
    expect([...parsed.studiedTemplates]).toEqual([279, 237]);
    expect([...parsed.excludedTasks]).toEqual([423]);

    const index = {
      ...parsed,
      templateByTask: new Map<number, number>([
        [2, 279],
        [7, 279], // same template as studied task 2 -> studied
        [423, 237], // in both studied and excluded -> excluded takes precedence
        [431, 145], // unseen
      ]),
    };
    expect(classifyTaskCohort(2, index)).toEqual({ cohort: "studied", intent_template_id: 279 });
    expect(classifyTaskCohort(7, index)).toEqual({ cohort: "studied", intent_template_id: 279 });
    expect(classifyTaskCohort(423, index)).toEqual({ cohort: "excluded", intent_template_id: 237 });
    expect(classifyTaskCohort(431, index)).toEqual({ cohort: "unseen", intent_template_id: 145 });

    const outDir = tmpPath();
    for (const [id, score, status] of [
      [7, 1, "success"],
      [423, 0, "failure"],
      [431, 1, "success"],
    ] as const) {
      const dir = join(outDir, String(id));
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "wiz-browser.jsonl"),
        `${JSON.stringify({ type: "run_end", status: "done", attempts: 1 })}\n`,
      );
      writeFileSync(join(dir, "agent_response.json"), JSON.stringify({ task_type: "MUTATE", status: "SUCCESS" }));
      writeFileSync(join(dir, "eval_result.json"), JSON.stringify({ score, status }));
    }
    const { config } = loadConfig(null);
    const report = summarizeRunDir(outDir, config, { cohorts: index });
    expect(report.by_cohort.unseen).toEqual({ total: 1, evaluated: 1, success: 1, failure: 0, error: 0 });
    expect(report.by_cohort.studied).toEqual({ total: 1, evaluated: 1, success: 1, failure: 0, error: 0 });
    expect(report.by_cohort.excluded).toEqual({ total: 1, evaluated: 1, success: 0, failure: 1, error: 0 });
    const md = formatReportMarkdown(report);
    expect(md).toContain(
      "- **cohorts (studied-tasks.md)**: unseen=1/1 (100.0%, total=1) / studied=1/1 (100.0%, total=1) / excluded=0/1 (0.0%, total=1)",
    );
    expect(md).toContain("| cohort | total | evaluated | success | failure | error | rate |");
    expect(md).toContain("| 431 | `unseen` |");
    expect(md).toContain("| 7 | `studied` |");
    expect(md).toContain("| 423 | `excluded` |");

    // Default repository studied-tasks.md parses cleanly with known excluded tasks.
    const repoIndex = loadCohortIndex({});
    expect(repoIndex?.excludedTasks.has(423)).toBe(true);
    expect(repoIndex?.excludedTasks.has(676)).toBe(true);
    expect(repoIndex?.studiedTemplates.has(279)).toBe(true);
  });
});
