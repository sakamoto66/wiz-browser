import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadTask } from "../../research/tasks.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import { type Action, type ModelCall, type Plan, PolicyError } from "../../src/core/types.ts";
import { JevPolicy } from "../../src/policies/jev.ts";
import { buildCollect } from "../../src/policies/jev-questions.ts";
import { type Collector, collectAgain, collectScan, MATCH, NO, type Row } from "../../src/scans/collect.ts";
import { ROOT, tmpPath } from "../helpers.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

const LIMITS: Record<string, number> = { collect_more: 40, collect_virtual: 25, collect_cards: 40, collect_long: 30 };
/** Items read beyond the plans: the link lists under the cards (two columns whole, the third link by link). */
const EXTRA: Record<string, number> = { collect_cards: 6 };

/** Collects the 200 GB rows under the task's price, as a stand-in for Jev. Records what it was asked. */
class Matching implements Collector {
  calls: ModelCall[] = [];
  asked: number[] = [];
  readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  async collect(_page: unknown, _plan: Plan, _criterion: string, rows: Row[]) {
    this.asked.push(rows.length);
    const price = (text: string) => Number(/€(\d+)/.exec(text)?.[1] ?? Number.POSITIVE_INFINITY);
    return new Set(rows.filter((r) => r.text.includes("200 GB") && price(r.text) < this.limit).map((r) => r.key));
  }
}

const plan = (goal: string): Plan => ({ goal, values: [], attempt: 1 });

async function scan(name: string) {
  const task = await loadTask(name);
  browser = await Browser.open(task.startUrl(ROOT));
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const collector = new Matching(LIMITS[name]);
  const result = await collectScan(browser, collector, plan(task.GOAL), "200 GB and cheap", recorder);
  recorder.close();
  return { task, result, collector };
}

test.each(Object.keys(LIMITS))(
  "%s: the scan sees every plan once, keeps exactly the matching ones, and types nothing",
  async (name) => {
    const { task, result, collector } = await scan(name);
    const expected = await (browser as Browser).evaluate(
      `PLANS.filter((p) => p[1] === "200 GB" && p[2] < ${LIMITS[name]}).map((p) => p[0])`,
    );
    const all = (await (browser as Browser).evaluate("PLANS.length")) as number;
    const seen = all + (EXTRA[name] ?? 0);
    expect(result.collected).toMatchObject({ stopped: "bottom", seen, matched: (expected as string[]).length });
    expect(result.collected.items.map((item) => item.split(" ")[0]).sort()).toEqual((expected as string[]).sort());
    expect(collector.asked.reduce((a, b) => a + b, 0)).toBe(seen);
    expect((await task.verify(browser as Browser)).success).toBe(false);
    expect(result.page.scroll.y).toBe(0);
    expect(result.page.actions.some((a: Action) => a.kind === "type" || a.label === "Submit")).toBe(true);
  },
);

test("collect_virtual: no screen holds the whole list, so items are kept as text", async () => {
  const { collector } = await scan("collect_virtual");
  expect(Math.max(...collector.asked)).toBeLessThan(200);
});

test("collect_long: a list already in the document is read in a few screens, and judged again without a scan", async () => {
  const { task, result, collector } = await scan("collect_long");
  expect(result.collected.rounds).toBeLessThan(5);
  collector.asked.length = 0;
  const read = { url: result.page.url, height: result.page.scroll.height, rows: result.collected.seenRows ?? [] };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const again = await collectAgain(browser as Browser, collector, plan(task.GOAL), "other", recorder, read);
  expect(again?.collected).toMatchObject({ rounds: 0, seen: 200, matched: result.collected.matched });
  // The page shows an item the scan did not see: it has to be read again.
  await (browser as Browser).evaluate("document.querySelector('.card-name').textContent = 'Newalt'");
  await (browser as Browser).evaluate("document.querySelector('.card').scrollIntoView()");
  expect(await collectAgain(browser as Browser, collector, plan(task.GOAL), "third", recorder, read)).toBeNull();
  recorder.close();
});

test("rowsAhead() stops at the end of what a virtual list has rendered", async () => {
  const card = (i: number) => `<li style="height:100px">Item ${i}</li>`;
  const rendered = Array.from({ length: 20 }, (_, i) => card(i + 1)).join("");
  const later = Array.from({ length: 3 }, (_, i) => card(i + 500)).join("");
  const html = `<ul>${rendered}</ul><div style="height:5000px"></div><ul>${later}</ul>`;
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const { rows, reach } = await browser.rowsAhead();
  expect(rows).toEqual(Array.from({ length: 20 }, (_, i) => `Item ${i + 1}`));
  expect(reach).toBeGreaterThan(1900);
  expect(reach).toBeLessThan(2100);
});

