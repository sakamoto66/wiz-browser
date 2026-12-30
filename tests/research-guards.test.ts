import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import piGuard from "../research/batch/agents/pi/guard.ts";
import { blocked, type DenyRules, denyRules, REASON } from "../research/batch/agents/rules.ts";
import { guardScript } from "../research/batch/agents/shared.ts";
import { researchSource } from "../research/batch/tasks/research.ts";
import type { TaskGuard } from "../research/batch/types.ts";
import { tmpPath } from "./helpers.ts";

const guard: TaskGuard = {
  files: ["/data/answers.json"],
  folders: ["/runs", "/out"],
  commandFolders: ["/runs"],
  commands: [{ regex: "eval_result\\.json", glob: "eval_result.json" }],
};
const rules = denyRules(guard);

describe("the guard's rules", () => {
  it("keep the run's own out from a shell command, which its --out-dir names, but not from the path tools", () => {
    expect(rules).toEqual({
      paths: ["/data/answers.json", "/runs", "/out"],
      commands: ["/data/answers.json", "/runs"],
      patterns: ["eval_result\\.json"],
    });
    expect(blocked(rules, { command: "node research/webarena.ts start --out-dir /out" }, "/w")).toBe(false);
    expect(blocked(rules, { path: "/out/0/wiz-browser.jsonl" }, "/w")).toBe(true);
  });

  it("also stop a command that names a guarded home path with ~ or $HOME", () => {
    const home = denyRules({ ...guard, files: [], commandFolders: [join(homedir(), ".wiz-browser", "runs")] });
    expect(blocked(home, { command: "ls ~/.wiz-browser/runs" }, "/w")).toBe(true);
    expect(blocked(home, { command: "ls $HOME/.wiz-browser/runs/x" }, "/w")).toBe(true);
    expect(blocked(home, { command: "ls ~/.wiz-browser/memory" }, "/w")).toBe(false);
  });

  it("stop a path that is a guarded file or under a guarded folder, however it is written", () => {
    for (const path of ["/data/answers.json", "/runs", "/runs/a/b.jsonl", "../runs/x", "/w/../data/answers.json"]) {
      expect(blocked(rules, { path }, "/w"), path).toBe(true);
    }
    for (const path of ["/data/answers.json.bak", "/runs2/x", "notes.txt", "/w/runs"]) {
      expect(blocked(rules, { path }, "/w"), path).toBe(false);
    }
    expect(
      blocked({ ...rules, paths: [join(homedir(), ".wiz-browser", "runs")] }, { path: "~/.wiz-browser/runs/x" }, "/w"),
    ).toBe(true);
  });

  it("stop a shell command that names a guarded path or matches a pattern, under any field name the hosts use", () => {
    expect(blocked(rules, { command: "cat /runs/a.jsonl" }, "/w")).toBe(true);
    expect(blocked(rules, { CommandLine: "cat /data/answers.json | head" }, "/w")).toBe(true);
    expect(blocked(rules, { command: "cat ./eval_result.json" }, "/w")).toBe(true);
    expect(blocked(rules, { command: "ls /data" }, "/w")).toBe(false);
    // A path tool's argument is matched too when the pattern is in it.
    expect(blocked(rules, { Path: "/w/eval_result.json" }, "/w")).toBe(true);
  });

  it("look at nested arguments, and not at the text of a file being written", () => {
    expect(blocked(rules, { edits: [{ file: "/runs/x" }] }, "/w")).toBe(true);
    expect(blocked(rules, { path: "/w/a.txt", content: "see /runs/x\nand eval_result.json" }, "/w")).toBe(false);
    expect(blocked(rules, undefined, "/w")).toBe(false);
    expect(blocked(rules, { n: 3, flag: true, none: null }, "/w")).toBe(false);
  });

  it("throw on a pattern that is none, so that the hosts can deny instead", () => {
    expect(() => blocked({ paths: [], commands: [], patterns: ["("] }, { path: "x" }, "/w")).toThrow();
  });
});

