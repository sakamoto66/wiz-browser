/** Which row of a long page is gone to, and when. No Chrome. */

import { expect, test, vi } from "vitest";
import { bestRow, FIND_ROWS, type FindRow, findInstead } from "../src/agent/flow/find.ts";
import { Decision } from "../src/core/types.ts";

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

function world(count: number) {
  const events: Record<string, unknown>[] = [];
  const evaluate = vi.fn(async (expression: string) =>
    expression === FIND_ROWS ? { rows: cards(count), height: 720 } : undefined,
  );
  const run = {
    number: 1,
    page: { url: "u" },
    plan: { goal: "Add Cushion 250" },
    recorder: { event: (type: string, fields: object) => events.push({ type, ...fields }) },
    browser: { evaluate, observe: async () => ({ url: "u", scrolled: true }) },
    onChange: () => {},
  };
  return { loop: { run, checklist: null, options: {} } as unknown as Loop, run, evaluate, events };
}

const down = new Decision("SCROLL_DOWN");

test("scrolls to the match in place of a screenful, once per search", async () => {
  const { loop, run, evaluate, events } = world(300);
  expect(await findInstead(loop, down)).toBe(true);
  expect(evaluate.mock.calls.at(-1)?.[0]).toContain("[249]");
  expect(run.page).toEqual({ url: "u", scrolled: true });
  expect(events).toEqual([{ type: "find", attempt: 1, rows: 300, target: "Add Cushion 250 to cart" }]);
  expect(await findInstead(loop, down)).toBe(false);
});

test("leaves the scroll to Jev on a short page or for another operation", async () => {
  expect(await findInstead(world(200).loop, down)).toBe(false);
  expect(await findInstead(world(300).loop, new Decision("SCROLL_UP"))).toBe(false);
});
