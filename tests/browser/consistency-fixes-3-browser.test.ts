/** Third audit: frames, labels, tabs and dead pages, on real headless Chrome. No model calls. */

import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import type { Page } from "../../src/core/types.ts";
import { find } from "./support.ts";

let browser: Browser | null = null;
const closers: (() => void)[] = [];

afterEach(async () => {
  await browser?.close();
  browser = null;
  for (const close of closers.splice(0)) close();
});

/** Pages by path; a handler that never answers leaves the request waiting. */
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
  return (path: string, host = "127.0.0.1") => `http://${host}:${port}${path}`;
}

const byLabel = (page: Page, label: string) => find(page, (a) => a.label === label && a.kind !== "tab");
const title = async () => String(await (browser as Browser).evaluate("document.title"));

/** Presses the control and gives the title the page then has. */
async function press(label: string): Promise<string> {
  const used = browser as Browser;
  const page = await used.observe();
  await used.act(byLabel(page, label), page);
  await used.observe();
  return await title();
}

async function show(html: string): Promise<Browser> {
  const at = await serve({ "/": html });
  browser = await Browser.open(at("/"));
  return browser;
}

const BUTTONS = ["A", "B", "C"]
  .map((name) => `<button onclick='top.document.title=&quot;${name}&quot;'>${name}</button>`)
  .join("");
const frame = (attributes: string, body = BUTTONS) =>
  `<iframe ${attributes} srcdoc="<style>body{margin:0}button{display:block;width:80px;height:30px;margin:0}</style>${body}"></iframe>`;

describe("clicks inside frames", () => {
  test.each([
    [
      "padding",
      "<style>body{margin:0}</style>",
      'style="border:3px solid;padding:60px 0 0 90px;width:300px;height:200px"',
    ],
    [
      "scale",
      "<style>body{margin:0}</style>",
      'style="width:600px;height:400px;transform:scale(.5);transform-origin:0 0"',
    ],
    ["zoom", "<style>body{margin:0;zoom:1.5}</style>", 'style="width:300px;height:200px"'],
    [
      "fractional place",
      "<style>body{margin:7.4px}</style>",
      'style="border:1.5px solid;width:300.5px;height:200.3px"',
    ],
    ["part in view", '<div style="height:660px"></div>', 'style="width:300px;height:200px"'],
  ])("%s: each button is pressed where it is drawn", async (_name, before, attributes) => {
    await show(before + frame(attributes));
    for (const name of ["A", "C", "B"]) expect(await press(name)).toBe(name);
  });

  test("a nested frame is pressed through each of its parents", async () => {
    const at = await serve({
      "/": `<body style="margin:9px"><p>x</p><iframe src="/middle" style="padding:20px;width:400px;height:300px"></iframe>`,
      "/middle": `<body style="margin:5px"><p>y</p><iframe src="/inner" style="border:4px solid;padding-top:30px"></iframe>`,
      "/inner": `<body style="margin:0"><button onclick="top.document.title='deep'">Deep</button>`,
    });
    browser = await Browser.open(at("/"));
    expect(await press("Deep")).toBe("deep");
  });

  test("a frame inside a shadow root is pressed", async () => {
    await show(
      `<div id="host"></div><template id="t">${frame('style="width:300px;height:200px"')}</template>
       <script>host.attachShadow({mode:'open'}).append(t.content.cloneNode(true))</script>`,
    );
    expect(await press("B")).toBe("B");
  });

  test("a layer of the parent page over the frame is not pressed, and is named", async () => {
    const used = await show(
      `${frame('style="width:300px;height:200px"')}
       <div style="position:fixed;inset:0;background:#fffc" aria-label="Cookie wall" onclick="document.title='wall'"></div>`,
    );
    const page = await used.observe();
    const refused = used.act(byLabel(page, "A"), page);
    await expect(refused).rejects.toMatchObject({ name: "StalePage", changed: ["target_covered"] });
    await expect(refused).rejects.toThrow("Cookie wall");
    expect(await title()).toBe("");
  });

  test("a part of the frame its parent clips is brought into view, not pressed through", async () => {
    await show(
      `<style>body{margin:0}</style><div style="height:40px;overflow:hidden">${frame('style="border:0;height:200px"')}</div>
       <button style="width:300px;height:200px" onclick="document.title='below'">Below</button>`,
    );
    expect(await press("C")).toBe("C");
  });
});

test("a box with a link in its label is ticked, and the link is not opened", async () => {
  const label = `<label for="c">I agree to the <a href="/terms">Terms and Conditions</a> of use</label>`;
  const at = await serve({
    "/": `<title>form</title><input id="c" type="checkbox" style="display:none">${label}`,
    "/all": `<title>all</title><input id="c" type="checkbox" style="display:none"><label for="c"><a href="/terms">Terms</a></label>`,
    "/terms": "<title>terms</title>",
  });
  browser = await Browser.open(at("/"));
  const box = (page: Page) => find(page, (a) => a.role === "checkbox");
  let page = await browser.observe();
  await browser.act(box(page), page);
  await browser.observe();
  expect(await title()).toBe("form");
  expect(await browser.evaluate("document.querySelector('#c').checked")).toBe(true);

  await browser.goto(at("/all"));
  page = await browser.observe();
  await expect(browser.act(box(page), page)).rejects.toMatchObject({ changed: ["target_covered"] });
  expect(await title()).toBe("all");
});

