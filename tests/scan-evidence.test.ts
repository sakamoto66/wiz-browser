/** Scanned reviews are judged one by one; only the matching ones are left to extract from. Zero Jev calls. */

import { expect, test } from "vitest";
import { askedField, asksAboutLatestOrder, copyField, matchingReviews } from "../src/agent/scan-evidence.ts";
import { AgentState } from "../src/agent/state.ts";
import type { Policy } from "../src/core/types.ts";

test("asks one question per review in batches and keeps the matching reviews in order", async () => {
  const sizes: number[] = [];
  const policy = {
    scoreNoul: async (_state: unknown, items: { key: string; instructions: unknown }[]) => {
      sizes.push(items.length);
      return new Map(items.map((i) => [i.key, /small/.test(JSON.stringify(i.instructions)) ? 0.9 : 0.01]));
    },
  } as unknown as Policy;
  const reviews = Array.from({ length: 23 }, (_, n) => `Review #${n + 1} | ${n % 11 === 0 ? "small" : "good"}`);
  expect(await matchingReviews(policy, "Who says the cups are small?", reviews)).toEqual([
    "Review #1 | small",
    "Review #12 | small",
    "Review #23 | small",
  ]);
  expect(sizes).toEqual([20, 3]);
});

test("replaces what was captured from the reviewed page and keeps other pages", () => {
  const state = new AgentState();
  state.addEvidence({ url: "https://shop.test/", title: "Home", text: "home" });
  state.addEvidence({ url: "https://shop.test/item", title: "Item", text: "every review" });
  state.addEvidence({ url: "https://shop.test/item#reviews", title: "Item", text: "every review again" });
  state.replaceEvidence({ url: "https://shop.test/item#reviews", title: "Item", text: "matching" });
  expect(state.collectedEvidence.map((e) => e.text)).toEqual(["home", "matching"]);
});

const asking = (scores: Record<string, number>) =>
  ({ scoreNoul: async () => new Map(Object.entries(scores)) }) as unknown as Policy;

test("copies a field only when the goal clearly asks for that one and no keyed objects", async () => {
  expect(await askedField(asking({ author: 0.95, title: 0.02 }), "Who says it?")).toBe("author");
  expect(await askedField(asking({ author: 0.6, title: 0.02 }), "Who says it?")).toBeNull();
  expect(await askedField(asking({ author: 0.9, title: 0.9 }), "Who says it?")).toBeNull();
  expect(await askedField(asking({ author: 0.95, title: 0.02 }), "Return objects with keys name")).toBeNull();
});

test("copies each value once, without the label, and gives up on a row that lacks it", () => {
  const rows = [
    { line: "a", author: "Review by\n  Ada" },
    { line: "b", author: "Ada" },
    { line: "c", author: "Grace" },
  ];
  expect(copyField(rows, "author")).toEqual(["Ada", "Grace"]);
  expect(copyField(rows, "title")).toBeNull();
});

test("answers from the newest order only when the goal is about it and asks nothing off the list", async () => {
  expect(await asksAboutLatestOrder(asking({ latest: 0.97, report: 0.98 }), "Status of my latest order?")).toBe(true);
  expect(await asksAboutLatestOrder(asking({ latest: 0.99, report: 0.02 }), "Cancel my latest order")).toBe(false);
  expect(await asksAboutLatestOrder(asking({ latest: 0.06, report: 0.91 }), "Latest cancelled order?")).toBe(false);
});
