/** Unit tests for `auto-scan.ts` and `paginated-section.ts` with fake Actor (0 Jev calls). */

import { describe, expect, test } from "vitest";
import { asksChange } from "../src/agent/goal-intent.ts";
import { type Actor, READ_ONLY } from "../src/agent/outcomes.ts";
import type { Action, Page } from "../src/core/types.ts";
import { MCP_TOOLS } from "../src/mcp/schemas.ts";
import {
  hasScannableList,
  readEntireList,
  scanEntireList,
  solveCollectList,
  solveLowestPrice,
} from "../src/scans/auto-scan.ts";
import { findLargerPageSizeSelect } from "../src/scans/auto-scan-rows.ts";
import { fallbackDateMatchedRows } from "../src/scans/drilldown/date-match.ts";
import { scanPaginatedSectionIfPresent } from "../src/scans/paginated-section.ts";

describe("auto-scan unit tests", () => {
  test("hasScannableList returns true for multi-price/storage lists and false when evaluate is absent", async () => {
    expect(await hasScannableList({ observe: async () => ({}), fresh: async () => true, act: async () => {} })).toBe(
      false,
    );
    expect(
      await hasScannableList({
        observe: async () => ({}),
        fresh: async () => true,
        act: async () => {},
        evaluate: async () => ({ count: 4, hasPrices: true, hasStorage: false, hasVirtualBox: false }),
      }),
    ).toBe(true);
    const nonMetricCards: Actor = {
      observe: async () => ({}),
      fresh: async () => true,
      act: async () => {},
      evaluate: async () => ({
        count: 0,
        hasPrices: false,
        hasStorage: false,
        hasVirtualBox: false,
        hasRepeatedCards: true,
      }),
    };
    expect(await hasScannableList(nonMetricCards)).toBe(true);
    expect(await hasScannableList(nonMetricCards, "List all open issues")).toBe(true);
    expect(await hasScannableList(nonMetricCards, "Add one Moss Towel 15 to the cart")).toBe(false);
  });

  test("Pillar 5: findLargerPageSizeSelect picks largest <=100 per-page option and browser_do.url documents navigation", () => {
    const actions: Action[] = [
      { id: "p12", kind: "select", label: "Show per page → 12", current_value: "12" },
      { id: "p24", kind: "select", label: "Show per page → 24", current_value: "12" },
      { id: "p36", kind: "select", label: "Show per page → 36", current_value: "12" },
      { id: "p500", kind: "select", label: "Show per page → 500", current_value: "12" },
      { id: "sort", kind: "select", label: "Sort By → Price", current_value: "Position" },
    ];
    expect(findLargerPageSizeSelect(actions)?.id).toBe("p36");
    expect(
      findLargerPageSizeSelect([{ id: "p36", kind: "select", label: "Show per page → 36", current_value: "36" }]),
    ).toBeNull();

    const doTool = MCP_TOOLS.find((t) => t.name === "browser_do");
    const urlDesc = (doTool?.inputSchema.properties as Record<string, { description?: string }> | undefined)?.url
      ?.description;
    expect(urlDesc).toMatch(/existing session|restart/i);
  });

  test("Pillar 5: readEntireList switches to larger page size before scanning", async () => {
    let pageSize = 12;
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://shop.test/cat",
        title: "Cat",
        text: `Size ${pageSize}`,
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: [
          { id: "p36", kind: "select", node: 1, label: "Limiter → 36", value: "36", current_value: String(pageSize) },
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.id === "p36") pageSize = 36;
      },
      evaluate: async (js: string) => {
        if (js.includes("rowsByKey") || js.includes("parseRow")) {
          return {
            rows: [
              {
                key: "r1",
                name: "Item 1",
                text: "Item 1 $10",
                price: 10,
                storageGb: null,
                buttonText: null,
                pageUrl: "https://shop.test/cat",
                scrollY: 0,
                inFeatured: false,
              },
            ],
            scrollY: 0,
            scrollHeight: 600,
            innerHeight: 600,
          };
        }
        return { h: 600, rows: 1 };
      },
    };
    const res = await readEntireList(browser);
    expect(res.ok).toBe(true);
    expect(pageSize).toBe(36);
  });

  test("scanEntireList collects rows across scroll, Load more, and Next page, and stops on read_only refusal", async () => {
    let pageNum = 1;
    let loadedMore = false;
    let scrollY = 0;
    const makeActions = (): Action[] => {
      const out: Action[] = [];
      if (pageNum === 1 && !loadedMore) out.push({ id: "more", kind: "click", node: 1, label: "Load more" });
      if (pageNum === 1 && loadedMore) out.push({ id: "next", kind: "click", node: 2, label: "Next page" });
      return out;
    };
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: `https://plans.test/?p=${pageNum}`,
        title: "Plans",
        text: `Page ${pageNum} ${loadedMore ? "more" : ""}`,
        scroll: { y: scrollY, height: 600 },
        h: 600,
        actions: makeActions(),
      }),
      fresh: async () => true,
      act: async (action) => {
        if (action.kind === "scroll") scrollY = Math.max(0, scrollY + Number(action.delta ?? 0));
        if (action.label === "Load more") loadedMore = true;
        if (action.label === "Next page") {
          pageNum = 2;
          scrollY = 0;
        }
      },
      evaluate: async (js: string) => {
        if (js.includes("rowsByKey") || js.includes("parseRow")) {
          const rows =
            pageNum === 1
              ? [
                  {
                    key: "alpha|200|30",
                    name: "Alpha",
                    text: "Alpha 200 GB €30",
                    price: 30,
                    storageGb: 200,
                    buttonText: "Choose Alpha",
                    pageUrl: "https://plans.test/?p=1",
                    scrollY: 100,
                    inFeatured: false,
                  },
                  ...(loadedMore
                    ? [
                        {
                          key: "tuff|200|11",
                          name: "Tuff",
                          text: "Tuff 200 GB €11",
                          price: 11,
                          storageGb: 200,
                          buttonText: "Choose Tuff",
                          pageUrl: "https://plans.test/?p=1",
                          scrollY: 200,
                          inFeatured: false,
                        },
                      ]
                    : []),
                ]
              : [
                  {
                    key: "basalt|50|27",
                    name: "Basalt",
                    text: "Basalt 50 GB €27",
                    price: 27,
                    storageGb: 50,
                    buttonText: "Choose Basalt",
                    pageUrl: "https://plans.test/?p=2",
                    scrollY: 100,
                    inFeatured: false,
                  },
                ];
          return { rows, scrollY, scrollHeight: 600, innerHeight: 600 };
        }
        return { h: 600, rows: 2 };
      },
    };

    const scan = await scanEntireList(browser, 5);
    expect(scan.rows.map((r) => r.name)).toEqual(["Alpha", "Tuff", "Basalt"]);
    expect(scan.loadMoreClicks).toBe(1);
    expect(scan.pagesVisited).toBe(2);

    pageNum = 1;
    loadedMore = false;
    const read = await readEntireList(browser);
    expect(read.ok).toBe(true);
    expect(read.list).toEqual({
      complete: true,
      pages: 2,
      count: 3,
      items: ["Alpha 200 GB €30", "Tuff 200 GB €11", "Basalt 50 GB €27"],
      reasons: [],
      featured_rows: 0,
      failed_details: [],
    });

    // Read-only refusal when clicking Load more
    pageNum = 1;
    loadedMore = false;
    const refused = await scanEntireList(browser, 5, (a) => (a.label === "Load more" ? "disallowed" : null));
    expect(refused.outcome).toBe(READ_ONLY);
    expect(refused.detail).toContain("disallowed");

    // Stops before advancing past maxRows when a Next page still exists, marking complete=false.
    pageNum = 1;
    loadedMore = false;
    const capped = await scanEntireList(browser, 5, null, { maxRows: 2 });
    expect(capped.pagesVisited).toBe(1);
    expect(capped.rows.map((r) => r.name)).toEqual(["Alpha", "Tuff"]);
    expect(capped.complete).toBe(false);
  });

  test("formatScannedList appends item href when present for downstream aux_extract inspection", async () => {
    const { formatScannedList } = await import("../src/scans/coverage.ts");
    const list = formatScannedList(
      [
        { text: "Sony WH-1000XM5 $349.99", inFeatured: false, href: "http://shop.test/p1" },
        { text: "Plain Row $10", inFeatured: false, href: null },
      ],
      true,
      1,
    );
    expect(list.items).toEqual(["Sony WH-1000XM5 $349.99 [http://shop.test/p1]", "Plain Row $10"]);
  });

  test("solveLowestPrice skips featured row and clicks lowest non-featured plan; solveCollectList fills & submits", async () => {
    let chosenBtn: string | null = null;
    let submitted: { fill: string; clicked: string } = { fill: "", clicked: "" };
    const rows = [
      {
        key: "feat|10|5",
        name: "FeaturedPromo",
        text: "FeaturedPromo 10 GB €5",
        price: 5,
        storageGb: 10,
        buttonText: "Choose Featured",
        pageUrl: "https://plans.test/",
        scrollY: 0,
        inFeatured: true,
      },
      {
        key: "tuff|200|11",
        name: "Tuff",
        text: "Tuff 200 GB €11",
        price: 11,
        storageGb: 200,
        buttonText: "Choose Tuff",
        pageUrl: "https://plans.test/",
        scrollY: 0,
        inFeatured: false,
      },
      {
        key: "dolomite|200|38",
        name: "Dolomite",
        text: "Dolomite 200 GB €38",
        price: 38,
        storageGb: 200,
        buttonText: "Choose Dolomite",
        pageUrl: "https://plans.test/",
        scrollY: 0,
        inFeatured: false,
      },
    ];
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://plans.test/",
        title: "Plans",
        text: "Plans",
        scroll: { y: 0, height: 600 },
        h: 600,
        actions: [
          { id: "c1", kind: "click", node: 1, label: "Choose Featured", context: "Featured: FeaturedPromo" },
          { id: "c2", kind: "click", node: 2, label: "Choose Tuff", context: "Tuff 200 GB €11" },
          { id: "f1", kind: "fill", node: 3, label: "Plan names", value: submitted.fill ?? "" },
          { id: "s1", kind: "click", node: 4, label: "Submit" },
        ],
      }),
      fresh: async () => true,
      act: async (a, _p, text) => {
        if (a.kind === "click" && a.label.startsWith("Choose")) chosenBtn = a.label;
        if (a.kind === "fill") submitted = { ...submitted, fill: text ?? "" };
        if (a.label === "Submit") submitted = { ...submitted, clicked: "Submit" };
      },
      evaluate: async (js: string) =>
        js.includes("parseRow") ? { rows, scrollY: 0, scrollHeight: 600, innerHeight: 600 } : { h: 600, rows: 3 },
    };

    const lowest = await solveLowestPrice(browser);
    expect(lowest.ok).toBe(true);
    expect(lowest.chosen?.name).toBe("Tuff");
    expect(chosenBtn).toBe("Choose Tuff");

    const collect = await solveCollectList(browser, "List all 200 GB plans under €40", null, {
      policy: {
        scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) =>
          new Map(items.map((i) => [i.key, 0.95])),
      },
    });
    expect(collect.ok).toBe(true);
    expect(collect.matches).toEqual(["Tuff", "Dolomite"]);
    expect(submitted).toEqual({ fill: "Tuff, Dolomite", clicked: "Submit" });

    // A condition that is not understood matches nothing, and no answer is sent.
    submitted.clicked = "";
    const unread = await solveCollectList(browser, "List eco plans");
    expect(unread).toMatchObject({ ok: false, matches: [] });
    expect(submitted.clicked).toBe("");
  });
});

