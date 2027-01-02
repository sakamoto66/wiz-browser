/** The way out taken before BLOCKED reaches the host when a blocker is present. No model or Chrome. */

import { join } from "node:path";
import { expect, test } from "vitest";
import { type Actor, runAgent } from "../src/agent/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, PerceptionRequest, Policy } from "../src/core/types.ts";
import { buildDecline, parseDecline } from "../src/policies/tasks/decline.ts";
import { tmpPath } from "./helpers.ts";

const GO = { id: "g", kind: "click", label: "Continue", node: 1 };
const LATER = { id: "l", kind: "click", label: "Not now", node: 2 };

async function run(noul: number) {
  const acts: string[] = [];
  const page = (): Page => ({ url: "u", title: "t", text: "x", actions: [GO, LATER], marker: acts.length });
  const browser: Actor = {
    observe: async () => page(),
    fresh: async () => true,
    act: async (action: Page) => {
      acts.push(action.label);
    },
  };
  const policy: Policy = {
    name: "jev",
    calls: [],
    config: () => ({}),
    scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
      new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
    perceive: async (req: PerceptionRequest) => ({
      goalDone: 0,
      hasBlocker: 0.9,
      scores: new Map(req.candidates.map((c) => [c.key, 0])),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    }),
    decline: async () => ({ key: "2", noul }),
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await runAgent(browser, policy, { goal: "g", values: [] }, recorder);
  recorder.close();
  return { result, acts };
}

test("a clear way out is pressed, at most twice, before stopping as BLOCKED", async () => {
  const { result, acts } = await run(0.9);
  expect(acts).toEqual(["Not now", "Not now"]);
  expect(result.outcome).toBe("BLOCKED");
});

test("without a clear way out the run stops as BLOCKED at once", async () => {
  const { result, acts } = await run(0.4);
  expect(acts).toEqual([]);
  expect(result.outcome).toBe("BLOCKED");
});

test("the question lists the controls, and its answers name one of them", () => {
  const controls = [{ key: "1", label: "Not now" }];
  expect(Object.keys(buildDecline(controls))).toEqual(["decline", "exists"]);
  const answers = {
    decline: { choice: "1", confidence: 1, probabilities: { "1": 1 } },
    exists: { noul: 0.8, confidence: 1 },
  };
  expect(parseDecline(answers, controls)).toEqual({ key: "1", noul: 0.8 });
});
