/** research/progress.ts's dashboard and research/batches.ts, from a registry and run folders made by hand. */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  claimDashboard,
  dashboardRuns,
  type PlannedRun,
  readBatches,
  register,
  releaseDashboard,
} from "../research/batch/registry.ts";
import { batchReport } from "../research/batches.ts";
import { newKept, screen } from "../research/progress/dashboard.ts";
import { progress } from "../research/progress.ts";
import { tmpPath } from "./helpers.ts";

const write = (file: string, ...lines: unknown[]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
};

const plan = (task: string, n: number, kind = "research", serial = false): PlannedRun => ({ task, n, kind, serial });
const START = (task: string) => ({ type: "run_start", task, started_at: new Date().toISOString() });

/** A batch in `out` with its first `started` runs taken; `line` records one as results.jsonl does. */
function made(registry: string, name: string, runs: PlannedRun[], started: number) {
  const out = join(tmpPath(), name);
  mkdirSync(out, { recursive: true });
  const batch = register(
    registry,
    { out, cwd: "/repo", agent: "claude", model: "haiku", browser: "obscura", commit: "c", parallel: 7 },
    runs,
  );
  const homes = runs.map((run, seq) => join(out, "homes", `${run.task}-${run.n}-${seq}`));
  for (let seq = 0; seq < started; seq++) batch.start(seq, homes[seq]);
  const lines: unknown[] = [];
  const line = (seq: number, verified: boolean | null, end_reason = "run_end") => {
    lines.push({ task: runs[seq].task, n: runs[seq].n, home: homes[seq], verified, status: "done", end_reason });
    write(join(out, "results.jsonl"), ...lines);
    batch.finish(seq);
  };
  return { out, batch, homes, line };
}

const screenOf = (registry: string, roots: string[] = []) => screen(newKept(registry, roots, 300_000), Date.now());

