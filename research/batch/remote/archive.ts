/** Takes a worker's archive into the batch's out, treating everything in it as untrusted. */

import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonLines } from "../shared.ts";
import type { Json } from "../types.ts";

/** Extracts into a new empty folder, refusing links and paths that leave it. */
function extract(archive: string): string {
  const tar = (args: string[]) => execFileSync("tar", args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
  const lines = (text: string) => text.split("\n").filter(Boolean);
  if (lines(tar(["-tvzf", archive])).some((line) => line[0] !== "-" && line[0] !== "d")) {
    throw new Error(`Not only files and folders: ${archive}`);
  }
  if (lines(tar(["-tzf", archive])).some((name) => name.startsWith("/") || name.split("/").includes(".."))) {
    throw new Error(`Path leaves the folder: ${archive}`);
  }
  const into = mkdtempSync(join(tmpdir(), "batch-remote-"));
  tar(["-xzf", archive, "-C", into, "--no-same-owner"]);
  return into;
}

interface ExpectedKey {
  agent: string;
  model: string | null;
  profile: string;
  n: number;
}

export interface Assignment {
  /** The worker's name: its archive and its folder in OUT/workers. */
  name: string;
  /** The task names (webarena_ID) this worker was given, mapped to each run's expected key fields. */
  tasks: Map<string, ExpectedKey>;
}

export interface Taken {
  rows: Json[];
  /** The worker script's exit code; null when it sent none. */
  status: number | null;
  /** The end of its log. */
  tail: string;
}

const readText = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");

function matchesRun(row: Json, commit: string, expected: ExpectedKey): boolean {
  return (
    row.commit === commit &&
    row.agent === expected.agent &&
    row.model === expected.model &&
    row.profile === expected.profile &&
    typeof row.n === "number" &&
    Number.isInteger(row.n) &&
    row.n >= 1 &&
    row.n === expected.n
  );
}

/**
 * Copies the runs of the worker's own tasks into `out` as a local run leaves them, and returns their rows with the
 * paths of this machine. A line for a task it was not given, of another commit, or with unexpected run key fields
 * (`agent`, `model`, `profile`, `n`) is left out.
 */
export function takeArchive(archive: string, out: string, commit: string, assignment: Assignment): Taken {
  const from = extract(archive);
  try {
    const kept = join(out, "workers", assignment.name);
    mkdirSync(kept, { recursive: true });
    for (const name of ["worker.log", "worker.status", "run_meta.json", "eval_log.txt"]) {
      if (existsSync(join(from, name))) cpSync(join(from, name), join(kept, name));
    }
    const rows: Json[] = [];
    const taken = new Set<string>();
    for (const row of jsonLines(join(from, "results.jsonl"))) {
      if (row === null || typeof row !== "object" || typeof row.task !== "string") continue;
      const task = row.task;
      const id = /^webarena_(\d+)$/.exec(task)?.[1];
      const expected = assignment.tasks.get(task);
      if (!id || !expected || taken.has(task) || !matchesRun(row, commit, expected)) continue;
      taken.add(task);
      const dir = join(out, id);
      // A folder with no row is what an interrupted earlier start left.
      rmSync(dir, { recursive: true, force: true });
      if (existsSync(join(from, id))) cpSync(join(from, id), dir, { recursive: true });
      const acpx = join("acpx", `${task}-${row.n}.ndjson`);
      if (existsSync(join(from, acpx))) {
        mkdirSync(join(out, "acpx"), { recursive: true });
        cpSync(join(from, acpx), join(out, acpx));
      }
      const log = join(dir, "wiz-browser.jsonl");
      rows.push({
        ...row,
        executor: "claude-cloud",
        home: null,
        log: existsSync(log) ? log : null,
        acpx_log: existsSync(join(out, acpx)) ? join(out, acpx) : null,
      });
    }
    for (const row of rows) appendFileSync(join(out, "results.jsonl"), `${JSON.stringify(row)}\n`);
    const status = readText(join(from, "worker.status")).trim();
    return {
      rows,
      status: status === "" ? null : Number(status),
      tail: readText(join(from, "worker.log")).split("\n").slice(-15).join("\n"),
    };
  } finally {
    rmSync(from, { recursive: true, force: true });
  }
}
