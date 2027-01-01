/**
 * Press-safety stage 0 (docs/design/press-safety.md section 1), placed before the snapshot reading
 * changes as data-protection.md section 7 requires: a fixed page observed in a real browser, with the
 * resulting state compared exactly. The page script is not covered by tests/golden (which replays
 * recorded pages.json), so this is the comparison that catches snapshot changes.
 *
 * The expected state pins the stage-0 observations: a link destination kind, the containing form's
 * identifier and explicit method, and a row's heading and detail link. Duplicate controls inside a
 * shadow root must keep distinct contexts instead of collapsing to one shared (discarded) context.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, test } from "vitest";
import { buildAllUsableCandidates } from "../../src/agent/facts/candidates.ts";
import { Browser } from "../../src/browser/index.ts";
import type { Page } from "../../src/core/types.ts";
import { find } from "./support.ts";

const HTML = `<!doctype html><html><head><title>Press safety observe</title></head><body>
<nav>
  <a href="/items/1">Item one</a>
  <a href="#details">Fragment link</a>
  <a href="javascript:void(0)">Script link</a>
  <a href="https://example.com/x">External link</a>
  <a href="mailto:team@example.com">Email link</a>
</nav>
<main>
  <form id="search-form" method="get" action="/search">
    <label>Query <input name="q"></label>
    <button type="submit">Search</button>
  </form>
  <form id="buy-form" method="post" action="/buy">
    <label>Quantity <input name="qty"></label>
    <button type="submit">Buy</button>
    <button type="submit" formmethod="get">Preview</button>
  </form>
  <form action="/plain">
    <label>Note <input name="note"></label>
    <button type="submit">Plain send</button>
  </form>
  <button type="button">Outside</button>
  <ul>
    <li><h3>Alpha item</h3><a href="/items/1001">Alpha details</a><button type="button">Delete</button></li>
    <li><h3>Beta item</h3><a href="/items/1002">Beta details</a><button type="button">Delete</button></li>
    <li><h3>Epsilon item</h3><a href="/item.php?id=1#top">Epsilon details</a><button type="button">Delete</button></li>
    <li><h3>Zeta item</h3><a href="/item.php?id=2">Zeta details</a><button type="button">Delete</button></li>
  </ul>
  <div id="shadow-host"></div>
</main>
<script>
  const host = document.getElementById('shadow-host');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<div role="row"><h3>Gamma item</h3><a href="/items/2001">Gamma details</a><button type="button">Delete</button></div>' +
    '<div role="row"><h3>Delta item</h3><a href="/items/2002">Delta details</a><button type="button">Delete</button></div>';
</script>
</body></html>`;

let browser: Browser | null = null;
let server: Server;
let url: string;

beforeEach(async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterEach(async () => {
  await browser?.close();
  browser = null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function observe(): Promise<Page> {
  browser = await Browser.open(url);
  return browser.observe();
}

// The fields stage 0 adds, plus the identity fields around them; node ids, rects and regions are left out.
const STATE_KEYS = [
  "kind",
  "role",
  "label",
  "href_kind",
  "form",
  "method",
  "change",
  "ext",
  "context",
  "row_heading",
  "row_link",
] as const;

function stateOf(page: Page): Record<string, unknown>[] {
  return (
    page.actions
      .filter((a: { kind?: string }) => ["click", "fill", "select", "upload", "hover"].includes(a.kind ?? ""))
      // biome-ignore lint/suspicious/noExplicitAny: observed actions are untyped JSON.
      .map((a: any) => Object.fromEntries(STATE_KEYS.filter((key) => a[key] !== undefined).map((key) => [key, a[key]])))
  );
}

test("a fixed page is observed with link kinds, form ids and methods, and row heading and detail link", async () => {
  const page = await observe();
  expect(stateOf(page)).toEqual([
    { kind: "click", role: "link", label: "Item one", href_kind: "same_origin" },
    { kind: "click", role: "link", label: "Fragment link", href_kind: "fragment" },
    { kind: "click", role: "link", label: "Script link", href_kind: "javascript" },
    { kind: "click", role: "link", label: "External link", href_kind: "other", ext: "example.com" },
    { kind: "click", role: "link", label: "Email link", href_kind: "other" },
    { kind: "fill", role: "textbox", label: "Query", form: "search-form", method: "get" },
    { kind: "click", role: "button", label: "Search", form: "search-form", method: "get" },
    { kind: "fill", role: "textbox", label: "Quantity", form: "buy-form", method: "post" },
    { kind: "click", role: "button", label: "Buy", form: "buy-form", method: "post", change: "form" },
    { kind: "click", role: "button", label: "Preview", form: "buy-form", method: "get" },
    { kind: "fill", role: "textbox", label: "Note", form: "#3" },
    { kind: "click", role: "button", label: "Plain send", form: "#3" },
    { kind: "click", role: "button", label: "Outside", change: "control" },
    {
      kind: "click",
      role: "link",
      label: "Alpha details",
      href_kind: "same_origin",
      row_heading: "Alpha item",
      row_link: "/items/1001",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Alpha item",
      row_heading: "Alpha item",
      row_link: "/items/1001",
    },
    {
      kind: "click",
      role: "link",
      label: "Beta details",
      href_kind: "same_origin",
      row_heading: "Beta item",
      row_link: "/items/1002",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Beta item",
      row_heading: "Beta item",
      row_link: "/items/1002",
    },
    {
      kind: "click",
      role: "link",
      label: "Epsilon details",
      href_kind: "same_origin",
      row_heading: "Epsilon item",
      row_link: "/item.php?id=1",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Epsilon item",
      row_heading: "Epsilon item",
      row_link: "/item.php?id=1",
    },
    {
      kind: "click",
      role: "link",
      label: "Zeta details",
      href_kind: "same_origin",
      row_heading: "Zeta item",
      row_link: "/item.php?id=2",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Zeta item",
      row_heading: "Zeta item",
      row_link: "/item.php?id=2",
    },
    {
      kind: "click",
      role: "link",
      label: "Gamma details",
      href_kind: "same_origin",
      row_heading: "Gamma item",
      row_link: "/items/2001",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Gamma item",
      row_heading: "Gamma item",
      row_link: "/items/2001",
    },
    {
      kind: "click",
      role: "link",
      label: "Delta details",
      href_kind: "same_origin",
      row_heading: "Delta item",
      row_link: "/items/2002",
    },
    {
      kind: "click",
      role: "button",
      label: "Delete",
      change: "control",
      context: "Delta item",
      row_heading: "Delta item",
      row_link: "/items/2002",
    },
  ]);
});

test("the observed state is stable: a second observation has the same marker and is fresh", async () => {
  const page = await observe();
  const again = await browser?.observe();
  expect(again?.marker).toEqual(page.marker);
  expect(await browser?.staleParts(page)).toEqual([]);
  expect(await browser?.fresh(page)).toBe(true);
});

test("duplicate controls in shadow rows keep distinct contexts, headings and detail links", async () => {
  const page = await observe();
  const deletes = page.actions.filter((a: { label?: string }) => a.label === "Delete");
  expect(deletes.map((a: { context?: string }) => a.context)).toEqual([
    "Alpha item",
    "Beta item",
    "Epsilon item",
    "Zeta item",
    "Gamma item",
    "Delta item",
  ]);
  // Rows told apart only by the query keep distinct row_links; the fragment is dropped.
  expect(deletes.map((a: { row_link?: string }) => a.row_link)).toEqual([
    "/items/1001",
    "/items/1002",
    "/item.php?id=1",
    "/item.php?id=2",
    "/items/2001",
    "/items/2002",
  ]);
  expect(find(page, (a) => a.label === "Gamma details")).toMatchObject({
    href_kind: "same_origin",
    row_heading: "Gamma item",
    row_link: "/items/2001",
  });
});

test("candidate summaries carry the new observations to the model state", async () => {
  const page = await observe();
  const summaries = buildAllUsableCandidates(page.actions, "delete the gamma item").map((c) => c.summary);
  expect(summaries.some((s) => s.includes("href=same_origin"))).toBe(true);
  expect(summaries.some((s) => s.includes("href=fragment"))).toBe(true);
  expect(summaries.some((s) => s.includes("href=javascript"))).toBe(true);
  expect(summaries.some((s) => s.includes('form="buy-form"'))).toBe(true);
  expect(summaries.some((s) => s.includes("method=post"))).toBe(true);
  expect(summaries.some((s) => s.includes('row="Gamma item"'))).toBe(true);
  expect(summaries.some((s) => s.includes('row_link="/items/2001"'))).toBe(true);
});

const EDGE_HTML = `<!doctype html><html><head><base href="/app/"><title>Row edges</title></head><body><main>
  <ul>
    <li><h3>A very long item title that runs well past sixty characters, number one</h3>
      <a href="/users/bob">bob</a>
      <a href="items/1">A very long item title that runs well past sixty characters, number one</a>
      <button type="button">Delete</button></li>
    <li><a href="#">Edit</a><a href="">Reload</a><a href="items/2">Open two</a><button type="button">Remove</button></li>
    <li><h3><a href="items/3">Linked <span>title</span></a></h3><button type="button">Archive</button></li>
  </ul>
  <div role="button" id="widget">Widget</div>
</main>
<script>document.getElementById('widget').form = 'checkout';</script>
</body></html>`;

test("row links follow the base address, skip fragment links and prefer the titled link", async () => {
  server.removeAllListeners("request");
  server.on("request", (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(EDGE_HTML);
  });
  const page = await observe();
  const button = (label: string) => find(page, (a) => a.label === label);
  expect.soft(button("Delete")).toMatchObject({ row_link: "/app/items/1" });
  expect.soft(button("Remove")).toMatchObject({ row_link: "/app/items/2" });
  expect.soft(button("Archive")).toMatchObject({ row_link: "/app/items/3" });
  // A page script's own `form` property on a non-form control is not a form.
  expect.soft(button("Widget")).not.toHaveProperty("form");
});

test("a relative link under a cross-origin base is not a same-origin link", async () => {
  server.removeAllListeners("request");
  server.on("request", (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<base href="https://other.example/"><a href="delete">Go</a>');
  });
  const page = await observe();
  expect(find(page, (a) => a.label === "Go")).toMatchObject({ href_kind: "other" });
});
