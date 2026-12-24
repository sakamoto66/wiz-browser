/** The MCP server's side of its session process, against a small script standing in for it. */

import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sessionWorker } from "../src/mcp/worker-client.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

/** Answers with its pid; "die" ends it with the call unanswered, "fail" answers with an error. */
function standIn(): string {
  const dir = tmpPath();
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "worker.mjs");
  writeFileSync(
    script,
    `process.on("message", ({ id, name, shutdown }) => {
      if (shutdown) process.exit(0);
      if (name === "die") process.exit(1);
      process.send(name === "fail" ? { id, error: "no" } : { id, result: process.pid });
    });`,
  );
  return script;
}

test("calls go to one process, which ends when the server closes it", async () => {
  const worker = sessionWorker({ script: standIn() });
  const first = await worker.call("x", {});
  expect(await worker.call("x", {})).toBe(first);
  expect(first).not.toBe(process.pid);
  await expect(worker.call("fail", {})).rejects.toThrow("no");
  await worker.close();
  await expect(worker.call("x", {})).rejects.toThrow("shutting down");
});

test("a process that dies fails its calls, has its sessions cleared, and is replaced", async () => {
  const worker = sessionWorker({ script: standIn() });
  const first = await worker.call("x", { session: "gone" });
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "gone"); // A pid nothing has.
  await expect(worker.call("die", { session: "gone" })).rejects.toThrow("The session's browser process died (exit 1)");
  expect(session.load("gone")).toBeNull();
  expect(await worker.call("x", {})).not.toBe(first);
  await worker.close();
});

test("runWorker updates inFlightCloses from onPrepared so shutdown waits past non-close grace", async () => {
  const dir = tmpPath();
  mkdirSync(dir, { recursive: true });
  const marker = join(dir, "after-finished");
  const script = join(dir, "real-worker.ts");
  const workerUrl = new URL("../src/mcp/worker.ts", import.meta.url).href;
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
    import { runWorker } from ${JSON.stringify(workerUrl)};
    void runWorker({
      async beforeTool() {
        return {
          args: { action: "close", session: "missing-session" },
          after: async () => {
            // Exceeds non-close shutdown wait (500ms pre-abort + 500ms post-abort + 100ms send delay)
            // while staying within the close-call wait window (500ms + 2000ms).
            await new Promise((r) => setTimeout(r, 1500));
            writeFileSync(${JSON.stringify(marker)}, "done");
          },
        };
      },
    });`,
  );
  // Start real runWorker in a child process (with Node's native TS stripping).
  const child = fork(script, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker did not start")), 5000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // Give the worker one tick to attach its message listener, then send a non-close browser_session call
    // whose beforeTool rewrites args to { action: "close" }, then immediately request shutdown.
    setTimeout(() => {
      clearTimeout(timer);
      resolve();
    }, 250);
  });
  child.send({ id: 1, name: "browser_session", args: { action: "list" } });
  await new Promise((r) => setTimeout(r, 100));
  child.send({ shutdown: true });
  const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  expect(exitCode).toBe(0);
  expect(existsSync(marker)).toBe(true);
  expect(readFileSync(marker, "utf8")).toBe("done");
});

test("a synchronous send failure rejects without leaking the session tracking entry", async () => {
  const worker = sessionWorker({ script: standIn() });
  session.save({ engine: "chrome", pid: 999_999_999, profile: "" }, "unsent");
  const circular: Record<string, unknown> = { session: "unsent" };
  circular.self = circular;
  await expect(worker.call("x", circular)).rejects.toThrow();
  await expect(worker.call("die", { session: "gone" })).rejects.toThrow("The session's browser process died (exit 1)");
  // If "unsent" had leaked into `sessions`, cleanUp() on worker exit would have deleted its saved state.
  expect(session.load("unsent")).not.toBeNull();
  session.clear("unsent");
  await worker.close();
});
