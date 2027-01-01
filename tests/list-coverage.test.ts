/** Stage 1 of docs/design/list-reading.md: Coverage reasons, end-of-list evidence, drilldown detail failures. No Jev calls. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { Actor } from "../src/agent/outcomes.ts";
import type { Driver } from "../src/browser/driver.ts";
import type { Recorder } from "../src/core/metrics.ts";
import { type Action, type Page, type Plan, StalePage } from "../src/core/types.ts";
import { scanEntireList } from "../src/scans/auto-scan.ts";
import {
  endEvidence,
  formatScannedList,
  markUnresponsive,
  saveCoverage,
  savedCoverage,
  wasUnresponsive,
} from "../src/scans/coverage.ts";
import { drilldownScan } from "../src/scans/drilldown.ts";
import type { PagerFacts } from "../src/scans/pager-facts.ts";
import { scanPaginatedSectionIfPresent } from "../src/scans/paginated-section.ts";

const facts = (over: Partial<PagerFacts>): PagerFacts => ({
  currentPage: null,
  maxPage: null,
  numbers: [],
  hasNumberSequence: false,
  hasPagerRegion: false,
  hasPrev: false,
  prevDisabled: false,
  hasNextShape: false,
  nextDisabled: false,
  hasUnknownAfterCurrent: false,
  hasLoadMore: false,
  loadMoreDisabled: false,
  partsPresent: false,
  statedTotal: null,
  innerScroll: { found: false, atTop: true, atBottom: true },
  ...over,
});

const row = (key: string, name: string, price: number) => ({
  key,
  name,
  text: `${name} $${price}`,
  price,
  storageGb: null,
  buttonText: null,
  pageUrl: "https://x.test/list",
  scrollY: 0,
  inFeatured: false,
});

/** Fake list actor: page state is scripted by `state`; pager facts come from `pager()`. */
function fakeList(state: {
  rows: () => ReturnType<typeof row>[];
  actions: () => Action[];
  act: (a: Action) => void;
  pager: () => PagerFacts;
  scrollY?: () => number;
}) {
  const evaluate = async (js: string): Promise<unknown> => {
    if (js.includes("__pagerFacts")) return state.pager();
    if (js.includes("__resetInnerScroll")) return { found: false, atTop: true };
    if (js.includes("parseRow")) {
      return {
        rows: state.rows(),
        leftOut: false,
        scrollY: state.scrollY?.() ?? 0,
        scrollHeight: 600,
        innerHeight: 600,
      };
    }
    if (js.includes("nodes.get")) return false;
    return { h: 600, rows: state.rows().length };
  };
  const browser: Actor = {
    observe: async (): Promise<Page> => ({
      url: "https://x.test/list",
      title: "List",
      text: "list",
      scroll: { y: state.scrollY?.() ?? 0, height: 600 },
      h: 600,
      actions: state.actions(),
    }),
    fresh: async () => true,
    act: async (a) => state.act(a),
    evaluate,
  };
  return browser;
}

describe("endEvidence", () => {
  test("numbered-last needs no unknown control after the current number", () => {
    const base = facts({ currentPage: 3, maxPage: 3, numbers: [1, 2, 3], hasNumberSequence: true, partsPresent: true });
    expect(endEvidence(base, { arrivedViaNext: true, rowsCount: 9 })).toBe("numbered_last");
    expect(endEvidence({ ...base, hasUnknownAfterCurrent: true }, { arrivedViaNext: true, rowsCount: 9 })).toBeNull();
  });

  test("next disappeared, disabled, total, and no-parts evidence", () => {
    expect(
      endEvidence(facts({ hasPagerRegion: true, hasPrev: true, partsPresent: true }), {
        arrivedViaNext: true,
        rowsCount: 5,
      }),
    ).toBe("disappeared");
    expect(
      endEvidence(facts({ hasNextShape: true, nextDisabled: true, partsPresent: true }), {
        arrivedViaNext: false,
        rowsCount: 5,
      }),
    ).toBe("disabled");
    expect(
      endEvidence(facts({ partsPresent: true, hasNextShape: true, statedTotal: 5 }), {
        arrivedViaNext: false,
        rowsCount: 5,
      }),
    ).toBe("total");
    expect(endEvidence(facts({}), { arrivedViaNext: false, rowsCount: 5 })).toBe("no_parts");
    expect(
      endEvidence(facts({ partsPresent: true, hasNextShape: true }), { arrivedViaNext: false, rowsCount: 5 }),
    ).toBeNull();
  });
});

