/**
 * The board: every run counted since a start time, per skill (wiz-browser-research and wiz-browser-webarena-research), against
 * a plan the person gives (a task list or counts), with the open runs and whether they move. Redrawn in a terminal.
 *
 * Counting rules:
 *   - A run counts when its run_start is at or after the origin (--since, else when the board started), or when its
 *     session was already open at that time. Older runs are not counted.
 *   - The plan has slots: one per listed task (a name listed twice is two slots), or N per skill or overall. A slot is
 *     taken by the earliest counted run of that task (any task for a count), finished or not, failed or not. Later runs
 *     of the same task are re-runs: they are counted in the results but take no slot, so done never exceeds the plan.
 *     Runs of tasks not in a list are counted in the results and shown as not in the plan.
 *   - Result: one verdict for every run's verify() — ok, ng or pending (not judged yet). Research tasks judge
 *     run_end's verified only (status=done is not success); WebArena runs judge the score in eval_result.json
 *     (score and status only; the rest holds expected answers and is not read), pending until it is scored.
 *   - A run with no run_end, no open session, and no write for a while is interrupted. It counts as done, not OK.
 *   - An open run is stalled when its log has not changed for --stall minutes (default 5), or its browser is gone.
 *     A run whose wiz-browser command still runs is shown as stalled too, but as a command that runs without events.
 *   - ETA needs a plan and one done slot: remaining slots × (time since the first counted run started ÷ done slots),
 *     so the time the host spends between runs and running several at once are both in the rate.
 */

import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clip, describe, type Event, findLogs, findSessions, modified, readNew, type Session } from "./records.ts";

type Skill = "research" | "webarena";

export interface Plan {
  /** Task names (webarena_ID for WebArena), one per slot, in the order given. */
  tasks: string[] | null;
  /** Slot counts per skill, and for any skill. */
  counts: { research: number; webarena: number; any: number };
  /** How it was given, for the header. */
  source: string;
}

export interface Options {
  roots: string[];
  plan: Plan | null;
  /** Epoch ms: runs that started before it are not counted, unless their session was open then. */
  origin: number;
  originSource: string;
  /** Optional label for the plan, shown on its own line only when given. */
  name?: string | null;
  stallMs: number;
}

/** What a log has said so far; read again only from where it stopped. */
interface LogState {
  path: string;
  offset: number;
  task: string | null;
  git: string | null;
  engine: string | null;
  started: number | null;
  end: Event | null;
  last: Event | null;
  lastMtime: number | null;
}

export interface Run {
  log: string;
  task: string;
  skill: Skill;
  label: string;
  arm: string | null;
  git: string | null;
  engine: string | null;
  started: number;
  state: "running" | "done" | "interrupted";
  ended: number | null;
  /** The run's verify() verdict: ok, ng, or pending when it has not been judged yet; null while running. */
  result: "ok" | "ng" | "pending" | null;
  kind: string | null;
  attempts: number | null;
  status: string | null;
  session: Session | null;
  last: Event | null;
  quietMs: number;
  /** Set when the run takes a plan slot. */
  slot: boolean;
  /** Not in the task list, or a later run of a task that already has its slots. */
  extra: "not_in_plan" | "rerun" | null;
}

const INTERRUPTED_QUIET_MS = 30_000;

function skillOf(task: string): Skill {
  return task.startsWith("webarena_") ? "webarena" : "research";
}

function formatGit(git: unknown): string | null {
  if (!git || typeof git !== "object") return null;
  const g = git as { branch?: unknown; commit?: unknown; dirty?: unknown };
  const branch = typeof g.branch === "string" && g.branch ? g.branch : null;
  const short = typeof g.commit === "string" && g.commit ? g.commit.slice(0, 7) : null;
  const base = branch && short ? `${branch}@${short}` : (branch ?? short);
  if (!base) return null;
  return g.dirty === true ? `${base}*` : base;
}

function armOf(logPath: string): string | null {
  const normalized = logPath.replace(/\\/g, "/");
  const webarena = /\/runs\/webarena\/(.+?)\/\d+\/wiz-browser\.jsonl$/.exec(normalized);
  if (webarena) return webarena[1];
  const batch = /\/runs\/batch\/(.+?)\/homes\//.exec(normalized);
  if (batch) return batch[1];
  return null;
}

