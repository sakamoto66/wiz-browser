/** The event view of research/progress.ts: one line per log event, with times as this script saw them. */

import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  describe,
  duration,
  type Event,
  findLogs,
  findSessions,
  modified,
  phase,
  readNew,
  runName,
  type Session,
} from "./records.ts";

export interface IO {
  out(text: string): void;
  /** Whether out() writes to a terminal (the board then redraws in place). */
  tty?: boolean;
}

export interface Deps {
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface Followed {
  log: string;
  label: string;
  offset: number;
  last: Event | null;
  started: number | null;
  lastSeen: number;
  nextIdle: number;
  done: boolean;
  webarenaDir: string | null;
  webarenaFiles: Set<string>;
  doneAt: number | null;
}

const IDLE_MS = 60_000;
const POLL_MS = 500;
const DISCOVER_MS = 2_000;
const WEBARENA_WAIT_MS = 15_000;

/** The logs being followed: what has been read of each, and what to print next. */
class Follower {
  readonly followed = new Map<string, Followed>();
  sessions: Session[] = [];
  private readonly roots: string[];
  private readonly io: IO;
  private readonly deps: Deps;

  constructor(roots: string[], io: IO, deps: Deps) {
    this.roots = roots;
    this.io = io;
    this.deps = deps;
  }

  findSessions(): void {
    this.sessions = findSessions(this.roots);
  }

  follow(log: string, label: string, started: number | null, webarenaDir: string | null): Followed {
    const entry: Followed = {
      log,
      label,
      offset: 0,
      last: null,
      started,
      lastSeen: modified(log) ?? this.deps.now(),
      nextIdle: this.deps.now() + IDLE_MS,
      done: false,
      webarenaDir,
      webarenaFiles: new Set(),
      doneAt: null,
    };
    this.followed.set(log, entry);
    this.io.out(`── ${label}  log: ${log}\n`);
    return entry;
  }

  private prefix(entry: Followed, live: boolean): string {
    const tag = this.followed.size > 1 || this.sessions.length > 1 ? `[${entry.label}] ` : "";
    if (!live || entry.started === null) return `${tag}        `;
    return `${tag}+${duration(this.deps.now() - entry.started).padStart(6)} `;
  }

  private take(entry: Followed, event: Event, live: boolean): void {
    if (event.type === "run_start") {
      // A rerun of a WebArena task appends to the same log: the end before it is not this run's.
      entry.done = false;
      entry.doneAt = null;
      const at = Date.parse(event.started_at);
      if (Number.isFinite(at)) entry.started = at;
    }
    entry.last = event;
    const line = describe(event);
    if (line) {
      const [first, ...more] = line.split("\n");
      this.io.out(
        `${this.prefix(entry, live)}${first}\n${more.map((text) => `${this.prefix(entry, false)}${text}\n`).join("")}`,
      );
    }
    if (event.type === "run_end" || event.type === "start_failed") {
      entry.done = true;
      entry.doneAt = this.deps.now();
    }
  }

  /** Prints the new lines of a log. The first read is the run so far, shown without times. */
  drain(entry: Followed, live: boolean): void {
    const { events, offset } = readNew(entry.log, entry.offset);
    entry.offset = offset;
    for (const event of events) this.take(entry, event, live);
    if (events.length && live) {
      entry.lastSeen = this.deps.now();
      entry.nextIdle = entry.lastSeen + IDLE_MS;
    }
  }

  sessionFor(entry: Followed): Session | null {
    return this.sessions.find((s) => s.log === entry.log) ?? null;
  }

  statusLine(entry: Followed): string {
    const s = this.sessionFor(entry);
    const attempt = s?.attempt ? ` attempt ${s.attempt}/${s.maxAttempts ?? "?"}` : "";
    const elapsed = entry.started === null ? "" : ` elapsed ${duration(this.deps.now() - entry.started)}`;
    const quiet = entry.done ? "" : `, last event seen ${duration(this.deps.now() - entry.lastSeen)} ago`;
    return `${this.prefix(entry, false)}now:${attempt}${elapsed} — ${phase(entry.last, Boolean(s?.busy))}${quiet}\n`;
  }

  /** research/webarena.ts writes agent_response.json after run_end; eval writes eval_result.json. Names only. */
  webarenaFiles(entry: Followed, live: boolean): void {
    if (!entry.webarenaDir) return;
    for (const name of ["agent_response.json", "eval_result.json"]) {
      if (entry.webarenaFiles.has(name) || !existsSync(join(entry.webarenaDir, name))) continue;
      entry.webarenaFiles.add(name);
      this.io.out(`${this.prefix(entry, live)}wrote ${join(entry.webarenaDir, name)}\n`);
    }
  }

