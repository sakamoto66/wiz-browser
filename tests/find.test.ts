import { expect, test } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { bestRow, findOnLongPage } from "../src/agent/find.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Policy } from "../src/core/types.ts";

const row = (text: string, y: number) => ({ text, y });

test("the rows are ranked by the words they share, the rarer the more", () => {
  const rows = [row("Add Cushion 92 to cart", 100), row("Add Cushion 420 to cart", 5000)];
  expect(bestRow("Add one Cushion 420", rows, 700)).toBe(1);
});

test("no place is named when nothing is shared or equal rows are screens apart", () => {
  const rows = [row("Add to cart", 100), row("Add to cart", 5000)];
  expect(bestRow("座布団を入れて", rows, 700)).toBeNull();
  expect(bestRow("Add to cart", rows, 700)).toBeNull();
});

test("findOnLongPage skips medium-page word jumps when goal targets the top/first item", async () => {
  let scrolled = false;
  const rows = Array.from({ length: 40 }, (_, i) =>
    row(i === 25 ? "Third thumbs gadget post" : `Regular item ${i}`, 900 + i * 80),
  );
  const policy: Policy = {
    name: "stub",
    calls: [],
    config: () => ({}),
    perceive: async () => ({
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map(),
      destructive: new Map(),
      fillValue: null,
      confidence: 1,
    }),
  };
  const run = new Attempt({
    browser: {
      observe: async () => ({ url: "https://forum.test/f/gadgets", actions: [] }),
      fresh: async () => true,
      act: async () => {},
      evaluate: async (expr: string) => {
        if (expr.includes("scrollIntoView")) {
          scrolled = true;
          return null;
        }
        return { rows, height: 700, scrollHeight: 4000 };
      },
    },
    policy,
    plan: { goal: "Thumbs down the top post in gadgets", values: [] },
    recorder: new Recorder("/dev/null", () => false),
    history: [],
    onChange: () => {},
    page: { url: "https://forum.test/f/gadgets", actions: [] },
    decisions: 0,
    started: performance.now(),
  });
  expect(await findOnLongPage(run, new Set())).toBe(false);
  expect(scrolled).toBe(false);

  const runNum1 = new Attempt({
    browser: run.browser,
    policy,
    plan: { goal: "Downvote the number 1 post in gadgets", values: [] },
    recorder: new Recorder("/dev/null", () => false),
    history: [],
    onChange: () => {},
    page: { url: "https://forum.test/f/gadgets/top", actions: [] },
    decisions: 0,
    started: performance.now(),
  });
  expect(await findOnLongPage(runNum1, new Set())).toBe(false);
  expect(scrolled).toBe(false);
});