test("options that share a value are told apart by their label", async () => {
  const used = await show(
    `<select aria-label="S"><option value="">pick</option><option value="1">One</option><option value="1">Other</option></select>`,
  );
  const page = await used.observe();
  await used.act(
    find(page, (a) => a.label === "S → Other"),
    page,
  );
  expect(await used.evaluate("document.querySelector('select').selectedIndex")).toBe(2);
});

test("a textarea's first text is not in the page's lines, and its value is still read", async () => {
  const used = await show(
    `<form><label>API key<textarea name="api_key">sk-first</textarea></label><label>Note<textarea>old note</textarea></label></form>`,
  );
  let page = await used.observe();
  expect(JSON.stringify(page)).not.toContain("sk-first");
  expect(byLabel(page, "API key")?.value).toBe("<redacted>");
  expect(byLabel(page, "Note")?.value).toBe("old note");
  await used.act(byLabel(page, "Note"), page, "new note");
  page = await used.observe();
  expect(byLabel(page, "Note")?.value).toBe("new note");
  expect(JSON.stringify([page.region_texts, page.doc_lines])).not.toContain("old note");
});

test("a popup that closes while it is read leaves the run on the tab still open, and is pressed once", async () => {
  vi.stubEnv("WIZ_BROWSER_SETTLE_QUIET_MS", "400"); // The popup closes while the page is waited for.
  let pressed = 0;
  const at = await serve({
    "/": `<title>opener</title><button onclick="window.open('/popup')">Open</button>`,
    "/popup": `<title>popup</title><button onclick="fetch('/pressed',{method:'POST'});setTimeout(()=>window.close(),60)">Finish</button>`,
    "/pressed": (_request, response) => {
      pressed++;
      response.end();
    },
  });
  browser = await Browser.open(at("/"));
  let page = await browser.observe();
  await browser.act(byLabel(page, "Open"), page);
  page = await browser.observe();
  await browser.act(
    find(page, (a) => a.kind === "tab" && a.title === "popup"),
    page,
  );
  page = await browser.observe();
  await browser.act(byLabel(page, "Finish"), page);
  expect((await browser.observe()).title).toBe("opener");
  expect(pressed).toBe(1);
});

describe("pages that never answer", () => {
  const SPIN = "<title>busy</title><p>x</p><script>setTimeout(()=>{for(;;);},300)</script>";
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("a dead frame costs one limited wait, and is read once it answers", async () => {
    let answer = () => {};
    const at = await serve({
      "/": "<title>main</title><button>Main</button>",
      "/late": (_request, response) => {
        answer = () => response.writeHead(200, { "content-type": "text/html" }).end("<button>Late</button>");
      },
      "/ok": "<button>Fine</button>",
    });
    browser = await Browser.open(at("/"));
    await browser.evaluate(
      `for (const src of ['/late', '/ok']) document.body.append(Object.assign(document.createElement('iframe'), {src}))`,
    );
    await wait(300);
    const first = await browser.observe();
    expect(first.frames_log).toMatchObject({ found: 2, read: 1, skipped: { no_answer: 1 } });
    expect(byLabel(first, "Fine")).toBeDefined();

    const started = performance.now();
    await browser.observe();
    await browser.observe();
    expect(performance.now() - started).toBeLessThan(2500);

    answer();
    await wait(500);
    expect(byLabel(await browser.observe(), "Late")).toBeDefined();
  }, 30_000);

  test("a busy tab in the background is not offered and does not hold up the page", async () => {
    const at = await serve({ "/": "<title>main</title><p>x</p>", "/busy": SPIN });
    browser = await Browser.open(at("/"));
    await browser.evaluate(
      `document.body.append(Object.assign(document.createElement('a'), {href: '${at("/busy", "localhost")}', target: '_blank', rel: 'noopener', textContent: 'Open'}))`,
    );
    let page = await browser.observe();
    await browser.act(byLabel(page, "Open"), page);
    await wait(1500);
    page = await browser.observe();
    expect(page.title).toBe("main");
    expect(page.tabs?.count).toBe(2);
    expect(find(page, (a) => a.kind === "tab")).toBeUndefined();
  }, 30_000);
});

test("a password field in a shadow root or a same-origin frame is recognised at its point", async () => {
  const at = await serve({
    "/": `<body style="margin:0"><iframe src="/in" style="border:2px solid;padding:30px;width:200px;height:60px"></iframe>
      <div id="host" style="position:absolute;left:400px;top:0"></div>
      <script>host.attachShadow({mode:'open'}).innerHTML = '<input type="password" style="width:100px;height:30px">'</script>`,
    "/in": `<body style="margin:0"><input type="password" style="display:block;width:100px;height:30px">`,
  });
  browser = await Browser.open(at("/"));
  expect(await browser.inspectPoint(450, 15)).toMatchObject({ tag: "input", isPassword: true });
  expect(await browser.inspectPoint(32 + 50, 32 + 15)).toMatchObject({ tag: "input", isPassword: true });
  expect(await browser.inspectPoint(32 + 50, 32 + 50)).toMatchObject({ isPassword: false });
});
