/** The process side of a run: `acpx exec` in its own process group, its output kept without account names. */

import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { ACPX_VERSION, lastMessage, redactLine, removeLiveRunDirs } from "./acpx.ts";
import type { AcpxExit } from "./types.ts";

const KILL_AFTER_MS = 10_000;

/**
 * Writes what it is given as lines, through redactLine, to a new file (an earlier run's log is not kept). A chunk may
 * end inside a character or a line: the rest waits for the next chunk, and `end` writes the last line. `seen` gets each
 * line as it came, for what must be read before the masking; it is not to be stored.
 */
export function redactedWriter(
  file: string,
  seen?: (line: string) => void,
): { write(chunk: Buffer | string): void; end(): Promise<void> } {
  const stream = createWriteStream(file, { flags: "w", mode: 0o600 });
  const decoder = new StringDecoder("utf8");
  let rest = "";
  const emit = (line: string) => {
    seen?.(line);
    const kept = redactLine(line);
    if (kept !== null) stream.write(`${kept}\n`);
  };
  return {
    write(chunk) {
      const lines = (rest + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split("\n");
      rest = lines.pop() ?? "";
      lines.forEach(emit);
    },
    end() {
      rest += decoder.end();
      if (rest) emit(rest);
      rest = "";
      return new Promise((done) => stream.end(done));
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
    const out = redactedWriter(run.log, (line) => {
      try {
        message.add(JSON.parse(line));
      } catch {
        // Not a protocol message.
      }
    });
    const err = redactedWriter(`${run.log}.stderr`);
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
      await Promise.all([out.end(), err.end()]);
      // The last two messages: the answer may end the one before a short closing line.
      const said = message.recent();
      done({ code, killed, ...(said ? { said } : {}), ...(error ? { error } : {}) });
    };
    child.on("error", (error) => void finish(null, error.message));
    child.on("close", (code) => void finish(code));
  });
}
