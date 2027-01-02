/** Real headless Chrome tests for Layer 3 `auto-scan.ts` across static, infinite-scroll, virtualized, load-more, and paginated fixtures. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { hasScannableList, readEntireList, solveCollectList, solveLowestPrice } from "../../src/scans/auto-scan.ts";
import { ROOT } from "../helpers.ts";

let browser: Browser | null = null;
let server: Server | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
  server?.close();
  server = null;
});

const fixture = (name: string) => pathToFileURL(join(ROOT, "tasks", "fixtures", name)).href;

/** A Jev stand-in that confirms the code-read collect conditions (press-safety section 6.2). */
const approvingPolicy = {
  scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) => new Map(items.map((i) => [i.key, 0.95])),
};

test("solveLowestPrice finds lowest non-featured plan across infinite scroll, virtualized ARIA list, and paginated tables", async () => {
  // 1. Infinite scroll (plans_more.html) -> Tuff €11
  browser = await Browser.open(fixture("plans_more.html"));
  expect(await hasScannableList(browser)).toBe(true);
  const more = await solveLowestPrice(browser);
  expect(more.ok).toBe(true);
  expect(more.chosen?.name).toBe("Tuff");
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe("Tuff");

  // 2. Virtualized ARIA list (plans_virtual.html) -> Rovide €8
  await browser.goto(fixture("plans_virtual.html"));
  const virt = await solveLowestPrice(browser);
  expect(virt.ok).toBe(true);
  expect(virt.chosen?.name).toBe("Rovide");
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe("Rovide");

  // 3. Multi-page pagination (plan_pages.html)
  await browser.goto(fixture("plan_pages.html"));
  const paged = await solveLowestPrice(browser);
  expect(paged.ok).toBe(true);
  expect(paged.scan.pagesVisited).toBeGreaterThan(1);
  expect(await browser.evaluate("document.body.dataset.chosen")).toBe(paged.chosen?.name);
}, 60_000);

test("solveCollectList collects matching plans across Load more, infinite scroll, and multi-page pagination and submits", async () => {
  // 1. Load more button (collect_button.html)
  browser = await Browser.open(fixture("collect_button.html"));
  const loadMoreRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month", null, {
    policy: approvingPolicy,
  });
  expect(loadMoreRes.ok).toBe(true);
  expect(loadMoreRes.scan.loadMoreClicks).toBeGreaterThan(0);
  expect(loadMoreRes.matches.length).toBeGreaterThan(0);
  expect((await browser.observe()).text).toContain("Answer sent");

  // 2. Infinite scroll (collect_more.html)
  await browser.goto(fixture("collect_more.html"));
  const scrollRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month", null, {
    policy: approvingPolicy,
  });
  expect(scrollRes.ok).toBe(true);
  expect(scrollRes.scan.scrollSteps).toBeGreaterThan(0);
  expect(scrollRes.matches.length).toBeGreaterThan(0);

  // 3. Paginated collect (collect_pages.html)
  await browser.goto(fixture("collect_pages.html"));
  const pagedRes = await solveCollectList(browser, "List every 200 GB plan under €40 a month", null, {
    policy: approvingPolicy,
  });
  expect(pagedRes.ok).toBe(true);
  expect(pagedRes.scan.pagesVisited).toBeGreaterThan(1);
  expect(pagedRes.matches.length).toBeGreaterThan(0);
  // Nested feature <li> elements inside .card must not be extracted as separate rows.
  expect(pagedRes.scan.rows.every((r) => r.price !== null)).toBe(true);
}, 60_000);

