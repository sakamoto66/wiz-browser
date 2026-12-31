/** Audit 4, round 4 (service). */
import { fork } from "node:child_process";
import { cpSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { WorkerReply } from "../src/mcp/worker-client.ts";
import { ROOT, tmpPath } from "./helpers.ts";

test("the session process serves calls when the install path has a space or non-ASCII characters", async () => {
  const tmp = tmpPath();
  const install = join(tmp, "my tools é");
  for (const part of ["src", "assets", "package.json"]) {
    cpSync(join(ROOT, part), join(install, part), { recursive: true });
  }
  symlinkSync(join(ROOT, "node_modules"), join(install, "node_modules"), "junction");
  const child = fork(join(install, "src", "mcp", "worker.ts"), [], { stdio: ["ignore", 2, 2, "ipc"] });
  try {
    const got = await new Promise<WorkerReply | string>((resolve) => {
      child.once("message", (reply) => resolve(reply as WorkerReply));
      child.once("exit", (code) => resolve(`exit ${code}`));
      child.send({ id: 1, name: "browser_session", args: { action: "list" } }, () => {});
    });
    expect(got).toMatchObject({ id: 1, result: { action: "list" } });
  } finally {
    child.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
}, 60_000);
