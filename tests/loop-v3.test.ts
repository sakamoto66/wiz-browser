/** Unit tests for the v3 4-layer `runAgent` loop, `blur-verify`, `intoView`, Layer 4 Helper integration, and `drilldownLoadMore`. */

import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { blurVerifyAfterFill, LEAVE_AND_BLUR_JS } from "../src/agent/blur-verify.ts";
import { intoView } from "../src/agent/execute.ts";
import { type Actor, Budget, GOAL_REPORTED, NEEDS_VALUE, READ_ONLY, runAgent, STUCK } from "../src/agent/index.ts";
import { CliExit } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import {
  type Action,
  type HelperPolicy,
  type Page,
  type PerceptionRequest,
  type Policy,
  StalePage,
} from "../src/core/types.ts";
import { drilldownLoadMore } from "../src/scans/drilldown/more.ts";
import { readEvents, tmpPath } from "./helpers.ts";

function fakeHelper(overrides: Partial<HelperPolicy> = {}): HelperPolicy {
  return {
    name: "fake-helper",
    calls: [],
    config: () => ({ provider: "helper", model: "gpt-4o-mini" }),
    synthesizeValues: async () => ({}),
    diagnoseStall: async () => null,
    replanMidRun: async () => ({ diagnosis: "", next_strategy: "", recommended_zone: null, already_has_answer: false }),
    extractStructured: async () => ({ status: "SUCCESS", retrieved_data: [] }),
    ...overrides,
  };
}

describe("blur-verify & intoView", () => {
  test("blurVerifyAfterFill detects blur revert on non-combobox inputs and skips combobox/password fields", async () => {
    const qty: Action = { id: "q", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value: "3" };
    const combo: Action = { id: "c", kind: "fill", node: 2, role: "combobox", label: "City", value: "Lis" };
    const pwd: Action = { id: "p", kind: "fill", node: 3, role: "password", label: "Password", value: "" };

    const revertedRes = await blurVerifyAfterFill(
      {
        evaluate: async (js) => {
          expect(js).toBe(LEAVE_AND_BLUR_JS);
          return "blurred";
        },
        observe: async () => ({
          url: "u",
          actions: [{ ...qty, value: "1" }],
        }),
      },
      qty,
      "3",
      1,
    );
    expect(revertedRes.reverted).toBe(true);
    expect(revertedRes.record).toEqual({ label: "Quantity", typed: "3", revertedTo: "1", step: 1 });

    // Combobox guarded off by script ("skip") -> never treated as reverted
    const comboRes = await blurVerifyAfterFill(
      {
        evaluate: async () => "skip",
        observe: async () => ({ url: "u", actions: [{ ...combo, value: "" }] }),
      },
      combo,
      "Lis",
      2,
    );
    expect(comboRes.reverted).toBe(false);

    // Password field -> never evaluated or read
    const evalSpy = vi.fn();
    const pwdRes = await blurVerifyAfterFill(
      { evaluate: evalSpy, observe: async () => ({ url: "u", actions: [] }) },
      pwd,
      "secret",
      3,
    );
    expect(pwdRes.reverted).toBe(false);
    expect(evalSpy).not.toHaveBeenCalled();
  });

  test("intoView reveals offscreen target and throws StalePage if target is missing after reveal", async () => {
    const offscreenAct: Action = {
      id: "b1",
      kind: "click",
      node: 7,
      label: "Far Button",
      offscreen: true,
      at: "below 900px",
    };
    const recorder = new Recorder(join(tmpPath(), "into-view.jsonl"));
    const browserOk: Actor = {
      observe: async () => ({ url: "u", actions: [{ ...offscreenAct, offscreen: false }] }),
      fresh: async () => true,
      act: async () => {},
    };
    const moved = await intoView(
      browserOk,
      { url: "u", actions: [offscreenAct] },
      { operation: "CLICK", action: offscreenAct },
      recorder,
      1,
    );
    expect(moved.choice.action.offscreen).toBe(false);

    const browserGone: Actor = {
      observe: async () => ({ url: "u", actions: [] }),
      fresh: async () => true,
      act: async () => {},
    };
    await expect(
      intoView(
        browserGone,
        { url: "u", actions: [offscreenAct] },
        { operation: "CLICK", action: offscreenAct },
        recorder,
        1,
      ),
    ).rejects.toThrow(StalePage);
    recorder.close();
  });
});

