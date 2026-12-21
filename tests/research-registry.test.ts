/** research/batch/registry.ts: the queue that all batches of a machine share. Each test has its own database. */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { type PlannedRun, register, registryFile } from "../research/batch/registry.ts";
import { tmpPath } from "./helpers.ts";

const info = (out: string, parallel = 3) => ({
  out,
  cwd: "/repo",
  agent: "claude",
  model: "m",
  browser: "chrome",
  commit: "c",
  parallel,
});
const runs = (count: number): PlannedRun[] =>
  Array.from({ length: count }, (_, i) => ({ task: `t${i}`, n: 1, kind: "research", serial: false }));
const rows = (file: string, sql: string) => {
  const db = new DatabaseSync(file);
  try {
    return db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
};
const file = () => join(tmpPath(), "sub", "batches.db");

describe("the batch registry", () => {
  it("gives the turn to one batch at a time, in the order they started", () => {
    const db = file();
    const a = register(db, info("/a"), runs(2));
    const b = register(db, info("/b"), runs(1));
    const c = register(db, info("/c"), runs(1));
    expect([a.myTurn(), b.myTurn(), c.myTurn()]).toEqual([true, false, false]);
    a.start(0, "/a/homes/x");
    a.finish(0);
    // The turn is the batch's until it ends, whatever its runs are doing.
    expect(b.myTurn()).toBe(false);
    a.end("finished");
    expect([b.myTurn(), c.myTurn()]).toEqual([true, false]);
    b.end("stopped");
    expect(c.myTurn()).toBe(true);
  });

  it("lets a waiting batch leave without a turn", () => {
    const db = file();
    const a = register(db, info("/a"), runs(1));
    const b = register(db, info("/b"), runs(1));
    const c = register(db, info("/c"), runs(1));
    b.end("stopped");
    expect(c.myTurn()).toBe(false);
    a.end("finished");
    expect(c.myTurn()).toBe(true);
  });

  it("drops what a batch will not run, and records how it ended", () => {
    const db = file();
    const a = register(db, info("/a"), runs(3));
    a.start(0, "/h");
    a.end("stopped");
    a.end("finished");
    expect(rows(db, "SELECT end_reason FROM batches")).toEqual([{ end_reason: "stopped" }]);
    expect(rows(db, "SELECT state FROM runs ORDER BY seq").map((row) => row.state)).toEqual([
      "interrupted",
      "dropped",
      "dropped",
    ]);
  });

  it("refuses a second batch on a folder whose batch has not ended", () => {
    const db = file();
    const a = register(db, info("/a"), runs(1));
    expect(() => register(db, info("/a"), runs(1))).toThrow("running or waiting");
    a.end("finished");
    register(db, info("/a"), runs(1)).end("finished");
  });

  it("takes back the turn and the folder of a batch whose process was killed", async () => {
    const db = file();
    const module = pathToFileURL(resolve("research/batch/registry.ts")).href;
    const script = `
      const { register } = await import(${JSON.stringify(module)});
      const batch = register(${JSON.stringify(db)}, ${JSON.stringify(info("/a"))}, ${JSON.stringify(runs(4))});
      for (const seq of [0, 1, 2]) batch.start(seq, "/h");
      process.stdout.write("held");
      setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    try {
      await once(child.stdout, "data");
      const b = register(db, info("/b"), runs(1));
      expect(b.myTurn()).toBe(false);
      const gone = once(child, "exit");
      child.kill("SIGKILL");
      await gone;
      expect(b.myTurn()).toBe(true);
      register(db, info("/a"), runs(1)).end("finished");
      expect(rows(db, "SELECT end_reason FROM batches WHERE id = 1")).toEqual([{ end_reason: "dead" }]);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it.runIf(process.platform === "linux")("counts a process that has ended but was not reaped as gone", async () => {
    const db = file();
    const module = pathToFileURL(resolve("research/batch/registry.ts")).href;
    const script = `
      const { register } = await import(${JSON.stringify(module)});
      register(${JSON.stringify(db)}, ${JSON.stringify(info("/a"))}, ${JSON.stringify(runs(1))});`;
    // The shell starts the batch and never waits for it, so it stays a zombie while the shell sleeps.
    const parent = spawn("sh", [
      "-c",
      '"$0" --input-type=module -e "$1" & echo $!; exec sleep 60',
      process.execPath,
      script,
    ]);
    try {
      const [data] = await once(parent.stdout, "data");
      const pid = Number(String(data));
      await vi.waitFor(() => expect(readFileSync(`/proc/${pid}/stat`, "utf8")).toContain(") Z "), { timeout: 20_000 });
      expect(register(db, info("/b"), runs(1)).myTurn()).toBe(true);
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it("is outside WIZ_BROWSER_HOME, and not the person's own in tests", () => {
    expect(registryFile()).toBe(process.env.WIZ_BROWSER_RESEARCH_BATCHES);
    // Only the path is asked for: nothing is written there.
    vi.stubEnv("WIZ_BROWSER_RESEARCH_BATCHES", "");
    vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
    expect(registryFile()).toBe(join(homedir(), ".wiz-browser", "research", "batches.db"));
  });
});
