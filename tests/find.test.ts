/** Which row of a long page is gone to, and when. No Chrome. */

import { expect, test, vi } from "vitest";
import { bestRow, FIND_ROWS, type FindRow, findInstead } from "../src/agent/flow/find.ts";
import { perform } from "../src/agent/flow/perform.ts";
import { type ClaimVerdict, Decision } from "../src/core/types.ts";

type Loop = Parameters<typeof findInstead>[0];

const cards = (count: number): FindRow[] =>
  Array.from({ length: count }, (_, i) => ({ text: `Add Cushion ${i + 1} to cart`, y: 1000 + i * 100 }));

test("goes to the row sharing the rarest words, in any wording", () => {
  expect(bestRow("Click Add to cart for Cushion 250 once; add no other product", cards(300), 720)).toBe(249);
  expect(
    bestRow(
      "お得な特典を選ぶ",
      [
        { text: "素泊まりプラン", y: 0 },
        { text: "お得な特典付きプラン", y: 900 },
      ],
      720,
    ),
  ).toBe(1);
});

test("names no place when nothing is shared or equals are far apart", () => {
  expect(bestRow("Sofa", cards(300), 720)).toBeNull();
  expect(bestRow("Add to cart", cards(300), 720)).toBeNull();
  const twins = [
    { text: "Tote", y: 1000 },
    { text: "Tote bag", y: 1050 },
    { text: "Mug", y: 9000 },
  ];
  expect(bestRow("Tote", twins, 720)).toBe(0);
});

function world(count: number, opts: { fresh?: () => Promise<boolean>; nextPage?: Record<string, unknown> } = {}) {
  let rowCount = count;
  const events: Record<string, unknown>[] = [];
  const evaluate = vi.fn(async (expression: string) =>
    expression === FIND_ROWS ? { rows: cards(rowCount), height: 720 } : undefined,
  );
  const fresh = vi.fn(opts.fresh ?? (async () => true));
  const act = vi.fn(async () => {});
  const applyVerdicts = vi.fn();
  const releaseLastFocus = vi.fn();
  const nextPage = opts.nextPage ?? { url: "u", scrolled: true, marker: 1, text: "Add Cushion 250 to cart" };
  const run = {
    number: 1,
    page: { url: "u", marker: 0, text: "Top of catalog" },
    plan: { goal: "Add Cushion 250", values: [] },
    policy: { name: "test" },
    history: [],
    recorder: { event: (type: string, fields: object) => events.push({ type, ...fields }) },
    browser: { evaluate, fresh, act, observe: async () => nextPage },
    onChange: () => {},
  };
  const checklist = {
    readyItems: () => [],
    openItems: () => [],
    applyVerdicts,
    evaluate: vi.fn(),
    releaseLastFocus,
  };
  const loop = {
    run,
    checklist,
    noEffect: { repeats: () => false, note: vi.fn() },
    values: { check: async () => null },
    options: {},
  } as unknown as Loop;
  return {
    loop,
    run,
    evaluate,
    fresh,
    act,
    applyVerdicts,
    releaseLastFocus,
    events,
    setCount: (next: number) => {
      rowCount = next;
    },
  };
}

const down = new Decision("SCROLL_DOWN", { kind: "scroll", label: "scroll down" });

test("scrolls to the match in place of a screenful, once per search", async () => {
  const { loop, run, evaluate, events } = world(300);
  expect(await findInstead(loop, down)).toBe(true);
  expect(evaluate.mock.calls.at(-1)?.[0]).toContain("[249]");
  expect(run.page).toEqual({ url: "u", scrolled: true, marker: 1, text: "Add Cushion 250 to cart" });
  expect(events).toEqual([{ type: "find", attempt: 1, rows: 300, target: "Add Cushion 250 to cart" }]);
  expect(await findInstead(loop, down)).toBe(false);
});

test("leaves the scroll to Jev on a short page or for another operation", async () => {
  expect(await findInstead(world(200).loop, down)).toBe(false);
  expect(await findInstead(world(300).loop, new Decision("SCROLL_UP"))).toBe(false);
});

test("does not consume the search key when rows are at or below MIN_ROWS", async () => {
  const { loop, evaluate, setCount } = world(200);
  expect(await findInstead(loop, down)).toBe(false);
  setCount(300);
  expect(await findInstead(loop, down)).toBe(true);
  expect(evaluate.mock.calls.at(-1)?.[0]).toContain("[249]");
});

test("skips scrolling when browser.fresh() returns false before scan or reveal", async () => {
  const staleBeforeScan = world(300, { fresh: async () => false });
  expect(await findInstead(staleBeforeScan.loop, down)).toBe(false);
  expect(staleBeforeScan.evaluate).not.toHaveBeenCalled();

  let checks = 0;
  const staleBeforeReveal = world(300, { fresh: async () => ++checks === 1 });
  expect(await findInstead(staleBeforeReveal.loop, down)).toBe(false);
  expect(staleBeforeReveal.evaluate).toHaveBeenCalledTimes(1);
  expect(staleBeforeReveal.evaluate).toHaveBeenCalledWith(FIND_ROWS);
  expect(staleBeforeReveal.events).toEqual([]);
});

test("applies itemVerdicts when findInstead handles the scroll in perform()", async () => {
  const { loop, act, applyVerdicts, events } = world(300);
  const decision = new Decision("SCROLL_DOWN", { kind: "scroll", label: "scroll down" });
  decision.itemVerdicts = new Map<string, ClaimVerdict>([["done_a", "MET"]]);
  expect(await perform(loop, decision)).toBeNull();
  expect(act).not.toHaveBeenCalled();
  expect(applyVerdicts).toHaveBeenCalledTimes(1);
  expect(applyVerdicts).toHaveBeenCalledWith(decision.itemVerdicts);
  expect(events).toContainEqual({ type: "item_verdicts", attempt: 1, verdicts: { done_a: "MET" } });
});

test("applies itemVerdicts once when findInstead falls through to executeAction", async () => {
  const { loop, act, applyVerdicts } = world(200);
  const decision = new Decision("SCROLL_DOWN", { kind: "scroll", label: "scroll down" });
  decision.itemVerdicts = new Map<string, ClaimVerdict>([["done_a", "MET"]]);
  expect(await perform(loop, decision)).toBeNull();
  expect(act).toHaveBeenCalledTimes(1);
  expect(applyVerdicts).toHaveBeenCalledTimes(1);
  expect(applyVerdicts).toHaveBeenCalledWith(decision.itemVerdicts);
});

test("releases last focus only when findInstead scrolls to new content", async () => {
  const scrolled = world(300);
  expect(await findInstead(scrolled.loop, down)).toBe(true);
  expect(scrolled.releaseLastFocus).toHaveBeenCalledTimes(1);

  const unchanged = world(300, { nextPage: { url: "u", marker: 1, text: "Top of catalog" } });
  expect(await findInstead(unchanged.loop, down)).toBe(true);
  expect(unchanged.releaseLastFocus).not.toHaveBeenCalled();

  const skipped = world(200);
  expect(await findInstead(skipped.loop, down)).toBe(false);
  expect(skipped.releaseLastFocus).not.toHaveBeenCalled();
});
