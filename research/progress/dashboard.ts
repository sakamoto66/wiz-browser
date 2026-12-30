/**
 * The machine's dashboard: the batch whose turn it is, then the runs made without a batch, the batches waiting for
 * their turn (in queue order, one line each like the ended ones), and the latest batches that ended. One screen for
 * all checkouts.
 *
 * As the board, it shows no page text, values, verify()'s evidence, or expected answers: of a log only the number of
 * the last step and when it was written, of a verdict only ok, ng or pending.
 */

import { execFileSync } from "node:child_process";
import { basename, join, sep } from "node:path";
import { type BatchRecord, type RunRecord, readBatches, startsOf } from "../batch/registry.ts";
import { list } from "../batch/shared.ts";
import { type Summary, summarize } from "../batch/summary.ts";
import { webarenaDir } from "../batch/tasks/webarena.ts";
import { collect, type Run } from "./board.ts";
import { clip, defaultRoots, duration, findSessions, modified, readNew } from "./records.ts";

/** How far back runs without a batch are looked for. */
const MANUAL_MS = 60 * 60_000;
const MANUAL_SHOWN = 5;
const ENDED_SHOWN = 5;

/** The checkout's default places and every other worktree of the repository, where a run without a batch may write. */
export function manualRoots(cwd = process.cwd()): string[] {
  let trees: string[] = [];
  try {
    trees = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8", stdio: "pipe" })
      .split("\n")
      .flatMap((line) => (line.startsWith("worktree ") ? [line.slice("worktree ".length)] : []));
  } catch {
    // Not a git checkout: the default places alone.
  }
  return [...new Set([...defaultRoots(process.env, cwd), ...trees])];
}

type Logs = Parameters<typeof collect>[1];

/** What one dashboard keeps between screens. */
export interface Kept {
  registry: string;
  roots: string[];
  stallMs: number;
  logs: Logs;
}

export const newKept = (registry: string, roots: string[], stallMs: number): Kept => ({
  registry,
  roots,
  stallMs,
  logs: new Map(),
});

const time = (iso: string, now: number) => {
  const at = new Date(iso);
  const day = at.toDateString() === new Date(now).toDateString() ? "" : `${at.getMonth() + 1}/${at.getDate()} `;
  return `${day}${at.toTimeString().slice(0, 5)}`;
};

export const batchName = (batch: BatchRecord) => `#${batch.id} ${clip(basename(batch.out), 30)}`;
export const hostOf = (batch: BatchRecord) => clip(`${batch.agent}/${batch.model ?? "-"}`, 40);

/** The run log of a running run, once it is there. */
function logOf(batch: BatchRecord, run: RunRecord): string | null {
  if (run.kind === "webarena") {
    const attemptMatch = run.home ? basename(run.home).match(/^attempt(\d+)-/) : null;
    if (attemptMatch) {
      return join(webarenaDir(join(batch.out, `attempt${attemptMatch[1]}`), run.task), "wiz-browser.jsonl");
    }
    return join(webarenaDir(batch.out, run.task), "wiz-browser.jsonl");
  }
  if (!run.home) return null;
  const stamps = list(join(run.home, "runs")).sort().reverse();
  const logs = stamps.map((stamp) => join(run.home as string, "runs", stamp, `${run.task}.jsonl`));
  return logs.find((log) => modified(log) !== null) ?? null;
}

/** One running run: its last step, how long it has run, and whether its log has stopped moving. */
function runningLine(batch: BatchRecord, run: RunRecord, kept: Kept, now: number): string {
  const log = logOf(batch, run);
  const started = run.startedAt ? Date.parse(run.startedAt) : now;
  // A WebArena log is appended to by later runs of the folder: only one written since this run started is its own.
  const written = log ? modified(log) : null;
  let step = "-";
  if (log && written !== null && written >= started) {
    for (const event of readNew(log, 0).events) {
      if (event.type === "run_start") step = "0";
      else if (event.type === "step" && Number.isFinite(event.step)) step = String(event.step);
    }
  }
  const quiet = now - Math.max(started, written ?? 0);
  const still = quiet >= kept.stallMs ? `  ${duration(quiet)} no update` : "";
  const alone = run.serial ? " (serial)" : "";
  return `  ▶ ${clip(run.task, 30).padEnd(24)} step ${step.padEnd(4)} ${duration(now - started)}${alone}${still}`;
}

/** A count in two columns: one space before a single digit, so the numbers line up across batches. */
const num = (n: number): string => String(n).padStart(2, " ");

const pending = ({ pending }: Summary) => (pending > 0 ? `  pending ${num(pending)}` : "");

/** A batch's folder name, clipped for one line. */
const batchLabel = (batch: BatchRecord): string => clip(basename(batch.out), 30);

/** When and with what a batch started, as a sentence; a model or browser that is not known is left out. */
function startedLine(batch: BatchRecord, now: number): string {
  const model = batch.model ? ` (${batch.model})` : "";
  const browser = batch.browser ? ` on ${clip(batch.browser, 40)}` : "";
  return `  Started at ${time(batch.startedAt, now)} with ${batch.agent}${model}${browser}.`;
}