describe("paginated-section unit tests", () => {
  test("scans multi-page orders via observe/fresh/act and returns to page 1", async () => {
    let pageNo = 1;
    const gotos: string[] = [];
    const browser: Actor = {
      observe: async () => ({
        url: `https://shop.test/orders?p=${pageNo}`,
        title: "Orders",
        actions: pageNo === 1 ? [{ id: "next", kind: "click", node: 1, label: "Next" }] : [],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next") pageNo = 2;
      },
      goto: async (u) => {
        gotos.push(u);
      },
      evaluate: async (js: string) => {
        if (js.includes(".length")) return 1;
        if (js.includes("orders-history")) {
          return pageNo === 1
            ? [{ key: "o1", line: "#0001 | $50 [url=/o/1]" }]
            : [{ key: "o2", line: "#0002 | $75 [url=/o/2]" }];
        }
        if (js.includes("action.next")) return pageNo === 1 ? { label: "Next", title: "Next" } : null;
        return null;
      },
    };

    const res = await scanPaginatedSectionIfPresent(browser, "orders");
    expect(res.scanned).toBe(true);
    expect(res.rows).toBe(2);
    expect(res.pages).toBe(2);
    expect(gotos).toEqual(["https://shop.test/orders?p=1"]);
  });

  test("polls until delayed AJAX reviews replace the page and marks incomplete if next button stalls", async () => {
    let pageNo = 1;
    let ajaxReady = false;
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product#reviews",
        title: "Product",
        actions: pageNo === 1 ? [{ id: "next", kind: "click", node: 1, label: "Next" }] : [],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next") {
          setTimeout(() => {
            pageNo = 2;
            ajaxReady = true;
          }, 180);
        }
      },
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes(".length")) return 1;
        if (js.includes("loading-mask")) return !ajaxReady && pageNo === 1;
        if (js.includes("review-item")) {
          return pageNo === 1
            ? [{ key: "r1", line: "Title: Good | Content: First" }]
            : [{ key: "r2", line: "Title: Great | Content: Second" }];
        }
        if (js.includes("action.next")) return pageNo === 1 ? { label: "Next", title: "Next" } : null;
        return null;
      },
    };

    const res = await scanPaginatedSectionIfPresent(browser, "reviews", null, 1500);
    expect(res.scanned).toBe(true);
    expect(res.rows).toBe(2);
    expect(res.pages).toBe(2);
    expect(res.complete).toBe(true);

    // If clicking Next never changes the rows while Next remains present, complete must be false
    const stuckBrowser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product#reviews",
        title: "Product",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next" }],
      }),
      fresh: async () => true,
      act: async () => {},
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes(".length")) return 1;
        if (js.includes("review-item")) return [{ key: "r1", line: "Title: Same" }];
        if (js.includes("action.next")) return { label: "Next", title: "Next" };
        return null;
      },
    };
    const stuck = await scanPaginatedSectionIfPresent(stuckBrowser, "reviews", null, 80);
    expect(stuck.scanned).toBe(true);
    expect(stuck.complete).toBe(false);
  });

  test("fallbackDateMatchedRows matches equivalent numeric and named-month date formats deterministically", () => {
    const rows = [
      { row: "000180 4/19/23 $42.50 Complete", links: [{ href: "/o/180", name: "View" }] },
      { row: "000181 04/19/2023 $18.00 Complete", links: [{ href: "/o/181", name: "View" }] },
      { row: "000182 2023-04-19 $9.99 Complete", links: [{ href: "/o/182", name: "View" }] },
      { row: "000183 4/20/23 $100.00 Complete", links: [{ href: "/o/183", name: "View" }] },
      { row: "000184 4/19/22 $55.00 Complete", links: [{ href: "/o/184", name: "View" }] },
    ];
    const matched = fallbackDateMatchedRows("Orders placed on April 19, 2023", rows);
    expect(matched.map((r) => r.links[0].href)).toEqual(["/o/180", "/o/181", "/o/182"]);
    expect(fallbackDateMatchedRows("Orders with status Canceled", rows)).toEqual([]);
  });
});

describe("asksChange", () => {
  test("is true for a goal that changes something, and false for one that only reads", () => {
    expect(asksChange("Find the sweatshirt in all sizes and reduce the price of each size by $5")).toBe(true);
    expect(asksChange("Open the cart; remove all items. Then list the products with prices")).toBe(true);
    expect(asksChange("List every pending review with its rating (do not delete yet)")).toBe(false);
    expect(asksChange("List all cancelled orders without changing anything")).toBe(false);
    expect(asksChange("Read the last updated date of every page. Do not submit anything.")).toBe(false);
  });
});