describe("loop.ts integrated 4-layer flows", () => {
  test("verifyChecks rejects premature completion and stops STUCK after 2 rejections", async () => {
    const log = join(tmpPath(), "checks.jsonl");
    const recorder = new Recorder(log);
    const browser: Actor = {
      observe: async () => ({ url: "u", title: "t", text: "Pending", actions: [] }),
      fresh: async () => true,
      act: async () => {},
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => ({
        goalDone: 0.95,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      }),
    };
    const res = await runAgent(browser, policy, { goal: "Finish", values: [] }, recorder, new Budget(), {
      verifyChecks: async () => ({ ok: false, failed: ["text:Saved"] }),
    });
    recorder.close();
    expect(res.outcome).toBe(STUCK);
    expect(res.detail).toContain("verification checks failed");
  });

  test("HelperPolicy synthesizeValues resolves missing fill value, while null helper returns NEEDS_VALUE", async () => {
    const qty: Action = { id: "q", kind: "fill", node: 1, role: "textbox", label: "Coupon", value: "" };
    let typed: string | null = null;
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/cart",
        title: "Cart",
        text: typed ? `Applied ${typed}` : "Enter coupon SAVE10",
        actions: [{ ...qty, value: typed ?? "" }],
      }),
      fresh: async () => true,
      act: async (_a, _p, text) => {
        typed = text ?? null;
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest) => ({
        goalDone: typed ? 0.95 : 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, typed ? 0 : 4])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    };

    const log1 = join(tmpPath(), "no-helper.jsonl");
    const rec1 = new Recorder(log1);
    const noHelper = await runAgent(browser, policy, { goal: "Apply coupon SAVE10", values: [] }, rec1);
    rec1.close();
    expect(noHelper.outcome).toBe(NEEDS_VALUE);

    const log2 = join(tmpPath(), "with-helper.jsonl");
    const rec2 = new Recorder(log2);
    const helper = fakeHelper({ synthesizeValues: async () => ({ Coupon: "SAVE10" }) });
    const withHelper = await runAgent(
      browser,
      policy,
      { goal: "Apply coupon SAVE10", values: [] },
      rec2,
      new Budget(),
      { helper },
    );
    rec2.close();
    expect(withHelper.outcome).toBe(GOAL_REPORTED);
    expect(typed).toBe("SAVE10");
    expect(readEvents(log2).some((e) => e.type === "helper" && e.op === "synthesize_values" && e.ok === true)).toBe(
      true,
    );
  });

  test("replanMidRun already_has_answer finishes immediately and runs extractStructured", async () => {
    const log = join(tmpPath(), "retrieve.jsonl");
    const recorder = new Recorder(log);
    const btn: Action = { id: "b1", kind: "click", node: 1, role: "button", label: "Next" };
    let stepCount = 0;
    const browser: Actor = {
      observe: async () => ({
        url: `https://shop.test/page-${stepCount}`,
        title: "Orders",
        text: "Total spent: $365.42",
        actions: [btn],
      }),
      fresh: async () => true,
      act: async () => {
        stepCount += 1;
      },
    };
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest) => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 4])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    };
    const helper = fakeHelper({
      replanMidRun: async () => ({
        diagnosis: "Total visible",
        next_strategy: "Done",
        recommended_zone: null,
        already_has_answer: true,
      }),
      extractStructured: async () => ({ status: "SUCCESS", retrieved_data: [365.42] }),
    });

    const res = await runAgent(
      browser,
      policy,
      { goal: "What is the total spent?", values: [] },
      recorder,
      new Budget(),
      { helper },
    );
    recorder.close();
    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(res.extracted).toEqual([365.42]);
    expect(readEvents(log).some((e) => e.type === "helper" && e.op === "replan_mid_run")).toBe(true);
    expect(readEvents(log).some((e) => e.type === "helper" && e.op === "extract_structured")).toBe(true);
  });

  test("blur-revert inside runAgent pivots to stepper without incrementing consecutiveNoChange or triggering 2-stall helper", async () => {
    const log = join(tmpPath(), "blur-loop.jsonl");
    const recorder = new Recorder(log);
    let qty = 1;
    const qtyInput: Action = { id: "q", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value: "1" };
    const plusBtn: Action = { id: "plus", kind: "click", node: 2, role: "button", label: "+" };

    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/item",
        title: "Item",
        text: `Quantity: ${qty}`,
        marker: [qty],
        actions: [{ ...qtyInput, value: String(qty) }, plusBtn],
      }),
      evaluate: async () => "blurred",
      fresh: async () => true,
      act: async (a) => {
        if (a.id === "plus") qty += 1;
        // Fill deliberately fails to stick when blurred (stays at qty=1)
      },
    };
    const diagnoseSpy = vi.fn(async () => null);
    const helper = fakeHelper({ diagnoseStall: diagnoseSpy });
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (req: PerceptionRequest) => {
        const scores = new Map<string, number>();
        for (const c of req.candidates) {
          if (c.raw.id === "q") scores.set(c.key, 3);
          else if (c.raw.id === "plus") scores.set(c.key, 2.5);
        }
        return {
          goalDone: qty >= 2 ? 0.95 : 0,
          hasBlocker: 0,
          scores,
          destructive: new Map(),
          fillValue: "2",
          confidence: 0.9,
        };
      },
    };

    const res = await runAgent(
      browser,
      policy,
      { goal: "Set quantity to 2", values: [{ label: "Quantity", value: "2" }] },
      recorder,
      new Budget(),
      { helper },
    );
    recorder.close();
    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(qty).toBe(2);
    expect(diagnoseSpy).not.toHaveBeenCalled();
    expect(readEvents(log).some((e) => e.type === "blur_revert" && e.label === "Quantity")).toBe(true);
  });

  test("runAgent triggers runDeterministicScans for reviews and propagates READ_ONLY from auto-scan", async () => {
    const log = join(tmpPath(), "reviews-scan.jsonl");
    const recorder = new Recorder(log);
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product",
        title: "Product",
        text: "Product reviews",
        actions: [],
      }),
      evaluate: async (expr: string) => {
        if (expr.includes("querySelectorAll") && expr.includes(".length")) return 2;
        if (expr.includes("EXTRACT_REVIEWS") || expr.includes("review-item")) {
          return [{ key: "r1", line: 'stars=2.0/5 stars | author=Bob | title="Ok" | date=2026 | body=Fine' }];
        }
        return null;
      },
      fresh: async () => true,
      act: async () => {},
    };
    const helper = fakeHelper({
      extractStructured: async () => ({ status: "SUCCESS", retrieved_data: ["Bob"] }),
    });
    const policy: Policy = {
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => {
        throw new Error("should not call Jev when reviews scan completes");
      },
    };

    const res = await runAgent(
      browser,
      policy,
      { goal: "Who left the 2 star review?", values: [] },
      recorder,
      new Budget(),
      {
        helper,
      },
    );
    recorder.close();
    expect(res.outcome).toBe(GOAL_REPORTED);
    expect(res.extracted).toEqual(["Bob"]);
    expect(readEvents(log).some((e) => e.type === "auto_scan" && e.mode === "reviews")).toBe(true);

    // READ_ONLY propagation when auto-scan tries to click Next page
    const roLog = join(tmpPath(), "ro-scan.jsonl");
    const roRec = new Recorder(roLog);
    const roBrowser: Actor = {
      observe: async () => ({
        url: "https://shop.test/product",
        title: "Product",
        text: "Reviews",
        actions: [{ id: "next", kind: "click", node: 1, label: "Next", change: "form" }],
      }),
      evaluate: async (expr: string) => {
        if (expr.includes(".length")) return 1;
        if (expr.includes("review-item")) return [{ key: "r1", line: "stars=5.0/5" }];
        if (expr.includes("action.next")) return { label: "Next", title: "Next" };
        return null;
      },
      fresh: async () => true,
      act: async () => {},
    };
    const roRes = await runAgent(roBrowser, policy, { goal: "Check reviews", values: [] }, roRec, new Budget(), {
      readOnly: { allow: [] },
    });
    roRec.close();
    expect(roRes.outcome).toBe(READ_ONLY);
  });
});