test("rowsAhead() does not count rows a scrolling box hides, or the first of repeated placeholders", async () => {
  const row = (text: string) => `<li style="height:100px">${text}</li>`;
  const many = Array.from({ length: 30 }, (_, i) => row(`Item ${i + 1}`)).join("");
  const boxed = `<ul style="height:400px;overflow:auto">${many}</ul>`;
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(boxed)}`);
  await browser.evaluate("document.querySelector('ul').style.height = innerHeight + 'px'");
  const inBox = await browser.rowsAhead();
  expect(inBox.rows).not.toContain("Item 30");
  expect(inBox.reach).toBeLessThan((await browser.observe()).h + 200);

  const items = Array.from({ length: 20 }, (_, i) => row(`Item ${i + 1}`)).join("");
  const waiting = items + row("Loading") + row("Loading") + row("Loading");
  await browser.goto(`data:text/html;charset=utf-8,${encodeURIComponent(`<ul>${waiting}</ul>`)}`);
  const ahead = await browser.rowsAhead();
  expect(ahead.rows.at(-1)).toBe("Item 20");
  expect(ahead.rows).not.toContain("Loading");
});

test("the page is scrolled back to where it was before the scan", async () => {
  const task = await loadTask("collect_more");
  browser = await Browser.open(task.startUrl(ROOT));
  await browser.evaluate("window.scrollTo(0, 400)");
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await collectScan(browser, new Matching(40), plan(task.GOAL), "c", recorder);
  recorder.close();
  expect(result.page.scroll.y).toBe(400);
});

test("rows() reads table rows in view and leaves out header rows", async () => {
  const task = await loadTask("collect_more");
  browser = await Browser.open(task.startUrl(ROOT));
  await browser.evaluate("document.getElementById('plans').scrollIntoView()");
  const rows = await browser.rows();
  expect(rows.length).toBeGreaterThan(0);
  expect(rows).not.toContain("Plan Storage Monthly price");
  expect(rows.every((row) => /^\S+ \d+ GB €\d+$/.test(row))).toBe(true);
});

test("rows() reads cards built from divs whole, not the bullet points inside them or the menu", async () => {
  const task = await loadTask("collect_cards");
  browser = await Browser.open(task.startUrl(ROOT));
  await browser.evaluate("document.getElementById('plans').scrollIntoView()");
  const rows = await browser.rows();
  expect(rows.length).toBeGreaterThan(4);
  expect(rows.every((row) => /^\S+ €\d+ a month \d+ GB storage \w+ support Up to \d devices$/.test(row))).toBe(true);
  await browser.evaluate("scrollTo(0, 0)");
  expect(await browser.rows()).toEqual([]);
});

test("rows() reads the cards of a grid, not its rows, and not a section holding the whole list", async () => {
  const card = (i: number) => `<div class="c"><b>Plan ${i}</b> <span>€${i}</span></div>`;
  const row = (i: number) => `<div class="r">${card(i)}${card(i + 1)}${card(i + 2)}</div>`;
  const section = (body: string) => `<div class="s"><h2>Plans</h2>${body}</div>`;
  const filler = "<p>About our plans.</p>".repeat(3);
  const html = section(filler + row(1) + row(4) + row(7)) + section(filler) + section(filler);
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  expect(await browser.rows()).toEqual(Array.from({ length: 9 }, (_, i) => `Plan ${i + 1} €${i + 1}`));
});

test("the collection asks one MATCH-or-NO question per item", () => {
  const questions = buildCollect("under €40", [
    { key: "1", text: "Tuff 200 GB €11" },
    { key: "2", text: "Shale 200 GB €95" },
  ]) as Record<string, { criteria: Map<string, string>; instructions: { item: string } }>;
  expect(Object.keys(questions)).toEqual(["item_1", "item_2"]);
  expect([...questions.item_1.criteria.keys()]).toEqual([MATCH, NO]);
  expect(questions.item_2.instructions.item).toBe("Shale 200 GB €95");
});

test("Jev's collection answers must each be MATCH or NO", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const answer = (choice: string) => ({ choice, confidence: 0.9, probabilities: { MATCH: 1, NO: 0 } });
  let reply: unknown = {
    answers: { item_1: answer(MATCH), item_2: { ...answer(NO), probabilities: { MATCH: 0, NO: 1 } } },
  };
  const policy = new JevPolicy({ fetch: async () => ({ status: 200, json: async () => reply }) });
  const rows = [
    { key: "1", text: "Tuff 200 GB €11" },
    { key: "2", text: "Shale 200 GB €95" },
  ];
  const page = { url: "u", title: "t", text: "", actions: [], scroll: { y: 0, height: 0 }, h: 0 };
  expect([...(await policy.collect(page, plan("g"), "c", rows))]).toEqual(["1"]);
  expect(policy.calls[0].purpose).toBe("collect");
  reply = { answers: { item_1: answer(MATCH) } };
  await expect(policy.collect(page, plan("g"), "c", rows)).rejects.toThrow(PolicyError);
});

test("collect_nav: collecting on the home page finds one popular plan of the four, not the full list", async () => {
  const task = await loadTask("collect_nav");
  browser = await Browser.open(task.startUrl(ROOT));
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const result = await collectScan(browser, new Matching(40), plan(task.GOAL), "200 GB and cheap", recorder);
  recorder.close();
  expect(result.collected.items.map((item) => item.split(" ")[0])).toEqual(["Tuff"]);
  expect((await task.verify(browser)).success).toBe(false);
});