describe("formatScannedList coverage fields", () => {
  test("reports reasons, featured_rows and failed_details; culling alone keeps complete", () => {
    const list = formatScannedList(
      [
        { text: "Promo $1", inFeatured: true },
        { text: "Real $2", inFeatured: false },
      ],
      true,
      1,
      { reasons: [] },
    );
    expect(list).toMatchObject({ complete: true, count: 1, reasons: [], featured_rows: 1, failed_details: [] });

    const many = Array.from({ length: 501 }, (_, i) => ({ text: `Item ${i} $1`, inFeatured: false }));
    const culled = formatScannedList(many, true, 1, { reasons: [] });
    expect(culled).toMatchObject({ complete: true, truncated: true, reasons: [] });

    const limited = formatScannedList(many.slice(0, 3), false, 1, { reasons: ["row_limit"] });
    expect(limited).toMatchObject({ complete: false, truncated: true, reasons: ["row_limit"] });
  });
});

describe("saved coverage on the plan", () => {
  test("keyed by url and goal, and remembers unresponsive controls", () => {
    const plan = { goal: "list prices", values: [], steps: [] } as Plan;
    const coverage = { complete: false, reasons: ["next_unresponsive" as const], pages: 1, rows: 2 };
    saveCoverage(plan, "https://x.test/list", "list prices", coverage);
    expect(savedCoverage(plan, "https://x.test/list", "list prices")?.coverage.complete).toBe(false);
    expect(savedCoverage(plan, "https://x.test/list", "other goal")).toBeUndefined();
    markUnresponsive(plan, "https://x.test/list", "list prices", "Load more");
    expect(wasUnresponsive(plan, "https://x.test/list", "list prices", "Load more")).toBe(true);
    expect(wasUnresponsive(plan, "https://x.test/list", "list prices", "Next")).toBe(false);
  });
});

