/** The board of progress/board.ts as text. */

import type { Board, Options, Plan, Run } from "./board.ts";
import { alive, clip, describe, duration } from "./records.ts";

function targetTag(run: Pick<Run, "arm" | "git">): string | null {
  if (run.arm && run.git) return `${run.arm} (${run.git})`;
  return run.arm ?? run.git ?? null;
}

interface RowTagContext {
  multiArm: boolean;
  multiEngine: boolean;
  multiGitOnly: boolean;
}

function rowTag(run: Pick<Run, "arm" | "git" | "engine">, ctx: RowTagContext): string {
  if (!ctx.multiArm && !ctx.multiEngine && !ctx.multiGitOnly) return "";
  const parts = [
    ctx.multiArm ? run.arm : null,
    ctx.multiEngine ? run.engine : null,
    ctx.multiGitOnly ? run.git : null,
  ].filter(Boolean);
  return parts.length ? `  [${clip(parts.join(" "), 40)}]` : "";
}

/** What an open run is doing, and whether that looks stuck. */
function liveness(run: Run, stallMs: number): string {
  const busy = run.session?.busy ?? null;
  const browser = run.session?.browserPid ?? null;
  if (browser !== null && !alive(browser)) return "STALLED? the browser is gone";
  if (run.quietMs >= stallMs) {
    return busy
      ? `STALLED? a wiz-browser command runs (pid ${busy}) but no event for ${duration(run.quietMs)}`
      : `STALLED? no event for ${duration(run.quietMs)} and no wiz-browser command running`;
  }
  if (busy) return "moving: a wiz-browser command runs";
  if (run.last?.type === "escalation")
    return `host's turn after ${clip(run.last.reason, 20)} (${duration(run.quietMs)})`;
  return `host's turn (${duration(run.quietMs)} since the last event)`;
}

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

/** The run's verdict as one icon, with its kind kept after it: ✓ passed, ✕ failed, … not judged yet. */
function resultText(run: Run): string {
  switch (run.result) {
    case "ok":
      return "✓";
    case "ng":
      return `✕ ${run.kind ?? ""}`.trim();
    case "pending":
      return `… ${run.kind ?? ""}`.trim();
    default:
      return "";
  }
}

/** The ETA text, once there is a plan. */
function etaText(plan: boolean, done: number, planned: number, first: number, now: number): string {
  if (!plan) return "";
  if (done >= planned) return "  all done";
  if (done === 0) return "  ETA after the first run is done";
  const per = (now - first) / done;
  return `  ETA ${clock(now + (planned - done) * per)} (+${duration((planned - done) * per)}; avg ${duration(per)}/run)`;
}

/** The title line with the times, and the plan. */
function headerLines(board: Board, options: Options, counted: Run[], now: number, stable: boolean): string[] {
  const lines: string[] = [];
  const planned = board.slots.length;
  const done = counted.filter((r) => r.state !== "running").length;
  const first = counted.length ? Math.min(...counted.map((r) => r.started)) : options.origin;

  // Once nothing is running and the plan (if any) is complete, the clock stops at the last run's end.
  const allDone =
    counted.length > 0 && !counted.some((r) => r.state === "running") && (!options.plan || done >= planned);
  const stop = allDone ? Math.max(...counted.map((r) => r.ended ?? r.started)) : now;

  const eta = etaText(Boolean(options.plan), done, planned, first, now);
  const times = stable ? "" : `  ${clock(first)} — ${clock(stop)} (${duration(stop - first)})${eta}`;
  lines.push(`wiz-browser research progress${times}`);
  if (options.plan) lines.push(`Plan: ${options.name ? `${options.name} ` : ""}(${options.plan.source})`);
  return lines;
}

/** The branches and engines the runs were made with. */
function targetLines(summaryRuns: Run[]): string[] {
  const lines: string[] = [];
  const targets: string[] = [];
  const engines: string[] = [];
  for (const run of summaryRuns) {
    const tag = targetTag(run);
    if (tag && !targets.includes(tag)) targets.push(tag);
    if (run.engine && !engines.includes(run.engine)) engines.push(run.engine);
  }
  if (targets.length) lines.push(`Target: ${targets.join(", ")}`);
  if (engines.length) lines.push(`Engine: ${engines.join(", ")}`);
  return lines;
}