  /** Follows the logs of open sessions that are not followed yet. */
  discover(): void {
    this.findSessions();
    for (const s of this.sessions) {
      if (!s.log || this.followed.has(s.log)) continue;
      const label = `${s.task ?? "adhoc"}${s.id === "default" ? "" : ` --id ${s.id}`}`;
      const entry = this.follow(s.log, label, s.started, s.webarenaDir);
      this.drain(entry, false);
      if (!entry.done) this.io.out(this.statusLine(entry));
    }
  }

  /** New lines, written files, and the idle status of one followed log. */
  update(entry: Followed): void {
    this.drain(entry, true);
    this.webarenaFiles(entry, true);
    if (!entry.done && this.deps.now() >= entry.nextIdle) {
      this.io.out(this.statusLine(entry));
      entry.nextIdle = this.deps.now() + IDLE_MS;
    }
  }

  /** Whether nothing more is waited for from this run. */
  finished(entry: Followed): boolean {
    // A webarena finish writes agent_response.json after run_end, and eval_result.json with --eval: wait a little.
    const waited = entry.doneAt !== null && this.deps.now() - entry.doneAt >= WEBARENA_WAIT_MS;
    return entry.done && (!entry.webarenaDir || waited || entry.webarenaFiles.has("eval_result.json"));
  }

  /** Stops following a finished run once its session is closed. */
  drop(entry: Followed): void {
    if (this.sessions.some((s) => s.log === entry.log)) return;
    this.followed.delete(entry.log);
    if (!this.followed.size) this.io.out("Waiting for the next run (Ctrl-C to quit)\n");
  }
}

/** The --log run so far. true when there is nothing to watch. */
function startLog(watch: Follower, logArg: string, once: boolean, io: IO): boolean {
  const entry = watch.follow(logArg, runName(logArg) ?? basename(logArg, ".jsonl"), null, null);
  watch.findSessions();
  entry.webarenaDir =
    watch.sessionFor(entry)?.webarenaDir ?? (basename(logArg) === "wiz-browser.jsonl" ? dirname(logArg) : null);
  watch.drain(entry, false);
  if (entry.done) {
    watch.webarenaFiles(entry, false); // Already written when the run ended before this started.
    return true;
  }
  io.out(watch.statusLine(entry));
  return once;
}

/** The open sessions so far, or the last run when there is none. true when there is nothing to watch. */
function startSessions(watch: Follower, roots: string[], once: boolean, io: IO): boolean {
  watch.discover();
  if (watch.followed.size) return once;
  const last = findLogs(roots)[0];
  io.out(`No open session under: ${roots.join(", ")}\n`);
  if (last) {
    const { events } = readNew(last, 0);
    const latest = events.slice(Math.max(0, events.map((e) => e.type).lastIndexOf("run_start")));
    const end = latest.reverse().find((e) => e.type === "run_end" || e.type === "start_failed");
    io.out(
      `Last run log: ${last}\n${end ? `        ${describe(end)}\n` : "        (no run_end: the run did not finish)\n"}`,
    );
  }
  if (once) return true;
  io.out("Waiting for a run to start (Ctrl-C to quit)\n");
  return false;
}

/**
 * One line per event, as the events happen (--events, or --log FILE for one log). Returns when --once has printed, or
 * when the --log run has ended. Watches until killed otherwise.
 */
export async function events(
  roots: string[],
  logArg: string | null,
  once: boolean,
  io: IO,
  deps: Deps,
): Promise<number> {
  const watch = new Follower(roots, io, deps);
  const nothingToWatch = logArg ? startLog(watch, logArg, once, io) : startSessions(watch, roots, once, io);
  if (nothingToWatch) return 0;

  let nextDiscover = deps.now() + DISCOVER_MS;
  while (true) {
    await deps.sleep(POLL_MS);
    if (!logArg && deps.now() >= nextDiscover) {
      watch.discover();
      nextDiscover = deps.now() + DISCOVER_MS;
    } else if (logArg) {
      watch.findSessions();
    }
    for (const entry of [...watch.followed.values()]) {
      watch.update(entry);
      if (!watch.finished(entry)) continue;
      if (logArg) return 0;
      watch.drop(entry);
    }
  }
}