describe("scanEntireList end evidence", () => {
  test("presses a Japanese 次へ control and completes when next disappears", async () => {
    let page = 1;
    let scrollY = 0;
    const browser = fakeList({
      rows: () => (page === 1 ? [row("a", "A", 3), row("b", "B", 4)] : [row("c", "C", 5), row("d", "D", 6)]),
      actions: () => (page === 1 ? [{ id: "next", kind: "click", node: 2, label: "次へ" }] : []),
      act: (a) => {
        if (a.kind === "scroll") scrollY = Math.max(0, scrollY + Number(a.delta ?? 0));
        if (a.label === "次へ") {
          page = 2;
          scrollY = 0;
        }
      },
      pager: () =>
        page === 1
          ? facts({
              currentPage: 1,
              maxPage: 2,
              numbers: [1, 2],
              hasNumberSequence: true,
              hasPagerRegion: true,
              hasNextShape: true,
              partsPresent: true,
            })
          : facts({
              currentPage: 2,
              maxPage: 2,
              numbers: [1, 2],
              hasNumberSequence: true,
              hasPagerRegion: true,
              hasPrev: true,
              partsPresent: true,
            }),
      scrollY: () => scrollY,
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.pagesVisited).toBe(2);
    expect(scan.rows.map((r) => r.name)).toEqual(["A", "B", "C", "D"]);
    expect(scan.complete).toBe(true);
    expect(scan.coverage).toMatchObject({ complete: true, reasons: [], pages: 2, rows: 4, featured_rows: 0 });
  });

  test("a numbered-only pager that is not at its last number is pager_unrecognized, not complete", async () => {
    const browser = fakeList({
      rows: () => [row("a", "A", 3), row("b", "B", 4)],
      actions: () => [],
      act: () => {},
      pager: () =>
        facts({ currentPage: 1, maxPage: 3, numbers: [1, 2, 3], hasNumberSequence: true, partsPresent: true }),
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.pagesVisited).toBe(1);
    expect(scan.complete).toBe(false);
    expect(scan.coverage.reasons).toEqual(["pager_unrecognized"]);
  });

  test("starting mid-list is not_from_start even at the numbered last page", async () => {
    const browser = fakeList({
      rows: () => [row("a", "A", 3)],
      actions: () => [],
      act: () => {},
      pager: () =>
        facts({
          currentPage: 3,
          maxPage: 3,
          numbers: [1, 2, 3],
          hasNumberSequence: true,
          hasPrev: true,
          partsPresent: true,
        }),
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.complete).toBe(false);
    expect(scan.coverage.reasons).toEqual(["not_from_start"]);
  });

  test("a stated total that does not match the rows read is total_mismatch", async () => {
    const browser = fakeList({
      rows: () => [row("a", "A", 3), row("b", "B", 4)],
      actions: () => [],
      act: () => {},
      pager: () => facts({ statedTotal: 5 }),
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.complete).toBe(false);
    expect(scan.coverage).toMatchObject({ reasons: ["total_mismatch"], stated_total: 5 });
  });

  test("an unresponsive Load more is pressed once and reported as next_unresponsive", async () => {
    let presses = 0;
    const browser = fakeList({
      rows: () => [row("a", "A", 3), row("b", "B", 4)],
      actions: () => [{ id: "more", kind: "click", node: 1, label: "Load more" }],
      act: (a) => {
        if (a.label === "Load more") presses += 1;
      },
      pager: () => facts({ hasLoadMore: true, partsPresent: true }),
    });
    const scan = await scanEntireList(browser, 5, null, { loadMoreWaitMs: 300 });
    expect(presses).toBe(1);
    expect(scan.complete).toBe(false);
    expect(scan.coverage.reasons).toEqual(["next_unresponsive"]);
  }, 15_000);

  test("a saved unresponsive control is not pressed again on the next scan", async () => {
    let presses = 0;
    const browser = fakeList({
      rows: () => [row("a", "A", 3), row("b", "B", 4)],
      actions: () => [{ id: "more", kind: "click", node: 1, label: "Load more" }],
      act: (a) => {
        if (a.label === "Load more") presses += 1;
      },
      pager: () => facts({ hasLoadMore: true, partsPresent: true }),
    });
    const plan = { goal: "list prices", values: [], steps: [] } as Plan;
    const opts = { loadMoreWaitMs: 200, plan, goal: "list prices" };
    const first = await scanEntireList(browser, 5, null, opts);
    expect(first.coverage.reasons).toEqual(["next_unresponsive"]);
    const second = await scanEntireList(browser, 5, null, opts);
    expect(presses).toBe(1);
    expect(second.coverage.reasons).toEqual(["next_unresponsive"]);
    expect(savedCoverage(plan, "https://x.test/list", "list prices")?.coverage.complete).toBe(false);
  }, 15_000);
});

describe("drilldown detail failures", () => {
  const LIST = "https://shop.test/list";
  const recorder = () =>
    ({
      call: () => {},
      flushCalls: (source: { calls: unknown[] }) => (source.calls.length = 0),
      event: () => {},
      metric: () => {},
      close: () => {},
    }) as unknown as Recorder;

  function drillDriver(rows: { name: string; path: string }[], fail: (url: string) => boolean) {
    let at = LIST;
    const gotos: string[] = [];
    let listTries = 0;
    const driver = {
      observe: async () => ({ url: at }),
      goto: async (url: string) => {
        gotos.push(url);
        if (url === LIST) {
          listTries += 1;
          if (listTries === 1 && rows.some((r) => r.path === "__fail_return__")) throw new Error("return boom");
        }
        at = url;
        if (fail(url)) throw new Error("net::ERR_FAILED");
      },
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return null;
        if (at === LIST) {
          return rows.map((r) => ({
            row: `${r.name} row`,
            list: "TBODY.>TR.",
            bare: false,
            links: [{ href: new URL(r.path, LIST).href, name: "View", at: "a:1" }],
          }));
        }
        return { url: at, title: "", fields: {} };
      },
    } as unknown as Driver;
    return { driver, gotos, listUrl: LIST };
  }

  const plan = () => ({ goal: "g", values: [], steps: [] }) as Plan;

  test("one failing detail does not lose the others; a verified link is retried once", async () => {
    const { driver, gotos } = drillDriver(
      [
        { name: "One", path: "/ok1" },
        { name: "Bad", path: "/bad" },
        { name: "Two", path: "/ok2" },
      ],
      (u) => u.endsWith("/bad"),
    );
    const res = await drilldownScan(driver, null, plan(), { linkText: "View", maxItems: 10 }, recorder());
    expect(res.items.map((i) => i.url)).toEqual(["https://shop.test/ok1", "https://shop.test/ok2"]);
    expect(res.failed_details).toEqual([{ url: "https://shop.test/bad", reason: "net::ERR_FAILED" }]);
    expect(gotos.filter((u) => u.endsWith("/bad"))).toHaveLength(2);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["detail_failed"] });
    expect(res.coverage.failed_details).toEqual(res.failed_details);
  });

  test("a link with an operation query is not retried", async () => {
    const { driver, gotos } = drillDriver(
      [
        { name: "Bad", path: "/act?add-to-cart=1" },
        { name: "One", path: "/ok1" },
      ],
      (u) => u.includes("add-to-cart"),
    );
    const res = await drilldownScan(driver, null, plan(), { linkText: "View", maxItems: 10 }, recorder());
    expect(res.items.map((i) => i.url)).toEqual(["https://shop.test/ok1"]);
    expect(gotos.filter((u) => u.includes("add-to-cart"))).toHaveLength(1);
    expect(res.coverage.reasons).toContain("detail_failed");
  });

  test("three failures in a row stop the visits and keep what was read", async () => {
    const { driver, gotos } = drillDriver(
      [
        { name: "B1", path: "/bad1" },
        { name: "B2", path: "/bad2" },
        { name: "B3", path: "/bad3" },
        { name: "Ok", path: "/ok4" },
      ],
      (u) => u.includes("/bad"),
    );
    const res = await drilldownScan(driver, null, plan(), { linkText: "View", maxItems: 10 }, recorder());
    expect(res.items).toEqual([]);
    expect(res.failed_details?.map((f) => f.url)).toEqual([
      "https://shop.test/bad1",
      "https://shop.test/bad2",
      "https://shop.test/bad3",
    ]);
    expect(gotos.some((u) => u.endsWith("/ok4"))).toBe(false);
  });

  test("returning to the list retries once", async () => {
    const { driver } = drillDriver(
      [
        { name: "One", path: "/ok1" },
        { name: "Marker", path: "__fail_return__" },
      ].slice(0, 1),
      () => false,
    );
    // Make the first return to the list fail once.
    const rows = [
      { name: "One", path: "/ok1" },
      { name: "Marker", path: "__fail_return__" },
    ];
    void rows;
    let at = LIST;
    let listTried = false;
    const retryDriver = {
      observe: async () => ({ url: at }),
      goto: async (url: string) => {
        if (url === LIST && !listTried) {
          listTried = true;
          throw new Error("return boom");
        }
        at = url;
      },
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return null;
        if (at === LIST) {
          return [
            {
              row: "One row",
              list: "TBODY.>TR.",
              bare: false,
              links: [{ href: "https://shop.test/ok1", name: "View", at: "a:1" }],
            },
          ];
        }
        return { url: at, title: "", fields: {} };
      },
    } as unknown as Driver;
    void driver;
    const res = await drilldownScan(retryDriver, null, plan(), { linkText: "View", maxItems: 10 }, recorder());
    expect(res.items).toHaveLength(1);
    expect(listTried).toBe(true);
  });

  test("hit page limit is in coverage reasons and truncated", async () => {
    let stage = 0;
    let at = LIST;
    const driver = {
      observe: async () => ({ url: at }),
      goto: async (url: string) => {
        at = url;
      },
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return null;
        if (at === LIST) {
          return [
            {
              row: `Item ${stage}`,
              list: "TBODY.>TR.",
              bare: false,
              links: [{ href: `https://shop.test/item-${stage}`, name: "View", at: "a:1" }],
            },
          ];
        }
        return { url: at, title: "", fields: {} };
      },
    } as unknown as Driver;
    const loadMore = async (page: Page) => {
      stage += 1;
      return page;
    };
    const res = await drilldownScan(driver, null, plan(), { linkText: "View", maxItems: 100, loadMore }, recorder());
    expect(res.coverage.reasons).toContain("page_limit");
    expect(res.coverage.complete).toBe(false);
    expect(res.truncated).toBe(true);
  });
});

