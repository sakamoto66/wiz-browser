/** Several sessions on one CDP endpoint, each in its own context: storage does not leak, and closing one session leaves the others. */

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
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
