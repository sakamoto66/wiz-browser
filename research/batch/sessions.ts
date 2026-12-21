/**
 * Every task session of a run, recorded beside the one that gave the row its result: a host can start another after
 * finish, even after its line was written and its pane closed. Derived metrics below do not change the result row.
 * Research tasks only: a WebArena task appends to one log in the batch's out folder, not in the run's home.
 */

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { jsonLines, list } from "./shared.ts";
import type { Json, Session } from "./types.ts";

/** The task's session logs in a run's home, oldest first; wiz-browser query's adhoc.jsonl is not one of them. */
const sessionLogs = (home: string, task: string): string[] =>
  list(join(home, "runs"))
    .sort()
    .map((stamp) => join(home, "runs", stamp, `${task}.jsonl`))
    .filter((log) => existsSync(log));

export function readSessions(home: string, task: string): Session[] {
  return sessionLogs(home, task).map((log) => {
    const lines = jsonLines(log);
    const end = lines.findLast((line) => line.type === "run_end");
    return {
      log,
      status: end?.status ?? null,
      verified: end?.verified ?? null,
      actions: end?.actions ?? lines.filter((line) => line.type === "step").length,
      run_end: Boolean(end),
    };
  });
}

/** A task is verified when its primary result or any recorded task session passes verify(). */
export function taskVerifiedOf(row: Json): boolean | null {
  const sessions = Array.isArray(row.sessions) ? (row.sessions as Session[]) : [];
  if (row.verified === true || sessions.some((one) => one.run_end && one.verified === true)) return true;
  if (row.verified === false || sessions.some((one) => one.verified === false)) return false;
  return null;
}

/** Clean only when every recorded session ended done and passed verify(); null means sessions were not read. */
export function runCleanOf(row: Json): boolean | null {
  if (!Array.isArray(row.sessions) || row.sessions.length === 0) return null;
  return row.sessions.every((one: Session) => one.run_end && one.status === "done" && one.verified === true);
}

export function runCleanLines(rows: Json[]): string[] {
  const checked = rows.filter((row) => runCleanOf(row) !== null);
  const clean = checked.filter((row) => runCleanOf(row) === true).length;
  const unchecked = rows.length - checked.length;
  const unclean = rows.filter((row) => runCleanOf(row) === false);
  return [
    `RUN_CLEAN ${clean}/${checked.length} (all sessions ended done and verified)`,
    `RUN_CLEAN_UNCHECKED ${unchecked}/${rows.length}`,
    ...(unclean.length
      ? [`RUN_NOT_CLEAN ${unclean.length}: ${unclean.map((row) => `${row.task} #${row.n}`).join(", ")}`]
      : []),
  ];
}

const homeName = (log: string) => basename(dirname(dirname(dirname(log))));

/** The name of the home a row says it ran in: its home, else the one its log is in. */
const namedHome = (row: Json): string | null => {
  if (row.home) return basename(row.home);
  return row.log ? homeName(row.log) : null;
};

/**
 * The home of each row, under out/homes so that a moved batch folder still reads. A row from before `home` with no log
 * gets one only when a single unclaimed folder is named after its task and number, and no other such row wants it.
 */
function homesOf(out: string, rows: Json[]): (string | null)[] {
  const named = rows.map(namedHome);
  const claimed = new Set(named);
  const unclaimed = list(join(out, "homes")).filter((name) => !claimed.has(name));
  const runOf = (row: Json) => `${row.task}-${row.n}-`;
  return rows.map((row, i) => {
    let name = named[i];
    if (!name) {
      const prefix = runOf(row);
      const found = unclaimed.filter((one) => one.startsWith(prefix) && /^[0-9a-f]{8}$/.test(one.slice(prefix.length)));
      const rivals = rows.filter((other, j) => !named[j] && runOf(other) === prefix);
      if (found.length === 1 && rivals.length === 1) name = found[0];
    }
    return name ? join(out, "homes", name) : null;
  });
}

const sessionKey = (session: Session) => `${basename(dirname(session.log))}/${basename(session.log)}`;

/** readSessions, or null with a warning when a log cannot be read: the run is then unchecked, not stopped. */
export function trySessions(read: () => Session[], home: string, warn: (text: string) => void): Session[] | null {
  try {
    return read();
  } catch (error) {
    warn(`WARNING: could not read the sessions of ${home}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Reads the rows' homes again. A session a row already holds stays when its log is gone. A row whose home cannot be
 * read loses a record of fewer than two sessions, so that it is not counted as single. Changes no file.
 */
export function refreshSessions(out: string, rows: Json[], warn: (text: string) => void): void {
  const homes = homesOf(out, rows);
  rows.forEach((row, i) => {
    const home = homes[i];
    const found = new Map<string, Session>();
    for (const one of (row.sessions ?? []) as Session[]) found.set(sessionKey(one), one);
    const read = home ? trySessions(() => readSessions(home, row.task), home, warn) : [];
    if (!read) {
      if (!(row.sessions?.length > 1)) delete row.sessions;
      return;
    }
    for (const one of read) found.set(sessionKey(one), one);
    row.sessions = [...found].sort(([a], [b]) => a.localeCompare(b)).map(([, one]) => one);
  });
}

/** Writes one key of the rows into their lines of results.jsonl, matched by home; nothing else in a line changes. */
export function saveKey(results: string, rows: Json[], key: "sessions"): void {
  if (!existsSync(results)) return;
  const values = new Map(rows.filter((row) => row.home).map((row) => [row.home, row[key]]));
  const before = readFileSync(results, "utf8");
  const after = before
    .split("\n")
    .map((line) => {
      try {
        const row = JSON.parse(line);
        // An undefined value removes the key.
        return values.has(row.home) ? JSON.stringify({ ...row, [key]: values.get(row.home) }) : line;
      } catch {
        return line;
      }
    })
    .join("\n");
  if (after !== before) writeFileAtomic(results, after);
}

const describe = (one: Session) =>
  one.run_end ? `${one.status} verified=${one.verified} actions=${one.actions}` : `no run_end actions=${one.actions}`;

/**
 * MULTI_SESSION n/N: of the N runs with at least one session log read, the n with two or more. Runs with none read are
 * counted apart as unchecked, never as single.
 */
export function multiSessionLines(rows: Json[]): string[] {
  const read = rows.filter((row) => row.sessions?.length > 0);
  const multi = read.filter((row) => row.sessions.length > 1);
  const unchecked = rows.length - read.length;
  return [
    `MULTI_SESSION ${multi.length}/${read.length} (runs with 2+ task sessions / runs with a session log read)`,
    ...multi.map(
      (row) =>
        `  ${row.task} #${row.n} ${row.model} task_verified=${taskVerifiedOf(row)} run_clean=${runCleanOf(row)}: ` +
        row.sessions.map(describe).join(" | "),
    ),
    ...(unchecked > 0 ? [`SESSIONS_UNCHECKED ${unchecked} run(s): no session log read`] : []),
  ];
}
