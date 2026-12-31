/** Regression tests for the fourth audit of research/ and the scripts around it. */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import { carried, redactLine, runEnv } from "../research/batch/acpx.ts";
import type { Job, Options, TaskSource } from "../research/batch/types.ts";
import { lockAbandoned } from "../research/lib/lock.ts";
import { progress } from "../research/progress.ts";
import { withStateLock } from "../research/web-state.ts";
import { defaultConfig } from "../research/webarena/config.ts";
import { writeHtmlReport } from "../research/webarena/html.ts";
import { summarizeRunDir } from "../research/webarena/report.ts";
import { tmpPath } from "./helpers.ts";

const jsonl = (lines: object[]) => `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
const start = (at: string) => ({ type: "run_start", task: "webarena_7", goal: "Find it", started_at: at });

describe("redactLine", () => {
  test("masks an address and a key right after an escaped character, and keeps the line readable", () => {
    const key = `sk-ant-${"a1".repeat(15)}`;
    const text = `Contact:\nemma@example.com\t${key}\n${key} \u0001bob@example.com "C:\\new"`;
    const kept = redactLine(JSON.stringify({ text }));
    expect(JSON.parse(kept ?? "")).toEqual({ text: 'Contact:\n[email]\t[key]\n[key] \u0001[email] "C:\\new"' });
  });

  test("keeps a line whose text holds JSON of its own readable", () => {
    const inner = JSON.stringify({ rows: "Name\nemma@example.com" });
    const kept = redactLine(JSON.stringify({ inner }));
    expect(kept).not.toContain("example.com");
    expect(() => JSON.parse(kept ?? "")).not.toThrow();
  });
});

test("a run's working directory leaves out the Git hooks, so a change to them does not stop a batch", () => {
  expect(carried(".githooks/pre-commit", false)).toBe(false);
});

test("a run gets the Jev model the caller has set", () => {
  vi.stubEnv("TYPESAFE_MODEL", "jev-1.15.0");
  const env = runEnv({} as Job, "/home", {} as Options, { env: () => ({}) } as unknown as TaskSource);
  expect(env.TYPESAFE_MODEL).toBe("jev-1.15.0");
});

describe("a WebArena log that a rerun appends to", () => {
  const first = [start("2026-12-31T00:00:00.000Z"), { type: "run_end", status: "done", attempts: 3 }];
  const rerun = [start("2026-12-31T01:00:00.000Z"), { type: "step", step: 1, operation: "CLICK", action: "Next" }];

  test("the report does not take the earlier run's end for the interrupted rerun's", () => {
    const out = tmpPath();
    mkdirSync(join(out, "7"), { recursive: true });
    writeFileSync(join(out, "7", "wiz-browser.jsonl"), jsonl([...first, ...rerun]));
    expect(summarizeRunDir(out, defaultConfig()).tasks).toMatchObject([{ status: "incomplete", attempts: null }]);
  });

  test("the event view follows the rerun instead of ending at the earlier end", async () => {
    const dir = join(tmpPath(), "7");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "wiz-browser.jsonl");
    writeFileSync(log, jsonl([...first, ...rerun]));
    const text: string[] = [];
    let now = Date.parse("2026-12-31T01:01:00.000Z");
    const sleep = async (ms: number) => {
      now += ms;
      writeFileSync(log, jsonl([...first, ...rerun, { type: "run_end", status: "blocked", attempts: 1 }]));
    };
    const io = { out: (part: string) => void text.push(part) };
    expect(await progress(["--log", log, "--dir", dir], io, { now: () => now, sleep })).toBe(0);
    expect(text.join("")).toContain("END    status=blocked");
  });

  test("the last run without a session is shown as unfinished", async () => {
    const root = tmpPath();
    mkdirSync(join(root, "7"), { recursive: true });
    writeFileSync(join(root, "7", "wiz-browser.jsonl"), jsonl([...first, ...rerun]));
    const text: string[] = [];
    await progress(["--events", "--once", "--dir", root], { out: (part: string) => void text.push(part) });
    expect(text.join("")).toContain("no run_end");
  });
});

test("the HTML report includes a run that failed before its folder was made", () => {
  const out = tmpPath();
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "results.jsonl"), jsonl([{ task: "webarena_7", end_reason: "launch_failed" }]));
  expect(readFileSync(writeHtmlReport(out, defaultConfig()), "utf8")).toContain('href="7/7.html"');
  expect(existsSync(join(out, "7", "7.html"))).toBe(true);
});

describe("research locks", () => {
  test("a lock whose holder has not written its pid yet is not taken away", async () => {
    const root = tmpPath();
    const lock = join(root, "runs", "research-web", "lock");
    mkdirSync(join(root, "runs", "research-web"), { recursive: true });
    writeFileSync(lock, "");
    let entered = false;
    const waiting = withStateLock(root, async () => {
      entered = true;
    });
    await delay(150);
    expect(entered).toBe(false);
    writeFileSync(lock, String(process.pid));
    await delay(100);
    expect(entered).toBe(false);
    rmSync(lock);
    await waiting;
    expect(entered).toBe(true);
  });

  test("only a dead holder's lock is abandoned", () => {
    const root = tmpPath();
    mkdirSync(root, { recursive: true });
    const lock = join(root, "lock");
    expect(lockAbandoned(lock)).toBe(false);
    writeFileSync(lock, String(process.pid));
    expect(lockAbandoned(lock)).toBe(false);
    writeFileSync(lock, "4194999");
    expect(lockAbandoned(lock)).toBe(true);
  });
});
