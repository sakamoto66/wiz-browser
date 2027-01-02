/**
 * Unit tests for built-in drilldown, visual Q&A/done-gate, page_extract, aux-drilldown/aux-visual,
 * and the 5 guard/priority fixes (all stubbed; zero live browser or external API calls).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import {
  drilldownCheckKey,
  isRootHomepageWithSearch,
  isSummaryPreviewWithFullListLink,
  runJevAutoDrilldown,
  shouldDeferForSort,
} from "../src/agent/auto-drilldown.ts";
import { answerVisualQuestion, detectVisualIntent, verifyVisualGoalDone } from "../src/agent/auto-visual.ts";
import { callAuxLlm, isAuxVisionEnabled } from "../src/agent/aux-client.ts";
import { runAuxAutoDrilldown } from "../src/agent/aux-drilldown.ts";
import { runAuxReplanStep, runAuxVisualDoneCheck, runAuxVisualStuck } from "../src/agent/aux-visual.ts";
import { runAgent } from "../src/agent/loop.ts";
import { type Actor, Budget, GOAL_REPORTED } from "../src/agent/outcomes.ts";
import { AgentState } from "../src/agent/state.ts";
import { VisionFallback } from "../src/agent/vision-fallback.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan, Policy } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import { buildDeterministicPageExtract, isAutoPageExtractEnabled, saveDoDrilldown } from "../src/service/do-extract.ts";
import type * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

function enableAux(opts: { vision?: boolean } = {}) {
  mkdirSync(home(), { recursive: true });
  writeFileSync(
    join(home(), "aux.json"),
    JSON.stringify({
      default: "luna",
      ...(opts.vision ? { default_vision: "luna" } : {}),
      models: {
        luna: {
          protocol: "openai-responses",
          model: "gpt-6-luna",
          api_key: "sk-test-stub",
          reasoning: "medium",
          vision: true,
        },
      },
    }),
  );
  vi.stubEnv("WIZ_BROWSER_AUX", "");
  vi.stubEnv("WIZ_BROWSER_AUX_VISION", "");
}

function stubFetch(replies: string[]): typeof fetch {
  let idx = 0;
  return (async () => {
    const text = replies[Math.min(idx++, replies.length - 1)] ?? "";
    return new Response(
      JSON.stringify({
        output_text: text,
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
}

function makeAttempt(page: Page, plan: Plan, browser: Actor, policy: Policy): Attempt {
  return new Attempt({
    browser,
    policy,
    plan,
    recorder: new Recorder("/dev/null", () => false),
    history: [],
    onChange: () => {},
    page,
    decisions: 0,
    started: performance.now(),
  });
}

describe("auto-drilldown guards (Fix #1 & Fix #3)", () => {
  test("isRootHomepageWithSearch blocks root HTTP(S) homepages with a search input, allows search results & file://", () => {
    const searchPage: Page = {
      url: "http://localhost:7770/",
      title: "One Stop Market",
      actions: [{ kind: "fill", role: "searchbox", label: "Search" }],
    };
    expect(isRootHomepageWithSearch("http://localhost:7770/", searchPage)).toBe(true);
    expect(isRootHomepageWithSearch("http://localhost:7770/catalogsearch/result/?q=shoes", searchPage)).toBe(false);
    expect(isRootHomepageWithSearch("file:///tmp/list.html", searchPage)).toBe(false);
    expect(isRootHomepageWithSearch("http://localhost:7770/", { url: "http://localhost:7770/", actions: [] })).toBe(
      false,
    );
  });

  test("shouldDeferForSort defers unsorted cheapest/latest lists up to 4 times, stops once sorted", () => {
    const state = new AgentState();
    const unsortedUrl = "http://localhost:7770/catalogsearch/result/?q=shoe+rack";
    const sortedUrl = "http://localhost:7770/catalogsearch/result/?q=shoe+rack&product_list_order=price";
    const page: Page = {
      url: unsortedUrl,
      actions: [{ kind: "select", label: "Sort By → Price" }],
    };
    for (let i = 0; i < 4; i++) {
      expect(shouldDeferForSort("Find the least expensive shoe rack with 12 pairs", unsortedUrl, page, state)).toBe(
        true,
      );
    }
    expect(shouldDeferForSort("Find the least expensive shoe rack with 12 pairs", unsortedUrl, page, state)).toBe(
      false,
    );
    expect(
      shouldDeferForSort("Find the least expensive shoe rack with 12 pairs", sortedUrl, page, new AgentState()),
    ).toBe(false);
    // Ascending toggle button still defers cheapest goals even when order=price is set.
    const descPage: Page = {
      url: sortedUrl,
      actions: [{ kind: "click", label: "Set Ascending Direction" }],
    };
    expect(shouldDeferForSort("Find the cheapest shoe rack", sortedUrl, descPage, new AgentState())).toBe(true);
  });

  test("runJevAutoDrilldown skips root homepage and runs on search results when Jev approves", async () => {
    const visited: string[] = [];
    const listPage: Page = { url: "http://shop.test/search?q=rack", title: "Search", actions: [] };
    const browser: Actor = {
      observe: async () => listPage,
      fresh: async () => true,
      act: async () => {},
      goto: async (u) => {
        visited.push(u);
      },
      evaluate: async (expr) => {
        if (expr.includes("listOf")) {
          return [
            {
              row: "Rack A $20",
              list: "ul",
              bare: false,
              links: [{ href: "http://shop.test/p/1", name: "Rack A", at: "a:1" }],
            },
            {
              row: "Rack B $25",
              list: "ul",
              bare: false,
              links: [{ href: "http://shop.test/p/2", name: "Rack B", at: "a:1" }],
            },
          ];
        }
        if (expr.includes("nextControl") || expr.includes("rel=next")) return null;
        if (expr.includes("rawFields")) {
          return { url: visited[visited.length - 1], title: "Detail", fields: { Capacity: "12 pairs" } };
        }
        return { tables: [] };
      },
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      scoreNoul: async (_s: Record<string, unknown>, items: { key: string }[]) =>
        new Map(items.map((it) => [it.key, it.key === "needs_detail_pages" ? 0.9 : 0.1])),
      detailLink: async (_row: string, links: { key: string }[]) => ({ key: links[0].key, noul: 0.95 }),
    } as unknown as Policy;

    const run = makeAttempt(listPage, { goal: "Compare rack capacities", values: [] }, browser, policy);
    const out = await runJevAutoDrilldown(run, new AgentState(), 1, null);
    expect(out && "done" in out).toBe(true);
    if (out && "done" in out) {
      expect(out.done.outcome).toBe(GOAL_REPORTED);
      expect(out.done.drilldown?.visited).toBe(2);
    }
    expect(visited).toContain("http://shop.test/p/1");
    expect(visited).toContain("http://shop.test/p/2");

    const unmetRun = makeAttempt(
      listPage,
      {
        goal: "Compare rack capacities",
        values: [],
        checkpoints: [{ expect: ["text:Not Yet"], on_fail: "continue_work" }],
      },
      browser,
      policy,
    );
    const unmetState = new AgentState();
    const retryOut = await runJevAutoDrilldown(unmetRun, unmetState, 1, null);
    expect(retryOut).toEqual({ reobserve: true });
    expect(unmetState.verifyRejections).toBe(1);
  });
});

describe("auto-visual & Fix #4/#5", () => {
  test("detectVisualIntent skips decoded review star goals, triggers on canvas/color visual questions", async () => {
    let noulCalls = 0;
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      scoreNoul: async () => {
        noulCalls += 1;
        return new Map([
          ["needs_visual", 0.9],
          ["visual_question", 0.95],
        ]);
      },
    } as unknown as Policy;

    const revIntent = await detectVisualIntent(
      policy,
      "Get all review titles with 2 stars or below",
      new AgentState(),
      0,
    );
    expect(revIntent).toEqual({ needsVisual: false, visualQuestion: false });
    expect(noulCalls).toBe(0);

    const visIntent = await detectVisualIntent(policy, "Is the badge on the canvas green?", new AgentState(), 1);
    expect(visIntent).toEqual({ needsVisual: true, visualQuestion: true });
    expect(noulCalls).toBe(1);
  });

  test("verifyVisualGoalDone rejects NOT_MET once, and answerVisualQuestion returns Jev noul verdict", async () => {
    const page: Page = { url: "http://app.test/", title: "App", actions: [] };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async () => {},
      screenshotJpeg: async () => "AAAA",
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 1,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      verifyVisualClaims: async (_j: string, claims: string[]) =>
        new Map(claims.map((c) => [c, { verdict: "NOT_MET" as const, confidence: 0.15 }])),
      askVisual: async () => ({ noul: 0.96, confidence: 0.96 }),
    } as unknown as Policy;
    const state = new AgentState();
    state.visualIntent = { needsVisual: true, visualQuestion: true };
    const run = makeAttempt(page, { goal: "Is badge green?", values: [] }, browser, policy);

    expect((await verifyVisualGoalDone(run, state, 1)).ok).toBe(false);
    expect((await verifyVisualGoalDone(run, state, 1)).ok).toBe(true); // capped at 1 rejection
    const ans = await answerVisualQuestion(run, state, page);
    expect(ans).toEqual({ answer: true, confidence: 0.96, noul: 0.96 });
  });

  test("Fix #5: canvas-only page with 0 DOM controls skips DeadEnd and answers via visual question", async () => {
    let gotoCalled = false;
    const page: Page = {
      url: "http://app.test/v1",
      title: "Canvas",
      text: "Status",
      actions: [],
      status: { kind: "ok", unseen: { canvases: 1 } },
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async () => {},
      goto: async () => {
        gotoCalled = true;
      },
      screenshotJpeg: async () => "AAAA",
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      scoreNoul: async () =>
        new Map([
          ["needs_visual", 0.95],
          ["visual_question", 0.95],
        ]),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.2,
      }),
      askVisual: async () => ({ noul: 0.97, confidence: 0.97 }),
    } as unknown as Policy;
    const res = await runAgent(
      browser,
      policy,
      { goal: "Is the status badge on the canvas green?", values: [] },
      new Recorder("/dev/null", () => false),
      new Budget(5, 5),
      { page },
    );
    expect(gotoCalled).toBe(false);
    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(res.visual?.answer).toBe(true);
  });
});

describe("aux-drilldown, aux-visual, and do-extract (opt-in Aux LLM)", () => {
  test("runAuxAutoDrilldown plans, crawls, and resolves grounded navigate_best URL", async () => {
    enableAux();
    const visited: string[] = [];
    let currentUrl = "http://shop.test/search?q=case";
    const browser: Actor = {
      observe: async () => ({ url: currentUrl, title: "Page", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      goto: async (u) => {
        visited.push(u);
        currentUrl = u;
      },
      evaluate: async (expr) => {
        if (expr.includes("listOf")) {
          return [
            {
              row: "Case A $10",
              list: "ul",
              bare: false,
              links: [{ href: "http://shop.test/p/a", name: "Case A", at: "a:1" }],
            },
            {
              row: "Case B $12",
              list: "ul",
              bare: false,
              links: [{ href: "http://shop.test/p/b", name: "Case B", at: "a:1" }],
            },
          ];
        }
        if (expr.includes("rawFields")) {
          return {
            url: currentUrl,
            title: currentUrl.endsWith("/b") ? "40-Card Case" : "10-Card Case",
            fields: { Capacity: currentUrl.endsWith("/b") ? "40 cards" : "10 cards" },
          };
        }
        return {
          url: currentUrl,
          title: "Detail",
          ready: true,
          busy: 0,
          within_found: true,
          unseen: { frames: 0, canvases: 0, objects: 0 },
          notes: [],
          items: [],
        };
      },
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      detailLink: async (_r: string, links: { key: string }[]) => ({ key: links[0].key, noul: 0.95 }),
      matchFields: async (wanted: string[], labels: { key: string }[]) =>
        new Map(wanted.map((w) => [w, { key: labels[0]?.key ?? "1", noul: 0.9 }])),
      selectBlocks: async () => new Set<string>(),
    } as unknown as Policy;

    const fetchFn = stubFetch([
      JSON.stringify({
        should_drilldown: true,
        reason: "need capacity",
        row_filter_criteria: null,
        fields: ["Capacity"],
        max_items: 10,
        after: "navigate_best",
      }),
      JSON.stringify({
        found: true,
        best_url: "http://shop.test/p/b",
        reason: "Fits 40 cards",
        more_steps_needed: false,
      }),
    ]);

    const run = makeAttempt(
      { url: currentUrl, title: "Search", actions: [] },
      { goal: "Open the case that fits 40 cards", values: [] },
      browser,
      policy,
    );
    const out = await runAuxAutoDrilldown(run, new AgentState(), 1, null, { fetchFn });
    expect(out && "done" in out).toBe(true);
    expect(currentUrl).toBe("http://shop.test/p/b");
    if (out && "done" in out) expect(out.done.extracted).toContain("Fits 40 cards");
  });

  test("aux-visual: vision off directs Jev locateBox; vision enabled reads canvas answer", async () => {
    enableAux({ vision: false });
    expect(isAuxVisionEnabled()).toBe(false);

    const acted: unknown[] = [];
    const page: Page = { url: "http://app.test/c", title: "Canvas", w: 1000, h: 500, actions: [] };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async (a, _p, text) => {
        acted.push({ kind: a.kind, text });
      },
      screenshotJpeg: async () => "AAAA",
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.5,
      }),
      locateBox: async () => ({
        visible: 0.95,
        box: { left: 0.2, right: 0.4, top: 0.2, bottom: 0.4 },
        confidence: 0.9,
      }),
    } as unknown as Policy;
    const visCtx = { vision: new VisionFallback(), readOnly: null };
    const run = makeAttempt(page, { goal: "Type 42 into canvas box", values: [] }, browser, policy);
    const replanState = { count: 0, lastStep: 0, sameUrlSteps: 5, lastUrl: page.url as string };

    const rep = await runAuxReplanStep(run, new AgentState(), replanState, visCtx, String(page.url), 6, new Map(), {
      fetchFn: stubFetch([
        JSON.stringify({ action: "vision_locate", target: "Amount box", fill_text: "42", hint: "fill box" }),
      ]),
    });
    expect(rep.retry).toBe(true);
    expect(acted).toEqual([{ kind: "fill_box", text: "42" }]);

    // Now enable aux vision and verify answer + review-skipping guard
    enableAux({ vision: true });
    expect(isAuxVisionEnabled()).toBe(true);
    const st = new AgentState();
    st.reviewsScanned = true;
    const skipped = await runAuxVisualDoneCheck(run, st, visCtx, true, 0, {
      fetchFn: stubFetch([JSON.stringify({ action: "answer", answer: "should not run" })]),
    });
    expect(skipped).toEqual({});

    const stuckOut = await runAuxVisualStuck(run, new AgentState(), visCtx, {
      fetchFn: stubFetch([JSON.stringify({ action: "answer", answer: "380", hint: "Q3 is 380" })]),
    });
    // A visual answer is a claim: the done gate finishes the run.
    expect(stuckOut.candidateDone?.extra?.extracted).toContain("380");
  });

  test("do-extract saves page_extract + drilldown TSV and runs optional aux_extract", async () => {
    expect(isAutoPageExtractEnabled({})).toBe(true);
    expect(isAutoPageExtractEnabled({ WIZ_BROWSER_PAGE_EXTRACT: "0" })).toBe(false);

    enableAux();
    const dir = tmpPath();
    const state = { result_dir: dir, log: "/dev/null" } as unknown as session.State;
    const ddSaved = saveDoDrilldown("s1", state, {
      list_url: "http://shop.test/list",
      match: null,
      seen: 1,
      matched: 1,
      visited: 1,
      truncated: false,
      coverage: { complete: true, reasons: [], pages: 1, rows: 1 },
      items: [{ row: "Item 1", url: "http://shop.test/1", title: "One", fields: { Price: "$10" } }],
    });
    expect(existsSync(ddSaved.file)).toBe(true);
    expect(readFileSync(ddSaved.file, "utf8")).toContain("$10");

    const driver = {
      evaluate: async () => ({
        url: "http://shop.test/order/1",
        title: "Order",
        ready: true,
        busy: 0,
        within_found: true,
        unseen: { frames: 0, canvases: 0, objects: 0 },
        notes: [],
        items: [
          {
            kind: "table",
            at: 1,
            region: "main",
            shown: true,
            header: ["Item", "Total"],
            rows: [["Order #1", "$42.50"]],
            spanning: [false],
            spans: false,
            hidden_rows: 0,
          },
        ],
      }),
    } as unknown as Parameters<typeof buildDeterministicPageExtract>[2];
    const ext = await buildDeterministicPageExtract(
      "s1",
      state,
      driver,
      { url: "http://shop.test/order/1", title: "Order", text: "Order #1 $42.50" },
      {
        goal: "What is the order total?",
        recorder: new Recorder("/dev/null", () => false),
        fetchFn: stubFetch(["$42.50"]),
      },
    );
    expect(ext.page_extract?.tables_file && existsSync(ext.page_extract.tables_file)).toBe(true);
    expect(ext.extracted).toContain("$42.50");
  });

  test("recoverStuck tries native Jev Vision before aux_visual_read on vision_fallback", async () => {
    enableAux({ vision: true });

    const locatedTargets: string[] = [];
    let clicked = false;
    const page0: Page = {
      url: "http://app.test/seats",
      title: "Seats",
      w: 1000,
      h: 500,
      unseen: { frames: 0, canvases: 1, objects: 0 },
      actions: [{ kind: "click", label: "Zoom map" }],
    };
    const page1: Page = { ...page0, text: "Selected seat: B4" };
    const browser: Actor = {
      observe: async () => (clicked ? page1 : page0),
      fresh: async () => true,
      act: async (a) => {
        if (a.kind === "click_box") clicked = true;
      },
      screenshotJpeg: async () => "AAAA",
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () =>
        clicked
          ? { goalDone: 1, hasBlocker: 0, scores: new Map(), destructive: new Map(), fillValue: null, confidence: 1 }
          : {
              goalDone: 0,
              hasBlocker: 0,
              scores: new Map([["A1", 1.2]]),
              destructive: new Map(),
              fillValue: null,
              confidence: 0.3,
            },
      locateBox: async (_img: string, target: string) => {
        locatedTargets.push(target);
        return { visible: 0.95, box: { left: 0.5, right: 0.6, top: 0.4, bottom: 0.5 }, confidence: 0.85 };
      },
      scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
        new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
    } as unknown as Policy;

    // Without needing external fetch (tryVision succeeds before aux_visual_read), the click lands cleanly.
    const res = await runAgent(
      browser,
      policy,
      { goal: "Select seat B4", values: [] },
      new Recorder("/dev/null", () => false),
      new Budget(10, 10),
    );
    expect(locatedTargets.length).toBe(1);
    expect(locatedTargets[0]).toContain("Next UI control needed for goal: Select seat B4");
    expect(clicked).toBe(true);
    expect(res.outcome).toBe(GOAL_REPORTED);
  });

  test("runAgent filters perceive history to current attempt after restart", async () => {
    const seenHistories: number[] = [];
    const page: Page = {
      url: "http://app.test/form",
      title: "Form",
      actions: [
        { kind: "fill", label: "Code" },
        { kind: "click", label: "Submit" },
      ],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async () => {},
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: { history: unknown[] }) => {
        seenHistories.push(req.history.length);
        return {
          goalDone: 1,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        };
      },
    } as unknown as Policy;

    const priorHistory = [
      { step: 1, attempt: 1, kind: "fill", operation: "FILL", action: "Code", text: "OLD", url: page.url },
    ];
    const res = await runAgent(
      browser,
      policy,
      { goal: "Fill Code and Submit", values: [{ label: "Code", value: "AUD-7492-QM" }], attempt: 2 },
      new Recorder("/dev/null", () => false),
      new Budget(10, 10),
      { history: priorHistory },
    );
    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(seenHistories).toEqual([0]);
    expect(priorHistory.length).toBe(1);
  });

  test("do-extract preserves bottom tail of >45k char documents for aux_extract", async () => {
    enableAux();
    const dir = tmpPath();
    const state = { result_dir: dir, log: "/dev/null" } as unknown as session.State;
    const longDoc = `${"Section 1 header\n".repeat(3200)}\nAppendix Final Code: AUD-7492-QM`;
    let sentInput = "";
    const captureFetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
      sentInput = String(body.input ?? "");
      return new Response(
        JSON.stringify({ output_text: "AUD-7492-QM", usage: { input_tokens: 100, output_tokens: 10 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const driver = {
      evaluate: async (expr: string) => {
        if (expr.includes("innerText")) return longDoc;
        return {
          url: "http://app.test/handbook",
          title: "Handbook",
          ready: true,
          busy: 0,
          within_found: true,
          unseen: { frames: 0, canvases: 0, objects: 0 },
          notes: [],
          items: [],
        };
      },
    } as unknown as Parameters<typeof buildDeterministicPageExtract>[2];

    const ext = await buildDeterministicPageExtract(
      "s2",
      state,
      driver,
      {
        url: "http://app.test/handbook",
        title: "Handbook",
        text: longDoc.slice(0, 5000),
        regions: [{ key: "main", shown_chars: 5000, text_chars: longDoc.length }],
      },
      {
        goal: "Find the final audit confirmation code in the Appendix",
        recorder: new Recorder("/dev/null", () => false),
        fetchFn: captureFetch,
      },
    );
    expect(sentInput).toContain("...(middle omitted)...");
    expect(sentInput).toContain("AUD-7492-QM");
    expect(ext.extracted).toContain("AUD-7492-QM");
  });

  test("summary preview guard skips /customer/account/ with My Orders/View All and drilldownCheckKey strips sort params", () => {
    const accountPage: Page = {
      url: "http://shop.test/customer/account/",
      title: "My Account",
      actions: [
        { kind: "click", label: "My Orders" },
        { kind: "click", label: "View All" },
      ],
    };
    const ordersPage: Page = {
      url: "http://shop.test/sales/order/history/",
      title: "My Orders",
      actions: [{ kind: "click", label: "My Orders" }],
    };
    expect(isSummaryPreviewWithFullListLink("Count all complete orders", accountPage.url as string, accountPage)).toBe(
      true,
    );
    expect(isSummaryPreviewWithFullListLink("Count all complete orders", ordersPage.url as string, ordersPage)).toBe(
      false,
    );
    expect(
      drilldownCheckKey("http://shop.test/search?q=earphone&product_list_order=price&product_list_dir=asc&p=2"),
    ).toBe("http://shop.test/search?q=earphone");
  });

  test("aux-client enforces per-call timeout and returns null without throwing on timeout", async () => {
    enableAux();
    const hangingFetch = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      })) as typeof fetch;
    const out = await callAuxLlm("aux_value", "inst", "input", new Recorder("/dev/null", () => false), {
      fetchFn: hangingFetch,
      timeoutMs: 30,
    });
    expect(out).toBeNull();
  });

  test("runAuxVisualStuck pushes recovery note on continue hint, caps at 2 calls, and stops immediately with 0 operable actions", async () => {
    enableAux({ vision: true });
    const page: Page = {
      url: "http://shop.test/order/299",
      title: "Order",
      text: "Order",
      actions: [{ kind: "click", label: "Comments History" }],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async () => {},
      screenshotJpeg: async () => "AAAA",
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    } as unknown as Policy;
    const run = makeAttempt(page, { goal: "Open Comments History", values: [] }, browser, policy);
    const state = new AgentState();
    const visCtx = { vision: new VisionFallback(), readOnly: null };
    let fetchCalls = 0;
    const continueFetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          output_text: JSON.stringify({ action: "continue", hint: "Scroll up to tabs" }),
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const r1 = await runAuxVisualStuck(run, state, visCtx, { fetchFn: continueFetch });
    const r2 = await runAuxVisualStuck(run, state, visCtx, { fetchFn: continueFetch });
    const r3 = await runAuxVisualStuck(run, state, visCtx, { fetchFn: continueFetch });
    expect(r1.retry).toBe(true);
    expect(r2.retry).toBe(true);
    expect(r3.retry).toBeUndefined();
    expect(fetchCalls).toBe(2);
    const recNotes = run.history.filter((h) => h.kind === "recovery" && h.operation === "AUX_VISUAL_HINT");
    expect(recNotes).toHaveLength(2);

    // On a dead-end page (e.g. standalone image or 403) with 0 operable actions, a "continue" hint
    // cannot be executed by DOM perception — finish STUCK immediately with the visual hint preserved.
    const deadPage: Page = { url: "http://shop.test/img.jpg", title: "img.jpg", text: "", actions: [] };
    const deadRun = makeAttempt(deadPage, { goal: "Post topic", values: [] }, browser, policy);
    const deadOut = await runAuxVisualStuck(deadRun, new AgentState(), visCtx, { fetchFn: continueFetch });
    expect(deadOut.retry).toBeUndefined();
    expect(deadOut.done?.outcome).toBe("STUCK");
    expect(deadOut.done?.detail).toBe("Scroll up to tabs");
  });

  test("runAuxAutoDrilldown returns reobserve (not GOAL_REPORTED) when after !== answer and resolve fails", async () => {
    enableAux();
    let currentUrl = "http://admin.test/sales/order/";
    const browser: Actor = {
      observe: async () => ({ url: currentUrl, title: "Orders", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      goto: async (u) => {
        currentUrl = u;
      },
      evaluate: async (expr) => {
        if (expr.includes("listOf")) {
          return [
            {
              row: "Order 299 Pending",
              list: "table",
              bare: false,
              links: [{ href: "http://admin.test/order/299", name: "View", at: "a:1" }],
            },
            {
              row: "Order 300 Complete",
              list: "table",
              bare: false,
              links: [{ href: "http://admin.test/order/300", name: "View", at: "a:2" }],
            },
          ];
        }
        if (expr.includes("rawFields")) {
          return { url: currentUrl, title: "Order", fields: { Status: "Pending" } };
        }
        return {
          url: currentUrl,
          title: "Order",
          ready: true,
          busy: 0,
          within_found: true,
          unseen: { frames: 0, canvases: 0, objects: 0 },
          notes: [],
          items: [],
        };
      },
    };
    const policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      detailLink: async (_row: string, links: { key: string }[]) => ({ key: links[0].key, noul: 0.95 }),
    } as unknown as Policy;
    let calls = 0;
    const stubFetch = (async () => {
      calls += 1;
      const body =
        calls === 1
          ? { should_drilldown: true, reason: "find order", after: "extract_and_continue", max_items: 5 }
          : { found: false };
      return new Response(
        JSON.stringify({ output_text: JSON.stringify(body), usage: { input_tokens: 10, output_tokens: 5 } }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }) as unknown as typeof fetch;

    const run = makeAttempt(
      { url: currentUrl, title: "Orders", actions: [] },
      { goal: "Add a comment to Sarah's order and submit", values: [] },
      browser,
      policy,
    );
    const out = await runAuxAutoDrilldown(run, new AgentState(), 1, null, { fetchFn: stubFetch });
    expect(out).toEqual({ reobserve: true });
  });

  test("runAuxAutoDrilldown skips dialogs, pure mutate goals, and URLs already checked in plan.scanned", async () => {
    enableAux();
    let auxCalls = 0;
    const stubFetch = (async () => {
      auxCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            { message: { content: JSON.stringify({ should_drilldown: false, reason: "no", after: "answer" }) } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const browser: Actor = {
      observe: async () => ({ url: "http://git.test/members", title: "Members", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      goto: async () => {},
      evaluate: async () => [
        { row: "Alice", links: [{ href: "http://git.test/u/alice", name: "Alice" }] },
        { row: "Bob", links: [{ href: "http://git.test/u/bob", name: "Bob" }] },
      ],
    };
    const policy = { name: "stub", calls: [] } as unknown as Policy;

    // 1. Active dialog -> skipped without calling aux LLM
    const dialogRun = makeAttempt(
      { url: "http://git.test/members", title: "Members", status: { kind: "dialog" }, actions: [] },
      { goal: "Find who has Maintainer access", values: [] },
      browser,
      policy,
    );
    expect(await runAuxAutoDrilldown(dialogRun, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    expect(auxCalls).toBe(0);

    // 2. Pure mutate goal -> skipped without calling aux LLM
    const mutateRun = makeAttempt(
      { url: "http://git.test/members", title: "Members", actions: [] },
      { goal: "Invite Vinta as Maintainer", values: [] },
      browser,
      policy,
    );
    expect(await runAuxAutoDrilldown(mutateRun, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    expect(auxCalls).toBe(0);

    // 3. Same goal+URL across fresh AgentState instances -> checked only once via plan.scanned
    const sharedPlan = { goal: "Compare member profiles", values: [] as { label: string; value: string }[] };
    const r1 = makeAttempt(
      { url: "http://git.test/members", title: "Members", actions: [] },
      sharedPlan,
      browser,
      policy,
    );
    const r2 = makeAttempt(
      { url: "http://git.test/members", title: "Members", actions: [] },
      sharedPlan,
      browser,
      policy,
    );
    expect(await runAuxAutoDrilldown(r1, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    expect(await runAuxAutoDrilldown(r2, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    expect(auxCalls).toBe(1);

    // 4. Single-item checkout/edit sub-goals and product_list_limit param are skipped/normalized; 2 executed drilldowns cap session
    expect(drilldownCheckKey("http://shop.test/cat?product_list_limit=36&product_list_mode=list")).toBe(
      "http://shop.test/cat",
    );
    const checkoutRun = makeAttempt(
      { url: "http://shop.test/cat", title: "Shoes", actions: [] },
      { goal: "Select any available size and color variant, quantity 1, add to cart", values: [] },
      browser,
      policy,
    );
    expect(await runAuxAutoDrilldown(checkoutRun, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    const cappedRun = makeAttempt(
      { url: "http://shop.test/cat3", title: "Cat 3", actions: [] },
      {
        goal: "Compare all shoes",
        values: [],
        scanned: ["drilldown\nhttp://shop.test/cat1", "drilldown\nhttp://shop.test/cat2"],
      },
      browser,
      policy,
    );
    expect(await runAuxAutoDrilldown(cappedRun, new AgentState(), 1, null, { fetchFn: stubFetch })).toBeNull();
    expect(auxCalls).toBe(1);
  });
});