describe("the dashboard", () => {
  it("shows English dashboard labels when there is no record yet, and writes none", () => {
    const registry = join(tmpPath(), "none.db");
    expect(screenOf(registry)).toBe(
      "Running tasks 0　waiting 0\n\nRunning batches\n  None\n\nRuns outside batches\n  None\n\nScheduled batches\n  None\n\nEnded batches (latest)\n  None\n",
    );
    expect(batchReport([], registry)).toEqual([`No batch is recorded in ${registry}`]);
  });

  it("shows English fixed labels while preserving each batch's data, OK, NG and waiting runs", () => {
    const registry = join(tmpPath(), "b.db");
    const done = made(registry, "hab-A", [plan("hotel_filter", 1), plan("qty_stepper", 1)], 2);
    done.line(0, true);
    done.line(1, false);
    done.batch.end("finished");
    const hab = made(registry, "hab-B", [plan("hotel_filter", 1), plan("plan_lowest", 1), plan("cookie_wall", 1)], 3);
    hab.line(0, true);
    hab.line(2, null, "timeout");
    write(join(hab.homes[1], "runs", "now", "plan_lowest.jsonl"), START("plan_lowest"), {
      type: "step",
      step: 6,
      action: "SECRET",
    });
    const ten = made(registry, "ng10", [plan("terms_scroll", 1), plan("terms_scroll", 2)], 0);

    const shown = screenOf(registry);
    expect(shown).toContain("Running tasks 1　waiting 2");
    expect(shown).toMatch(
      /▶ #2 {2} 2\/ 3 {2}OK {2}1 {2}NG {2}1 {2}pending {2}1 {2}hab-B\n {2}Started at \d\d:\d\d with claude \(haiku\) on obscura\.\n {2}tasks 1\/7 running\n {2}▶ plan_lowest +step 6 /,
    );
    expect(shown).toContain("Scheduled batches\n  #3   0/ 2  OK  0  NG  0  pending  2  ng10\n\nEnded batches (latest)");
    expect(shown).toContain("  #1   2/ 2  OK  1  NG  1  hab-A\n");
    expect(shown).not.toContain("SECRET");
    hab.batch.end("stopped");
    ten.batch.end("stopped");
    expect(screenOf(registry)).toContain("  #2   2/ 3  OK  1  NG  1  pending  1  hab-B  stopped with error\n");
  });

  it("counts a resumed batch with the start it resumes, so its runs are not frozen pending", () => {
    const registry = join(tmpPath(), "b.db");
    const out = join(tmpPath(), "resumed-out");
    mkdirSync(out, { recursive: true });
    const info = { out, cwd: "/repo", agent: "claude", model: "haiku", browser: "obscura", commit: "c", parallel: 7 };
    const first = register(registry, info, [plan("terms_scroll", 1), plan("terms_scroll", 2), plan("terms_scroll", 3)]);
    const homeOne = join(out, "homes", "terms_scroll-1-a");
    first.start(0, homeOne);
    first.finish(0);
    const line = { task: "terms_scroll", n: 1, home: homeOne, verified: true, status: "done", end_reason: "run_end" };
    write(join(out, "results.jsonl"), line);
    first.end("stopped");

    // The resume runs the two runs left, as a new start on the same folder.
    const second = register(registry, info, [plan("terms_scroll", 2), plan("terms_scroll", 3)]);
    const homeTwo = join(out, "homes", "terms_scroll-2-b");
    second.start(0, homeTwo);
    second.finish(0);
    write(join(out, "results.jsonl"), line, {
      task: "terms_scroll",
      n: 2,
      home: homeTwo,
      verified: false,
      status: "done",
      end_reason: "run_end",
    });
    second.end("finished");

    const shown = screenOf(registry);
    // Both starts show the folder's 3 runs: 2 done (one OK, one NG) and the third not run, still pending.
    expect(shown).toContain("#2   2/ 3  OK  1  NG  1  pending  1");
    expect(shown).toContain("#1   2/ 3  OK  1  NG  1  pending  1");
    expect(shown).not.toContain("#2   0/ 2");
  });

  it("lists the batches waiting for their turn, one line each in queue order", () => {
    const registry = join(tmpPath(), "b.db");
    made(registry, "first", [plan("hotel_filter", 1)], 1);
    made(registry, "next", [plan("qty_stepper", 1), plan("cookie_wall", 1)], 0);
    made(registry, "later", [plan("webarena_94", 1, "webarena")], 0);

    const shown = screenOf(registry);
    expect(shown).toContain("Running batches\n▶ #1   0/ 1  OK  0  NG  0  pending  1  first");
    expect(shown).toContain(
      "Scheduled batches\n  #2   0/ 2  OK  0  NG  0  pending  2  next\n  #3   0/ 1  OK  0  NG  0  pending  1  later\n\nEnded batches (latest)",
    );
  });

  it("marks the current batch as starting while beforeAll runs", () => {
    const registry = join(tmpPath(), "b.db");
    const first = made(registry, "first", [plan("hotel_filter", 1)], 0);
    expect(readBatches(registry)[0].phase).toBe("waiting");

    first.batch.starting();
    expect(readBatches(registry)[0].phase).toBe("starting");
    const starting = screenOf(registry);
    expect(starting).toContain("▷ #1   0/ 1");
    expect(starting).not.toContain("(beforeAll)");

    first.batch.running();
    expect(readBatches(registry)[0].phase).toBe("running");
    const running = screenOf(registry);
    expect(running).toContain("▶ #1   0/ 1");
    expect(running).not.toContain("(beforeAll)");
  });

  it("marks a stale running step with the English no-update label", () => {
    const registry = join(tmpPath(), "b.db");
    const batch = made(registry, "stale", [plan("hotel_filter", 1)], 1);
    write(join(batch.homes[0], "runs", "now", "hotel_filter.jsonl"), START("hotel_filter"));

    const shown = screen(newKept(registry, [], 300_000), Date.now() + 600_000);
    expect(shown).toMatch(/▶ hotel_filter\s+step 0\s+\d+m\d{2}s\s+\d+m\d{2}s no update/);
  });

  it("renders the unified verify() counts in English", () => {
    const registry = join(tmpPath(), "b.db");
    const batch = made(registry, "arena", [plan("webarena_94", 1, "webarena"), plan("webarena_95", 1, "webarena")], 2);
    batch.line(0, null);
    batch.line(1, null);
    write(join(batch.out, "94", "eval_result.json"), { score: 1, status: "success" });

    expect(screenOf(registry)).toContain("OK  1  NG  0  pending  1");
  });

  it("shows the English process-disappeared label when a batch process is gone", () => {
    const registry = join(tmpPath(), "b.db");
    made(registry, "dead", [plan("hotel_filter", 1)], 1);
    const db = new DatabaseSync(registry);
    db.prepare("UPDATE batches SET pid = 2147483647, pid_start = NULL").run();
    db.close();

    expect(screenOf(registry)).toContain("  #1   0/ 1  OK  0  NG  0  pending  1  dead  process disappeared\n");
  });

  it("shows the English results-file-missing label", () => {
    const registry = join(tmpPath(), "b.db");
    const batch = made(registry, "missing", [plan("hotel_filter", 1)], 1);
    batch.line(0, true);
    batch.batch.end("finished");
    rmSync(batch.out, { recursive: true });

    expect(screenOf(registry)).toContain("  #1   0/ 1  OK  0  NG  0  pending  1  missing  results file missing\n");
  });

  it("renders manual-run result labels in English without changing task names", () => {
    const root = tmpPath();
    const manual = (task: string, result?: { score: number; status: string }) => {
      const log = join(root, "runs", "now", task, `${task}.jsonl`);
      write(log, START(task), { type: "run_end", status: "done" });
      if (result) write(join(dirname(log), "eval_result.json"), result);
    };
    manual("hotel_filter");
    manual("webarena_94", { score: 1, status: "success" });
    manual("webarena_95", { score: 0, status: "failed" });
    manual("webarena_96");

    const shown = screenOf(join(tmpPath(), "none.db"), [root]);
    expect(shown).toMatch(/hotel_filter\s+done ✕/);
    expect(shown).toMatch(/webarena_94\s+done ✓/);
    expect(shown).toMatch(/webarena_95\s+done ✕/);
    expect(shown).toMatch(/webarena_96\s+done …/);
  });

  it("lists runs made without a batch, and none of a batch's runs among them", () => {
    const registry = join(tmpPath(), "b.db");
    const root = tmpPath();
    const hab = made(registry, "hab", [plan("hotel_filter", 1)], 1);
    write(join(hab.homes[0], "runs", "now", "hotel_filter.jsonl"), START("hotel_filter"));
    write(join(root, "runs", "now", "qty_stepper.jsonl"), START("qty_stepper"), { type: "run_end", verified: true });
    const shown = screenOf(registry, [root, hab.out]);
    expect(shown).toContain("Runs outside batches\n  - qty_stepper              done ✓\n\nScheduled batches");
    hab.batch.end("finished");
  });

  it("is what research/progress.ts shows without options that name runs", async () => {
    vi.stubEnv("HOME", tmpPath()); // The person's ~/.wiz-browser is not looked in.
    let out = "";
    const code = await progress(["--once"], { out: (text) => (out += text) }, { now: Date.now, sleep: async () => {} });
    expect(code).toBe(0);
    expect(out).toContain("Running tasks 0　waiting 0");
  });

  it("keeps the last screen and one line of the error while the record cannot be read", async () => {
    const registry = join(tmpPath(), "b.db");
    vi.stubEnv("WIZ_BROWSER_RESEARCH_BATCHES", registry);
    vi.stubEnv("HOME", tmpPath());
    const shown: string[] = [];
    let ticks = 0;
    const sleep = async () => {
      if (++ticks === 4) throw new Error("enough");
      writeFileSync(registry, "not a database ".repeat(100));
    };
    await expect(
      progress([], { out: (text) => shown.push(text) }, { now: () => Date.parse("2026-12-04T10:00:00"), sleep }),
    ).rejects.toThrow("enough");
    expect(shown).toHaveLength(2);
    expect(shown[1].split("Could not read dashboard")).toHaveLength(2);
    expect(shown[1]).toContain("not a database");
    expect(shown[1].startsWith(shown[0])).toBe(true);
  });

  it("is claimed by one batch until it is given back, and by a dashboard while that runs", () => {
    const registry = join(tmpPath(), "b.db");
    const claim = claimDashboard(registry) as number;
    expect(claim).not.toBeNull();
    expect(claimDashboard(registry)).toBeNull();
    releaseDashboard(registry, claim - 1); // Another batch's claim stays.
    expect(claimDashboard(registry)).toBeNull();
    releaseDashboard(registry, claim);
    const next = claimDashboard(registry) as number;
    expect(next).not.toBeNull();
    dashboardRuns(registry);
    releaseDashboard(registry, next); // Gives back a claim only, not a running dashboard.
    expect(claimDashboard(registry)).toBeNull();
  });
});

