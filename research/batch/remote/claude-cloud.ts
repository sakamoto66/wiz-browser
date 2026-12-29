/** Starts a Claude Code cloud session. `claude --cloud` needs a terminal, so it runs under script(1). */

import { spawn } from "node:child_process";
import { quote } from "../agents/shared.ts";
import type { CloudSession } from "../types.ts";

const LAUNCH_LIMIT_MS = 120_000;
const CONTROL = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** The session named in the terminal output of `claude --cloud`; null while it has not been created. */
export function sessionOf(output: string): CloudSession | null {
  // Terminal control sequences stand where the spaces are.
  const text = output.replace(CONTROL, " ");
  const id = /claude --teleport\s+(session_[A-Za-z0-9]+)/.exec(text)?.[1];
  return id ? { id, url: `https://claude.ai/code/${id}` } : null;
}

export function launchCloudSession(prompt: string): Promise<CloudSession> {
  return new Promise((done, failed) => {
    // Wide enough that the line naming the session is not wrapped. Its own process group, to stop all of it.
    const child = spawn("script", ["-qfec", `stty cols 500; claude --cloud ${quote(prompt)}`, "/dev/null"], {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let output = "";
    const stop = () => {
      clearTimeout(limit);
      try {
        process.kill(-(child.pid as number), "SIGTERM");
      } catch {
        // Already gone.
      }
    };
    // A dialog (an upload consent, a sign-in) waits for a person, so a launch that names no session is given up.
    const fail = (why: string) => {
      stop();
      const tail = output.replaceAll(prompt, "<prompt>").slice(-600);
      failed(new Error(`claude --cloud ${why}: ${tail}`));
    };
    const limit = setTimeout(() => fail("named no session in time"), LAUNCH_LIMIT_MS);
    const read = (chunk: Buffer) => {
      output += chunk.toString();
      const session = sessionOf(output);
      if (!session) return;
      stop();
      done(session);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("error", (error) => fail(`did not start (${error.message})`));
    child.on("close", () => {
      if (!sessionOf(output)) fail("ended without a session");
    });
  });
}
