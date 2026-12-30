/** Regression tests for HAR cleanup and Browser.close() finality. */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chromium } from "playwright-core";
import { expect, test, vi } from "vitest";
import { refusal } from "../src/agent/readonly.ts";
import { DocumentGuards } from "../src/browser/document-guards.ts";
import { stopHar } from "../src/browser/har.ts";
import { Browser } from "../src/browser/index.ts";
import { openAttachedBrowser } from "../src/browser/open.ts";
import { PageCloseMonitor } from "../src/browser/page-close.ts";
import { applySessionUpdates } from "../src/service/do-updates.ts";
import { tmpPath } from "./helpers.ts";

/** A page-close monitor with no page watched and nothing deferred, as a Browser that never opened pages has. */
function idlePageCloses(): PageCloseMonitor {
  return new PageCloseMonitor({
    report: null,
    stopped: () => false,
    browser: () => null as never,
    tabs: null as never,
  });
}

test("Browser.close still sets closing and closes browser when stopHar throws", async () => {
  const browserClose = vi.fn(async () => {});
  const contextClose = vi.fn(async () => {});
  const instance = Object.create(Browser.prototype) as Record<string, unknown>;
  instance.closing = false;
  instance.browserDisconnected = false;
  instance.ownContext = true;
  instance.attached = true;
  const guards = new DocumentGuards();
  guards.adopt({ close: vi.fn() } as never, null);
  instance.guards = guards;
  instance.pageCloses = idlePageCloses();
  instance.context = { close: contextClose };
  instance.browser = { close: browserClose };
  instance.stopHar = vi.fn(async () => {
    throw new Error("stopHar boom");
  });

  await expect((instance as unknown as { close(): Promise<void> }).close()).rejects.toThrow("stopHar boom");
  expect(instance.closing).toBe(true);
  expect(contextClose).toHaveBeenCalledTimes(1);
  expect(browserClose).toHaveBeenCalledTimes(1);
  expect((guards as unknown as { context: unknown }).context).toBeNull();
});

test("Browser.close detaches browserCdp before closing the browser connection", async () => {
  const order: string[] = [];
  const detach = vi.fn(async () => {
    order.push("browserCdp.detach");
  });
  const browserClose = vi.fn(async () => {
    order.push("browser.close");
  });
  const instance = Object.create(Browser.prototype) as Record<string, unknown>;
  instance.closing = false;
  instance.browserDisconnected = false;
  instance.ownContext = false;
  instance.attached = true;
  const guards = new DocumentGuards();
  guards.adopt(null, { detach } as never);
  instance.guards = guards;
  instance.pageCloses = idlePageCloses();
  instance.browser = { close: browserClose };
  instance.stopHar = vi.fn(async () => null);

  await (instance as unknown as { close(): Promise<void> }).close();
  expect(order).toEqual(["browserCdp.detach", "browser.close"]);
  expect((guards as unknown as { browserCdp: unknown }).browserCdp).toBeNull();
});

test("openAttachedBrowser calls stopHar and removes partial HAR on setup failure after startHar succeeds", async () => {
  const harPath = join(tmpPath(), "network.har");
  const partPath = `${harPath}.part-${process.pid}`;
  const startHar = vi.fn(async () => {
    mkdirSync(dirname(partPath), { recursive: true });
    writeFileSync(partPath, '{"log":{"version":"1.2","entries":[]}}');
  });
  const stopHar = vi.fn(async () => {});
  const browserClose = vi.fn(async () => {});
  const fakeContext = {
    pages: () => [],
    tracing: { startHar, stopHar },
    newPage: async () => {
      throw new Error("newPage boom");
    },
    close: vi.fn(async () => {}),
  };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newContext: async () => fakeContext,
    close: browserClose,
  };
  const connectSpy = vi.spyOn(chromium, "connectOverCDP").mockResolvedValueOnce(fakeBrowser as never);

  const tabs = {
    findPlaceholder: vi.fn(async () => {}),
    openTabs: () => [],
    rememberTab: vi.fn(async () => {}),
  };

  try {
    await expect(
      openAttachedBrowser(
        "https://example.test",
        { endpoint: { url: "http://127.0.0.1:9222", headers: {} }, har: harPath, newTabIfNone: true },
        tabs as never,
        () => {},
        async () => {},
        true,
        true,
      ),
    ).rejects.toThrow("newPage boom");

    expect(startHar).toHaveBeenCalledTimes(1);
    expect(stopHar).toHaveBeenCalledTimes(1);
    expect(existsSync(partPath)).toBe(false);
    expect(browserClose).toHaveBeenCalledTimes(1);
  } finally {
    connectSpy.mockRestore();
  }
});

