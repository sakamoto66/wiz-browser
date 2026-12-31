/** Regressions in the list scans found by the fourth audit, on a real headless Chrome. No model calls. */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vitest";
import { Attempt } from "../../src/agent/attempt.ts";
import { runAgent } from "../../src/agent/loop.ts";
import { runPrePerceptionScans } from "../../src/agent/scans.ts";
import { AgentState } from "../../src/agent/state.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import { home } from "../../src/core/workspace.ts";
import { solveLowestPrice } from "../../src/scans/auto-scan.ts";

let browser: Browser | null = null;
afterEach(async () => {
  await browser?.close();
  browser = null;
});
const doc = (body: string) => `<!doctype html><meta charset="utf-8">${body}`;
const choose = (name: string) => `<button onclick="document.body.dataset.chosen = '${name}'">Choose ${name}</button>`;
const table = (rows: [string, string][]) =>
  `<table>${rows.map(([name, price]) => `<tr><td>${name}</td><td>${price}</td><td>${choose(name)}</td></tr>`).join("")}</table>`;
const chosen = () => browser?.evaluate("document.body.dataset.chosen ?? null");

test("the cents of a price beside a struck-out one are read", async () => {
  const html = table([
    ["Alpha", "<s>$30</s> <span>$12</span><sup>.99</sup>"],
    ["Beta", "$12.50"],
    ["Gamma", "<s>$30</s><div>$13</div><div>500 GB</div>"],
    ["Delta", "<s>$30</s><span>$14</span><span>60% off</span>"],
    ["Epsilon", "<s>$30</s><span>$</span><span>15<span>.</span></span><span>99</span>"],
  ]);
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(doc(html))}`);
  const res = await solveLowestPrice(browser);
  expect(res.scan.rows.map((r) => r.price)).toEqual([12.99, 12.5, 13, 14, 15.99]);
  expect(await chosen()).toBe("Beta");
}, 60_000);

test("after a price scan gives up on another page, a control of the first page is not pressed there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-audit4-"));
  const first: [string, string][] = [
    ["Alpha", "$10"],
    ["Beta", "$20"],
    ["Gamma", "$30"],
  ];
  const second: [string, string][] = [
    ["Delta", "$40"],
    ["Epsilon", "$1.299,00"],
    ["Zeta", "$60"],
  ];
  writeFileSync(join(dir, "1.html"), doc(`${table(first)}<a href="2.html">Next</a>`));
  writeFileSync(join(dir, "2.html"), doc(table(second)));
  browser = await Browser.open(pathToFileURL(join(dir, "1.html")).href);
  const asked: { url: unknown; labels: unknown[] }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: a stand-in for Jev with only the parts the loop calls.
  const policy: any = {
    name: "fake",
    calls: [],
    config: () => ({}),
    scoreNoul: async (_state: object, items: { key: string }[]) =>
      new Map(items.map((i) => [i.key, Number(i.key === "cheapest")])),
    // biome-ignore lint/suspicious/noExplicitAny: as above.
    perceive: async (req: any) => {
      asked.push({ url: req.page.url, labels: req.candidates.map((c: { raw: { label: unknown } }) => c.raw.label) });
      const want = req.candidates.find((c: { raw: { label: string } }) => c.raw.label === "Choose Alpha");
      return {
        goalDone: asked.length > 1 ? 1 : 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c: { key: string }) => [c.key, c === want ? 4 : 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 1,
      };
    },
  };
  const recorder = new Recorder(join(dir, "run.jsonl"));
  await runAgent(browser, policy, { goal: "Choose the cheapest plan", values: [], attempt: 1 }, recorder);
  expect(await chosen()).toBeNull();
  expect(asked[0].url).toContain("2.html");
  expect(asked[0].labels).toContain("Choose Delta");
  expect(asked[0].labels).not.toContain("Choose Alpha");
}, 60_000);

test("a list cut to fit the auxiliary model is not reported as complete", async () => {
  mkdirSync(home(), { recursive: true });
  const models = { m: { protocol: "openai-chat", model: "m", api_key: "k" } };
  writeFileSync(join(home(), "aux.json"), JSON.stringify({ default: "m", models }));
  const items = Array.from({ length: 120 }, (_, i) => `<li><a href="/${i}">Item ${i}</a> ${"word ".repeat(100)}</li>`);
  const dir = mkdtempSync(join(tmpdir(), "wiz-browser-audit4-"));
  writeFileSync(join(dir, "list.html"), doc(`<main><ul>${items.join("")}</ul></main>`));
  browser = await Browser.open(pathToFileURL(join(dir, "list.html")).href);
  const reply = { choices: [{ message: { content: "Item 0" } }] };
  const run = new Attempt({
    browser,
    policy: {
      name: "fake",
      calls: [],
      scoreNoul: async (_state: object, asked: { key: string }[]) =>
        new Map(asked.map((i) => [i.key, Number(i.key === "every")])),
      // biome-ignore lint/suspicious/noExplicitAny: a stand-in for Jev that only reads the goal.
    } as any,
    plan: { goal: "List all items", values: [], attempt: 1 },
    recorder: new Recorder(join(dir, "run.jsonl")),
    history: [],
    onChange: () => {},
    page: await browser.observe(),
    decisions: 0,
    started: performance.now(),
    aux: { fetchFn: async () => new Response(JSON.stringify(reply)) } as object,
  });
  const out = await runPrePerceptionScans(run, new AgentState(), 1, {}, null);
  const done = out && "done" in out ? out.done : null;
  expect(done?.list).toMatchObject({ complete: true, truncated: true });
  expect(done?.extracted).toContain("complete=false");
}, 60_000);
