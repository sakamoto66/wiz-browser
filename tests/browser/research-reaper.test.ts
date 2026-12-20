/** The browser of a research run is stopped by finish, or by the run's watcher when nothing finishes it. Real Chrome. */

import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { OK } from "../../src/commands/context.ts";
import * as session from "../../src/storage/session.ts";
import { file as sessionFile } from "../../src/storage/session-paths.ts";
import { processAlive, processGone, ROOT, research, tmpPath, watchersOf } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";

const IDLE_MS = 3_000;
const ITEMS_ARG = '[{"id":"goal","what":"Achieve the goal","done_when":"The goal is achieved."}]';
let cleanup: () => Promise<void>;

beforeEach(() => {
  ({ cleanup } = isolate());
});

afterEach(async () => {
  await cleanup();
});

async function startWithHar() {
  const har = join(tmpPath(), "network.har");
  ScriptedJev.moves = [["DONE", null, null]];
  expect((await research("do", "--task", "hotel_filter", "--har", har)).code).toBe(OK);
  const state = session.load();
  if (!state) throw new Error("do did not save a session");
  const watchers = watchersOf(sessionFile("session", ".json"));
  expect(watchers).toHaveLength(1);
  return { state, har, watcher: watchers[0] };
}

test("finish closes the browser and the watcher exits", async () => {
  const { state, watcher } = await startWithHar();
  expect((await research("finish", "--status", "abandoned")).code).toBe(OK);
  await processGone(state.pid);
  await processGone(watcher);
});

test("the watcher stops an abandoned run's browser, keeps its record and HAR, and exits", async () => {
  vi.stubEnv("WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS", String(IDLE_MS));
  const { state, har, watcher } = await startWithHar();
  await processGone(watcher);
  expect(processAlive(state.pid)).toBe(false);
  expect(existsSync(state.profile)).toBe(false);
  const written = JSON.parse(readFileSync(har, "utf8")) as { log: { entries: unknown[] } };
  expect(Array.isArray(written.log.entries)).toBe(true);
  expect(session.load()?.pid).toBe(state.pid);
});

test("the watcher leaves a browser alone while the session or its log keeps changing", async () => {
  vi.stubEnv("WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS", String(IDLE_MS));
  const { state, watcher } = await startWithHar();
  for (const file of [sessionFile("session", ".json"), state.log]) {
    // Longer than the limit, with only this file changing.
    for (const until = Date.now() + IDLE_MS * 2; Date.now() < until; await delay(IDLE_MS / 6)) {
      utimesSync(file, new Date(), new Date());
    }
    expect(processAlive(state.pid)).toBe(true);
  }
  await processGone(watcher);
  expect(processAlive(state.pid)).toBe(false);
});

test("the watcher leaves a browser alone while a command holds the session", async () => {
  vi.stubEnv("WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS", String(IDLE_MS));
  const { state, watcher } = await startWithHar();
  const lock = sessionFile("session", ".lock");
  writeFileSync(lock, String(process.pid)); // A command that is still running.
  try {
    await delay(IDLE_MS * 2);
    expect(processAlive(state.pid)).toBe(true);
  } finally {
    rmSync(lock);
  }
  await processGone(watcher);
  expect(processAlive(state.pid)).toBe(false);
});

test("a do command that ends without closing its browser is watched too", async () => {
  vi.stubEnv("WIZ_BROWSER_RESEARCH_SESSION_IDLE_MS", String(IDLE_MS));
  const url = pathToFileURL(join(ROOT, "tasks", "fixtures", "hotel.html")).href;
  ScriptedJev.moves = [];
  await expect(research("do", "--checklist", ITEMS_ARG, "--goal", "Find a stay", "--url", url)).rejects.toThrow(
    "ran out of moves",
  );
  const state = session.load();
  if (!state) throw new Error("do did not leave a session");
  await processGone(state.pid);
});