/** `hotel_filter,webarena/94,webarena_95` → task names; webarena/ID becomes webarena_ID. */
export function parseTaskList(text: string): string[] {
  return text
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (name.startsWith("webarena/") ? `webarena_${name.slice("webarena/".length)}` : name));
}

/** Only the top-level score and status. The file also holds the expected answers; nothing else is kept or shown. */
export function scoreOf(taskDir: string): { score: number | null; status: string | null } | null {
  try {
    const parsed = JSON.parse(readFileSync(join(taskDir, "eval_result.json"), "utf8")) as Record<string, unknown>;
    return {
      score: typeof parsed.score === "number" ? parsed.score : null,
      status: typeof parsed.status === "string" ? parsed.status : null,
    };
  } catch {
    return null;
  }
}

/** Whether a WebArena run's verify() fails: true NG, false OK, null when it is not scored yet. */
export function scoreFailed(taskDir: string): boolean | null {
  const score = scoreOf(taskDir);
  if (!score || (score.score === null && score.status === null)) return null;
  return !(score.status === "success" || (score.status === null && score.score === 1));
}

function lastOutcome(end: Event): string | null {
  const outcomes = Array.isArray(end.attempt_outcomes) ? end.attempt_outcomes : [];
  const last = outcomes[outcomes.length - 1];
  return last && typeof last.outcome === "string" ? last.outcome : null;
}

/** The verify() verdict of a finished run, and its kind when it is not OK. */
function judge(run: Run, end: Event | null): Pick<Run, "result" | "kind"> {
  if (run.state === "interrupted")
    return { result: run.skill === "webarena" ? "pending" : "ng", kind: "interrupted (no run_end)" };
  if (!end) return { result: null, kind: null };
  if (end.type === "start_failed") return { result: run.skill === "webarena" ? "pending" : "ng", kind: "start_failed" };
  const why = `${clip(end.status ?? "?", 16)}/${clip(lastOutcome(end) ?? "?", 20)}`;
  if (run.skill === "webarena") {
    const score = scoreOf(dirname(run.log));
    if (!score || (score.score === null && score.status === null)) return { result: "pending", kind: why };
    const ok = score.status === "success" || (score.status === null && score.score === 1);
    return ok ? { result: "ok", kind: null } : { result: "ng", kind: `${why} score ${score.score ?? "?"}` };
  }
  if (end.verified === true) return { result: "ok", kind: null };
  if (end.verified === false) return { result: "ng", kind: end.status === "done" ? `${why} (verify NG)` : why };
  const pageClosed =
    end.status === "closed_by_page" ||
    (typeof end.evidence === "object" &&
      end.evidence !== null &&
      (end.evidence as { page_closed?: unknown }).page_closed === true);
  if (pageClosed) return { result: "ng", kind: end.status === "closed_by_page" ? why : `${why} (page_closed)` };
  return { result: "ng", kind: `${why} no verify()` };
}

export interface Board {
  runs: Run[];
  slots: { skill: Skill | "any"; task: string | null; run: Run | null }[];
}

function engineOf(event: Event): string | null {
  if (typeof event.engine === "string" && event.engine) return clip(event.engine, 24);
  return typeof event.chrome === "string" || typeof event.chrome_host === "string" ? "chrome" : null;
}

function takeEvent(state: LogState, event: Event): void {
  if (event.type === "run_start") {
    // A rerun of a WebArena task appends to the same log: the end before it is not this run's.
    state.end = null;
    state.task = typeof event.task === "string" && event.task ? event.task : "adhoc";
    state.git = formatGit(event.git);
    state.engine = engineOf(event);
    const at = Date.parse(event.started_at);
    state.started = Number.isFinite(at) ? at : null;
  }
  if (event.type === "run_end" || event.type === "start_failed") {
    state.end = event;
    if (state.started === null && typeof event.started_at === "string") state.started = Date.parse(event.started_at);
  }
  if (describe(event) !== null) state.last = event;
}

