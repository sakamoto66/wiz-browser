/** What worked before the audits and stopped working with them, found by the third round of the fourth audit. */

import { describe, expect, test } from "vitest";
import { fallbackDateMatchedRows } from "../src/scans/drilldown/date-match.ts";

describe("the day a drilldown criterion names", () => {
  const rows = [{ row: "Order 1 2026-12-15 $3" }, { row: "Order 2 12/16/2026 $5" }];

  test.each([
    "注文一覧から2026-12-15の注文を開く",
    "2026-12-15の注文から明細を開く",
    "2026-12-15の注文を最後まで読む",
    "Report the total before tax of the order placed on December 15, 2026",
    "2026-12-15 (Orders > History)",
  ])("is found though a range word stands elsewhere: %s", (criterion) => {
    expect(fallbackDateMatchedRows(criterion, rows)).toEqual([rows[0]]);
  });

  test.each([
    "2026-12-15から",
    "2026-12-15 まで",
    "2026-12-15より後の注文",
    "2026/12/15以降",
    "on or after December 15, 2026",
    "December 15, 2026 or later",
    "later than or equal to 2026-12-15",
    "date >= 2026-12-15",
    "between Dec 1 and December 15, 2026",
    "2026-12-15 onwards",
  ])("is not taken from a range: %s", (criterion) => {
    expect(fallbackDateMatchedRows(criterion, rows)).toEqual([]);
  });
});
