/**
 * Collect scan in a real headless Chrome (press-safety section 6): code reads the whole
 * paginated list, fills and submits nothing, and stops with `needs_value` naming the answer
 * field. The host then chooses the matching rows from `list` and calls again with `values`;
 * that call does not scan again, and the normal loop fills and submits through the press gate.
 * Scripted stand-in policy only; no model calls.
 */

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { runAgent } from "../../src/agent/index.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { Plan } from "../../src/core/types.ts";
import { ScriptedPolicy } from "../../src/policies/scripted.ts";
import { readCollectList } from "../../src/scans/auto-scan.ts";
import { ROOT, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});

const GOAL =
  "In the All plans list, find every plan with 200 GB of storage that costs less than €40 a month. The plans are " +
  "split over several pages; use Next page below the list to see the others. Type all of their names, " +
  "separated by commas, into the Plan names box at the top of the page and press Submit. Stop when Answer sent " +
  "is shown.";

/** The host's decision, made from the returned list text alone: name (first word) and price on each row. */
function hostChoice(items: string[]): string {
  return items
    .filter((item) => /200 GB/.test(item) && Number(/€(\d+)/.exec(item)?.[1] ?? 0) < 40)
    .map((item) => item.split(" ")[0])
    .join(", ");
}

test("collect returns the full paginated list without sending, then the host's values fill and submit through the gate", async () => {
  browser = await Browser.open(pathToFileURL(join(ROOT, "tasks", "fixtures", "collect_pages.html")).href);
  const recorder = new Recorder(join(tmpPath(), "collect-scan.jsonl"));
  const savePress = (): boolean => true;
  const plan: Plan = { goal: GOAL, steps: [], values: [] };
  try {
    // First call: the scan runs before the policy is ever asked to act.
    const first = await runAgent(
      browser,
      new ScriptedPolicy([], ["every", "send", "commit_ok"]),
      plan,
      recorder,
      undefined,
      { savePress },
    );
    expect(first.outcome).toBe("NEEDS_VALUE");
    expect(first.field?.label).toBe("Plan names");
    expect(first.detail).toContain("Choose the rows that meet the goal from list");
    // The whole list across all four pages reaches the host, in full row text.
    expect(first.list).toMatchObject({ complete: true, pages: 4, count: 40 });
    expect(first.list?.items).toHaveLength(40);
    expect(first.list?.truncated).toBeUndefined();
    expect(new Set(first.list?.items.map((i) => i.split(" ")[0])).size).toBe(40);
    // Nothing was filled or submitted by code.
    expect(await browser.evaluate("document.body.dataset.answer ?? null")).toBeNull();
    expect(await browser.evaluate("document.querySelector('input[name=names]').value")).toBe("");
    // Rows come from pages beyond the first (Calcite is on page 3, Tuff on page 4).
    const choice = hostChoice(first.list?.items ?? []);
    expect(choice).toBe("Dolomite, Calcite, Pyrite, Tuff");
    const nextPresses = (p: Plan) => (p.press_ledger?.entries ?? []).filter((e) => e.ref.label === "Next page").length;
    const nextBefore = nextPresses(plan);
    expect(plan.scanned).toContain(`collect\n${GOAL}`);

    // The host calls again as the session would: same plan as saved, plus its chosen value.
    const resumed: Plan = JSON.parse(JSON.stringify(plan)) as Plan;
    resumed.values = [{ label: "Plan names", value: choice }];
    const second = await runAgent(
      browser,
      new ScriptedPolicy(
        [
          { operation: "TYPE_TEXT", label: "Plan names" },
          { operation: "CLICK", label: "Submit" },
        ],
        ["every", "send", "commit_ok"],
      ),
      resumed,
      recorder,
      undefined,
      { savePress },
    );
    expect(second.outcome).toBe("GOAL_REPORTED");
    expect(await browser.evaluate("document.body.dataset.answer ?? null")).toBe(choice);
    // The submit went through the press gate and was recorded as sent.
    const submit = (resumed.press_ledger?.entries ?? []).find((e) => e.ref.label === "Submit");
    expect(submit?.state).toBe("sent");
    // The second call did not scan (and stop) again: no further Next page presses.
    expect(nextPresses(resumed)).toBe(nextBefore);
  } finally {
    recorder.close();
  }
}, 120_000);