function openLines(batch: BatchRecord, summary: Summary, kept: Kept, now: number): string[] {
  const running = batch.runs.filter((run) => run.state === "running");
  const waiting = batch.runs.filter((run) => run.state === "waiting").length;
  // ▷ while beforeAll runs (sites starting, bookmarks resetting), ▶ once the runs themselves are under way.
  const starting = batch.phase === "starting";
  return [
    `${starting ? "▷" : "▶"} #${batch.id}  ${num(summary.done)}/${num(summary.total)}  OK ${num(summary.ok)}  NG ${num(summary.ng)}${pending(summary)}  ${batchLabel(batch)}`,
    startedLine(batch, now),
    `  tasks ${running.length}/${batch.parallel} running${waiting > 0 ? `, ${waiting} waiting` : ""}`,
    ...running.map((run) => runningLine(batch, run, kept, now)),
  ];
}

/** One batch on one line: its id, how its verify()s stand, then its name. */
function batchLine(batch: BatchRecord, summary: Summary): string {
  return `  #${batch.id}  ${num(summary.done)}/${num(summary.total)}  OK ${num(summary.ok)}  NG ${num(summary.ng)}${pending(summary)}  ${batchLabel(batch)}`;
}

const ENDS: Record<string, string> = { stopped: "  stopped with error", dead: "  process disappeared" };

function endedLine(batch: BatchRecord, summary: Summary): string {
  const gone = summary.missing ? "  results file missing" : "";
  const how = ENDS[batch.endReason ?? ""] ?? "";
  return `${batchLine(batch, summary)}${how}${gone}`;
}

/** A batch waiting for its turn: the same one line as an ended batch, without how it ended. */
const scheduledLine = (batch: BatchRecord, summary: Summary): string => batchLine(batch, summary);

const MANUAL_RESULT: Record<string, string> = {
  ok: "✓",
  ng: "✕",
  pending: "…",
};

function manualLine(run: Run, now: number): string {
  const state =
    run.state === "running"
      ? `running ${duration(now - run.started)}`
      : `${run.state === "done" ? "done" : "interrupted"} ${MANUAL_RESULT[run.result ?? ""] ?? ""}`;
  return `  - ${clip(run.label, 30).padEnd(24)} ${state}`;
}

/** The runs of the last hour whose log is in no batch's out folder. */
function manualRuns(batches: BatchRecord[], kept: Kept, now: number): Run[] {
  const outs = batches.map((batch) => `${batch.out}${sep}`);
  const outside = (log: string) => !outs.some((out) => log.startsWith(out));
  const open = new Set(
    findSessions(kept.roots).flatMap((one) => (one.log && now - (modified(one.log) ?? 0) < MANUAL_MS ? [one.log] : [])),
  );
  const options = { roots: kept.roots, plan: null, origin: now - MANUAL_MS, originSource: "", stallMs: kept.stallMs };
  const runs = collect(options, kept.logs, now, open).runs.filter((run) => outside(run.log));
  return [
    ...runs.filter((run) => run.state === "running"),
    ...runs.filter((run) => run.state !== "running").reverse(),
  ].slice(0, MANUAL_SHOWN);
}

/** One screen. */
export function screen(kept: Kept, now: number): string {
  const batches = readBatches(kept.registry);
  // In queue order (oldest first): only the earliest open batch has the turn; the rest wait for theirs.
  const open = batches.filter((batch) => batch.endReason === null).reverse();
  const [current, ...scheduled] = open;
  const count = (state: RunRecord["state"]) =>
    open.reduce((sum, batch) => sum + batch.runs.filter((run) => run.state === state).length, 0);
  const manual = manualRuns(batches, kept, now);
  const ended = batches.filter((batch) => batch.endReason !== null).slice(0, ENDED_SHOWN);
  const summaries = new Map<string, Summary>();
  /** The counts of a batch's --out folder: a resumed batch shares its runs with the start it resumes. */
  const folderSummary = (batch: BatchRecord): Summary => {
    const cached = summaries.get(batch.out);
    if (cached) return cached;
    const summary = summarize(...startsOf(batches, batch));
    summaries.set(batch.out, summary);
    return summary;
  };
  // One blank line between the screen's major sections.
  const lines = [
    `Running tasks ${count("running")}　waiting ${count("waiting")}`,
    "",
    "Running batches",
    ...(current ? openLines(current, folderSummary(current), kept, now) : ["  None"]),
    "",
    "Runs outside batches",
    ...(manual.length > 0 ? manual.map((run) => manualLine(run, now)) : ["  None"]),
    "",
    "Scheduled batches",
    ...(scheduled.length > 0 ? scheduled.map((batch) => scheduledLine(batch, folderSummary(batch))) : ["  None"]),
    "",
    "Ended batches (latest)",
    ...(ended.length > 0 ? ended.map((batch) => endedLine(batch, folderSummary(batch))) : ["  None"]),
  ];
  return `${lines.join("\n")}\n`;
}