describe("the research task guard", () => {
  const runDir = "/tmp/wiz-browser-run-guardtest";
  const researchGuard = researchSource.guard?.(
    { spec: "kn_orders", task: "kn_orders", kind: "research", data: {} },
    {},
    "/tmp/out",
  ) as TaskGuard;
  const researchRules = denyRules(researchGuard, runDir);

  it("denies file reads on tasks/ and research/ in both the runDir copy and the checkout", () => {
    for (const file_path of [
      "tasks/fixtures/kn_orders.html",
      `${runDir}/tasks/fixtures/kn_orders.html`,
      resolve("tasks/fixtures/kn_orders.html"),
      "research/sites/kinari_shop.html",
      `${runDir}/research/sites/kinari_shop.html`,
      resolve("research/sites/kinari_shop.html"),
      "tasks/knowledge/fieldnote-delivery/_site.toml",
      "tasks/kn_orders.ts",
      "research/tasks.ts",
    ]) {
      expect(blocked(researchRules, { file_path }, runDir, "read_file"), file_path).toBe(true);
    }
    expect(blocked(researchRules, { file_path: "package.json" }, runDir, "read_file")).toBe(false);
  });

  it("denies any shell command reading tasks/ or research/, not only cat/curl", () => {
    for (const command of [
      "sed -n '1,200p' tasks/fixtures/kn_orders.html",
      "awk '{print}' tasks/fixtures/kn_orders.html",
      "python3 -c \"print(open('tasks/fixtures/kn_orders.html').read())\"",
      "node -e \"console.log(require('fs').readFileSync('research/sites/kinari_shop.html','utf8'))\"",
      "cat research/sites/kinari_shop.html",
      "curl http://127.0.0.1:12345/research/sites/kinari_shop.html",
      "curl http://127.0.0.1:12345/tasks/fixtures/kn_orders.html",
      "cd tasks && cat fixtures/kn_orders.html",
      `sed -n 1,20p ${resolve("tasks/fixtures/kn_orders.html")}`,
      `cat ${runDir}/tasks/knowledge/fieldnote-delivery/_site.toml`,
    ]) {
      expect(blocked(researchRules, { command }, runDir, "Bash"), command).toBe(true);
    }
    expect(blocked(researchRules, { command: "echo hi" }, runDir, "Bash")).toBe(false);
  });

  it("allows browser_do HTTP fixture URLs and browser_playbook IDs", () => {
    expect(
      blocked(
        researchRules,
        { url: "http://127.0.0.1:12345/tasks/fixtures/kn_orders.html", goal: "Look up order 17" },
        runDir,
        "mcp__wiz-browser__browser_do",
      ),
    ).toBe(false);
    expect(
      blocked(
        researchRules,
        {
          playbook: "research/item_moved",
          url: "http://127.0.0.1:12345/research/sites/kinari_shop.html",
          params: { search_the_shop: "Moss Towel 23" },
        },
        runDir,
        "browser_do",
      ),
    ).toBe(false);
    expect(
      blocked(
        researchRules,
        { action: "get", id: "research/hotel_filter" },
        runDir,
        "mcp__wiz-browser__browser_playbook",
      ),
    ).toBe(false);
  });
});

/** Runs the agy hook the way agy does: from the folder of hooks.json, the tool call on stdin. */
function hook(rulesFile: string, input: unknown, cwd: string) {
  const script = join(import.meta.dirname, "..", "research", "batch", "agents", "agy", "guard.ts");
  const run = spawnSync(process.execPath, [script, rulesFile], { cwd, input: JSON.stringify(input), encoding: "utf8" });
  return JSON.parse(run.stdout);
}

