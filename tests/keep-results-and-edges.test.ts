/**
 * P2-5 regression tests:
 * - `browser_do(..., close: true)` keeps temp `page_extract`/`drilldown` result files (`keep_results: true`),
 *   while normal close without `keep_results` removes `result_dir`.
 * - Paginated section edge cases: AJAX wrap-around (page 2 repeats page 1 while Next stays visible) and 1-item final page.
 * - Non-stepper always-reverting blur escalation (stops without pressing finalizing button).
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Actor, runAgent, STUCK } from "../src/agent/index.ts";
import { deps } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, PerceptionRequest, PerceptionResult, Policy } from "../src/core/types.ts";
import * as engines from "../src/engines/index.ts";
import { scanPaginatedSectionIfPresent } from "../src/scans/paginated-section.ts";
import { executeDo } from "../src/service/do.ts";
import { closeAllPersistentSessions, enablePersistentMode } from "../src/service/index.ts";
import { executeSession } from "../src/service/session.ts";
import { resultDir } from "../src/storage/result-files.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

const cleanupDirs: string[] = [];

beforeEach(() => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  vi.restoreAllMocks();
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("P2-5: keep_results on browser_do(..., close: true)", () => {
  test("preserves temp page_extract file when browser_do closes with close: true, while plain close deletes result_dir", async () => {
    const sid = "keep-results-test";
    const dir = tmpPath();
    session.use(sid);
    const longPageText = Array.from({ length: 120 }, (_, i) => `Product ${i + 1}: Specification line ${i + 1}`).join(
      "\n",
    );
    const page: Page = {
      url: "https://shop.test/specs",
      title: "Specs",
      text: longPageText,
      w: 1280,
      h: 720,
      actions: [],
    };
    session.save(
      {
        id: sid,
        state_version: session.STATE_VERSION,
        engine: "chrome",
        start_url: page.url,
        page,
        plan: { goal: "Read all specifications", values: [], notes: [], attempt: 1 },
        history: [],
        decisions: 0,
        max_attempts: 2,
        max_actions: 30,
        max_decisions: 60,
        log: join(dir, "run.jsonl"),
      },
      sid,
    );

    const realChrome = engines.engineFor("chrome");
    vi.spyOn(engines, "engineFor").mockReturnValue({
      ...realChrome,
      attach: async () =>
        ({
          close: async () => {},
          observe: async () => page,
          fresh: async () => true,
          act: async () => {},
          evaluate: async () => null,
        }) as never,
    });
    deps.policy = () =>
      ({
        name: "stub",
        calls: [],
        config: () => ({}),
        perceive: async (req: PerceptionRequest) => ({
          goalDone: 0.99,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        }),
      }) as never;

    const res = await executeDo({ session: sid, close: true });
    expect(res.status).toBe("done");
    expect(res.closed).toBe(true);
    expect(res.page_extract?.file).toBeTruthy();
    const extractFile = res.page_extract?.file as string;
    const savedResultDir = join(extractFile, "..");
    cleanupDirs.push(savedResultDir);
    // File must STILL exist and be readable after `close: true`!
    expect(existsSync(extractFile)).toBe(true);
    expect(readFileSync(extractFile, "utf8")).toContain("Product 120");
    // Session itself is cleared.
    expect(session.load(sid)).toBeNull();

    // Contrasting case: plain `executeSession({ action: "close" })` without `keep_results` removes `result_dir`.
    const sid2 = "drop-results-test";
    const state2: session.State = {
      id: sid2,
      engine: "chrome",
      start_url: page.url,
      page,
      plan: { goal: "g", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: join(dir, "run2.jsonl"),
    };
    const rdir2 = resultDir(state2);
    cleanupDirs.push(rdir2);
    session.save(state2, sid2);
    expect(existsSync(rdir2)).toBe(true);
    await executeSession({ action: "close", session: sid2, status: "done" });
    expect(existsSync(rdir2)).toBe(false);
  });
});

describe("P2-5: pagination edge cases and non-stepper always-reverting blur escalation", () => {
  test("handles 1-item final page cleanly (complete=true) and stops without looping on AJAX wrap-around", async () => {
    // 1. 1-item final page: page 1 has 2 items, page 2 has 1 item and no Next button.
    let pageNo = 1;
    const finalPageBrowser: Actor = {
      observe: async () => ({
        url: `https://shop.test/orders?p=${pageNo}`,
        title: "Orders",
        actions: pageNo === 1 ? [{ id: "next", kind: "click", node: 1, label: "Next" }] : [],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next") pageNo = 2;
      },
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes(".length")) return 2;
        if (js.includes("orders-history")) {
          return pageNo === 1
            ? [
                { key: "o1", line: "#0001 | $10" },
                { key: "o2", line: "#0002 | $20" },
              ]
            : [{ key: "o3", line: "#0003 | $30" }];
        }
        if (js.includes("action.next")) return pageNo === 1 ? { label: "Next", title: "Next" } : null;
        return null;
      },
    };
    const finalRes = await scanPaginatedSectionIfPresent(finalPageBrowser, "orders", null, 50);
    expect(finalRes).toMatchObject({ scanned: true, rows: 3, pages: 2, complete: true });
    expect(finalRes.text).toContain("#0003 | $30");

    // 2. AJAX wrap-around: page 1 -> page 2 -> clicking Next wraps back to page 1 items while Next stays shown.
    let wrapPage = 1;
    let nextClicks = 0;
    const wrapBrowser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product#reviews",
        title: "Product",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next" }],
      }),
      fresh: async () => true,
      act: async (a) => {
        if (a.label === "Next") {
          nextClicks += 1;
          wrapPage = wrapPage === 1 ? 2 : 1;
        }
      },
      goto: async () => {},
      evaluate: async (js: string) => {
        if (js.includes(".length")) return 1;
        if (js.includes("loading-mask")) return false;
        if (js.includes("review-item")) {
          return wrapPage === 1
            ? [{ key: "r1", line: "Title: First review" }]
            : [{ key: "r2", line: "Title: Second review" }];
        }
        if (js.includes("action.next")) return { label: "Next", title: "Next" };
        return null;
      },
    };
    const wrapRes = await scanPaginatedSectionIfPresent(wrapBrowser, "reviews", null, 50);
    expect(wrapRes.scanned).toBe(true);
    expect(wrapRes.rows).toBe(2);
    expect(wrapRes.pages).toBe(3); // p1 (r1), p2 (r2), p3 (r1 duplicate -> stops!)
    expect(nextClicks).toBe(2);
    expect(wrapRes.complete).toBe(false);
  });

  test("non-stepper always-reverting field halts without ever pressing Place Order", async () => {
    let value = "1";
    let version = 0;
    const acts: string[] = [];
    const browser: Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://shop.test/checkout",
        title: "Checkout",
        text: `Quantity: ${value}`,
        marker: { value, version },
        actions: [
          { id: "qty", node: 1, kind: "fill", role: "textbox", label: "Quantity", value },
          { id: "order", node: 2, kind: "click", role: "button", label: "Place Order" },
        ],
      }),
      fresh: async () => true,
      evaluate: async (expr) => {
        if (expr.includes("field.blur()")) {
          value = "1";
          version += 1;
          return "blurred";
        }
        return null;
      },
      act: async (a, _p, text) => {
        acts.push(`${String(a.kind)}:${String(a.label)}`);
        if (a.kind === "fill" && text !== null && text !== undefined) {
          value = text;
          version += 1;
        }
      },
    };
    const policy: Policy = {
      name: "always-order",
      calls: [],
      config: () => ({}),
      async perceive(req): Promise<PerceptionResult> {
        const scores = new Map<string, number>();
        for (const c of req.candidates) {
          scores.set(c.key, c.raw.label === "Place Order" ? 4.0 : 3.5);
        }
        return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue: "3", confidence: 0.9 };
      },
    };
    const recorder = new Recorder(join(tmpPath(), "always-revert.jsonl"));
    const res = await runAgent(
      browser,
      policy,
      { goal: "Order quantity 3", values: [{ label: "Quantity", value: "3" }] },
      recorder,
    );
    recorder.close();

    expect(res.outcome).toBe(STUCK);
    expect(acts).toEqual(["fill:Quantity"]);
    expect(acts).not.toContain("click:Place Order");
  });
});