describe("paginated-section coverage", () => {
  test("a stuck Next is next_unresponsive", async () => {
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product#reviews",
        title: "Product",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next" }],
      }),
      fresh: async () => true,
      act: async () => {},
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return null;
        if (js.includes(".length")) return 1;
        if (js.includes("review-item")) return [{ key: "r1", line: "Title: Same" }];
        if (js.includes("action.next")) return { label: "Next", title: "Next" };
        return null;
      },
    };
    const res = await scanPaginatedSectionIfPresent(browser, "reviews", null, 80);
    expect(res).toMatchObject({ scanned: true, complete: false });
    expect(res.coverage?.reasons).toEqual(["next_unresponsive"]);
  });

  test("the page limit is page_limit", async () => {
    let pageNo = 1;
    const browser: Actor = {
      observe: async () => ({
        url: `https://shop.test/orders?p=${pageNo}`,
        title: "Orders",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next" }],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next") pageNo += 1;
      },
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return null;
        if (js.includes(".length")) return 1;
        if (js.includes("orders-history")) return [{ key: `o${pageNo}`, line: `#${pageNo}` }];
        if (js.includes("action.next")) return { label: "Next", title: "Next" };
        return null;
      },
    };
    const res = await scanPaginatedSectionIfPresent(browser, "orders");
    expect(res.pages).toBe(10);
    expect(res.complete).toBe(false);
    expect(res.coverage?.reasons).toEqual(["page_limit"]);
  });
});

