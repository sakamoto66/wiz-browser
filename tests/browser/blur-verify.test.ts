/** Real headless Chrome tests for `blurVerifyAfterFill` on `qty_stepper.html` and combobox guard. */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { blurVerifyAfterFill } from "../../src/agent/blur-verify.ts";
import { Budget, GOAL_REPORTED, runAgent } from "../../src/agent/index.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Action, PerceptionRequest, Policy } from "../../src/core/types.ts";
import { ROOT, readEvents, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

test("blurVerifyAfterFill detects value revert on qty_stepper.html and skips combobox fields", async () => {
  const url = pathToFileURL(join(ROOT, "tasks", "fixtures", "qty_stepper.html")).href;
  browser = await Browser.open(url);
  const page = await browser.observe();
  const qty = (page.actions as Action[]).find((a) => a.kind === "fill" && a.label === "Quantity");
  expect(qty).toBeDefined();
  await browser.act(qty as Action, page, "4");
  const blur = await blurVerifyAfterFill(browser, qty as Action, "4", 1);
  expect(blur.reverted).toBe(true);
  expect(blur.record).toEqual({ label: "Quantity", typed: "4", revertedTo: "1", step: 1 });

  // Combobox with role="combobox" is skipped by LEAVE_AND_BLUR_JS so popup stays intact.
  await browser.close();
  browser = await Browser.open(
    'data:text/html,<input aria-label="City" role="combobox" aria-autocomplete="list" value="">',
  );
  const comboPage = await browser.observe();
  const combo = (comboPage.actions as Action[]).find((a) => a.kind === "fill");
  expect(combo).toBeDefined();
  await browser.act(combo as Action, comboPage, "Lis");
  const comboBlur = await blurVerifyAfterFill(browser, combo as Action, "Lis", 1);
  expect(comboBlur.reverted).toBe(false);
});

test("runAgent pivots from blur-reverted Quantity input to Increase quantity stepper on qty_stepper.html", async () => {
  const url = pathToFileURL(join(ROOT, "tasks", "fixtures", "qty_stepper.html")).href;
  browser = await Browser.open(url);
  const log = join(tmpPath(), "qty-stepper.jsonl");
  const recorder = new Recorder(log);

  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({}),
    perceive: async (req: PerceptionRequest) => {
      const text = String(req.page.text ?? "");
      if (text.includes("Order placed")) {
        return {
          goalDone: 0.95,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.95,
        };
      }
      const scores = new Map<string, number>();
      const targetReached = req.facts.numericTarget?.targetReached;
      for (const c of req.candidates) {
        if (c.raw.label === "Quantity") scores.set(c.key, 3.5);
        else if (c.raw.label === "Increase quantity" && !targetReached) scores.set(c.key, 3);
        else if (c.raw.label === "Place order" && targetReached) scores.set(c.key, 4);
        else scores.set(c.key, 0);
      }
      return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue: "3", confidence: 0.9 };
    },
  };

  const res = await runAgent(
    browser,
    policy,
    { goal: "Order 3 Notebooks: set quantity to 3 and press Place order", values: [{ label: "Quantity", value: "3" }] },
    recorder,
    new Budget(),
  );
  recorder.close();

  expect(res.outcome).toBe(GOAL_REPORTED);
  expect(await browser.evaluate("document.body.dataset.order")).toBe("3");
  expect(readEvents(log).some((e) => e.type === "blur_revert" && e.label === "Quantity")).toBe(true);
});
