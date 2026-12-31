/** Neighbours that the round 3 fixes of the fourth audit broke, found by its review. */

import { expect, test } from "vitest";
import { fallbackDateMatchedRows } from "../src/scans/drilldown/date-match.ts";

const rows = [{ row: "Order 1 2026-12-15 $3" }];

test.each([
  "2026-12-15の日付より後",
  "2026-12-15の日より前の注文",
  "2026-12-15(火)から",
  "2026-12-15（火）まで",
  "2026-12-15付けより新しい",
  "anything newer than the one placed on 2026-12-15",
])("a range with words between the date and the range word is not a day: %s", (criterion) => {
  expect(fallbackDateMatchedRows(criterion, rows)).toEqual([]);
});
