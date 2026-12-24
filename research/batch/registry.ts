/**
 * The batches of this machine and their runs, in one SQLite database that every checkout and worktree shares: the
 * queue in which batches run one at a time, in the order they started, and the record of what each batch plans and has
 * done. No server runs. Each change is one immediate transaction, which a process that dies lets go of by itself, and
 * the turn of a batch whose process is gone is taken back by the next batch that looks.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Physical cores, not SMT threads (runs are processes; their browsers have threads of their own): unique
 * (socket, core) pairs on Linux, sysctl on macOS, the logical count elsewhere.
 */
export function physicalCores(): number {
  const logical = Math.max(1, cpus().length);
  try {
    if (process.platform === "linux") {
      const cores = new Set<string>();
      let socket = "0";
      for (const line of readFileSync("/proc/cpuinfo", "utf8").split("\n")) {
        if (line.startsWith("physical id")) socket = line.split(":")[1]?.trim() ?? socket;
        else if (line.startsWith("core id")) cores.add(`${socket}:${line.split(":")[1]?.trim()}`);
      }
      if (cores.size > 0) return cores.size;
    } else if (process.platform === "darwin") {
      const n = Number(execFileSync("sysctl", ["-n", "hw.physicalcpu"], { encoding: "utf8", timeout: 2000 }).trim());
      if (Number.isInteger(n) && n >= 1) return n;
    }
  } catch {
    return logical;
  }
  return logical;
}

/** Memory one run under way may use: a host agent, its MCP worker and a browser. */
const RUN_BYTES = 2 * 1024 ** 3;

/**
 * The default parallelism when --parallel is omitted: bounded by physical cores and memory, so a bigger machine
 * runs more in parallel by default and a small one does not swap itself to death. An explicit --parallel is not
 * capped by it.
 */
export const MAX_RUNNING = Math.max(1, Math.min(physicalCores(), Math.floor(totalmem() / RUN_BYTES)));
const BUSY_MS = 60_000;

/** Not under WIZ_BROWSER_HOME, which a batch replaces for each run. The variable is for tests. */
export const registryFile = (): string =>
  process.env.WIZ_BROWSER_RESEARCH_BATCHES || join(homedir(), ".wiz-browser", "research", "batches.db");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT, pid INTEGER NOT NULL, pid_start TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  end_reason TEXT, out TEXT NOT NULL, cwd TEXT NOT NULL, agent TEXT NOT NULL, model TEXT, browser TEXT,
  commit_hash TEXT NOT NULL,
  parallel INTEGER NOT NULL, phase TEXT NOT NULL DEFAULT 'waiting');
CREATE TABLE IF NOT EXISTS runs (
  batch INTEGER NOT NULL, seq INTEGER NOT NULL, task TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL,
  serial INTEGER NOT NULL, state TEXT NOT NULL, home TEXT, started_at TEXT, ended_at TEXT, PRIMARY KEY (batch, seq));
CREATE TABLE IF NOT EXISTS dashboard (
  one INTEGER PRIMARY KEY CHECK (one = 1), pid INTEGER, pid_start TEXT, claimed_at INTEGER NOT NULL);