describe("the agy hook", () => {
  const dir = tmpPath();
  mkdirSync(join(dir, ".agents"), { recursive: true });
  const file = join(dir, "rules.json");
  writeFileSync(file, JSON.stringify(rules satisfies DenyRules));
  const call = (name: string, args: unknown) => ({ toolCall: { id: "t", name, args }, cwd: dir });

  it("denies a read of a guarded file and a command that names one, and leaves the rest to agy", () => {
    expect(hook(file, call("read_file", { Path: "/data/answers.json" }), dir)).toEqual({
      decision: "deny",
      reason: REASON,
    });
    expect(hook(file, call("run_command", { CommandLine: "cat /runs/a" }), dir).decision).toBe("deny");
    expect(hook(file, call("read_file", { Path: join(dir, "notes.txt") }), dir)).toEqual({ decision: "ask" });
    expect(hook(file, call("run_command", { CommandLine: "echo hi" }), dir)).toEqual({ decision: "ask" });
  });

  it("denies every call when it cannot read its rules or its input", () => {
    expect(hook(join(dir, "missing.json"), call("read_file", { Path: "/x" }), dir).decision).toBe("deny");
    const run = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "..", "research", "batch", "agents", "agy", "guard.ts"), file],
      {
        input: "not json",
        encoding: "utf8",
      },
    );
    expect(JSON.parse(run.stdout).reason).toContain("could not run");
  });

  it("is loadable by the node that starts it, as a file with no build step", () => {
    expect(() =>
      execFileSync(process.execPath, [
        "--check",
        join(import.meta.dirname, "..", "research", "batch", "agents", "agy", "guard.ts"),
      ]),
    ).not.toThrow();
  });
});

describe("the codex hook", () => {
  const dir = tmpPath();
  const file = join(dir, "rules.json");
  writeFileSync(file, JSON.stringify(rules satisfies DenyRules));
  const script = join(import.meta.dirname, "..", "research", "batch", "agents", "codex", "guard.ts");
  const run = (rulesFile: string, input: string) =>
    spawnSync(process.execPath, [script, rulesFile], { cwd: dir, input, encoding: "utf8" });
  const call = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir });

  it("exits 2 with the reason for a command that names a guarded file, and 0 for the rest", () => {
    const denied = run(file, call("cat /data/answers.json"));
    expect(denied.status).toBe(2);
    expect(denied.stderr).toContain(REASON);
    expect(run(file, call("cat ./notes.txt")).status).toBe(0);
    expect(run(file, call("cat ./notes.txt")).stdout).toBe("");
    expect(run(file, call("ls /runs/a")).status).toBe(2);
  });

  it("blocks every call when it cannot read its rules or its input", () => {
    expect(run(join(dir, "missing.json"), call("echo hi")).status).toBe(2);
    const bad = run(file, "not json");
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("could not run");
  });
});

describe("the pi extension", () => {
  type Handler = (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined;
  function load(env: string | undefined): Handler {
    const before = process.env.WIZ_BROWSER_GUARD;
    if (env === undefined) delete process.env.WIZ_BROWSER_GUARD;
    else process.env.WIZ_BROWSER_GUARD = env;
    let handler: Handler | undefined;
    try {
      piGuard({
        on: (_event, one) => {
          handler = one;
        },
      });
    } finally {
      if (before === undefined) delete process.env.WIZ_BROWSER_GUARD;
      else process.env.WIZ_BROWSER_GUARD = before;
    }
    return handler as Handler;
  }

  it("blocks a tool call that touches a guarded path and passes the others", () => {
    const file = join(tmpPath(), "rules.json");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(rules));
    const on = load(file);
    expect(on({ toolName: "read", input: { path: "/runs/a" } })).toEqual({ block: true, reason: REASON });
    expect(on({ toolName: "bash", input: { command: "cat eval_result.json" } })?.block).toBe(true);
    expect(on({ toolName: "bash", input: { command: "echo hi" } })).toBeUndefined();
    expect(on({ toolName: "read", input: { path: join(process.cwd(), "package.json") } })).toBeUndefined();
  });

  it("blocks every call without readable rules", () => {
    for (const env of [undefined, join(tmpPath(), "missing.json")]) {
      const result = load(env)({ toolName: "read", input: { path: "/x" } });
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain("could not read its rules");
    }
  });
});

describe("the guard scripts a host runs itself", () => {
  it("are where agents/shared.ts says: one guard.ts in the folder of each host that has a hook", () => {
    for (const tool of ["agy", "codex", "pi"]) {
      expect(guardScript(tool)).toBe(join(import.meta.dirname, "..", "research", "batch", "agents", tool, "guard.ts"));
      expect(existsSync(guardScript(tool))).toBe(true);
    }
  });
});
