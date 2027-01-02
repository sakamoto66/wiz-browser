/** The MCP server's side of its session process (worker.ts). */

import { type ChildProcess, fork } from "node:child_process";
import { sleep } from "../core/format.ts";
import { id as currentSessionId } from "../storage/session-paths.ts";

/** What to run as the session process: worker.ts, or an entry that calls its runWorker with hooks of its own. */
export interface WorkerSpec {
  script: string;
  args?: string[];
}

export type WorkerRequest = { id: number; name: string; args: Record<string, unknown> } | { shutdown: true };
export type WorkerReply = { id: number; result: unknown } | { id: number; error: string };

/** How long the process may take to close its sessions: a HAR to write, a verify() to run. */
const CLOSE_MS = 30_000;

interface Waiting {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** A dead process could not stop its browsers: the saved state of each session says what to stop. */
async function cleanUp(sessions: Set<string>, pid: number | undefined): Promise<void> {
  const session = await import("../storage/session.ts");
  // run_batch names its sessions in the process, so the server only knows them by its pid.
  const batch = session.active().flatMap(([sid]) => (sid.startsWith(`batch-${pid}-`) ? [sid] : []));
  for (const sid of new Set([...sessions, ...batch])) {
    let release: () => void;
    try {
      release = session.lock(sid);
    } catch {
      continue; // Closed here, and since opened under the same name by another server: that one's to close.
    }
    try {
      const state = session.load(sid);
      if (!state) continue;
      await session.stopChrome(state).catch(() => {});
      session.clear(sid, { keepLedger: true });
    } finally {
      release();
    }
  }
  sessions.clear();
}

export function sessionWorker(spec: WorkerSpec) {
  let child: ChildProcess | null = null;
  let closing = false;
  let cleaning: Promise<void> = Promise.resolve();
  let nextId = 1;
  const pending = new Map<number, Waiting>();
  const sessions = new Set<string>();

  function lost(how: string, pid: number | undefined): void {
    const waiting = [...pending.values()];
    pending.clear();
    cleaning = cleanUp(sessions, pid)
      .catch(() => {})
      .then(() => {
        const message = `The session's browser process died (${how}). The session is closed; start a new one`;
        for (const call of waiting) call.reject(new Error(message));
      });
  }

  function running(): ChildProcess {
    if (child) return child;
    // Its stdout goes to our stderr: our stdout is the MCP stream.
    const started = fork(spec.script, spec.args ?? [], { stdio: ["ignore", 2, 2, "ipc"] });
    started.on("message", (reply: WorkerReply) => {
      const waiting = pending.get(reply.id);
      pending.delete(reply.id);
      if ("error" in reply) waiting?.reject(new Error(reply.error));
      else waiting?.resolve(reply.result);
    });
    const ended = (how: string) => {
      if (child !== started) return;
      child = null;
      // An exit of its own after being told to end has closed its sessions. A crash or a kill has not.
      if (!closing || pending.size > 0 || how !== "exit 0") lost(how, started.pid);
    };
    started.on("exit", (code, signal) => ended(signal ?? `exit ${code}`));
    started.on("error", (error) => ended(error.message));
    child = started;
    return started;
  }

  return {
    async call(name: string, args: Record<string, unknown>): Promise<unknown> {
      if (closing) throw new Error("MCP server is shutting down");
      await cleaning;
      const sid = typeof args.session === "string" && args.session.trim() ? args.session.trim() : currentSessionId();
      const tracksSession =
        name !== "browser_playbook" &&
        !(name === "browser_session" && args.action !== "close" && args.action !== "auth_save");
      const alreadyTracked = sessions.has(sid);
      if (tracksSession) sessions.add(sid);
      try {
        return await new Promise((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          const fail = (error: unknown) => {
            pending.delete(id);
            if (tracksSession && !alreadyTracked) sessions.delete(sid);
            reject(error);
          };
          try {
            running().send({ id, name, args } satisfies WorkerRequest, (error) => {
              if (error) fail(error);
            });
          } catch (error) {
            fail(error);
          }
        });
      } catch (error) {
        // A busy error means another process owns the session; never clean it up if this worker dies.
        if (tracksSession && !alreadyTracked && error instanceof Error && /is busy:/.test(error.message)) {
          sessions.delete(sid);
        }
        throw error;
      }
    },
    /** Has the process close its sessions and end. */
    async close(): Promise<void> {
      closing = true;
      const ended = child;
      if (ended) {
        const exit = new Promise<void>((resolve) => ended.once("exit", () => resolve()));
        ended.send({ shutdown: true } satisfies WorkerRequest, () => {});
        await Promise.race([exit, sleep(CLOSE_MS)]);
        if (ended.exitCode === null && ended.signalCode === null) {
          ended.kill("SIGKILL");
          await exit;
        }
      }
      await cleaning;
    },
  };
}
