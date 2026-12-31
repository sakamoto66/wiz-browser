/** Regressions found by the fourth audit, round 2, in what a session leaves on disk, on real Chrome. */

import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { afterEach, beforeEach, expect, test } from "vitest";
import { deps } from "../../src/commands/context.ts";
import {
  closeAllPersistentSessions,
  enablePersistentMode,
  executeDo,
  executePlaybook,
  executeSession,
} from "../../src/service/index.ts";
import { savePlaybook } from "../../src/storage/playbook.ts";
import * as session from "../../src/storage/session.ts";
import { inDirectory, tmpPath } from "../helpers.ts";
import { isolate } from "../jev.ts";
import { fixture } from "./support.ts";

let cleanup: () => Promise<void>;
const { startChrome } = deps;

beforeEach(() => {
  ({ cleanup } = isolate());
  enablePersistentMode(true);
});

afterEach(async () => {
  deps.startChrome = startChrome;
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  await cleanup();
});

/** An address on this machine that refuses connections. */
async function refusing(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

test("a session that could not open its page leaves no file", async () => {
  const url = `${await refusing()}/`;
  await expect(executeDo({ session: "refused", url, goal: "Look" })).rejects.toThrow("ERR_CONNECTION_REFUSED");
  expect(readdirSync(session.home()).filter((name) => name.includes("refused"))).toEqual([]);
});

test("the log of a page that could not be opened has no query value and no parameter", async () => {
  const target = await refusing();
  await inDirectory(tmpPath(), async () => {
    savePlaybook({
      id: "s/open",
      title: "Open",
      status: "approved",
      domains: [],
      start_url: fixture("start.html", "<title>Start</title><button>Go</button>"),
      mode: "normal",
      facts: [],
      params: { who: "Name", token: "Token" },
      steps: [],
      step_specs: [
        { what: "Open", actor: "agent", action: "goto", value: `${target}/of/{who}?token={token}` },
        { what: "Seen", actor: "agent", action: "checkpoint", expect: ["text:Go"] },
      ],
    });
    const params = { who: "TaroYamada", token: "tok-123456" };
    await expect(executeDo({ session: "log", playbook: "s/open", params })).rejects.toThrow("ERR_CONNECTION_REFUSED");
  });
  const { log } = await executeSession({ action: "close", session: "log", status: "failed" });
  const text = readFileSync(String(log), "utf8");
  expect(text).toContain("ERR_CONNECTION_REFUSED");
  expect(text).not.toMatch(/TaroYamada|tok-123456/);
});

test("a search sent with Enter is recorded as the value and then the press", async () => {
  const url = fixture(
    "search.html",
    '<title>Search</title><form><label>Search <input name="q"></label><button>Go</button></form>',
  );
  let port = 0;
  deps.startChrome = (async (options: Parameters<typeof session.startChrome>[0]) => {
    const state = await session.startChrome({ ...options, headed: false });
    port = state.port;
    return state;
  }) as typeof deps.startChrome;
  const saved = await inDirectory(tmpPath(), async () => {
    await executePlaybook({ action: "record_start", id: "a/search", url });
    const person = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const page = person.contexts()[0].pages()[0];
    await page.getByLabel("Search").click();
    await page.keyboard.type("lisbon");
    await page.keyboard.press("Enter");
    await page.waitForURL(/q=lisbon/);
    await person.close();
    return await executePlaybook({ action: "record_stop", id: "a/search" });
  });
  expect(saved.playbook?.steps).toEqual(['Fill "Search" with {search}', 'Click "Go"']);
});
