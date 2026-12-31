/** Regressions in checks, extraction and drilldown found by the third audit. No browser and no model calls. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { Attempt } from "../src/agent/attempt.ts";
import { runAuxAutoDrilldown } from "../src/agent/aux-drilldown.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import { AgentState } from "../src/agent/state.ts";
import type { Driver } from "../src/browser/driver.ts";
import { evaluate, parseExpectation } from "../src/check/index.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Policy } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import { build, format, type Raw } from "../src/extract/index.ts";
import { fallbackDateMatchedRows } from "../src/scans/drilldown/date-match.ts";
import { tableFile } from "../src/scans/drilldown/table-file.ts";
import { evaluateUnifiedChecks } from "../src/service/eval-checks.ts";

const base: Page = {
  url: "https://shop.test/list?sort=price#top",
  title: "List",
  h: 800,
  scroll: { y: 0, height: 800 },
  text: "Top",
  actions: [],
};
const verdict = (raw: string, page: Page = {}) => evaluate({ ...base, ...page }, parseExpectation(raw)).verdict;
const click = (node: number, label: string, region: string) => ({
  id: `e${node}`,
  node,
  role: "button",
  kind: "click",
  label,
  region,
  value: "",
});

test("text that the full-text observation leaves out is found in the region texts", () => {
  const page = {
    read: { text: "# text", chars: { text: [6, 6] } },
    region_texts: { main: "Top\n在庫切れ\n合計: 1,200円" },
  };
  expect(verdict("text:在庫切れ", page)).toBe("PASS");
  expect(verdict("not:text:在庫切れ", page)).toBe("FAIL");
  expect(verdict("no-text:在庫切れ", page)).toBe("FAIL");
  expect(verdict("number:合計=1200", page)).toBe("PASS");
  expect(verdict("not:text:エラー", page)).toBe("PASS");
});

test("words missing from text that a limit cut are INCONCLUSIVE, not absent", () => {
  const cut = { region_texts: { main: `Found\n${"x".repeat(12_000)}`.slice(0, 12_000) } };
  for (const scope of ["", "in:main|"]) {
    expect(verdict(`${scope}text:END`, cut)).toBe("INCONCLUSIVE");
    expect(verdict(`${scope}not:text:END`, cut)).toBe("INCONCLUSIVE");
    expect(verdict(`${scope}no-text:END`, cut)).toBe("INCONCLUSIVE");
    expect(verdict(`${scope}text:Found`, cut)).toBe("PASS");
  }
  expect(verdict("not:text:END", { read: { text: "a", chars: { text: [11_986, 30_698] } } })).toBe("INCONCLUSIVE");
});

test("same-named controls of two regions are not mixed", () => {
  const page = {
    actions: [click(1, "Buy", "main"), click(2, "Buy", "aside")],
    region_texts: { main: "a", aside: "b" },
  };
  expect(verdict("in:aside|count:button=1", page)).toBe("PASS");
  expect(verdict("in:main|count:button=1", page)).toBe("PASS");
  const select = { id: "s", node: 3, role: "combobox", kind: "select", value: "1", current_value: "2" };
  const selects = {
    actions: [
      { ...select, label: "Size → 1", region: "main" },
      { ...select, node: 4, label: "Size → 1", region: "aside", current_value: "9" },
    ],
  };
  expect(verdict("in:aside|field:Size=9", selects)).toBe("PASS");
});

test("controls that a limit left out are not taken for absent, and a count is only a lower bound", () => {
  const page = { omitted_beyond: 3, actions: [click(1, "Go", "main"), click(2, "Stop", "main")] };
  expect(verdict("not:exists:Delete", page)).toBe("INCONCLUSIVE");
  expect(verdict("exists:Delete", page)).toBe("INCONCLUSIVE");
  expect(verdict("exists:Go", page)).toBe("PASS");
  expect(verdict("count:button=2", page)).toBe("INCONCLUSIVE");
  expect(verdict("count:button<=2", page)).toBe("INCONCLUSIVE");
  expect(verdict("count:button>=2", page)).toBe("PASS");
  expect(verdict("count:button<=1", page)).toBe("FAIL");
});

test("commas and spaces that do not group digits are not read as one number", () => {
  for (const value of ["€1.234,56", "12,50", "2 3"]) {
    expect(verdict("number:Total>=0", { text: `Total: ${value}` })).toBe("INCONCLUSIVE");
  }
  for (const value of ["1,234", "１，２３４円", "$1,234.00", "1 234"]) {
    expect(verdict("number:Total=1234", { text: `Total: ${value}` })).toBe("PASS");
  }
});

test("field-contains needs a text, and url compares the query it was given", () => {
  expect(() => parseExpectation("field-contains:Memo=")).toThrow("needs the text to look for");
  expect(verdict("url:/list?sort=price")).toBe("PASS");
  expect(verdict("not:url:/list?sort=price")).toBe("FAIL");
  expect(verdict("url:/list?sort=name")).toBe("FAIL");
  expect(verdict("url:/list")).toBe("PASS");
});

/** A page taller than the viewport, whose full text is only in the read layer. */
function tallPage(state: { late: string }) {
  const observe = vi.fn(
    async (): Promise<Page> => ({
      ...base,
      scroll: { y: 0, height: 3000 },
      marker: ["same"],
      doc_text_sig: state.late,
      ...(driver.view?.read ? { read: { text: state.late } } : {}),
    }),
  );
  const driver = { view: null, observe } as unknown as Driver;
  return { driver, observe };
}