describe("research/batches.ts", () => {
  it("lists the latest batches one a line, with every run's verify() in one count", () => {
    const registry = join(tmpPath(), "b.db");
    const first = made(registry, "old", [plan("hotel_filter", 1)], 1);
    first.line(0, true);
    first.batch.end("finished");
    const runs = [plan("hotel_filter", 1), plan("webarena_0", 1, "webarena"), plan("webarena_11", 1, "webarena")];
    const mixed = made(registry, "mixed", [...runs, plan("qty_stepper", 1)], 3);
    mixed.line(0, false);
    mixed.line(1, null);
    mixed.line(2, null);
    write(join(mixed.out, "0", "eval_result.json"), { score: 1, status: "success", expected: "SECRET" });
    mixed.batch.end("stopped");

    const lines = batchReport([], registry);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(
      /^#2 mixed {2}\d\d-\d\d \d\d:\d\d {2}claude\/haiku {2}4件 {2}OK 1 {2}NG 1 {2}RUN_CLEAN 0\/0 {2}CLEAN_UNCHECKED 1 {2}未判定 2 {2}エラーで停止 {2}\//,
    );
    expect(lines[1]).toContain("1件  OK 1  NG 0  RUN_CLEAN 0/0  CLEAN_UNCHECKED 1  未判定 0  終了");
    expect(batchReport(["--last", "1"], registry)).toHaveLength(1);

    const one = batchReport(["2"], registry);
    expect(one.slice(1).map((line) => line.trim().replace(/ +/g, " "))).toEqual([
      "hotel_filter #1 NG end_reason=run_end status=done run_clean=unchecked",
      "webarena_0 #1 OK end_reason=run_end status=done",
      "webarena_11 #1 未判定 end_reason=run_end status=done",
      "qty_stepper #1 未判定 実行せず",
    ]);
    expect(one.join("\n")).not.toContain("SECRET");
  });

  it("shows the starts of one --out as one entry, each run once", () => {
    const registry = join(tmpPath(), "b.db");
    const first = made(
      registry,
      "resumed",
      [plan("hotel_filter", 1), plan("qty_stepper", 1), plan("cookie_wall", 1)],
      2,
    );
    first.line(0, true);
    first.batch.end("stopped");
    const runs = [plan("qty_stepper", 1), plan("cookie_wall", 1)];
    const again = register(
      registry,
      { out: first.out, cwd: "/repo", agent: "claude", model: "haiku", browser: null, commit: "c", parallel: 3 },
      runs,
    );
    again.start(0, join(first.out, "homes", "again"));
    const kept = readFileSync(join(first.out, "results.jsonl"), "utf8");
    const row = { task: "qty_stepper", n: 1, home: join(first.out, "homes", "again"), verified: false, status: "done" };
    writeFileSync(join(first.out, "results.jsonl"), `${kept}${JSON.stringify({ ...row, end_reason: "timeout" })}\n`);
    again.finish(0);
    again.end("finished");

    const lines = batchReport([], registry);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^#2 resumed .* 3件 {2}OK 1 {2}NG 1 {2}RUN_CLEAN 0\/0 {2}CLEAN_UNCHECKED 2 {2}未判定 1 .* 終了 /,
    );
    expect(batchReport(["2"], registry).join("\n")).not.toContain("claude/haiku end");
    // Either start's ID names the folder.
    expect(batchReport(["1"], registry)).toEqual(batchReport(["2"], registry));
    expect(batchReport(["2"], registry)).toHaveLength(4);
  });

  it("keeps both lines of a run made again with another profile, and names what made each", () => {
    const registry = join(tmpPath(), "b.db");
    const first = made(registry, "twice", [plan("hotel_filter", 1)], 1);
    first.line(0, true);
    first.batch.end("finished");
    const again = register(
      registry,
      { out: first.out, cwd: "/repo", agent: "claude", model: "haiku", browser: null, commit: "c", parallel: 3 },
      [plan("hotel_filter", 1)],
    );
    const home = join(first.out, "homes", "full");
    again.start(0, home);
    const kept = readFileSync(join(first.out, "results.jsonl"), "utf8");
    const row = { task: "hotel_filter", n: 1, home, verified: false, status: "done", profile: "full" };
    writeFileSync(join(first.out, "results.jsonl"), `${kept}${JSON.stringify({ ...row, end_reason: "run_end" })}\n`);
    again.end("finished");
    const [folder, ...runs] = batchReport(["2"], registry);
    expect(folder).toContain("2件  OK 1  NG 1");
    expect(runs.filter((line) => line.endsWith("claude/haiku full"))).toHaveLength(1);
    expect(runs.filter((line) => line.endsWith("claude/haiku"))).toHaveLength(1);
  });

  it("reports task verification separately from sessions that were not clean", () => {
    const registry = join(tmpPath(), "b.db");
    const batch = made(registry, "recovered", [plan("menu_invoice_moved", 1)], 1);
    batch.line(0, false);
    write(join(batch.out, "results.jsonl"), {
      task: "menu_invoice_moved",
      n: 1,
      home: batch.homes[0],
      verified: false,
      status: "abandoned",
      end_reason: "run_end",
      sessions: [
        { log: "preflight.jsonl", status: "abandoned", verified: false, actions: 0, run_end: true },
        { log: "task.jsonl", status: "done", verified: true, actions: 6, run_end: true },
      ],
    });
    batch.batch.end("finished");

    const [folder] = batchReport([], registry);
    const [, run] = batchReport(["1"], registry);
    expect(folder).toContain("OK 1  NG 0  RUN_CLEAN 0/1  CLEAN_UNCHECKED 0");
    expect(run).toContain("OK    end_reason=run_end status=abandoned run_clean=false");
  });

  it("says when a batch's results are gone, and refuses an unknown ID", () => {
    const registry = join(tmpPath(), "b.db");
    const gone = made(registry, "gone", [plan("hotel_filter", 1)], 1);
    gone.line(0, true);
    gone.batch.end("finished");
    rmSync(gone.out, { recursive: true });
    expect(batchReport([], registry)[0]).toContain(
      "OK 0  NG 0  RUN_CLEAN 0/0  CLEAN_UNCHECKED 0  未判定 1  終了（結果ファイルなし）",
    );
    expect(() => batchReport(["9"], registry)).toThrow("No batch 9");
    expect(() => batchReport(["--last", "0"], registry)).toThrow("usage:");
  });
});
