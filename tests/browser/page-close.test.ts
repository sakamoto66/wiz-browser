/** Page self-close (`remainingTabs` tracking, intentional `closeTab` exclusion) and Chrome crash handling. */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Browser, type PageClosedInfo } from "../../src/browser/index.ts";
import { deps } from "../../src/commands/context.ts";
import { shellProbe } from "../../src/engines/headless-shell.ts";
import {
  closeAllPersistentSessions,
  closeOpenSessionsForShutdown,
  enablePersistentMode,
  executeDo,
  executeInspect,
  executeSession,
} from "../../src/service/index.ts";
import { liveDriverFor } from "../../src/service/runtime.ts";
import * as session from "../../src/storage/session.ts";
import { processGone, readEvents } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";

/** One set of inline checks for browser_do. */
const GOAL_CHECKS = ["text:Ready"];

let cleanup: () => Promise<void>;

beforeEach(() => {
  ({ cleanup } = isolate());
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await cleanup();
});

test("onPageClosed reports remainingTabs on self-close and ignores Browser.closeTab and Browser.close", async () => {
  const closed: PageClosedInfo[] = [];
  const browser = await Browser.open("data:text/html,<title>main</title>hi", {
    onPageClosed: (info) => closed.push(info),
  });
  try {
    // Intentional Browser.closeTab() must not fire onPageClosed.
    await browser.openTab("data:text/html,<title>tab2</title>two");
    expect(await browser.closeTab()).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toEqual([]);

    // Unexpected/page-initiated close while main tab remains reports remainingTabs = 1.
    const popup = await browser.context.newPage();
    await popup.goto("data:text/html,<title>popup</title>pop");
    await popup.close();
    await vi.waitFor(() =>
      expect(closed).toEqual([{ url: "data:text/html,<title>popup</title>pop", remainingTabs: 1 }]),
    );
  } finally {
    await browser.close();
  }
  expect(closed).toHaveLength(1);
});

test("sole tab closing itself in a persistent session logs page_closed (remaining_tabs: 0) and records closed_by_page without calling verify()", async () => {
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "sole-close",
    checkpoints: [{ expect: GOAL_CHECKS }],
    url: "data:text/html,<title>Sole</title><p>Ready</p>",
    goal: "Check page",
  });
  expect(res.status).toBe("done");

  session.use("sole-close");
  const state = session.load();
  expect(state).not.toBeNull();
  const driver = liveDriverFor("sole-close") as Browser;
  await driver.page.close();

  await vi.waitFor(() => {
    const events = readEvents(res.log as string);
    expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 0)).toBe(true);
  });

  let verifyCalls = 0;
  await closeOpenSessionsForShutdown(async () => ({
    hooks: {
      verify: async () => {
        verifyCalls++;
        return { success: true, evidence: {} };
      },
    },
  }));

  expect(verifyCalls).toBe(0);
  expect(session.load()).toBeNull();
  if (typeof state?.pid === "number") await processGone(state.pid);
  const end = readEvents(res.log as string).find((e) => e.type === "run_end");
  expect(end?.status).toBe("closed_by_page");
  expect(end?.reason).toBe("Page closed itself");
  expect(end?.verified).toBe(null);
  expect(end?.evidence).toEqual({
    page_closed: true,
    page_closed_url: "data:text/html,<title>Sole</title><p>Ready</p>",
    snapshot_url: "data:text/html,<title>Sole</title><p>Ready</p>",
    snapshot_title: "Sole",
    snapshot_step: 0,
  });
});

test("external Chrome SIGKILL marks disconnectedUnexpectedly and records shutdown instead of closed_by_page", async () => {
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "killed-chrome",
    url: "data:text/html,<title>Killed</title><p>Ready</p>",
    goal: "Check page",
  });

  session.use("killed-chrome");
  const state = session.load();
  expect(typeof state?.pid).toBe("number");
  const driver = liveDriverFor("killed-chrome") as Browser;

  process.kill(-(state?.pid as number), "SIGKILL");
  await processGone(state?.pid as number);
  await vi.waitFor(() => expect(driver.disconnectedUnexpectedly()).toBe(true));

  await closeOpenSessionsForShutdown();
  expect(session.load()).toBeNull();
  const events = readEvents(res.log as string);
  expect(events.some((e) => e.type === "page_closed")).toBe(false);
  const end = events.find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(null);
});

