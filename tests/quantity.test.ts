/** Stage 1a (page-facts design §1): the unified number/date reading in `src/core/quantity.ts`. */

import { describe, expect, test } from "vitest";
import { extractNumericTarget } from "../src/agent/facts/dom-facts.ts";
import { findNumericMismatch } from "../src/agent/value-guard.ts";
import { parseNormalizedNumber } from "../src/check/helpers.ts";
import { datesIn, numbersIn, readDate, readNumber } from "../src/core/quantity.ts";
import type { Page } from "../src/core/types.ts";

describe("readNumber", () => {
  test("reads grouped, full-width, currency, signed and decimal-comma numbers", () => {
    expect(readNumber("1,000")).toEqual({ values: [1000] });
    expect(readNumber("１，０００")).toEqual({ values: [1000] });
    expect(readNumber("$1,200")).toEqual({ values: [1200] });
    expect(readNumber("￥1,999")).toEqual({ values: [1999] });
    expect(readNumber("-3")).toEqual({ values: [-3] });
    expect(readNumber("1 234")).toEqual({ values: [1234] });
    expect(readNumber("1,234,567")).toEqual({ values: [1234567] });
    expect(readNumber("1.234.567")).toEqual({ values: [1234567] });
    expect(readNumber("1,234.56")).toEqual({ values: [1234.56] });
    expect(readNumber("1.234,56")).toEqual({ values: [1234.56] });
    expect(readNumber("12,50")).toEqual({ values: [12.5] });
    expect(readNumber("1,299")).toEqual({ values: [1299] });
    expect(readNumber("50%")).toEqual({ values: [50], unit: "%" });
    // A decimal part longer than three digits is not cut by a grouping match.
    expect(readNumber("3.14159")).toEqual({ values: [Number("3.14159")] });
    expect(readNumber("1.5000")).toEqual({ values: [1.5] });
    expect(readNumber("12.3456")).toEqual({ values: [12.3456] });
    expect(readNumber("0.0005")).toEqual({ values: [0.0005] });
    expect(readNumber("1,234.5678")).toEqual({ values: [1234.5678] });
    expect(readNumber("1.234,5678")).toEqual({ values: [1234.5678] });
  });

  test("keeps the unit of a quantity", () => {
    expect(readNumber("3個")).toEqual({ values: [3], unit: "個" });
    expect(readNumber("2泊")).toEqual({ values: [2], unit: "泊" });
    expect(readNumber("22 °C")).toEqual({ values: [22], unit: "°C" });
    expect(readNumber("2.5 kg")).toEqual({ values: [2.5], unit: "kg" });
    expect(readNumber("１，２００円")).toEqual({ values: [1200], unit: "円" });
  });

  test("an undecidable form returns both readings, decimal first", () => {
    expect(readNumber("1.299")).toEqual({ values: [1.299, 1299] });
    expect(readNumber("0.123")).toEqual({ values: [0.123] });
  });

  test("unreadable text returns no values", () => {
    expect(readNumber("")).toEqual({ values: [] });
    expect(readNumber("abc")).toEqual({ values: [] });
    expect(readNumber("2 3")).toEqual({ values: [] });
    expect(readNumber("2027-06-05")).toEqual({ values: [] });
  });
});

describe("numbersIn", () => {
  test("finds numbers in a sentence with their positions", () => {
    const text = "quantity to 1,000 and 3個";
    expect(numbersIn(text)).toEqual([
      { raw: "1,000", values: [1000], at: text.indexOf("1,000") },
      { raw: "3", values: [3], at: text.indexOf("3個") },
    ]);
    expect(numbersIn("pay $1,200.50")).toEqual([{ raw: "$1,200.50", values: [1200.5], at: 4 }]);
    expect(numbersIn("temp -5")).toEqual([{ raw: "-5", values: [-5], at: 5 }]);
    expect(numbersIn("no numbers here")).toEqual([]);
  });

  test("an undecidable number in a sentence carries both readings", () => {
    expect(numbersIn("1.299")).toEqual([{ raw: "1.299", values: [1.299, 1299], at: 0 }]);
  });

  test("a long decimal part is read whole, not cut by a grouping match", () => {
    expect(numbersIn("3.14159")).toEqual([{ raw: "3.14159", values: [Number("3.14159")], at: 0 }]);
    expect(numbersIn("1.5000")).toEqual([{ raw: "1.5000", values: [1.5], at: 0 }]);
    expect(numbersIn("12.3456")).toEqual([{ raw: "12.3456", values: [12.3456], at: 0 }]);
    expect(numbersIn("$0.0005")).toEqual([{ raw: "$0.0005", values: [0.0005], at: 0 }]);
    expect(numbersIn("1,234.5678")).toEqual([{ raw: "1,234.5678", values: [1234.5678], at: 0 }]);
    expect(numbersIn("1.234,5678")).toEqual([{ raw: "1.234,5678", values: [1234.5678], at: 0 }]);
  });
});

