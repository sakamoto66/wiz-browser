/** The process side of a run: `acpx exec` in its own process group, its output kept without account names. */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { ACPX_VERSION, lastMessage, redactLine, removeLiveRunDirs } from "./acpx.ts";
import { cutSecrets, leakedSecrets, maskSecrets, type Secret, secretsOf } from "./redact.ts";
import type { AcpxExit } from "./types.ts";

const KILL_AFTER_MS = 10_000;

/** The logs being written, under their temporary names. */
const unchecked = new Set<string>();

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Removes the unchecked logs of batches that were killed before they could check them. */
function removeLeftovers(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = /\.partial-(\d+)$/.exec(name)?.[1];
    if (pid && !alive(Number(pid))) rmSync(join(dir, name), { force: true });
  }
}

/**
 * Writes what it is given as lines, through redactLine, to a new file (an earlier run's log is not kept). A chunk may
 * end inside a character or a line: the rest waits for the next chunk, and `end` writes the last line. `seen` gets each
 * line as it came, for what must be read before the masking; it is not to be stored.
 *
 * The file has a temporary name until `end` has found none of the `secrets` in it, also across the host's messages.
 * `end` answers the names of those it did find, and then the file is removed instead of named.
 */
export function redactedWriter(
  file: string,
  seen?: (line: string) => void,
  secrets: readonly Secret[] = [],
): { write(chunk: Buffer | string): void; end(): Promise<string[]> } {
  removeLeftovers(dirname(file));
  rmSync(file, { force: true });
  const partial = `${file}.partial-${process.pid}`;
  unchecked.add(partial);
  const stream = createWriteStream(partial, { flags: "w", mode: 0o600 });
  // A failed write is answered by `end`; unhandled here, it would stop the whole batch.
  stream.on("error", () => {});
  const decoder = new StringDecoder("utf8");
  let rest = "";
  // The messages' pieces as they came: the masking may hide one part of a key cut in two and leave the other.
  const pieces: string[] = [];
  const emit = (line: string) => {
    seen?.(line);
    if (secrets.length && line.includes("_chunk")) pieces.push(line);
    const kept = redactLine(line, secrets);
    if (kept !== null) stream.write(`${kept}\n`);
  };
  return {
    write(chunk) {
      const lines = (rest + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(emit);
    },
    async end() {
      rest += decoder.end();
      if (rest) emit(rest);
      rest = "";
      try {
        stream.end();
        await finished(stream);
        const leaked = secrets.length
          ? [...leakedSecrets(readFileSync(partial, "utf8"), secrets), ...cutSecrets(pieces.join("\n"), secrets)]
          : [];
        if (leaked.length) rmSync(partial, { force: true });
        else renameSync(partial, file);
        return [...new Set(leaked)];
      } catch (error) {
        // A log that could not be checked or named is not kept.
        rmSync(partial, { force: true });
        throw error;
      } finally {
        unchecked.delete(partial);
      }
    },
  };
}

/** The process groups of the runs under way, for the batch's own stop. */
const running = new Set<ChildProcess>();

/** Stops a run's whole process group: SIGTERM, then SIGKILL if it is still there. */
export function stopGroup(child: ChildProcess, kill: typeof process.kill = process.kill): () => void {
  const signal = (name: NodeJS.Signals) => {
    try {
      if (child.pid) kill(-child.pid, name);
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), KILL_AFTER_MS);
  timer.unref();
  return () => clearTimeout(timer);
}

let handlers = false;

/** On SIGINT or SIGTERM the batch stops its runs, removes their working directories, and exits. */
function installStopHandlers(): void {
  if (handlers) return;
  handlers = true;
  for (const name of ["SIGINT", "SIGTERM"] as const) {
    process.once(name, () => {
      for (const child of running) stopGroup(child);
      removeLiveRunDirs();
      for (const partial of unchecked) rmSync(partial, { force: true });
      process.exit(name === "SIGINT" ? 130 : 143);
    });
  }
}

export interface AcpxRun {
  cwd: string;
  env: Record<string, string>;
  log: string;
  limitMs: number;
}

/** `acpx exec` through npx at the pinned version; its output goes to `log` with account names removed. */
export function runAcpx(args: string[], run: AcpxRun, spawnFn: typeof spawn = spawn): Promise<AcpxExit> {
  installStopHandlers();
  return new Promise<AcpxExit>((done) => {
    // The answer is read from the message as the host wrote it: a masked address would be a wrong answer.
    const message = lastMessage();
    const secrets = secretsOf(run.env);
    const out = redactedWriter(
      run.log,
      (line) => {
        try {
          message.add(JSON.parse(line));
        } catch {
          // Not a protocol message.
        }
      },
      secrets,
    );
    const err = redactedWriter(`${run.log}.stderr`, undefined, secrets);
    // Its own group, so that the host and its tools stop with it.
    const child = spawnFn("npx", ["-y", `acpx@${ACPX_VERSION}`, ...args], {
      cwd: run.cwd,
      env: run.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    running.add(child);
    let killed = false;
    let cancel = () => {};
    const timer = setTimeout(() => {
      killed = true;
      cancel = stopGroup(child);
    }, run.limitMs);
    child.stdout?.on("data", (chunk) => out.write(chunk));
    child.stderr?.on("data", (chunk) => err.write(chunk));
    let finished = false;
    const finish = async (code: number | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      cancel();
      running.delete(child);
      const ended = await Promise.allSettled([out.end(), err.end()]);
      const leaked = [...new Set(ended.flatMap((one) => (one.status === "fulfilled" ? one.value : [])))];
      const failed = ended.find((one) => one.status === "rejected");
      let removed = leaked.length ? `the acpx log still held ${leaked.join(", ")} and was removed` : error;
      if (failed) removed = maskSecrets(`could not finish the acpx log: ${failed.reason}`, secrets);
      // The last two messages: the answer may end the one before a short closing line. It is stored too (an answer
      // file), so the run's keys are masked in it; an address in it stays.
      const said = maskSecrets(message.recent(), secrets);
      done({ code, killed, ...(said ? { said } : {}), ...(removed ? { error: removed } : {}) });
    };
    child.on("error", (error) => void finish(null, error.message));
    child.on("close", (code) => void finish(code));
  });
}