test("Browser.open and openNewSession fail cleanly on initial page.goto failure without TypeError, spurious onPageClosed, or leaked Chrome", async () => {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  const badUrl = `http://127.0.0.1:${port}/unreachable`;

  const closed: PageClosedInfo[] = [];
  let browserErr: unknown;
  try {
    await Browser.open(badUrl, { onPageClosed: (info) => closed.push(info) });
  } catch (error) {
    browserErr = error;
  }
  expect(browserErr).toBeInstanceOf(Error);
  expect(browserErr).not.toBeInstanceOf(TypeError);
  await new Promise((r) => setTimeout(r, 50));
  expect(closed).toEqual([]);

  enablePersistentMode(true);
  let launchedPid = 0;
  const origStart = deps.startChrome;
  vi.spyOn(deps, "startChrome").mockImplementation(async (opts) => {
    const st = await origStart(opts);
    launchedPid = Number(st.pid);
    return st;
  });

  let doErr: unknown;
  try {
    await executeDo({ session: "goto-fail", url: badUrl, goal: "Fail cleanly" });
  } catch (error) {
    doErr = error;
  }
  expect(doErr).toBeInstanceOf(Error);
  expect(doErr).not.toBeInstanceOf(TypeError);
  expect(launchedPid).toBeGreaterThan(0);
  await processGone(launchedPid);
  expect(session.load("goto-fail")).toBeNull();
  expect(liveDriverFor("goto-fail")).toBeUndefined();
});

test("sole tab self-close followed by host opening a new tab still runs verify() on close", async () => {
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "reopen-tab",
    checkpoints: [{ expect: GOAL_CHECKS }],
    url: "data:text/html,<title>Sole</title><p>Ready</p>",
    goal: "Check page",
  });
  expect(res.status).toBe("done");

  const driver = liveDriverFor("reopen-tab") as Browser;
  await driver.page.close();
  await vi.waitFor(() => {
    const events = readEvents(res.log as string);
    expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 0)).toBe(true);
  });

  await executeInspect({
    session: "reopen-tab",
    what: "tabs",
    tab_action: "new",
    url: "data:text/html,<title>Reopened</title><p>Recovered</p>",
  });

  let verifyCalls = 0;
  const closed = await executeSession(
    { action: "close", session: "reopen-tab", status: "done" },
    {
      verify: async () => {
        verifyCalls++;
        return { success: true, evidence: { reopened: true } } as never;
      },
    },
  );
  expect(verifyCalls).toBe(1);
  expect(closed.verified).toBe(true);
  const end = readEvents(res.log as string).find((e) => e.type === "run_end");
  expect(end?.verified).toBe(true);
  expect(end?.evidence).toEqual({ reopened: true });
});

test("headless-shell SIGTERM records shutdown without spurious page_closed event or closed_by_page misclassification", async () => {
  if (!shellProbe.binary()) return;
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "hs-sigterm",
    browser: "headless-shell",
    url: "data:text/html,<title>HS</title><p>Ready</p>",
    goal: "Check headless-shell SIGTERM",
  });
  const state = session.load("hs-sigterm");
  expect(typeof state?.pid).toBe("number");
  const driver = liveDriverFor("hs-sigterm") as Browser;

  process.kill(-(state?.pid as number), "SIGTERM");
  await processGone(state?.pid as number);
  await vi.waitFor(() => expect(driver.disconnectedUnexpectedly()).toBe(true));

  await closeOpenSessionsForShutdown();
  expect(session.load("hs-sigterm")).toBeNull();
  const events = readEvents(res.log as string);
  expect(events.some((e) => e.type === "page_closed")).toBe(false);
  const end = events.find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(null);
});