describe("readDate and datesIn", () => {
  test("an ambiguous day/month date returns both readings, month-first first", () => {
    expect(readDate("05/06/2027")).toEqual(["2027-05-06", "2027-06-05"]);
    expect(readDate("05/06/2027", "mdy")).toEqual(["2027-05-06"]);
    expect(readDate("05/06/2027", "dmy")).toEqual(["2027-06-05"]);
    expect(readDate("05/06/2027", "ymd")).toEqual([]);
    expect(readDate("05/05/2027")).toEqual(["2027-05-05"]);
  });

  test("unambiguous forms read as one date regardless of order", () => {
    expect(readDate("13/06/2027")).toEqual(["2027-06-13"]);
    expect(readDate("2027-06-05")).toEqual(["2027-06-05"]);
    expect(readDate("2027年6月5日")).toEqual(["2027-06-05"]);
    expect(readDate("June 5, 2027")).toEqual(["2027-06-05"]);
    expect(readDate("5 June 2027")).toEqual(["2027-06-05"]);
    expect(readDate("2027-06-05", "dmy")).toEqual(["2027-06-05"]);
    expect(readDate("05/06/27")).toEqual(["2027-05-06", "2027-06-05"]);
    expect(readDate("２０２７年６月５日")).toEqual(["2027-06-05"]);
  });

  test("invalid or dateless text returns nothing", () => {
    expect(readDate("31/02/2027")).toEqual([]);
    expect(readDate("not a date")).toEqual([]);
  });

  test("datesIn finds every date in a sentence with its position", () => {
    const text = "from June 15, 2026 to 2027-06-20 and 05/06/2027";
    const found = datesIn(text);
    expect(found).toHaveLength(3);
    expect(found[0]).toEqual({ raw: "June 15, 2026", iso: ["2026-06-15"], at: text.indexOf("June") });
    expect(found[1]).toEqual({ raw: "2027-06-20", iso: ["2027-06-20"], at: text.indexOf("2027-06-20") });
    expect(found[2]).toEqual({ raw: "05/06/2027", iso: ["2027-05-06", "2027-06-05"], at: text.indexOf("05/06") });
    expect(datesIn("2027年6月5日")).toEqual([{ raw: "2027年6月5日", iso: ["2027-06-05"], at: 0 }]);
  });
});

describe("legacy check reading is unchanged", () => {
  test("parseNormalizedNumber keeps its previous results, including for two-reading forms", () => {
    expect(parseNormalizedNumber("1.299")).toBe(1.299);
    expect(parseNormalizedNumber("1.234,56")).toBeNull();
    expect(parseNormalizedNumber("12,50")).toBeNull();
    expect(parseNormalizedNumber("2 3")).toBeNull();
    expect(parseNormalizedNumber("1,234")).toBe(1234);
    expect(parseNormalizedNumber("1,00,000")).toBe(100000);
    expect(parseNormalizedNumber("１，２３４円")).toBe(1234);
    expect(parseNormalizedNumber("$1,234.00")).toBe(1234);
    expect(parseNormalizedNumber("1 234")).toBe(1234);
  });
});

describe("callers use the unified reading", () => {
  test("extractNumericTarget reads a grouped quantity in the goal and the field", () => {
    const field = (value: string) => [{ kind: "fill", label: "Quantity", value }];
    expect(extractNumericTarget("Set quantity to 1,000", field("999"))).toMatchObject({
      current: 999,
      target: 1000,
      delta: 1,
      direction: "up",
    });
    expect(extractNumericTarget("Set quantity to 1,000", field("1,000"))).toMatchObject({ targetReached: true });
  });

  test("extractNumericTarget gives no fact for an undecidable quantity", () => {
    const field = (value: string) => [{ kind: "fill", label: "Quantity", value }];
    expect(extractNumericTarget("Set quantity to 1.299", field("1"))).toBeUndefined();
    expect(extractNumericTarget("Set quantity to 4", field("1.299"))).toBeUndefined();
  });

  test("findNumericMismatch reads decimal commas and does not judge an undecidable shown value", () => {
    const page = (text: string) => ({ url: "", title: "", text, actions: [] }) as unknown as Page;
    expect(findNumericMismatch(page("合計: 12,50"), [{ label: "合計", value: "99" }])).toMatchObject({
      label: "合計",
      shown: "12,50",
    });
    expect(findNumericMismatch(page("合計: 1.299"), [{ label: "合計", value: "1299" }])).toBeNull();
  });
});
