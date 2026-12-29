import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { Driver } from "../src/browser/driver.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page } from "../src/core/types.ts";
import { drilldownScan } from "../src/scans/drilldown.ts";
import { scanList } from "../src/scans/list-scanner.ts";
import { tmpPath } from "./helpers.ts";

function makePage(overrides: Partial<Page> = {}): Page {
  return {
    url: "https://example.test/list",
    title: "List",
    text: "viewport",
    actions: [],
    scroll: { y: 0, height: 600 },
    h: 600,
    ...overrides,
  };
}

describe("scanList visited-page guard", () => {
  test("stops with bottom when loadMore returns an already-visited page even with different viewport text or query", async () => {
    let current = makePage({ url: "https://example.test/item", text: "top view", scroll: { y: 0, height: 1000 } });
    let content = "PAGE 1 FULL CONTENT";
    const replies = [
      {
        page: makePage({ url: "https://example.test/item?p=2", text: "p2 view", scroll: { y: 0, height: 700 } }),
        content: "PAGE 2 FULL CONTENT",
      },
      {
        // Same full content as page 1, different query string and different scroll/viewport text.
        page: makePage({ url: "https://example.test/item?p=1", text: "mid view", scroll: { y: 200, height: 1000 } }),
        content: "PAGE 1 FULL CONTENT",
      },
    ];
    const browser = {
      observe: async () => current,
      fresh: async () => true,
      act: vi.fn(async (action: { delta?: number }) => {
        if (action.delta) {
          const nextY = Math.min(
            Math.max(0, current.scroll.y + action.delta),
            Math.max(0, current.scroll.height - current.h),
          );
          current = { ...current, scroll: { ...current.scroll, y: nextY } };
        }
      }),
      pageContent: async () => content,
    };
    const loadMore = vi.fn(async () => {
      const next = replies.shift();
      if (!next) return null;
      current = next.page;
      content = next.content;
      return current;
    });

    const result = await scanList(browser, 20, async () => undefined, loadMore, 10);
    expect(result.stopped).toBe("bottom");
    expect(result.pages).toBe(1);
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  test("continues when loadMore grows the same URL with new content", async () => {
    let current = makePage({ url: "https://example.test/list", text: "10 items", scroll: { y: 0, height: 600 } });
    let content = "10 items";
    let step = 0;
    const browser = {
      observe: async () => current,
      fresh: async () => true,
      act: vi.fn(async (action: { delta?: number }) => {
        if (action.delta) {
          const nextY = Math.min(
            Math.max(0, current.scroll.y + action.delta),
            Math.max(0, current.scroll.height - current.h),
          );
          current = { ...current, scroll: { ...current.scroll, y: nextY } };
        }
      }),
      pageContent: async () => content,
    };
    const loadMore = vi.fn(async () => {
      if (step >= 2) return null;
      step += 1;
      content = `${(step + 1) * 10} items`;
      current = makePage({
        url: "https://example.test/list",
        text: content,
        scroll: { y: 0, height: 600 + step * 200 },
      });
      return current;
    });

    const result = await scanList(browser, 20, async () => undefined, loadMore, 10);
    expect(result.stopped).toBe("bottom");
    expect(result.pages).toBe(2);
  });

  test("falls back to page.text when pageContent throws", async () => {
    let current = makePage({ text: "same full" });
    const browser = {
      observe: async () => current,
      fresh: async () => true,
      act: vi.fn(async () => {}),
      pageContent: async () => {
        throw new Error("eval failed");
      },
    };
    const loadMore = vi.fn(async () => {
      current = makePage({ text: "same full" });
      return current;
    });

    const result = await scanList(browser, 10, async () => undefined, loadMore, 5);
    expect(result.stopped).toBe("bottom");
    expect(result.pages).toBe(0);
    expect(loadMore).toHaveBeenCalledTimes(1);
  });
});

describe("drilldownScan row filtering via RowFilter.scoreNoul", () => {
  test("filters matched rows across pages and visits only matching detail URLs", async () => {
    let at = "https://example.test/list";
    let pageNum = 1;
    const browser = {
      observe: async () => makePage({ url: at }),
      goto: async (url: string) => {
        at = url;
      },
      evaluate: async () => {
        if (at === "https://example.test/list") {
          return pageNum === 1
            ? [
                { row: "Tuff 200 GB €11", links: [{ href: "https://example.test/tuff", name: "Tuff", at: "a:1" }] },
                { row: "Shale 200 GB €95", links: [{ href: "https://example.test/shale", name: "Shale", at: "a:1" }] },
              ]
            : [{ row: "Flax 200 GB €12", links: [{ href: "https://example.test/flax", name: "Flax", at: "a:1" }] }];
        }
        return { url: at, title: at.split("/").pop(), fields: { price: at.endsWith("tuff") ? "€11" : "€12" } };
      },
    } as unknown as Driver;

    const loadMore = vi.fn(async (p: Page) => {
      if (pageNum > 1) return null;
      pageNum = 2;
      return p;
    });

    const rowFilter = {
      calls: [],
      scoreNoul: vi.fn(async (_state: Record<string, unknown>, items: { key: string; instructions: unknown }[]) => {
        const scores = new Map<string, number>();
        for (const item of items) {
          const rowText = String((item.instructions as { row?: string }).row ?? "");
          scores.set(item.key, rowText.includes("€11") || rowText.includes("€12") ? 0.95 : 0.05);
        }
        return scores;
      }),
    };

    const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
    const result = await drilldownScan(
      browser,
      rowFilter,
      { goal: "Find plans under €40", values: [], attempt: 1 },
      {
        match: "under €40",
        loadMore,
        linkChooser: {
          calls: [],
          detailLink: async (_row, links) => ({ key: links[0].key, noul: 0.95 }),
        },
      },
      recorder,
    );
    recorder.close();

    expect(result.seen).toBe(3);
    expect(result.matched).toBe(2);
    expect(result.items.map((i) => i.url)).toEqual(["https://example.test/tuff", "https://example.test/flax"]);
  });

  test("collects all paginated rows before filtering so a higher-scoring match on a later page wins under maxItems", async () => {
    let at = "https://example.test/orders";
    let pageNum = 1;
    const browser = {
      observe: async () => makePage({ url: at }),
      goto: async (url: string) => {
        at = url;
      },
      evaluate: async () => {
        if (at === "https://example.test/orders") {
          return pageNum === 1
            ? [
                {
                  row: "Order #101 03/10/22 Complete",
                  links: [{ href: "https://example.test/order/101", name: "View", at: "a:1" }],
                },
              ]
            : [
                {
                  row: "Order #205 04/12/22 Canceled",
                  links: [{ href: "https://example.test/order/205", name: "View", at: "a:1" }],
                },
              ];
        }
        return { url: at, title: at.split("/").pop(), fields: { total: "$42.00" } };
      },
    } as unknown as Driver;

    const loadMore = vi.fn(async (p: Page) => {
      if (pageNum > 1) return null;
      pageNum = 2;
      return p;
    });

    const rowFilter = {
      calls: [],
      scoreNoul: vi.fn(async (_state: Record<string, unknown>, items: { key: string; instructions: unknown }[]) => {
        const scores = new Map<string, number>();
        for (const item of items) {
          const rowText = String((item.instructions as { row?: string }).row ?? "");
          scores.set(item.key, rowText.includes("04/12/22") ? 0.95 : 0.4);
        }
        return scores;
      }),
    };

    const recorder = new Recorder(join(tmpPath(), "run-rank.jsonl"));
    const result = await drilldownScan(
      browser,
      rowFilter,
      { goal: "Find April 2022 canceled order total", values: [], attempt: 1 },
      {
        match: "April 2022 Canceled",
        maxItems: 1,
        minMatchScore: 0.35,
        loadMore,
        linkChooser: {
          calls: [],
          detailLink: async (_row, links) => ({ key: links[0].key, noul: 0.95 }),
        },
      },
      recorder,
    );
    recorder.close();

    expect(result.seen).toBe(2);
    expect(result.matched).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.items.map((i) => i.url)).toEqual(["https://example.test/order/205"]);
    expect(rowFilter.scoreNoul).toHaveBeenCalledTimes(1);
  });
});
