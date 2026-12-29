/** research/batch.ts --remote with a fake cloud and receiver: no session, no tunnel, no Docker. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionOf } from "../research/batch/remote/claude-cloud.ts";
import { receiver } from "../research/batch/remote/collector.ts";
import { batch, type Deps } from "../research/batch.ts";

const HEAD = "a".repeat(40);
const temp = () => mkdtempSync(join(tmpdir(), "batch-remote-test-"));

/** An archive as worker.sh sends it: one line and one folder per task, plus what the test adds. */
function archive(tasks: string[], extra: (dir: string) => void = () => {}, commit = HEAD): string {
  const dir = temp();
  const rows = tasks.map((task) => ({
    agent: "claude",
    task,
    n: 1,
    profile: "lean",
    model: "sonnet",
    commit,
    status: "done",
    end_reason: "run_end",
    usage: { totalTokens: 10 },
    home: `/remote/homes/${task}`,
  }));
  writeFileSync(join(dir, "results.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  writeFileSync(join(dir, "worker.status"), "0\n");
  for (const task of tasks) {
    const id = task.slice("webarena_".length);
    mkdirSync(join(dir, id));
    writeFileSync(join(dir, id, "wiz-browser.jsonl"), "{}\n");
  }
  extra(dir);
  const file = join(temp(), "worker.tar.gz");
  execFileSync("tar", ["-czf", file, "-C", dir, "."]);
  return file;
}

interface Fake {
  deps: Deps;
  lines: string[];
  prompts: string[];
}

/** A cloud where each launched session answers with what `answer` makes of the tasks its prompt names. */
function fake(answer: (tasks: string[], worker: number) => string | null, over: Partial<Deps> = {}): Fake {
  const lines: string[] = [];
  const prompts: string[] = [];
  const sent = new Map<string, string>();
  let time = 0;
  const deps = {
    registry: () => join(temp(), "batches.db"),
    env: {},
    defaultAgent: () => "claude",
    parentModel: () => null,
    webarenaIds: () => [1, 2, 3],
    webarenaTask: () => ({ intent: "x", startUrls: ["http://x"], dataset: "d", config: null, responseFile: "r.json" }),
    webarenaTaskSites: (id: number) => (id === 3 ? ["gitlab"] : ["shopping_admin"]),
    webarena: (args: string[]) => args[0],
    which: (command: string) => `/bin/${command}`,
    git: (...args: string[]) => {
      if (args[0] === "status") return "";
      if (args.includes("--abbrev-ref")) return "feat/x";
      return args[0] === "rev-parse" ? HEAD : "";
    },
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    out: (text: string) => lines.push(text),
    openCollector: async () => ({
      url: "https://x.trycloudflare.com/token",
      received: (name: string) => sent.get(name) ?? null,
      close: () => {},
    }),
    launchCloud: async (prompt: string) => {
      prompts.push(prompt);
      const name = /worker\.sh '([^']+)'/.exec(prompt)?.[1] as string;
      const tasks = (/'--tasks' '([^']+)'/.exec(prompt)?.[1] ?? "").split(",").map((spec) => spec.replace("/", "_"));
      const file = answer(tasks, prompts.length);
      if (file) sent.set(name, file);
      return { id: `session_${prompts.length}`, url: `https://claude.ai/code/session_${prompts.length}` };
    },
    ...over,
  } as unknown as Deps;
  return { deps, lines, prompts };
}

const argv = (out: string, ...more: string[]) => [
  "--webarena",
  "1,2",
  "--model",
  "sonnet",
  "--remote",
  "claude-cloud",
  "--workers",
  "2",
  "--out",
  out,
  ...more,
];

