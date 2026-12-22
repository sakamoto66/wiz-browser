import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { expect, test } from "vitest";
import { preview, tableFile } from "../src/scans/drilldown/table-file.ts";
import { removeResultDir, resultDir, sweepResultDirs } from "../src/storage/result-files.ts";
import { tmpPath } from "./helpers.ts";

const item = { row: "r", url: "u", title: "t", fields: {} };

test("an item's remarks about its reading keep their columns in the file", () => {
  const file = tableFile(
    [
      { ...item, missing_fields: ["SKU"], snippet: "about\tSKU" },
      { ...item, link_uncertain: true },
    ],
    true,
  );
  expect(file.lines).toEqual([
    "url\trow\ttitle\tmissing_fields\tlink_uncertain\tsnippet",
    "u\tr\tt\tSKU\t\tabout SKU",
    "u\tr\tt\t\tyes\t",
  ]);
});

test("the preview says whether it holds every row, and cuts a row that alone is too long", () => {
  expect(preview(["h", "a", "b"])).toEqual({ shown: ["a", "b"], whole: true });
  expect(preview(["h", "a".repeat(1500), "b".repeat(1500)])).toEqual({ shown: ["a".repeat(1500)], whole: false });
  const long = preview(["h", "a".repeat(3000)]);
  expect([long.shown[0].length, long.whole]).toEqual([2001, false]);
});

test("only a result folder made for a session is removed", () => {
  const state: Record<string, unknown> = {};
  const dir = resultDir(state);
  expect(resultDir(state)).toBe(dir);
  removeResultDir(state);
  expect(existsSync(dir)).toBe(false);

  const other = tmpPath();
  mkdirSync(other, { recursive: true });
  removeResultDir({ result_dir: other });
  expect(existsSync(other)).toBe(true);
});

test("old result folders that no open session names are swept", () => {
  const make = () => {
    const state: Record<string, unknown> = {};
    return [state, resultDir(state)] as const;
  };
  const [, left] = make();
  const [held, open] = make();
  const [, fresh] = make();
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  utimesSync(left, old, old);
  utimesSync(open, old, old);

  sweepResultDirs([held]);
  expect([left, open, fresh].map((dir) => existsSync(dir))).toEqual([false, true, true]);
  for (const dir of [open, fresh]) removeResultDir({ result_dir: dir });
});