`;

export interface BatchInfo {
  out: string;
  cwd: string;
  agent: string;
  model: string | null;
  /** The browser a normal run of this batch resolves to, as the dashboard shows it beside the tool and model. */
  browser: string | null;
  commit: string;
  /** The runs the batch has under way at once, at most MAX_RUNNING. */
  parallel: number;
}

export interface PlannedRun {
  task: string;
  n: number;
  kind: string;
  serial: boolean;
}

export interface Registration {
  /** Whether it is this batch's turn: every batch that started before it has ended. Once true, it stays true. */
  myTurn(): boolean;
  /** The turn has come and beforeAll runs now (starting sites, resetting bookmarks): the batch is starting. */
  starting(): void;
  /** beforeAll is done and the runs are starting: the batch is running. */
  running(): void;
  /** Updates the batch's active parallel target (used by auto-parallel scaling for `npm run progress`). */
  setParallel(parallel: number): void;
  /** Run `seq` is under way, in this home. */
  start(seq: number, home: string): void;
  finish(seq: number): void;
  /** Gives up the turn, or the place in the queue. Safe to call again. */
  end(reason: "finished" | "stopped"): void;
}

/** /proc/PID/stat from field 3 on (the command name before it may hold spaces); null where /proc is not there. */
function processStat(pid: number): string[] | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  } catch {
    return null;
  }
}

/** When the process started (field 22), to tell it from a later one with the same pid. */
const processStart = (pid: number): string | null => processStat(pid)?.[19] ?? null;

function alive(pid: number, start: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const stat = processStat(pid);
  // Z and X: the process has ended and only waits for its parent to notice.
  if (stat && (stat[0] === "Z" || stat[0] === "X")) return false;
  return start === null || !stat || stat[19] === start;
}

function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const now = () => new Date().toISOString();

/** Ends a batch: what was running was interrupted, what was waiting will not run. */
function close(db: DatabaseSync, id: number, reason: string): void {
  db.prepare("UPDATE runs SET state = 'interrupted', ended_at = ? WHERE batch = ? AND state = 'running'").run(
    now(),
    id,
  );
  db.prepare("UPDATE runs SET state = 'dropped' WHERE batch = ? AND state = 'waiting'").run(id);
  db.prepare("UPDATE batches SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL").run(
    now(),
    reason,
    id,
  );
}

/** The batches whose process is gone give their slots and places back. */
function reap(db: DatabaseSync): void {
  const open = db.prepare("SELECT id, pid, pid_start FROM batches WHERE ended_at IS NULL").all();
  for (const row of open) {
    if (!alive(row.pid as number, row.pid_start as string | null)) close(db, row.id as number, "dead");
  }
}

function open(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
  db.exec(SCHEMA);
  // Databases from before the phase column: add it in place, every open row reading as still waiting its turn.
  // Browsers from before the browser column read as not recorded (null), shown as "-".
  const columns = db.prepare("PRAGMA table_info(batches)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "phase")) {
    db.exec("ALTER TABLE batches ADD COLUMN phase TEXT NOT NULL DEFAULT 'waiting'");
  }
  if (!columns.some((column) => column.name === "browser")) {
    db.exec("ALTER TABLE batches ADD COLUMN browser TEXT");
  }
  return db;
}

/** Refuses when a batch on this folder has not ended: two would make the same runs and mix their lines. */
function refuseSame(db: DatabaseSync, out: string): void {
  db.exec(SCHEMA);
  reap(db);
  const same = db.prepare("SELECT pid FROM batches WHERE ended_at IS NULL AND out = ?").get(out);
  if (same) throw new Error(`A batch with this --out is running or waiting (pid ${same.pid}): ${out}`);
}

/** As refuseSame, for a batch that has not taken its place yet, or never will because it has nothing to run. */
export function checkOut(file: string, out: string): void {
  const db = open(file);
  try {
    transaction(db, () => refuseSame(db, out));
  } finally {
    db.close();
  }
}

/** Puts a batch and its runs, in the order they are to start, at the end of the queue. */
export function register(file: string, info: BatchInfo, runs: PlannedRun[]): Registration {
  const db = open(file);
  const add = () => {
    refuseSame(db, info.out);
    const added = db
      .prepare(
        `INSERT INTO batches (pid, pid_start, started_at, out, cwd, agent, model, browser, commit_hash, parallel)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        process.pid,
        processStart(process.pid),
        now(),
        info.out,
        info.cwd,
        info.agent,
        info.model,
        info.browser,
        info.commit,
        info.parallel,
      );
    const batch = Number(added.lastInsertRowid);
    const insert = db.prepare(
      "INSERT INTO runs (batch, seq, task, n, kind, serial, state) VALUES (?, ?, ?, ?, ?, ?, 'waiting')",
    );
    for (const [seq, run] of runs.entries()) insert.run(batch, seq, run.task, run.n, run.kind, run.serial ? 1 : 0);
    return batch;
  };
  let id: number;
  try {
    id = transaction(db, add);
  } catch (error) {
    db.close();
    throw error;
  }

  let ended = false;
  const run = (sql: string, ...values: (string | number)[]) => transaction(db, () => db.prepare(sql).run(...values));
  return {
    myTurn: () =>
      transaction(db, () => {
        reap(db);
        return !db.prepare("SELECT 1 FROM batches WHERE ended_at IS NULL AND id < ?").get(id);
      }),
    starting: () => void run("UPDATE batches SET phase = 'starting' WHERE id = ? AND ended_at IS NULL", id),
    running: () => void run("UPDATE batches SET phase = 'running' WHERE id = ? AND ended_at IS NULL", id),
    setParallel: (parallel) =>
      void run("UPDATE batches SET parallel = ? WHERE id = ? AND ended_at IS NULL", parallel, id),
    start: (seq, home) =>
      void run(
        "UPDATE runs SET state = 'running', home = ?, started_at = ? WHERE batch = ? AND seq = ?",
        home,
        now(),
        id,
        seq,
      ),
    finish: (seq) =>
      void run("UPDATE runs SET state = 'done', ended_at = ? WHERE batch = ? AND seq = ?", now(), id, seq),
    end: (reason) => {
      if (ended) return;
      transaction(db, () => close(db, id, reason));
      ended = true;
      db.close();
    },
  };
}

type RunState = "waiting" | "running" | "done" | "interrupted" | "dropped";

export interface RunRecord {
  seq: number;
  task: string;
  n: number;
  kind: string;
  serial: boolean;
  state: RunState;
  home: string | null;
  startedAt: string | null;
}

type BatchPhase = "waiting" | "starting" | "running" | "ended";