const rowsOf = (out: string) =>
  readFileSync(join(out, "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("batch --remote claude-cloud", () => {
  it("deals the tasks to sessions and merges what they send into out", async () => {
    const out = temp();
    const { deps, prompts } = fake((tasks) => archive(tasks));
    await batch(argv(out, "--serial", "webarena/2", "--reset-serial"), deps);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(`'${HEAD}' '--tasks' 'webarena/1' '--reset-serial'`);
    expect(prompts[1]).toContain("'--tasks' 'webarena/2' '--serial' 'webarena/2'");
    const rows = rowsOf(out);
    expect(rows.map((row) => [row.task, row.executor, row.home])).toEqual([
      ["webarena_1", "claude-cloud", null],
      ["webarena_2", "claude-cloud", null],
    ]);
    expect(rows[0].log).toBe(join(out, "1", "wiz-browser.jsonl"));
    expect(existsSync(join(out, "2", "wiz-browser.jsonl"))).toBe(true);
  });

  it("runs only the missing tasks when the same out is given again", async () => {
    const out = temp();
    const first = fake((tasks, worker) => (worker === 1 ? archive(tasks) : null));
    await batch(argv(out), first.deps);
    expect(first.lines.join("\n")).toContain("MISSING 1 run(s)");
    const second = fake((tasks) => archive(tasks));
    await batch(argv(out), second.deps);
    expect(second.prompts).toHaveLength(1);
    expect(rowsOf(out).map((row) => row.task)).toEqual(["webarena_1", "webarena_2"]);
  });

  it("leaves out lines for tasks the worker was not given or of another commit", async () => {
    const out = temp();
    const { deps } = fake((tasks, worker) =>
      worker === 1 ? archive([...tasks, "webarena_9"]) : archive(tasks, () => {}, "b".repeat(40)),
    );
    await batch(argv(out), deps);
    expect(rowsOf(out).map((row) => row.task)).toEqual(["webarena_1"]);
    expect(existsSync(join(out, "9"))).toBe(false);
  });

  it("leaves out lines whose agent, model, profile, or n do not match the batch", async () => {
    const out = temp();
    const bad = [
      { agent: "codex" },
      { model: "haiku" },
      { profile: "full" },
      { n: 2 },
      { n: 0 },
      { n: "1" },
      { n: null },
    ];
    const { deps } = fake(
      (tasks, worker) => {
        if (worker === 1) return archive(tasks);
        const task = tasks[0];
        return archive(
          tasks,
          (dir) => {
            const rows = bad.map((patch) => ({
              agent: "claude",
              task,
              n: 1,
              profile: "lean",
              model: "sonnet",
              commit: HEAD,
              status: "done",
              end_reason: "run_end",
              usage: { totalTokens: 10 },
              home: `/remote/homes/${task}`,
              ...patch,
            }));
            writeFileSync(join(dir, "results.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
          },
          HEAD,
        );
      },
      { webarenaIds: () => [1, 2, 3] },
    );
    await batch(argv(out), deps);
    expect(rowsOf(out).map((row) => row.task)).toEqual(["webarena_1"]);
    expect(existsSync(join(out, "2"))).toBe(false);
  });

  it("refuses an archive that holds a link", async () => {
    const out = temp();
    const { deps, lines } = fake((tasks) => archive(tasks, (dir) => symlinkSync("/etc/passwd", join(dir, "link"))));
    await batch(argv(out), deps);
    expect(lines.join("\n")).toContain("Not only files and folders");
    expect(existsSync(join(out, "results.jsonl"))).toBe(false);
  });

  it("stops before anything when HEAD is not what the remote holds", async () => {
    const { deps, prompts } = fake(() => null, {
      git: (...args: string[]) => {
        if (args[0] === "status") return "";
        if (args.includes("--abbrev-ref")) return "feat/x";
        return args[1]?.startsWith("origin/") ? "b".repeat(40) : args[0] === "rev-parse" ? HEAD : "";
      },
    });
    await expect(batch(argv(temp()), deps)).rejects.toThrow("Push it first");
    expect(prompts).toHaveLength(0);
  });

  it("refuses sites and options it cannot run", async () => {
    const { deps } = fake(() => null);
    await expect(
      batch(["--webarena", "3", "--remote", "claude-cloud", "--model", "sonnet", "--out", temp()], deps),
    ).rejects.toThrow("only shopping_admin");
    await expect(batch(argv(temp(), "--parallel", "2"), deps)).rejects.toThrow("--remote cannot be combined");
    await expect(batch(argv(temp(), "--eval-every", "5"), deps)).rejects.toThrow(
      "--remote cannot be combined with --eval-every",
    );
    await expect(batch(argv(temp(), "--eval-every", "0"), deps)).rejects.toThrow(
      "--remote cannot be combined with --eval-every",
    );
    await expect(batch(["--webarena", "1", "--workers", "2", "--out", temp()], deps)).rejects.toThrow("only for");
  });
});

describe("the receiver", () => {
  it("accepts one upload per name on its token only", async () => {
    const inbox = temp();
    const server = receiver(inbox, "secret", 10);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const put = async (path: string, body: string) =>
      (await fetch(`http://127.0.0.1:${port}/${path}`, { method: "PUT", body })).status;
    try {
      expect(await put("wrong/a.tar.gz", "x")).toBe(404);
      expect(await put("secret/../a.tar.gz", "x")).toBe(404);
      expect(await put("secret/big.tar.gz", "x".repeat(11))).toBe(413);
      expect(await put("secret/a.tar.gz", "x")).toBe(201);
      expect(await put("secret/a.tar.gz", "y")).toBe(409);
      expect(readFileSync(join(inbox, "a.tar.gz"), "utf8")).toBe("x");
      expect(existsSync(join(inbox, "big.tar.gz"))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("rejects a concurrent PUT to the same name without removing the first upload's .part", async () => {
    const inbox = temp();
    const server = receiver(inbox, "secret", 32);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const put = async (path: string, body: string) =>
      (await fetch(`http://127.0.0.1:${port}/${path}`, { method: "PUT", body })).status;
    try {
      const part = join(inbox, "race.tar.gz.part");
      let firstStatus = 0;
      const firstDone = new Promise<void>((resolve, reject) => {
        const req = request({ hostname: "127.0.0.1", port, path: "/secret/race.tar.gz", method: "PUT" }, (res) => {
          firstStatus = res.statusCode ?? 0;
          res.resume();
          res.on("end", resolve);
        });
        req.on("error", reject);
        req.write("first-");
        const waitForPart = async () => {
          for (let attempt = 0; attempt < 50 && !existsSync(part); attempt += 1) {
            await new Promise((done) => setTimeout(done, 10));
          }
          expect(existsSync(part)).toBe(true);
          expect(await put("secret/race.tar.gz", "second")).toBe(409);
          expect(existsSync(part)).toBe(true);
          req.end("body");
        };
        void waitForPart().catch(reject);
      });
      await firstDone;
      expect(firstStatus).toBe(201);
      expect(readFileSync(join(inbox, "race.tar.gz"), "utf8")).toBe("first-body");
      expect(existsSync(part)).toBe(false);

      const simultaneous = await Promise.all([put("secret/sim.tar.gz", "aaa"), put("secret/sim.tar.gz", "bbb")]);
      expect(simultaneous.sort()).toEqual([201, 409]);
      expect(["aaa", "bbb"]).toContain(readFileSync(join(inbox, "sim.tar.gz"), "utf8"));
      expect(existsSync(join(inbox, "sim.tar.gz.part"))).toBe(false);

      expect(await put("secret/retry.tar.gz", "x".repeat(33))).toBe(413);
      expect(existsSync(join(inbox, "retry.tar.gz.part"))).toBe(false);
      expect(await put("secret/retry.tar.gz", "ok")).toBe(201);
      expect(readFileSync(join(inbox, "retry.tar.gz"), "utf8")).toBe("ok");
    } finally {
      server.close();
    }
  });
});

describe("sessionOf", () => {
  it("reads the session from terminal output", () => {
    const output = "Created cloud\u001b[1Csession: x\r\nResume with: claude --teleport\u001b[1Csession_01AbC\r\n";
    expect(sessionOf(output)).toEqual({ id: "session_01AbC", url: "https://claude.ai/code/session_01AbC" });
    expect(sessionOf("Upload this repository to Anthropic?")).toBeNull();
  });
});
