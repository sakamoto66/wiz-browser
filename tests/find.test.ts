import { expect, test } from "vitest";
import { bestRow } from "../src/agent/find.ts";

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
