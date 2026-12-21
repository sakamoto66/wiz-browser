/** Several sessions on one CDP endpoint, each in its own context: storage does not leak, and closing one session leaves the others. */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { expect, test, vi } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import * as session from "../../src/storage/session.ts";

test("fresh contexts on one endpoint are isolated, and closing one leaves the rest", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>shared</title>hi");
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const state = await session.startChrome();
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const endpoint = { url: `http://127.0.0.1:${state.port}`, headers: {} };
  const opened: Browser[] = [];
  try {
    const first = await Browser.open(origin, { endpoint, freshContext: true });
    opened.push(first);
    await first.page.evaluate(() => localStorage.setItem("k", "one"));

    const second = await Browser.open(origin, { endpoint, freshContext: true });
    opened.push(second);
    expect(await second.page.evaluate(() => localStorage.getItem("k"))).toBeNull();

    await first.close();

    await second.page.evaluate(() => localStorage.setItem("k", "two"));
    expect(await second.page.evaluate(() => localStorage.getItem("k"))).toBe("two");

    const third = await Browser.open(origin, { endpoint, freshContext: true });
    opened.push(third);
    expect(await third.page.evaluate(() => localStorage.getItem("k"))).toBeNull();

    const plain = await Browser.open(origin, { endpoint });
    opened.push(plain);
    expect(await plain.page.evaluate(() => localStorage.getItem("k"))).toBeNull();
  } finally {
    for (const browser of opened) await browser.close().catch(() => {});
    server.close();
    await session.stopChrome(state);
  }
}, 60_000);

test("freshContext fails closed instead of falling back to the default context when newContext throws", async () => {
  let closed = false;
  const fakeBrowser = {
    newContext: async () => {
      throw new Error("context limit reached");
    },
    contexts: () => {
      throw new Error("must not fall back to default context");
    },
    close: async () => {
      closed = true;
    },
  };
  const spy = vi.spyOn(chromium, "connectOverCDP").mockResolvedValueOnce(fakeBrowser as never);
  try {
    await expect(
      Browser.open("http://127.0.0.1:1/", { endpoint: { url: "http://127.0.0.1:1", headers: {} }, freshContext: true }),
    ).rejects.toThrow("context limit reached");
    expect(closed).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

test("allowed_domains is enforced per context on a shared CDP endpoint", async () => {
  const received = new Set<string>();
  let port = 0;
  const server = createServer((req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const path = req.url ?? "/";
    received.add(`${host}${path}`);
    if (path === "/redir-to-local") {
      return void res.writeHead(302, { location: `http://localhost:${port}/redir-landed-local` }).end();
    }
    if (path === "/redir-to-ip") {
      return void res.writeHead(302, { location: `http://127.0.0.1:${port}/redir-landed-ip` }).end();
    }
    res.writeHead(200, { "content-type": "text/html" }).end("<p>ok</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
  const state = await session.startChrome();
  const endpoint = { url: `http://127.0.0.1:${state.port}`, headers: {} };
  const opened: Browser[] = [];
  const pause = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    // Context A: allows only 127.0.0.1 (via options.allowedDomains path in open.ts).
    const a = await Browser.open(null, {
      endpoint,
      freshContext: true,
      newTabIfNone: true,
      allowedDomains: ["127.0.0.1"],
    });
    opened.push(a);

    // Context B: allows only localhost (via browser.guardDocuments path).
    const b = await Browser.open(null, { endpoint, freshContext: true, newTabIfNone: true });
    opened.push(b);
    await b.guardDocuments(["localhost"]);

    // Context C: unrestricted.
    const c = await Browser.open(null, { endpoint, freshContext: true, newTabIfNone: true });
    opened.push(c);

    // A: allowed host works; redirect, iframe, and window.open to localhost are blocked.
    await a.goto(`http://127.0.0.1:${port}/ok-a`);
    await a.goto(`http://127.0.0.1:${port}/redir-to-local`).catch(() => {});
    await pause();
    await a.goto(`http://127.0.0.1:${port}/opener-a`);
    await a.page.evaluate((p) => {
      document.body.innerHTML = `<button onclick="window.open('http://localhost:${p}/popup-a')">go</button><iframe src="http://localhost:${p}/iframe-a"></iframe>`;
    }, port);
    await a.page.click("button");

    // B: localhost works (including window.open); redirect to 127.0.0.1 is blocked.
    await b.goto(`http://localhost:${port}/ok-b`);
    await b.goto(`http://localhost:${port}/redir-to-ip`).catch(() => {});
    await pause();
    await b.goto(`http://localhost:${port}/opener-b`);
    await b.page.evaluate((p) => {
      document.body.innerHTML = `<button onclick="window.open('http://localhost:${p}/popup-b')">go</button>`;
    }, port);
    await b.page.click("button");

    // C: both hosts work without interference from A or B.
    await c.goto(`http://127.0.0.1:${port}/ok-c-ip`);
    await c.goto(`http://localhost:${port}/ok-c-local`);

    await pause(1000);

    // Closing A leaves B and C working.
    await a.close();
    await b.goto(`http://localhost:${port}/after-a-close-b`);
    await c.goto(`http://127.0.0.1:${port}/after-a-close-c`);

    for (const allowed of [
      "127.0.0.1/ok-a",
      "localhost/ok-b",
      "localhost/popup-b",
      "127.0.0.1/ok-c-ip",
      "localhost/ok-c-local",
      "localhost/after-a-close-b",
      "127.0.0.1/after-a-close-c",
    ]) {
      expect(received.has(allowed), `expected allowed request ${allowed}`).toBe(true);
    }
    for (const blocked of [
      "localhost/redir-landed-local",
      "localhost/popup-a",
      "localhost/iframe-a",
      "127.0.0.1/redir-landed-ip",
    ]) {
      expect(received.has(blocked), `expected blocked request ${blocked}`).toBe(false);
    }
  } finally {
    for (const browser of opened) await browser.close().catch(() => {});
    server.close();
    await session.stopChrome(state);
  }
}, 60_000);