test("openAttachedBrowser detaches browserCdp before closing the browser when setup fails", async () => {
  const order: string[] = [];
  const browserCdp = {
    on: vi.fn(),
    send: vi.fn(async () => ({})),
    detach: vi.fn(async () => {
      order.push("browserCdp.detach");
    }),
  };
  const pageCdp = { detach: vi.fn(async () => {}) };
  const fakePage = {
    goto: vi.fn(async () => {
      throw new Error("goto boom");
    }),
  };
  const fakeContext = {
    pages: () => [],
    newPage: async () => fakePage,
    newCDPSession: async () => pageCdp,
    close: vi.fn(async () => {}),
  };
  const fakeBrowser = {
    contexts: () => [fakeContext],
    newContext: async () => fakeContext,
    newBrowserCDPSession: async () => browserCdp,
    close: vi.fn(async () => {
      order.push("browser.close");
    }),
  };
  const connectSpy = vi.spyOn(chromium, "connectOverCDP").mockResolvedValueOnce(fakeBrowser as never);
  const tabs = {
    findPlaceholder: vi.fn(async () => {}),
    openTabs: () => [],
    rememberTab: vi.fn(async () => {}),
  };

  try {
    await expect(
      openAttachedBrowser(
        "https://example.test",
        {
          endpoint: { url: "http://127.0.0.1:9222", headers: {} },
          allowedDomains: ["example.test"],
          newTabIfNone: true,
        },
        tabs as never,
        () => {},
        async () => {},
        true,
        true,
      ),
    ).rejects.toThrow("goto boom");

    expect(order).toEqual(["browserCdp.detach", "browser.close"]);
  } finally {
    connectSpy.mockRestore();
  }
});

test("stopHar bounds a hanging context.tracing.stopHar() with timeout and cleans up partial file", async () => {
  const harPath = join(tmpPath(), "hung.har");
  const partPath = `${harPath}.part-${process.pid}`;
  mkdirSync(dirname(partPath), { recursive: true });
  writeFileSync(partPath, "partial");
  const hangingContext = {
    tracing: {
      stopHar: () => new Promise<void>(() => {}),
    },
  };
  const res = await stopHar(hangingContext as never, harPath, 30);
  expect(res.entries).toBe(0);
  expect(res.error).toContain("timed out");
  expect(existsSync(partPath)).toBe(false);
});

test("applySessionUpdates enforces and merges allow_domains on an existing session", () => {
  const state = {
    engine: "chrome",
    browser: null,
    plan: { goal: "Find post", values: [], attempt: 1 },
    max_attempts: 3,
    allowed_domains: null,
    checks_passed: false,
    decisions: 0,
    page: { url: "http://localhost:9999/" },
  } as never;
  applySessionUpdates(state, { allow_domains: ["localhost"], restart: true });
  expect((state as { allowed_domains: string[] | null }).allowed_domains).toEqual(["localhost"]);
});

test("applySessionUpdates rejects switching session mode in place and refusal() explains starting a normal session", () => {
  const roState = {
    engine: "chrome",
    browser: null,
    plan: { goal: "Browse", values: [], attempt: 1 },
    max_attempts: 3,
    read_only: { allow: [] },
    checks_passed: false,
    decisions: 0,
    page: { url: "http://localhost:9999/" },
  } as never;
  expect(() => applySessionUpdates(roState, { mode: "read_only" })).not.toThrow();
  expect(() => applySessionUpdates(roState, { mode: "normal" })).toThrow(
    /Cannot change session mode from "read_only" to "normal"/,
  );

  const normalState = {
    engine: "chrome",
    browser: null,
    plan: { goal: "Edit", values: [], attempt: 1 },
    max_attempts: 3,
    read_only: null,
    checks_passed: false,
    decisions: 0,
    page: { url: "http://localhost:9999/" },
  } as never;
  expect(() => applySessionUpdates(normalState, { mode: "normal" })).not.toThrow();
  expect(() => applySessionUpdates(normalState, { mode: "read_only" })).toThrow(
    /Cannot change session mode from "normal" to "read_only"/,
  );

  expect(refusal({ kind: "click", label: "Create submission", change: "form" }, { allow: [] })).toContain(
    'mode: "normal"',
  );
  expect(refusal({ kind: "upload", label: "Attachment" }, { allow: [] })).toContain('mode: "normal"');
});
