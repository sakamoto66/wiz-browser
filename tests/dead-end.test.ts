/** Another way in from a page with nothing to operate. No model or Chrome. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { otherWaysIn } from "../src/agent/dead-end.ts";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, PerceptionRequest, Policy } from "../src/core/types.ts";
import { tmpPath } from "./helpers.ts";

test("the home comes before the folder above, and only web addresses have them", () => {
  expect(otherWaysIn("https://a.test/shop/items/towel?x=1")).toEqual(["https://a.test/", "https://a.test/shop/items/"]);
  expect(otherWaysIn("https://a.test/item")).toEqual(["https://a.test/"]);
  expect(otherWaysIn("https://a.test/")).toEqual([]);
  expect(otherWaysIn("file:///home/x/page.html")).toEqual([]);
});

/** Jev reports hasBlocker=1 wherever it is; `kind` is what the page says it is. */
async function run(actions: Page["actions"], kind = "ready") {
  const opened: string[] = [];
  const browser: Actor = {
    observe: async () => ({ url: opened.at(-1) ?? "https://a.test/shop/gone", text: "x", actions, status: { kind } }),
    fresh: async () => true,
    act: async () => {},
    goto: async (url) => {
      opened.push(url);
    },
  };
  const policy: Policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    perceive: async (req: PerceptionRequest) => ({
      goalDone: 0,
      hasBlocker: 1,
      scores: new Map(req.candidates.map((c) => [c.key, 0])),
      destructive: new Map(),
      fillValue: null,
      confidence: 1,
    }),
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await runAgent(browser, policy, { goal: "g", values: [] }, recorder);
  recorder.close();
  return { opened, outcome: result.outcome };
}

test("an empty page tries each other way once, then stops as BLOCKED", async () => {
  expect(await run([])).toEqual({ opened: ["https://a.test/", "https://a.test/shop/"], outcome: "BLOCKED" });
});

test("a page with a control, or one that needs a person, is not left", async () => {
  expect((await run([{ id: "a", kind: "click", label: "Home", node: 1 }])).opened).toEqual([]);
  expect((await run([], "check")).opened).toEqual([]);
});