describe("review fixes: nothing is complete without proof", () => {
  const recorder = () =>
    ({
      call: () => {},
      flushCalls: (source: { calls: unknown[] }) => (source.calls.length = 0),
      event: () => {},
      metric: () => {},
      close: () => {},
    }) as unknown as Recorder;
  const LIST = "https://shop.test/list";
  const link = (name: string, href: string) => ({
    row: `${name} row`,
    list: "TBODY.>TR.",
    bare: false,
    links: [{ href, name: "View", at: "a:1" }],
  });

  function drill(
    rows: ReturnType<typeof link>[],
    over: Partial<Record<"pager" | "size" | "next", () => unknown>> = {},
  ) {
    let at = LIST;
    const gotos: string[] = [];
    const driver = {
      observe: async () => ({ url: at, actions: [], scroll: { y: 0, height: 600 } }),
      fresh: async () => true,
      act: async () => {},
      goto: async (url: string) => {
        gotos.push(url);
        at = url;
      },
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return over.pager ? over.pager() : facts({});
        if (js.includes("__listSize")) return over.size ? over.size() : { h: 600, rows: 1, y: 0, vh: 600 };
        if (at === LIST) return js.includes("rel") ? (over.next?.() ?? null) : rows;
        return { url: at, title: "", fields: {} };
      },
    } as unknown as Driver;
    return { driver, gotos };
  }
  const plan = () => ({ goal: "g", values: [], steps: [] }) as Plan;
  const scanDrill = (driver: Driver) =>
    drilldownScan(driver, null, plan(), { linkText: "View", maxItems: 10 }, recorder());

  test("a live next control overrides the no-parts evidence", async () => {
    let page = 1;
    const browser = fakeList({
      rows: () => (page === 1 ? [row("a", "A", 3)] : [row("b", "B", 4)]),
      actions: () => (page === 1 ? [{ id: "next", kind: "click", node: 2, label: "Next →" }] : []),
      act: (a) => {
        if (a.label === "Next →") page = 2;
      },
      pager: () => facts({}),
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.pagesVisited).toBe(2);
    expect(scan.complete).toBe(true);
  });

  test("a Next away from the list is not pressed on a numbered last page", async () => {
    let presses = 0;
    const browser = fakeList({
      rows: () => [row("a", "A", 3)],
      actions: () => [{ id: "next", kind: "click", node: 2, label: "Next" }],
      act: (a) => {
        if (a.label === "Next") presses += 1;
      },
      pager: () => facts({ currentPage: 1, maxPage: 1, numbers: [0, 1], hasNumberSequence: true, partsPresent: true }),
    });
    const scan = await scanEntireList(browser, 5);
    expect(presses).toBe(0);
    expect(scan.complete).toBe(true);
  });

  test("a Show more away from the list does not undo a drilldown's last page", async () => {
    const { driver } = drill([link("One", "https://shop.test/1")], {
      pager: () => facts({ currentPage: 2, maxPage: 2, numbers: [1, 2], hasNumberSequence: true, partsPresent: true }),
      next: () => ({ name: "Show more", href: null }),
    });
    const res = await scanDrill(driver);
    expect(res.coverage.reasons).not.toContain("pager_unrecognized");
  });

  test("a Next away from the list is not pressed when the list's pager ended with only Previous", async () => {
    let page = 1;
    let presses = 0;
    const browser = fakeList({
      rows: () => (page === 1 ? [row("a", "A", 3)] : [row("b", "B", 4)]),
      actions: () => [{ id: "next", kind: "click", node: 2, label: "Next" }],
      act: (a) => {
        if (a.label !== "Next") return;
        presses += 1;
        page = 2;
      },
      pager: () =>
        page === 1
          ? facts({ hasPagerRegion: true, hasNextShape: true, partsPresent: true })
          : facts({ hasPagerRegion: true, hasPrev: true, partsPresent: true }),
    });
    const scan = await scanEntireList(browser, 5);
    expect(presses).toBe(1);
    expect(scan.complete).toBe(true);
  });

  test("a live Load more beside the list is never the end", () => {
    const live = { hasLoadMore: true, partsPresent: true, hasPagerRegion: true };
    for (const over of [{}, { statedTotal: 5 }, { numbers: [1, 2], currentPage: 2, maxPage: 2 }]) {
      expect(endEvidence(facts({ ...live, ...over }), { arrivedViaNext: true, rowsCount: 5 })).toBeNull();
    }
  });

  test("the time budget running out on a Load more is time_limit and marks nothing", async () => {
    const browser = fakeList({
      rows: () => [row("a", "A", 3)],
      actions: () => [{ id: "more", kind: "click", node: 1, label: "Load more" }],
      act: () => {},
      pager: () => facts({ hasLoadMore: true, partsPresent: true }),
    });
    const plan = { goal: "g", values: [], steps: [] } as Plan;
    const scan = await scanEntireList(browser, 5, null, { maxMs: 400, plan, goal: "g" });
    expect(scan.coverage.reasons).toEqual(["time_limit"]);
    expect(wasUnresponsive(plan, "https://x.test/list", "g", "Load more")).toBe(false);
  }, 15_000);

  test("unreadable pager facts are read_failed, not the end of the list", async () => {
    const browser = fakeList({
      rows: () => [row("a", "A", 3)],
      actions: () => [],
      act: () => {},
      pager: () => {
        throw new Error("evaluate boom");
      },
    });
    const scan = await scanEntireList(browser, 5);
    expect(scan.complete).toBe(false);
    expect(scan.coverage.reasons).toEqual(["read_failed"]);
    const { driver } = drill([link("One", "https://shop.test/1")], {
      pager: () => {
        throw new Error("evaluate boom");
      },
    });
    const res = await scanDrill(driver);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["read_failed"] });
  });

  test("rows that only link off the allowed origin are counted, not dropped", async () => {
    const { driver } = drill([link("One", "https://other.test/1"), link("Two", "https://other.test/2")]);
    const res = await scanDrill(driver);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["row_unreadable"], unreadable_rows: 2 });
  });

  test("no pager parts is not the end when the page grows at its bottom", async () => {
    let reads = 0;
    const { driver } = drill([link("One", "https://shop.test/1")], {
      size: () => ({ h: 600 + 400 * reads++, rows: 1, y: 0, vh: 600 }),
    });
    const res = await scanDrill(driver);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["scroll_limit"] });
  });

  test("a page that goes stale while its bottom is checked keeps the details read", async () => {
    const { driver } = drill([link("One", "https://shop.test/1")], {
      size: () => {
        throw new StalePage("navigating");
      },
    });
    const res = await scanDrill(driver);
    expect(res.items.map((i) => i.url)).toEqual(["https://shop.test/1"]);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["scroll_limit"] });
  });

  test("an inner scroll box that was not read to its bottom is scroll_limit", async () => {
    const innerScroll = { found: true, atTop: true, atBottom: false };
    const { driver } = drill([link("One", "https://shop.test/1")], { pager: () => facts({ innerScroll }) });
    const res = await scanDrill(driver);
    expect(res.coverage).toMatchObject({ complete: false, reasons: ["scroll_limit"] });
    const browser: Actor = {
      observe: async () => ({ url: "https://shop.test/orders", title: "Orders", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return facts({ innerScroll });
        if (js.includes("orders-history")) return [{ key: "o1", line: "#1" }];
        return js.includes("action.next") ? null : 1;
      },
    };
    const section = await scanPaginatedSectionIfPresent(browser, "orders");
    expect(section.coverage?.reasons).toEqual(["scroll_limit"]);
  });

  test("a download-like net::ERR_ABORTED is one detail's failure", async () => {
    const { driver } = drill([link("Bad", "https://shop.test/bad"), link("Ok", "https://shop.test/ok")]);
    const goto = driver.goto?.bind(driver);
    driver.goto = async (url: string) => {
      await goto?.(url);
      if (url.endsWith("/bad")) throw new Error("page.goto: net::ERR_ABORTED at https://shop.test/bad");
    };
    const res = await scanDrill(driver);
    expect(res.items.map((i) => i.url)).toEqual(["https://shop.test/ok"]);
    expect(res.failed_details?.map((f) => f.url)).toEqual(["https://shop.test/bad"]);
  });

  test("a detail that was reached but could not be read is not requested again", async () => {
    const { driver, gotos } = drill([link("Bad", "https://shop.test/cart/add/42")]);
    const evaluate = driver.evaluate.bind(driver);
    driver.evaluate = async (js: string) => {
      if (gotos.at(-1)?.endsWith("/42")) throw new Error("extract boom");
      return evaluate(js);
    };
    const res = await scanDrill(driver);
    expect(res.failed_details).toHaveLength(1);
    expect(gotos.filter((u) => u.endsWith("/42"))).toHaveLength(1);
  });

  test("a read-only refusal in a section scan still saves its coverage", async () => {
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/orders",
        title: "Orders",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next" }],
      }),
      fresh: async () => true,
      act: async () => {},
      evaluate: async (js: string) => {
        if (js.includes("__pagerFacts")) return facts({});
        if (js.includes("orders-history")) return [{ key: "o1", line: "#1" }];
        if (js.includes("action.next")) return { label: "Next", title: "Next" };
        return 1;
      },
    };
    const saved = plan();
    await scanPaginatedSectionIfPresent(browser, "orders", () => "no presses", 80, { plan: saved, goal: "g" });
    expect(savedCoverage(saved, "https://shop.test/orders", "g")?.coverage.reasons).toEqual(["read_only"]);
  });
});

describe("recorder import sanity", () => {
  test("tmp recorder path joins", () => {
    expect(join("a", "b.jsonl")).toContain("b.jsonl");
  });
});
