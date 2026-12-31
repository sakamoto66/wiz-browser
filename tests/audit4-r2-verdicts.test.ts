/** Regressions in checks and their verdicts found by the second round of the fourth audit. No browser, no models. */

import { expect, test } from "vitest";
import * as check from "../src/check/index.ts";
import type { Page } from "../src/core/types.ts";

const page = (more: Partial<Page> = {}): Page =>
  ({
    url: "https://shop.example/%E6%A4%9C%E7%B4%A2?q=%E6%9C%AC",
    title: "Shop",
    text: "Hello",
    h: 800,
    scroll: { y: 0, height: 800 },
    actions: [{ kind: "fill", label: "Note", role: "textbox", value: "a > b", node: 1 }],
    regions: [{ key: "main", text_chars: 5, shown_chars: 5 }],
    region_texts: { main: "Hello" },
    ...more,
  }) as unknown as Page;
const verdict = (raw: string, on: Page = page()) => check.evaluate(on, check.parseExpectation(raw)).verdict;

test("a comparison sign inside the expected value is part of the value", () => {
  expect(verdict("field:Note=a > b")).toBe("PASS");
  expect(verdict("field:Note=a >= c")).toBe("FAIL");
  expect(() => check.parseExpectation("field:Note>=many")).toThrow("expects a number");
});

test("no-text in a region judges as not:text does when another part of the page was not seen", () => {
  const chart = page({ unseen: { canvases: 1 } });
  for (const kind of ["no-text", "not:text"]) {
    expect(verdict(`in:main|${kind}:Error`, chart)).toBe("PASS");
    expect(verdict(`in:main|${kind}:Hello`, chart)).toBe("FAIL");
    expect(verdict(`${kind}:Error`, chart)).toBe("INCONCLUSIVE");
  }
});

test("an address written as people read it matches its percent-encoded form", () => {
  expect(verdict("url:/検索")).toBe("PASS");
  expect(verdict("url:/%E6%A4%9C%E7%B4%A2?q=本")).toBe("PASS");
  expect(verdict("url-contains:検索")).toBe("PASS");
  expect(verdict("not:url-contains:検索")).toBe("FAIL");
  expect(verdict("url:/注文")).toBe("FAIL");
  // Broken or reserved escapes are compared as they are.
  expect(verdict("url:/a%2Fb", page({ url: "https://shop.example/a/b" }))).toBe("FAIL");
  expect(verdict("url-contains:100%", page({ url: "https://shop.example/100%" }))).toBe("PASS");
});