const dataUrl = (body: string): string => `data:text/html;charset=utf-8,${encodeURIComponent(`<body>${body}</body>`)}`;

async function collected(body: string): Promise<string[]> {
  browser = await Browser.open(dataUrl(body));
  const scan = await readCollectList(browser);
  expect(scan.coverage.complete).toBe(true);
  return scan.rows.map((row) => row.text);
}

test("collect keeps rows that share a name, size and price but differ in the rest of their text", async () => {
  const row = (name: string, stock: string) => `<tr><td>${name}</td><td>200 GB</td><td>€30</td><td>${stock}</td></tr>`;
  const rows = await collected(
    `<table>${row("Alpha", "out of stock")}${row("Alpha", "in stock")}${row("Beta", "in stock")}</table>`,
  );
  expect(rows).toEqual(["Alpha 200 GB €30 out of stock", "Alpha 200 GB €30 in stock", "Beta 200 GB €30 in stock"]);
});

test("collect keeps unpriced rows that only differ after their first 80 characters", async () => {
  const item = (region: string) =>
    `<li><h3>Standard shared hosting plan with daily backups included</h3><p>Standard managed service for small teams. Region: ${region}.</p></li>`;
  const rows = await collected(`<ul>${["Tokyo", "Osaka", "Kyoto"].map(item).join("")}</ul>`);
  expect(rows).toHaveLength(3);
});

test("collect reads the priced cards, not a small table of facts beside them", async () => {
  const card = (name: string) => `<article class="card"><h3>${name}</h3><p>200 GB €30</p></article>`;
  const rows = await collected(
    "<table><tr><td>Billing currency</td><td>EUR only</td></tr><tr><td>Support hours</td><td>Weekdays 9-17</td></tr></table>" +
      `<div>${["Alpha", "Beta", "Gamma"].map(card).join("")}</div>`,
  );
  expect(rows).toEqual(["Alpha 200 GB €30", "Beta 200 GB €30", "Gamma 200 GB €30"]);
});

test("collect still reads a table that has no price or size at all", async () => {
  const row = (name: string) => `<tr><td>${name}</td><td>Region north</td></tr>`;
  const rows = await collected(`<table>${row("Alpha")}${row("Bravo")}${row("Gamma")}</table>`);
  expect(rows).toHaveLength(3);
});

test.each([
  ["the answer field's value", "Plan names", "GOAL_REPORTED"],
  ["an unrelated value only", "Email", "NEEDS_VALUE"],
])(
  "a first collect call that already holds %s ends %s",
  async (_what, label, outcome) => {
    browser = await Browser.open(pathToFileURL(join(ROOT, "tasks", "fixtures", "collect_pages.html")).href);
    const recorder = new Recorder(join(tmpPath(), "collect-held.jsonl"));
    const value = "Dolomite, Calcite, Pyrite, Tuff";
    const plan: Plan = { goal: GOAL, steps: [], values: [{ label, value }] };
    const script = [
      { operation: "TYPE_TEXT" as const, label: "Plan names" },
      { operation: "CLICK" as const, label: "Submit" },
    ];
    try {
      const res = await runAgent(
        browser,
        new ScriptedPolicy(script, ["every", "send", "commit_ok"]),
        plan,
        recorder,
        undefined,
        { savePress: () => true },
      );
      expect(res.outcome).toBe(outcome);
      expect(await browser.evaluate("document.body.dataset.answer ?? null")).toBe(
        outcome === "GOAL_REPORTED" ? value : null,
      );
    } finally {
      recorder.close();
    }
  },
  120_000,
);