describe("drilldownLoadMore", () => {
  test("scores click controls via scoreNoul, enforces read-only CliExit, and waits for changed page", async () => {
    const recorder = new Recorder(join(tmpPath(), "dd-more.jsonl"));
    let page: Page = {
      url: "https://shop.test/list",
      title: "List",
      text: "Page 1",
      scroll: { y: 0, height: 500 },
      actions: [
        { id: "other", kind: "click", node: 1, label: "Filter" },
        { id: "more", kind: "click", node: 2, label: "Show more", change: "form" },
      ],
    };
    const browser: Actor = {
      observe: async () => page,
      fresh: async () => true,
      act: async () => {
        page = { ...page, text: "Page 1 + more", scroll: { y: 0, height: 900 } };
      },
    };
    const filter = {
      calls: [],
      scoreNoul: async (_s: Record<string, unknown>, items: { key: string; instructions: unknown }[]) =>
        new Map(items.map((it) => [it.key, (it.instructions as { label: string }).label === "Show more" ? 0.95 : 0.1])),
    };
    const plan = { goal: "g", values: [] };

    const refusedLoader = drilldownLoadMore(browser, filter, plan, "Show more", recorder, 1, () => "form button");
    await expect(refusedLoader(page)).rejects.toThrow(CliExit);

    const okLoader = drilldownLoadMore(browser, filter, plan, "Show more", recorder, 1, null);
    const next = await okLoader(page);
    expect(next?.text).toBe("Page 1 + more");
    recorder.close();
  });
});