test("wait_ms sees text that appears beyond the viewport, where the freshness marker does not change", async () => {
  const state = { late: "loading" };
  const { driver, observe } = tallPage(state);
  const res = await evaluateUnifiedChecks(await observe(), ["text:Saved"], driver, null, null, {
    waitMs: 2000,
    sleep: async () => {
      state.late = "Saved";
    },
  });
  expect(res.verdict).toBe("PASS");
});

test("a second look at the same page keeps the full text, without reading it again", async () => {
  const { driver, observe } = tallPage({ late: "footer" });
  const autoReadMarkers = new Set<string>();
  const look = async () =>
    (await evaluateUnifiedChecks(await observe(), ["no-text:Error"], driver, null, null, { autoReadMarkers })).verdict;
  expect([await look(), await look()]).toEqual(["PASS", "PASS"]);
  expect(observe).toHaveBeenCalledTimes(3); // Two looks and one full read.
});

const raw = (...tables: { header: string[] | null; rows: string[][]; spanning?: boolean[] }[]) =>
  ({
    url: "u",
    within_found: true,
    ready: true,
    busy: 0,
    unseen: { frames: 0, canvases: 0, objects: 0 },
    notes: [],
    items: tables.map((t, i) => ({ kind: "table", at: i + 1, region: "main", ...t })),
  }) as unknown as Raw;
const options = { columns: null, index: null, expectCount: null, within: null, rows: "raw" as const };
const markdownRows = (page: Raw) =>
  format(build("table", page, options, "NOW"), "markdown")
    .split("\n")
    .filter((line) => line.startsWith("|") && !line.includes("---"));

test("a repeated, empty or missing column name does not drop the column", () => {
  const values = (page: Raw) => build("table", page, options).records.map((r) => r.values);
  expect(values(raw({ header: ["Name", "Price", "Price"], rows: [["A", "1", "9"]] }))).toEqual([
    { Name: "A", Price: "1", "Price (2)": "9" },
  ]);
  expect(values(raw({ header: ["", "Name", ""], rows: [["ID7", "A", "Edit"]] }))).toEqual([
    { "": "ID7", Name: "A", col3: "Edit" },
  ]);
  expect(values(raw({ header: ["Name"], rows: [["A", "extra"]] }))).toEqual([{ Name: "A", col2: "extra" }]);
  // A note with a colspan far wider than the table adds no columns.
  const note = { header: ["Name"], rows: [["A"], Array(100).fill("none")], spanning: [false, true] };
  expect(build("table", raw(note), options).columns).toEqual(["Name"]);
});