test("readEntireList scans paginated e-commerce product grids and generic non-price card grids while skipping nav chrome", async () => {
  const shopPage = (p: number) => `<!doctype html><meta charset=utf-8><body>
    <nav><ul><li><a href="/home">Home $0</a></li><li><a href="/sale">Sale $1</a></li><li><a href="/cart">Cart $0</a></li></ul></nav>
    <div class="breadcrumbs"><ul class="items"><li class="item home"><a href="/">Storefront Home</a></li><li class="item search">Search results for: headphones</li></ul></div>
    <main>
      <div class="sidebar sidebar-main">
        <div class="block filter">
          <ol class="items">
            <li class="item"><a href="/shop?cat=1">Electronics &amp; Audio (45)</a></li>
            <li class="item"><a href="/shop?price=0-100">$0.00 - $99.99 (12)</a></li>
            <li class="item"><a href="/shop?price=100-500">$100.00 - $499.99 (8)</a></li>
          </ol>
        </div>
      </div>
      <ol class="products list items">
        ${
          p === 1
            ? `<li class="item product product-item"><span class="rating">Rating: 90%</span><a class="product-item-link" href="/p1">Sony WH-1000XM5 Wireless Headphones</a><span class="price">$349.99</span><button>Add to Cart</button></li>
               <li class="item product product-item"><span class="rating">Rating: 85%</span><a class="product-item-link" href="/p2">Studio Monitor Bundle</a><span class="price">$1,299.00</span><button>Add to Cart</button></li>
               <li class="item product product-item"><span class="rating">Rating: 70%</span><a class="product-item-link" href="/p3">Budget Earbuds</a><span class="price">$19.50</span><button>Add to Cart</button></li>`
            : `<li class="item product product-item"><span class="rating">Rating: 95%</span><a class="product-item-link" href="/p4">Sony WF-1000XM5 Earbuds</a><span class="price">$279.00</span><button>Add to Cart</button></li>`
        }
      </ol>
      <div class="pages"><ul class="items pages-items"><li class="item"><a href="/shop?p=1">You're currently reading page 1</a></li><li class="item">${p === 1 ? `<a href="/shop?p=2" aria-label="Page Next">Next</a>` : ""}</li></ul></div>
    </main>
    <footer><ul><li><a href="/privacy">Privacy Policy</a></li><li><a href="/terms">Terms of Service</a></li></ul></footer>
  </body>`;

  const detailPage = `<!doctype html><meta charset=utf-8><body>
    <div class="breadcrumbs"><ul class="items"><li class="item"><a href="/">Home</a></li><li class="item"><a href="/audio">Audio</a></li><li class="item">Cable</li></ul></div>
    <main>
      <div class="sidebar sidebar-main"><ul class="nav items"><li class="nav item"><a href="/orders">My Orders</a></li><li class="nav item"><a href="/reviews">My Product Reviews</a></li><li class="nav item"><a href="/wishlist">My Wish List</a></li></ul></div>
      <div class="product-info"><h1>Ugreen Audio Cable</h1><p>Regular $12.99 / Sale $9.99</p></div>
    </main>
  </body>`;

  const issueGrid = `<!doctype html><meta charset=utf-8><body>
    <header><a href="/">Logo</a><a href="/docs">Docs</a><a href="/login">Login</a></header>
    <main>
      <div class="grid">
        <div><h3><a href="/issues/1">Fix AJAX comment refresh</a></h3><p>Opened by Alice · 3 comments</p></div>
        <div><h3><a href="/issues/2">Support street line 2 label</a></h3><p>Opened by Bob · 5 comments</p></div>
        <div><h3><a href="/issues/3">Merge multi-session HAR traces</a></h3><p>Opened by Carol · 2 comments</p></div>
      </div>
    </main>
  </body>`;

  server = createServer((req, res) => {
    const url = req.url ?? "/";
    res.writeHead(200, { "content-type": "text/html" });
    if (url.startsWith("/issues")) return res.end(issueGrid);
    if (url.startsWith("/detail")) return res.end(detailPage);
    res.end(shopPage(url.includes("p=2") ? 2 : 1));
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // 1. E-commerce product grid with comma price and Page Next pagination (skips sidebar facets, breadcrumbs, pager)
  browser = await Browser.open(`${base}/shop?p=1`);
  expect(await hasScannableList(browser)).toBe(true);
  const shopRes = await readEntireList(browser);
  expect(shopRes.ok).toBe(true);
  expect(shopRes.scan.pagesVisited).toBe(2);
  expect(shopRes.scan.rows.map((r) => [r.name, r.price])).toEqual([
    ["Sony WH-1000XM5 Wireless Headphones", 349.99],
    ["Studio Monitor Bundle", 1299],
    ["Budget Earbuds", 19.5],
    ["Sony WF-1000XM5 Earbuds", 279],
  ]);
  expect(shopRes.list?.items[0]).toContain(`${base}/p1`);
  expect(shopRes.list?.items[3]).toContain(`${base}/p4`);

  // 2. Non-list detail page with sidebar/breadcrumb `.item` chrome must NOT report a scannable list
  await browser.goto(`${base}/detail`);
  expect(await hasScannableList(browser, "List all items")).toBe(false);

  // 3. Generic CSS-grid <div> cards without prices/storage
  await browser.goto(`${base}/issues`);
  expect(await hasScannableList(browser)).toBe(true);
  const issueRes = await readEntireList(browser);
  expect(issueRes.ok).toBe(true);
  expect(issueRes.scan.rows.map((r) => r.name)).toEqual([
    "Fix AJAX comment refresh",
    "Support street line 2 label",
    "Merge multi-session HAR traces",
  ]);
}, 60_000);

/** A list whose Next draws the next rows at the same address, under a heading every page shares. */
function sameAddressList(onNext: string): string {
  return `data:text/html,${encodeURIComponent(`<!doctype html><h1>Results</h1><p>${"Shared heading text. ".repeat(12)}</p>
<table><tbody id="rows"></tbody></table><a href="#" id="next">Next</a><script>
let page = 1;
const render = () => {
  document.getElementById("rows").innerHTML = Array.from({ length: 5 }, (_, i) =>
    "<tr><td>Item p" + page + " r" + i + "</td><td>price " + (10 + i) + "</td></tr>").join("");
  if (page === 3) document.getElementById("next").remove();
};
render();
document.getElementById("next").addEventListener("click", (e) => { e.preventDefault(); ${onNext} });
</script>`)}`;
}

test("a list that pages at the same address is read to its last page, slow rows included", async () => {
  browser = await Browser.open(sameAddressList("setTimeout(() => { page += 1; render(); }, 500);"));
  const { list, scan } = await readEntireList(browser);
  expect(scan).toMatchObject({ complete: true, pagesVisited: 3 });
  expect(list?.count).toBe(15);
}, 60_000);

test("a list whose Next brings no rows is reported as not read to its end", async () => {
  browser = await Browser.open(sameAddressList(""));
  const { scan } = await readEntireList(browser);
  expect(scan).toMatchObject({ complete: false, pagesVisited: 1 });
  expect(scan.rows).toHaveLength(5);
}, 60_000);

test.each([
  ["its wrapper", "document.getElementById('next').parentElement.className = 'disabled';"],
  ["itself", "document.getElementById('next').className = 'btn is-disabled';"],
])(
  "a Next marked off on %s, which does nothing on the last page, leaves the list read to its end",
  async (_, mark) => {
    browser = await Browser.open(pagedList(`if (page === 3) { ${mark} }`, "if (page < 3) { page += 1; render(); }"));
    const { scan } = await readEntireList(browser);
    expect(scan).toMatchObject({ complete: true, pagesVisited: 3 });
    expect(scan.rows).toHaveLength(15);
  },
  60_000,
);

test("a Next marked off only while its page loads is not taken for the last page", async () => {
  browser = await Browser.open(
    pagedList(
      "document.getElementById('next').className = '';",
      "document.getElementById('next').className = 'disabled';",
    ),
  );
  const { scan } = await readEntireList(browser);
  expect(scan).toMatchObject({ complete: false, pagesVisited: 1 });
}, 60_000);

// The row never resolves, so nothing here depends on how long a page takes.
test.each([
  ["a table of two columns", 2],
  ["a table of one column", 1],
])(
  "a loading row added to %s is not the next page, and Next is not pressed again",
  async (_, columns) => {
    const load = `presses += 1; document.title = "presses " + presses;
    document.getElementById("rows").insertAdjacentHTML("beforeend", "<tr><td>Fetching the following results</td></tr>");`;
    browser = await Browser.open(pagedList("", load, columns));
    const { scan } = await readEntireList(browser);
    expect(scan).toMatchObject({ complete: false, pagesVisited: 1 });
    expect((await browser.observe()).title).toBe("presses 1");
  },
  60_000,
);

test("a lone notice row in a table of columns is not counted as an item", async () => {
  const notice = `document.getElementById("rows").insertAdjacentHTML("beforeend", "<tr><td>Fetching the following results</td></tr>");
    document.getElementById("next").remove();`;
  browser = await Browser.open(pagedList(notice, ""));
  const { list } = await readEntireList(browser);
  expect(list?.count).toBe(5);
}, 60_000);

/** Pages at one address; `onRender` runs after each draw and `onNext` on each press. */
function pagedList(onRender: string, onNext: string, columns = 2): string {
  const cells =
    columns === 2
      ? `"<tr><td>Item p" + page + " r" + i + "</td><td>in stock " + i + "</td></tr>"`
      : `"<tr><td>Item p" + page + " r" + i + " in stock</td></tr>"`;
  return `data:text/html,${encodeURIComponent(`<!doctype html><h1>Results</h1>
<table><tbody id="rows"></tbody></table><div><a href="#" id="next">Next</a></div><script>
let page = 1, presses = 0;
const render = () => {
  document.getElementById("rows").innerHTML = Array.from({ length: 5 }, (_, i) => ${cells}).join("");
  ${onRender}
};
render();
document.getElementById("next").addEventListener("click", (e) => { e.preventDefault(); ${onNext} });
</script>`)}`;
}