/** Reads what a log has said since the last call. */
function readLog(path: string, logs: Map<string, LogState>): LogState {
  let state = logs.get(path);
  if (!state) {
    state = {
      path,
      offset: 0,
      task: null,
      git: null,
      engine: null,
      started: null,
      end: null,
      last: null,
      lastMtime: null,
    };
    logs.set(path, state);
  }
  const { events, offset } = readNew(path, state.offset);
  state.offset = offset;
  for (const event of events) takeEvent(state, event);
  state.lastMtime = modified(path);
  return state;
}

function endedAt(state: LogState, started: number, running: boolean): number | null {
  if (state.end && typeof state.end.elapsed_ms === "number") return started + state.end.elapsed_ms;
  return state.end || !running ? state.lastMtime : null;
}

/** One run from its log and its open session, if any. */
function toRun(state: LogState, started: number, session: Session | null, now: number): Run {
  const path = state.path;
  const task = state.task ?? session?.task ?? basename(path, ".jsonl");
  const quietMs = state.lastMtime === null ? 0 : Math.max(0, now - state.lastMtime);
  const running = !state.end && (session !== null || quietMs < INTERRUPTED_QUIET_MS);
  const run: Run = {
    log: path,
    task,
    skill: skillOf(task),
    label: `${clip(task, 40)}${session && session.id !== "default" ? ` --id ${session.id}` : ""}`,
    arm: armOf(path),
    git: state.git,
    engine: state.engine ?? session?.engine ?? null,
    started,
    state: state.end ? "done" : running ? "running" : "interrupted",
    ended: endedAt(state, started, running),
    result: null,
    kind: null,
    attempts: state.end && typeof state.end.attempts === "number" ? state.end.attempts : (session?.attempt ?? null),
    status: state.end && typeof state.end.status === "string" ? state.end.status : null,
    session,
    last: state.last,
    quietMs,
    slot: false,
    extra: null,
  };
  Object.assign(run, judge(run, state.end));
  return run;
}

/** Reads the records and counts. `logs` keeps what was read between calls. */
export function collect(options: Options, logs: Map<string, LogState>, now: number, openAtOrigin: Set<string>): Board {
  const sessions = findSessions(options.roots);
  const byLog = new Map(sessions.filter((s) => s.log).map((s) => [s.log as string, s]));
  const paths = new Set([...findLogs(options.roots, options.origin), ...byLog.keys()]);
  const runs: Run[] = [];
  for (const path of paths) {
    const state = readLog(path, logs);
    const session = byLog.get(path) ?? null;
    if (state.started === null) state.started = session?.started ?? null;
    if (state.started === null) continue; // Not written yet.
    if (state.started < options.origin && !openAtOrigin.has(path)) continue;
    runs.push(toRun(state, state.started, session, now));
  }
  runs.sort((a, b) => a.started - b.started);
  return { runs, slots: assign(options.plan, runs) };
}

/** Gives each plan slot its earliest run, in start order. */
function assign(plan: Plan | null, runs: Run[]): Board["slots"] {
  if (!plan) return [];
  const slots: Board["slots"] = plan.tasks
    ? plan.tasks.map((task) => ({ skill: skillOf(task), task, run: null }))
    : [
        ...Array.from({ length: plan.counts.research }, () => ({ skill: "research" as const, task: null, run: null })),
        ...Array.from({ length: plan.counts.webarena }, () => ({ skill: "webarena" as const, task: null, run: null })),
        ...Array.from({ length: plan.counts.any }, () => ({ skill: "any" as const, task: null, run: null })),
      ];
  for (const run of runs) {
    const slot =
      slots.find((s) => !s.run && s.task !== null && s.task === run.task) ??
      slots.find((s) => !s.run && s.task === null && s.skill === run.skill) ??
      slots.find((s) => !s.run && s.task === null && s.skill === "any");
    if (slot) {
      slot.run = run;
      run.slot = true;
    } else {
      run.extra = plan.tasks && !plan.tasks.includes(run.task) ? "not_in_plan" : "rerun";
    }
  }
  return slots;
}
