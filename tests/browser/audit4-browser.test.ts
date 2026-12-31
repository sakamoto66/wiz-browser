/** Fourth audit: uploads, downloads, tabs and doctor on real headless Chrome. No model calls. */

import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { checkLiveBrowser } from "../../src/commands/doctor-browser.ts";
import type { Page } from "../../src/core/types.ts";
import { home } from "../../src/core/workspace.ts";
import { engineFor } from "../../src/engines/index.ts";
import * as session from "../../src/storage/session.ts";
import { tmpPath } from "../helpers.ts";
import { find } from "./support.ts";

let browser: Browser | null = null;
const closers: (() => unknown)[] = [];

afterEach(async () => {
  await browser?.close();
  browser = null;
  for (const close of closers.splice(0).reverse()) await close();
});

async function serve(pages: Record<string, string | RequestListener>) {
  const server = createServer((request, response) => {
    const page = pages[request.url ?? ""];
    if (typeof page === "function") return page(request, response);
    response.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html" }).end(page ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return (path: string) => `http://127.0.0.1:${port}${path}`;
}

const byLabel = (page: Page, label: string) => find(page, (a) => a.label === label && a.kind !== "tab");
const otherTab = (page: Page) => find(page, (a) => a.kind === "tab");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function defineBrowser(definition: Record<string, unknown>): void {
  mkdirSync(home(), { recursive: true });
  writeFileSync(join(home(), "browsers.json"), JSON.stringify({ browsers: { mine: definition } }));
}

test("an upload the page takes and clears from the input at once is done, not uncertain", async () => {
  const at = await serve({
    "/": `<input type="file" aria-label="Photo" onchange="document.title = this.files[0].name; this.value = ''">`,
  });
  browser = await Browser.open(at("/"));
  const file = join(tmpPath(), "photo.txt");
  writeFileSync(file, "hello");
  const page = await browser.observe();
  await browser.act(
    find(page, (a) => a.kind === "upload"),
    page,
    file,
  );
  expect(await browser.evaluate("document.title")).toBe("photo.txt");
  expect(await browser.evaluate("document.querySelector('input').files.length")).toBe(0);
});

test("a download that an earlier click started late does not end the wait for this click's own", async () => {
  const file =
    (ms: number, name: string): RequestListener =>
    (_request, response) => {
      setTimeout(() => {
        response.writeHead(200, { "content-disposition": `attachment; filename=${name}` }).end(name);
      }, ms);
    };
  const at = await serve({
    "/": `<a href="/slow">Slow</a> <a href="/next">Next</a>`,
    "/slow": file(2000, "slow.txt"),
    "/next": file(600, "next.txt"),
  });
  browser = await Browser.open(at("/"), { downloadDir: join(tmpPath(), "files") });
  let page = await browser.observe();
  await browser.act(byLabel(page, "Slow"), page);
  expect(browser.takeDownloads()).toEqual([]); // It has not begun yet.
  await wait(1200);
  page = await browser.observe();
  await browser.act(byLabel(page, "Next"), page);
  expect(browser.takeDownloads().map((download) => download.name)).toEqual(["slow.txt", "next.txt"]);
});

test("sessions sharing a browser get their own downloads only, from a page, a frame and a new tab", async () => {
  const names = ["page", "frame", "tab"];
  const file: RequestListener = (request, response) => {
    const name = String(request.url).slice("/get/".length);
    response.writeHead(200, { "content-disposition": `attachment; filename=${name}` }).end(name);
  };
  const pages: Record<string, string | RequestListener> = {};
  for (const who of ["a", "b"]) {
    for (const name of names) pages[`/get/${who}-${name}`] = file;
    pages[`/${who}`] = `<a href="/get/${who}-page">page</a> <a href="/get/${who}-tab" target="_blank">tab</a>
      <iframe src="/${who}/in"></iframe>`;
    pages[`/${who}/in`] = `<a href="/get/${who}-frame">frame</a>`;
  }
  const at = await serve(pages);
  const state = await session.startChrome();
  closers.push(() => session.stopChrome(state));
  const there = join(tmpPath(), "remote-side");
  const open = async (who: string) => {
    const opened = await Browser.open(at(`/${who}`), {
      endpoint: { url: `http://127.0.0.1:${state.port}`, headers: {} },
      freshContext: true,
      downloadDir: join(tmpPath(), `files-${who}`),
      downloadStaging: { there },
    });
    closers.push(() => opened.close());
    return opened;
  };
  const [a, b] = [await open("a"), await open("b")];
  const got: Record<string, string[]> = { a: [], b: [] };
  for (const name of names) {
    for (const [who, session] of Object.entries({ a, b })) {
      const page = await session.observe();
      await session.act(byLabel(page, name), page);
      got[who].push(...session.takeDownloads().map((download) => download.name));
    }
  }
  await wait(500);
  for (const [who, session] of Object.entries({ a, b })) {
    got[who].push(...session.takeDownloads().map((download) => download.name));
  }
  expect(got).toEqual({ a: names.map((name) => `a-${name}`), b: names.map((name) => `b-${name}`) });
});

test("a session sharing a browser gets a download from a frame nested in a frame of another site", async () => {
  const at = await serve({
    "/": (request, response) => {
      const other = `http://localhost:${String(request.headers.host).split(":")[1]}/far`;
      response.writeHead(200, { "content-type": "text/html" }).end(`<iframe src="${other}"></iframe>`);
    },
    "/far": `<iframe src="/deep"></iframe>`,
    "/deep": `<a href="/get">file</a>`,
    "/get": (_request, response) => {
      response.writeHead(200, { "content-disposition": "attachment; filename=deep.txt" }).end("deep");
    },
  });
  const state = await session.startChrome();
  closers.push(() => session.stopChrome(state));
  browser = await Browser.open(at("/"), {
    endpoint: { url: `http://127.0.0.1:${state.port}`, headers: {} },
    freshContext: true,
    downloadDir: join(tmpPath(), "files"),
    downloadStaging: { there: join(tmpPath(), "remote-side") },
  });
  const page = await browser.observe();
  await browser.act(byLabel(page, "file"), page);
  expect(browser.takeDownloads().map((download) => download.name)).toEqual(["deep.txt"]);
});

test("a popup that closed by itself before the press is a stale page, and the run goes on in the tab left", async () => {
  const at = await serve({
    "/": `<title>opener</title><button onclick="window.open('/popup')">Open</button>`,
    "/popup": "<title>popup</title><button>Done</button>",
  });
  browser = await Browser.open(at("/"));
  let page = await browser.observe();
  await browser.act(byLabel(page, "Open"), page);
  page = await browser.observe();
  await browser.act(otherTab(page), page);
  page = await browser.observe();
  await browser.evaluate("void setTimeout(() => window.close(), 50)");
  await wait(400);
  await expect(browser.act(byLabel(page, "Done"), page)).rejects.toMatchObject({
    name: "StalePage",
    changed: ["tab_gone"],
  });
  expect((await browser.observe()).title).toBe("opener");
});

test("every tab of a browser from a definition has the session's page size, also after switching back", async () => {
  defineBrowser({
    type: "local",
    command: "google-chrome",
    args: ["--headless=new", "--remote-debugging-port={port}", "--user-data-dir={data_dir}", "--no-first-run"],
  });
  const at = await serve({
    "/": `<title>opener</title><button onclick="window.open('/popup')">Open</button>`,
    "/popup": "<title>popup</title>",
  });
  const state = await session.startChrome({ engine: "mine", viewport: { width: 1000, height: 640 } });
  closers.push(() => session.stopChrome(state));
  const driver = await engineFor("mine").attach(state, at("/"));
  closers.push(() => driver.close());
  const size = () => driver.evaluate("[innerWidth, innerHeight]");
  expect(await size()).toEqual([1000, 640]);
  let page = await driver.observe();
  await driver.act(byLabel(page, "Open"), page);
  for (const title of ["popup", "opener"]) {
    page = await driver.observe();
    await driver.act(otherTab(page), page);
    expect(await driver.evaluate("document.title")).toBe(title);
    expect(await size()).toEqual([1000, 640]);
  }
});

test("doctor --browser leaves the tabs of a browser that is already running alone", async () => {
  const state = await session.startChrome();
  closers.push(() => session.stopChrome(state));
  const address = `http://127.0.0.1:${state.port}`;
  const person = await chromium.connectOverCDP(address);
  closers.push(() => person.close());
  const tabs = () => person.contexts().flatMap((context) => context.pages());
  await tabs()[0].setContent("<title>my work</title>");
  defineBrowser({ type: "remote", url: address });

  const checks = await checkLiveBrowser("mine");
  expect(checks.filter((check) => check.status !== "OK")).toEqual([]);
  expect(checks.map((check) => check.name)).toContain("window.open");
  await expect.poll(() => tabs().length).toBe(1);
  expect(await tabs()[0].title()).toBe("my work");
});