test("DOM window.open() + window.close() popup self-close emits onPageClosed with remainingTabs: 1", async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/popup") {
      res.end(
        "<!doctype html><html><head><title>Popup</title></head><body><script>setTimeout(() => window.close(), 30);</script></body></html>",
      );
      return;
    }
    res.end(
      '<!doctype html><html><head><title>Main</title></head><body><button id="open" onclick="window.open(\'/popup\')">Open</button></body></html>',
    );
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address() as AddressInfo;
  const closed: PageClosedInfo[] = [];
  const browser = await Browser.open(`http://127.0.0.1:${port}/`, {
    onPageClosed: (info) => closed.push(info),
  });
  try {
    await browser.page.click("#open");
    await vi.waitFor(
      () => {
        expect(closed).toEqual([{ url: `http://127.0.0.1:${port}/popup`, remainingTabs: 1 }]);
      },
      { timeout: 10_000 },
    );
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("about:blank close is ignored when remainingTabs > 0 and recorded when remainingTabs === 0", async () => {
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "about-blank-filter",
    url: "data:text/html,<title>Main</title><p>Stay</p>",
    goal: "Check about:blank",
  });
  const driver = liveDriverFor("about-blank-filter") as Browser;

  const blankPopup = await driver.context.newPage();
  expect(blankPopup.url()).toBe("about:blank");
  await blankPopup.close();
  await new Promise((r) => setTimeout(r, 80));
  expect(readEvents(res.log as string).some((e) => e.type === "page_closed")).toBe(false);

  await driver.page.goto("about:blank");
  await driver.page.close();
  await vi.waitFor(() => {
    const events = readEvents(res.log as string);
    expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 0)).toBe(true);
  });
});

test("closeOpenSessionsForShutdown flushes pending sole-tab self-close even while a nonClosingOp is active", async () => {
  enablePersistentMode(true);
  ScriptedJev.moves = [["DONE", null, null]];
  const res = await executeDo({
    session: "op-sole-close",
    checkpoints: [{ expect: GOAL_CHECKS }],
    url: "data:text/html,<title>ActiveOp</title><p>Ready</p>",
    goal: "Open",
  });
  const driver = liveDriverFor("op-sole-close") as Browser;

  let chooseEntered = () => {};
  const chooseStarted = new Promise<void>((r) => {
    chooseEntered = r;
  });
  const origPolicy = deps.policy;
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async () => {
        chooseEntered();
        await new Promise((r) => setTimeout(r, 400));
        return {
          goalDone: 1,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        };
      },
    }) as never;

  const pendingDo = executeDo({ session: "op-sole-close", goal: "Hang in choose" }).catch(() => {});
  await chooseStarted;
  // Trigger sole-tab self-close and immediately invoke shutdown before the 25ms timer fires.
  await driver.page.close();

  let verifyCalls = 0;
  try {
    await closeOpenSessionsForShutdown(async () => ({
      hooks: {
        verify: async () => {
          verifyCalls++;
          return { success: true, evidence: {} };
        },
      },
    }));
  } finally {
    deps.policy = origPolicy;
  }
  await pendingDo;

  expect(verifyCalls).toBe(0);
  const events = readEvents(res.log as string);
  expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 0)).toBe(true);
  const end = events.find((e) => e.type === "run_end");
  expect(end?.status).toBe("closed_by_page");
  expect(end?.verified).toBe(null);
});

test("Browser.goto switches to surviving tab when active tab self-closed and Browser.open(null) throws StalePage on 0 tabs", async () => {
  const browser = await Browser.open("data:text/html,<title>First</title>one");
  try {
    await browser.openTab("data:text/html,<title>Second</title>two");
    // Close active Second tab directly (simulating self-close while First survives).
    await browser.page.close();
    await browser.goto("data:text/html,<title>Recovered</title>ok");
    const page = await browser.observe();
    expect(page.title).toBe("Recovered");
  } finally {
    await browser.close();
  }

  const chrome = await session.startChrome();
  try {
    const first = await Browser.open("data:text/html,<title>Only</title>one", { port: chrome.port });
    await first.page.close();
    await first.close();
    await expect(Browser.open(null, { port: chrome.port })).rejects.toThrow("Every tab is closed");
  } finally {
    await session.stopChrome(chrome);
  }
});
