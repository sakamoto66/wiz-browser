import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan } from "../src/core/types.ts";
import { collectScan, type RowReader } from "../src/scans/collect.ts";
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

describe("collectScan main list signature continuity", () => {
  test("passes page 0 mainListSigs to rows() only on subsequent pages", async () => {
    let current = makePage({ text: "page 1", scroll: { y: 0, height: 600 } });
    const rowCalls: (string[] | undefined)[] = [];
    const browser: RowReader & { pageContent(): Promise<string> } = {
      observe: async () => current,
      fresh: async () => true,
      act: vi.fn(async () => {}),
      mainListSigs: vi.fn(async () => ["LI|review|<OL|reviews|"]),
      pageContent: async () => current.text,
      rows: vi.fn(async (knownSigs?: string[]) => {
        rowCalls.push(knownSigs);
        if (current.text === "page 1") return ["r1", "r2", "r3"];
        return knownSigs?.includes("LI|review|<OL|reviews|") ? ["r4"] : [];
      }),
    };
    let paged = false;
    const loadMore = vi.fn(async () => {
      if (paged) return null;
      paged = true;
      current = makePage({ text: "page 2", scroll: { y: 0, height: 600 } });
      return current;
    });
    const collector = {
      calls: [],
      collect: async (_p: Page, _plan: Plan, _c: string, rows: { key: string; text: string }[]) =>
        new Set(rows.map((r) => r.key)),
    };
    const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
    const { collected } = await collectScan(
      browser,
      collector,
      { goal: "g", values: [], attempt: 1 },
      "all",
      recorder,
      {
        loadMore,
      },
    );
    recorder.close();

    expect(rowCalls[0]).toBeUndefined();
    expect(rowCalls[1]).toEqual(["LI|review|<OL|reviews|"]);
    expect(collected.seenRows).toEqual(["r1", "r2", "r3", "r4"]);
    expect(collected.matched).toBe(4);
  });
});