export interface BatchRecord extends BatchInfo {
  id: number;
  startedAt: string;
  endedAt: string | null;
  /** finished, stopped (on an error or --max-ng), dead (its process went away), or null while it has not ended. */
  endReason: string | null;
  /** waiting for its turn, starting (beforeAll runs), running its runs, or ended. */
  phase: BatchPhase;
  runs: RunRecord[];
}

const PHASES: readonly BatchPhase[] = ["waiting", "starting", "running", "ended"];

/** A batch whose process is gone but which no batch has closed yet reads as dead, without writing anything. */
function batchRecord(row: Record<string, unknown>, runs: Record<string, unknown>[]): BatchRecord {
  const dead = row.ended_at === null && !alive(row.pid as number, row.pid_start as string | null);
  const endReason = dead ? "dead" : ((row.end_reason as string | null) ?? null);
  const stored = row.phase as string | undefined;
  const phase: BatchPhase =
    endReason !== null ? "ended" : stored && PHASES.includes(stored as BatchPhase) ? (stored as BatchPhase) : "waiting";
  const left: Partial<Record<RunState, RunState>> = dead ? { running: "interrupted", waiting: "dropped" } : {};
  return {
    id: row.id as number,
    out: row.out as string,
    cwd: row.cwd as string,
    agent: row.agent as string,
    model: row.model as string | null,
    browser: (row.browser as string | null) ?? null,
    commit: row.commit_hash as string,
    parallel: row.parallel as number,
    startedAt: row.started_at as string,
    endedAt: row.ended_at as string | null,
    endReason,
    phase,
    runs: runs.map((run) => ({
      seq: run.seq as number,
      task: run.task as string,
      n: run.n as number,
      kind: run.kind as string,
      serial: run.serial === 1,
      state: left[run.state as RunState] ?? (run.state as RunState),
      home: run.home as string | null,
      startedAt: run.started_at as string | null,
    })),
  };
}

/** Every batch, the latest first; none when there is no database yet. Writes nothing. */
export function readBatches(file: string): BatchRecord[] {
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    const runs = db.prepare("SELECT * FROM runs WHERE batch = ? ORDER BY seq");
    const rows = db.prepare("SELECT * FROM batches ORDER BY id DESC").all();
    return rows.map((row) => batchRecord(row, runs.all(row.id as number)));
  } finally {
    db.close();
  }
}

/**
 * The starts of the batch's --out folder, latest first. A resumed batch is a new start on the same folder: its runs
 * and the earlier start's runs are one set, and the earlier start's runs that the resume made are not counted twice.
 */
export function startsOf(batches: BatchRecord[], batch: BatchRecord): BatchRecord[] {
  return batches.filter((one) => one.out === batch.out).sort((a, b) => b.id - a.id);
}

/** How long a batch's claim to open the dashboard holds before the dashboard itself has said that it runs. */
const CLAIM_MS = 30_000;

function withDatabase<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = open(file);
  try {
    return transaction(db, () => {
      db.exec(SCHEMA);
      return work(db);
    });
  } finally {
    db.close();
  }
}

/** Whether the recorded dashboard runs, or a batch's claim to open one still holds. */
function held(db: DatabaseSync): "runs" | "claimed" | null {
  const row = db.prepare("SELECT pid, pid_start, claimed_at FROM dashboard").get();
  if (!row) return null;
  if (row.pid !== null) return alive(row.pid as number, row.pid_start as string | null) ? "runs" : null;
  return Date.now() - (row.claimed_at as number) < CLAIM_MS ? "claimed" : null;
}

/**
 * A claim when no dashboard runs and no batch is opening one: the caller has to open it, or give the claim back. Null
 * otherwise.
 */
export const claimDashboard = (file: string): number | null =>
  withDatabase(file, (db) => {
    if (held(db)) return null;
    const claim = Date.now();
    db.prepare("INSERT OR REPLACE INTO dashboard (one, pid, pid_start, claimed_at) VALUES (1, NULL, NULL, ?)").run(
      claim,
    );
    return claim;
  });

/** Gives back this claim, not a later one or a running dashboard. */
export const releaseDashboard = (file: string, claim: number): void =>
  withDatabase(file, (db) => void db.prepare("DELETE FROM dashboard WHERE pid IS NULL AND claimed_at = ?").run(claim));

/**
 * The dashboard says that it runs, in this process, unless another one that runs is recorded. Said again at each
 * screen, so that a dashboard left running is recorded after the recorded one has gone.
 */
export const dashboardRuns = (file: string): void =>
  withDatabase(file, (db) => {
    if (held(db) === "runs") return;
    db.prepare("INSERT OR REPLACE INTO dashboard (one, pid, pid_start, claimed_at) VALUES (1, ?, ?, ?)").run(
      process.pid,
      processStart(process.pid),
      Date.now(),
    );
  });
