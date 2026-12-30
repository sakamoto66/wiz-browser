/** Real headless Chrome tests for `paginated-section.ts` (AJAX reviews + CSS star decode, orders + page-1 return). */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { READ_ONLY } from "../../src/agent/outcomes.ts";
import { Browser } from "../../src/browser/index.ts";
import { scanPaginatedSectionIfPresent } from "../../src/scans/paginated-section.ts";

let server: Server;
let baseUrl: string;
let browser: Browser | null = null;

const REVIEWS_HTML = `<!doctype html><html><head><title>Product</title></head><body>
  <h1>Awesome Mug</h1>
  <div id="customer-reviews">
    <div class="review-toolbar" style="display:none"><a href="#page2" class="action next">Next</a></div>
    <ol id="rev-list">
      <li class="review-item">
        <div class="review-title">Decent</div>
        <div class="review-content">Works fine</div>
        <div class="review-author"><span class="review-details-value">Review by Alice</span></div>
        <div class="review-date"><time>2026-01-10</time></div>
        <div class="rating-result" title="40%"><span>40%</span></div>
      </li>
    </ol>
    <div class="review-toolbar" id="shown-pager">
      <a href="#page2" class="action next" onclick="loadPage2(); return false;">Next</a>
    </div>
  </div>
  <script>
    function loadPage2() {
      document.getElementById('rev-list').innerHTML =
        '<li class="review-item">' +
          '<div class="review-title">Loved it</div>' +
          '<div class="review-content">Great mug</div>' +
          '<div class="review-author"><span class="review-details-value">Review by Bob</span></div>' +
          '<div class="review-date"><time>2026-01-12</time></div>' +
          '<div class="rating-result" title="100%"><span>100%</span></div>' +
        '</li>';
      document.getElementById('shown-pager').innerHTML = '';
    }
  </script>
</body></html>`;

const ORDERS_HTML = (page: number) => `<!doctype html><html><head><title>My Orders</title></head><body>
  <h1>My Orders</h1>
  <div class="table-wrapper orders-history">
    <table>
      <tbody>
        <tr><td>#00000${page}</td><td>2026-02-0${page}</td><td>$${page}0.00</td><td><a class="action view" href="/order/${page}">View Order</a></td></tr>
      </tbody>
    </table>
  </div>
  <div class="order-products-toolbar">
    ${page === 1 ? '<a class="action next" href="/orders?p=2">Next</a>' : '<a class="action prev" href="/orders">1</a>'}
  </div>
</body></html>`;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/orders?p=2") res.end(ORDERS_HTML(2));
    else if (req.url === "/orders") res.end(ORDERS_HTML(1));
    else if (req.url === "/closed-reviews")
      res.end(REVIEWS_HTML.replace('<div id="customer-reviews">', '<div id="customer-reviews" style="display:none">'));
    else res.end(REVIEWS_HTML);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

afterEach(async () => {
  await browser?.close();
  browser = null;
});

test("scans paginated AJAX reviews, and enforces read_only", async () => {
  browser = await Browser.open(`${baseUrl}/reviews`);
  const ro = await scanPaginatedSectionIfPresent(browser, "reviews", () => "refused in read-only");
  expect(ro.scanned).toBe(false);
  expect(ro.readOnlyDetail).toContain(READ_ONLY === "READ_ONLY" ? "read-only:" : "");

  const res = await scanPaginatedSectionIfPresent(browser, "reviews");
  expect(res.scanned).toBe(true);
  expect(res.rows).toBe(2);
  expect(res.pages).toBe(2);
});

test("scans paginated order history table and returns to page 1", async () => {
  browser = await Browser.open(`${baseUrl}/orders`);
  const res = await scanPaginatedSectionIfPresent(browser, "orders");
  expect(res.scanned).toBe(true);
  expect(res.rows).toBe(2);
  expect(res.pages).toBe(2);
  expect((await browser.observe()).url).toBe(`${baseUrl}/orders`);
});

test("leaves reviews in an unopened tab unscanned instead of calling page 1 complete", async () => {
  browser = await Browser.open(`${baseUrl}/closed-reviews`);
  const res = await scanPaginatedSectionIfPresent(browser, "reviews");
  expect(res.scanned).toBe(false);
  expect(res.complete).toBeUndefined();
});