/** Which tags the rows need to tell the runs apart. */
function rowTagContext(runs: Run[]): RowTagContext {
  const distinct = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => Boolean(v)))];
  const multiArm = distinct(runs.map((r) => r.arm)).length > 1;
  const multiEngine = distinct(runs.map((r) => r.engine)).length > 1;
  const multiGitOnly = !multiArm && !multiEngine && distinct(runs.map((r) => r.git)).length > 1;
  return { multiArm, multiEngine, multiGitOnly };
}

/** The totals, and the planned tasks not started. */
function summaryLines(board: Board, plan: Plan | null, counted: Run[]): string[] {
  const { slots } = board;
  const planned = slots.length;
  const lines: string[] = [];
  const count = (result: Run["result"]) => counted.filter((r) => r.result === result).length;
  const execDone = counted.filter((r) => r.state === "done" && r.status !== "blocked").length;
  const blocked = counted.filter((r) => r.state === "done" && r.status === "blocked").length;
  const interrupted = counted.filter((r) => r.state === "interrupted").length;
  const total = plan ? `[${planned} tasks]` : "[tasks unknown: give --tasks or --total]";
  lines.push(
    `${total} exec: done ${execDone}, running ${counted.filter((r) => r.state === "running").length}, interrupted ${interrupted}, blocked ${blocked} | verify: OK ${count("ok")}, NG ${count("ng")}, pending ${count("pending")}`,
  );
  const waiting = slots.filter((s) => !s.run && s.task).map((s) => s.task as string);
  if (waiting.length > 5) lines.push(`Pending: ${waiting.slice(0, 5).join(", ")}, ... ${waiting.length - 5} more`);
  else if (waiting.length) lines.push(`Pending: ${waiting.join(", ")}`);
  return lines;
}

function runningLines(runs: Run[], options: Options, now: number, stable: boolean, tagCtx: RowTagContext): string[] {
  const lines: string[] = [];
  const time = (text: string) => (stable ? "" : text);
  const open = runs.filter((r) => r.state === "running");
  lines.push("", `Running (${open.length})`);
  if (!open.length) lines.push("  none");
  for (const run of open) {
    const attempt = run.session?.attempt ? `attempt ${run.session.attempt}/${run.session.maxAttempts ?? "?"}` : "";
    const last = run.last ? clip(describe(run.last)?.split("\n")[0], 70) : "no event yet";
    lines.push(
      `  ${run.label.padEnd(24)} ${attempt.padEnd(12)} ${time(duration(now - run.started).padStart(7))}  ${stable ? liveness(run, options.stallMs).replace(/\d+(h\d+m|m\d+s|s)/g, "") : liveness(run, options.stallMs)}${rowTag(run, tagCtx)}`,
      `  ${"".padEnd(24)} last: ${last}`,
    );
  }
  return lines;
}

function finishedLines(runs: Run[], tagCtx: RowTagContext): string[] {
  const lines: string[] = [];
  const finished = runs
    .filter((r) => r.state !== "running")
    .sort((a, b) => (b.ended ?? b.started) - (a.ended ?? a.started));
  lines.push("", `Finished (${finished.length}, latest first${finished.length > 10 ? ", 10 shown" : ""})`);
  if (!finished.length) lines.push("  none");
  for (const run of finished.slice(0, 10)) {
    const took = run.ended ? duration(run.ended - run.started) : "?";
    const attempts = run.attempts === null ? "" : `${run.attempts} attempt${run.attempts === 1 ? "" : "s"}`;
    const extra = run.extra === "rerun" ? "  (re-run)" : run.extra === "not_in_plan" ? "  (not in plan)" : "";
    const state = run.state === "interrupted" ? `INTERRUPTED ${resultText(run)}` : resultText(run);
    lines.push(
      `  ${run.ended ? clock(run.ended) : "--:--:--"}  ${run.label.padEnd(24)} ${state.padEnd(40)} ${attempts.padEnd(10)} ${took}${extra}${rowTag(run, tagCtx)}`,
    );
  }
  return lines;
}

/** The board as text. `stable` leaves out the times that change every second, to tell when anything else changed. */
export function render(board: Board, options: Options, now: number, stable = false): string {
  const { runs, slots } = board;
  const counted = options.plan ? slots.flatMap((s) => (s.run ? [s.run] : [])) : runs;
  const tagCtx = rowTagContext(runs);
  const lines = [
    ...headerLines(board, options, counted, now, stable),
    ...targetLines(counted.length ? counted : runs),
    ...summaryLines(board, options.plan, counted),
    ...runningLines(runs, options, now, stable, tagCtx),
    ...finishedLines(runs, tagCtx),
  ];
  return `${lines.join("\n")}\n`;
}
