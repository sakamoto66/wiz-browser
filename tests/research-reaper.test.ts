/** Which processes research/session-reaper.ts may stop, with stand-in processes: no Chrome. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { reapSession, spawnWatcher } from "../research/session-reaper.ts";
import { fileFor, use as useSession } from "../src/storage/session-paths.ts";
import { idleProcess, processAlive, processGone, tmpPath } from "./helpers.ts";

const pids: number[] = [];

async function standIn(...args: string[]): Promise<number> {
  const pid = await idleProcess(...args);
  pids.push(pid);
  return pid;
}

afterEach(() => {
  for (const pid of pids.splice(0)) if (processAlive(pid)) process.kill(pid, "SIGKILL");
});

describe("research session reaper", () => {
  test.each([
    ["a local browser", (folder: string) => ({ profile: folder }), (folder: string) => `--user-data-dir=${folder}`],
  ])("stops %s only when its command line names the session", async (_kind, stateOf, argumentOf) => {
    const folder = tmpPath();
    // Another process now has the pid; its folder name only starts like the session's.
    const other = await standIn(argumentOf(`${folder}x`));
    await reapSession({ ...stateOf(folder), pid: other });
    expect(processAlive(other)).toBe(true);
    expect(existsSync(folder)).toBe(true);

    const own = await standIn(argumentOf(folder));
    await reapSession({ ...stateOf(folder), pid: own });
    await processGone(own);
    expect(existsSync(folder)).toBe(false);
  });

  test("stops a local browser only when its command names the port the session gave it", async () => {
    const stateOf = (pid: number) => ({
      pid,
      profile: "",
      saved_profile: null,
      engine: "mine",
      browser: { type: "local", command: "x" },
      instance: { port: 4567, id: "a" },
    });
    const other = await standIn("--port=45678");
    await reapSession(stateOf(other));
    expect(processAlive(other)).toBe(true);

    const own = await standIn("--port=4567");
    await reapSession(stateOf(own));
    await processGone(own);
  });

  test("keeps a saved profile's folder", async () => {
    const profile = tmpPath();
    const browser = await standIn(`--user-data-dir=${profile}`);
    await reapSession({ pid: browser, profile, saved_profile: "work" });
    await processGone(browser);
    expect(existsSync(profile)).toBe(true);
  });

  test("spawnWatcher watches explicit sid session file even when global session.use() differs", async () => {
    const profile = tmpPath();
    const browser = await standIn(`--user-data-dir=${profile}`);
    useSession("target-sid");
    const launched = { pid: browser, profile };
    // Write session-target-sid.json and switch global currentId before spawnWatcher runs.
    const targetFile = fileFor("target-sid", "session", ".json");
    mkdirSync(dirname(targetFile), { recursive: true });
    writeFileSync(targetFile, JSON.stringify(launched));
    useSession("other-sid");
    vi.stubEnv("WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS", "200");
    spawnWatcher(launched, "target-sid");
    await processGone(browser);
    expect(readFileSync(targetFile, "utf8")).toBeTruthy();
  });
});