test("each table keeps its own columns in Markdown, and one ordinary table is written as before", () => {
  const plans = { header: ["Name", "Price"], rows: [["A", "1"]] };
  expect(markdownRows(raw(plans, { header: ["City", "Temp"], rows: [["Oslo", "5"]] }))).toEqual([
    "| # | Name | Price |",
    "| 1 | A | 1 |",
    "| # | City | Temp |",
    "| 2 | Oslo | 5 |",
  ]);
  expect(format(build("table", raw(plans), options, "NOW"), "markdown")).toBe(
    "# Extract: table\n\n- **URL**: u\n- **Captured**: NOW\n- **Result**: COMPLETE\n- **Count**: 1\n\n| # | Name | Price |\n| --- | --- | --- |\n| 1 | A | 1 |",
  );
});

test("a detail page that was still loading is not said to have no table rows", () => {
  const item = { row: "r", url: "u", title: "t", fields: {} };
  const file = tableFile(
    [
      { ...item, tables: { result: "INCONCLUSIVE", stale: true, records: [] } },
      { ...item, tables: { result: "INCONCLUSIVE", records: [] } },
      { ...item, tables: { result: "COMPLETE", records: [{ A: "1" }] } },
    ],
    false,
  );
  expect([file.withoutRows, file.partial]).toEqual([1, 1]);
});

test("the date fallback takes one day, in any number of formats, and never a range", () => {
  const rows = [{ row: "Order 1 04/01/2023" }, { row: "Order 2 04/15/2023" }];
  expect(fallbackDateMatchedRows("Date between April 1, 2023 and April 30, 2023", rows)).toEqual([]);
  expect(fallbackDateMatchedRows("April 1, 2023 or April 15, 2023", rows)).toEqual([]);
  expect(fallbackDateMatchedRows("Orders after 2023-04-01", rows)).toEqual([]);
  expect(fallbackDateMatchedRows("Date is April 1, 2023 / 4/1/23 / 04/01/2023", rows)).toEqual([rows[0]]);
});

test.each([
  ["a cut file", "x".repeat(45_000), null, true],
  ["a list that goes on", "10", { name: "Load more", href: null }, true],
  ["a whole result", "10", null, false],
])("an auxiliary answer from %s says whether something was left out", async (_, value, next, truncated) => {
  mkdirSync(home(), { recursive: true });
  const model = { protocol: "openai-responses", model: "stub", api_key: "sk-test-stub" };
  writeFileSync(join(home(), "aux.json"), JSON.stringify({ default: "stub", models: { stub: model } }));
  const list = "https://shop.test/search?q=case";
  let url = list;
  const row = (id: string) => ({
    row: `Case ${id}`,
    list: "ul",
    bare: false,
    links: [{ href: `https://shop.test/p/${id}`, name: `Case ${id}`, at: "a:1" }],
  });
  const browser: Actor = {
    observe: async () => ({ url, title: "Page", actions: [] }),
    fresh: async () => true,
    act: async () => {},
    goto: async (to) => {
      url = to;
    },
    evaluate: async (expr) => {
      if (expr.includes("listOf")) return [row("a"), row("b")];
      if (expr.includes("rawFields")) return { url, title: "Case", fields: { Total: value } };
      if (expr.includes("inPager")) return next;
      return raw();
    },
  };
  const policy = {
    calls: [],
    config: () => ({}),
    detailLink: async () => ({ key: "1", noul: 0.95 }),
    matchFields: async () => new Map(),
    selectBlocks: async () => new Set(),
  } as unknown as Policy;
  const replies = [
    { should_drilldown: true, max_items: 10, after: "answer" },
    { found: true, answer: "20" },
  ];
  const fetchFn = (async () =>
    new Response(JSON.stringify({ output_text: JSON.stringify(replies.shift()) }))) as unknown as typeof fetch;
  const run = new Attempt({
    browser,
    policy,
    plan: { goal: "Sum the totals of every case", values: [] },
    recorder: new Recorder("/dev/null", () => false),
    history: [],
    onChange: () => {},
    page: { url, title: "Search", actions: [] },
    decisions: 0,
    started: performance.now(),
  });
  const out = await runAuxAutoDrilldown(run, new AgentState(), 1, null, { fetchFn });
  expect(out && "done" in out && out.done.extracted).toContain(`truncated=${truncated}]\n\n20`);
});
