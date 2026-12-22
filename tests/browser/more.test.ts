import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { loadTask } from "../../research/tasks.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import {
  type Action,
  type ModelCall,
  MutationUncertain,
  type Page,
  type Plan,
  PolicyError,
} from "../../src/core/types.ts";
import { JevPolicy } from "../../src/policies/jev.ts";
import { buildMore } from "../../src/policies/jev-questions.ts";
import { collectScan } from "../../src/scans/collect.ts";
import { type Candidate, compareScan, NONE } from "../../src/scans/compare.ts";
import { loadMore, type MoreChooser } from "../../src/scans/more.ts";
import { ROOT, tmpPath } from "../helpers.ts";
import { ScriptedJev } from "../jev.ts";

let browser: Browser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

/** Chooses the element with Claude's label, as a stand-in for Jev, or always NONE. */
class Control implements MoreChooser {
  calls: ModelCall[] = [];
  asked = 0;
  readonly never: boolean;
  constructor(never = false) {
    this.never = never;
  }
  async more(_page: Page, _plan: Plan, control: string, items: Candidate[]) {
    this.asked += 1;
    if (this.never) return NONE;
    return items.find((item) => item.action.label === control)?.key ?? NONE;
  }
}

const plan = (goal: string): Plan => ({ goal, values: [], attempt: 1 });

async function open(name: string) {
  const task = await loadTask(name);
  browser = await Browser.open(task.startUrl(ROOT));
  return { task, recorder: new Recorder(join(tmpPath(), "run.jsonl")) };
}

test("plan_pages: the comparison goes through every page, then back to the page of the cheapest", async () => {
  const { task, recorder } = await open("plan_pages");
  const b = browser as Browser;
  const more = loadMore(b, new Control(), plan(task.GOAL), "Next page", recorder, 1);
  const { compared, page } = await compareScan(b, new ScriptedJev(), plan(task.GOAL), "lowest", recorder, {
    loadMore: more,
  });
  recorder.close();
  expect(compared).toMatchObject({ stopped: "bottom", pages: 3 });
  expect(compared.best).toMatch(/^Choose Tuff — /);
  expect(page.url).toMatch(/\?page=3$/);
  const click = page.actions.find((a: Action) => a.kind === "click" && a.label === "Choose Tuff");
  await b.act(click, page);
  expect((await task.verify(b)).success).toBe(true);
});

test("collect_button: the collection presses Show more plans until all forty are shown", async () => {
  const { recorder } = await open("collect_button");
  const b = browser as Browser;
  const more = loadMore(b, new Control(), plan("g"), "Show more plans", recorder, 1);
  const { collected, page } = await collectScan(b, new ScriptedJev(), plan("g"), "less than €40", recorder, {
    loadMore: more,
  });
  recorder.close();
  expect(collected).toMatchObject({ matched: 4, seen: 40, pages: 3, stopped: "bottom" });
  expect(page.scroll.y).toBe(0);
});

test("without the control, the scan stops at the bottom with what it has", async () => {
  const { recorder } = await open("collect_button");
  const b = browser as Browser;
  const chooser = new Control(true);
  const more = loadMore(b, chooser, plan("g"), "Show more plans", recorder, 1);
  const { collected } = await collectScan(b, new ScriptedJev(), plan("g"), "less than €40", recorder, {
    loadMore: more,
  });
  recorder.close();
  expect(collected).toMatchObject({ seen: 10, pages: 0, stopped: "bottom" });
  expect(chooser.asked).toBe(1);
});

test("a control choice that is not offered presses nothing; an interrupted press is uncertain", async () => {
  const page = { url: "u", title: "t", text: "", actions: [], scroll: { y: 0, height: 0 }, h: 0 } as Page;
  const item = { kind: "click", label: "Next page", node: 1 } as Action;
  const fake = {
    observe: async () => page,
    fresh: async () => true,
    act: vi.fn(async () => {
      throw new MutationUncertain("click was interrupted");
    }),
    contexts: async () => ({}),
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const pick = (key: string): MoreChooser => ({ calls: [], more: async () => key });
  await expect(
    loadMore(fake, pick("9"), plan("g"), "Next page", recorder, 1)({ ...page, actions: [item] }),
  ).rejects.toThrow(PolicyError);
  expect(fake.act).not.toHaveBeenCalled();
  await expect(
    loadMore(fake, pick("1"), plan("g"), "Next page", recorder, 1)({ ...page, actions: [item] }),
  ).rejects.toThrow(MutationUncertain);
  expect(fake.act).toHaveBeenCalledTimes(1);
  recorder.close();
});

test("the control question offers the elements in view and NONE, and gives Jev the page", async () => {
  const items = [
    { key: "1", action: { kind: "click", label: "Next page", node: 1 } as Action, context: "Page 1 of 4" },
  ];
  const question = buildMore("Next page", items).more as { criteria: Map<string, string> };
  expect([...question.criteria.keys()]).toEqual(["1", NONE]);
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const sent: { body: { state: { page?: unknown } } | null } = { body: null };
  const reply = { answers: { more: { choice: "1", confidence: 0.9, probabilities: { "1": 1, NONE: 0 } } } };
  const policy = new JevPolicy({
    fetch: async (_url, init) => {
      sent.body = JSON.parse(init.body);
      return { status: 200, json: async () => reply };
    },
  });
  const page = { url: "u", title: "t", text: "", actions: [], scroll: { y: 0, height: 0 }, h: 0 } as Page;
  expect(await policy.more(page, plan("g"), "Next page", items)).toBe("1");
  expect(sent.body?.state.page).toBeDefined();
  expect(policy.calls[0].purpose).toBe("more");
});

test("collect_pages: Next page is looked for where the cards end, above a long small print", async () => {
  const { task, recorder } = await open("collect_pages");
  const b = browser as Browser;
  const more = loadMore(b, new Control(), plan(task.GOAL), "Next page", recorder, 1);
  const { collected, page } = await collectScan(b, new ScriptedJev(), plan(task.GOAL), "less than €40", recorder, {
    loadMore: more,
  });
  recorder.close();
  // Forty cards and the six link-list items under them, which are the same on every page.
  expect(collected).toMatchObject({ matched: 4, seen: 46, pages: 3, stopped: "bottom" });
  // The scan went through four pages and came back to the one it started on.
  expect(page.url).toMatch(/collect_pages\.html$/);
  expect(page.scroll.y).toBe(0);
});

test("asked only at the bottom of the page, the control above the small print is still offered", async () => {
  const { task, recorder } = await open("collect_pages");
  const b = browser as Browser;
  const bottomOnly = Object.assign(Object.create(b), { listEnd: undefined }) as Browser;
  const chooser = new Control();
  const more = loadMore(bottomOnly, chooser, plan(task.GOAL), "Next page", recorder, 1);
  const { collected } = await collectScan(bottomOnly, new ScriptedJev(), plan(task.GOAL), "less than €40", recorder, {
    loadMore: more,
  });
  recorder.close();
  expect(collected).toMatchObject({ matched: 4, pages: 3, stopped: "bottom" });
});

test("read-only: the --more control is pressed only when the refusal lets it, and a refusal presses nothing", async () => {
  const { recorder } = await open("collect_button");
  const b = browser as Browser;
  await b.evaluate("window.scrollTo(0, document.body.scrollHeight)");
  const page = await b.observe();
  const rows = () => b.evaluate("document.querySelectorAll('tbody tr').length");
  const before = await rows();
  const deny = (action: Action) => (action.label === "Show more plans" ? "a button outside any form" : null);
  await expect(loadMore(b, new Control(), plan("g"), "Show more plans", recorder, 1, deny)(page)).rejects.toThrow(
    /read-only: a button outside any form; nothing was pressed/,
  );
  expect(await rows()).toBe(before); // nothing was pressed, nothing was loaded
  const allowed = await loadMore(b, new Control(), plan("g"), "Show more plans", recorder, 1, () => null)(page);
  expect(allowed).not.toBeNull();
  expect((allowed as Page).text).not.toBe(page.text); // it was pressed and the page showed more
  recorder.close();
});

test("AJAX pagination collects a 2-item final page and stops when loadMore loops back to page 1", async () => {
  const html = `<!doctype html><body>
    <h1>Product</h1>
    <div id="reviews"></div>
    <script>
      const pages = {
        1: Array.from({ length: 10 }, (_, i) => '<li class="item review-item">Review ' + (i + 1) + '</li>').join(''),
        2: '<li class="item review-item">Review 11</li><li class="item review-item">Review 12</li>',
      };
      const pager = {
        1: '<ul class="items pages-items"><li><button onclick="render(1)">Page 1</button></li><li><button onclick="render(2)">Page 2</button></li><li><button onclick="render(2)">Page Next</button></li></ul>',
        2: '<ul class="items pages-items"><li><button onclick="render(1)">Page Previous</button></li><li><button onclick="render(1)">Page 1</button></li></ul>',
      };
      function render(p) {
        document.getElementById('reviews').innerHTML =
          '<ol class="items review-items">' + pages[p] + '</ol><div class="pages">' + pager[p] + '</div>';
      }
      render(1);
    </script>
  </body>`;
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const b = browser as Browser;
  expect(await b.mainListSigs()).toEqual(["LI|item review-item|<OL|items review-items|"]);
  // Simulates Jev picking Page Next on page 1, then mistakenly picking Page 1 on page 2 (issue #398 loop).
  const choices = ["Page Next", "Page 1", "Page Next", "Page 1"];
  const chooser: MoreChooser = {
    calls: [],
    more: async (_page, _plan, _control, items) => {
      const label = choices.shift();
      return (label && items.find((item) => item.action.label === label)?.key) ?? NONE;
    },
  };
  const collector = {
    calls: [],
    seen: [] as string[],
    async collect(_page: Page, _plan: Plan, _criterion: string, rows: { key: string; text: string }[]) {
      this.seen.push(...rows.map((r) => r.text));
      return new Set(rows.filter((r) => r.text === "Review 11" || r.text === "Review 12").map((r) => r.key));
    },
  };
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const { collected } = await collectScan(b, collector, plan("g"), "final page reviews", recorder, {
    loadMore: loadMore(b, chooser, plan("g"), "Next", recorder, 1),
    maxPages: 10,
  });
  recorder.close();
  // Page 1 has 10 reviews + its 3-item pager (existing ITEMS rule); page 2 adds only the 2 reviews, NOT its 2-item pager.
  expect(collected).toMatchObject({ stopped: "bottom", pages: 1, matched: 2, seen: 15 });
  expect(collected.items).toEqual(["Review 11", "Review 12"]);
  expect(collector.seen).toContain("Review 11");
  expect(collector.seen).toContain("Review 12");
  expect(collector.seen).not.toContain("Page Previous");
});

test("AJAX pagination collects a 1-item final page for div-based lists matching the previous page structure", async () => {
  const html = `<!doctype html><body>
    <div id="list"></div>
    <script>
      const pages = {
        1: '<div class="card">Card 1</div><div class="card">Card 2</div><div class="card">Card 3</div>',
        2: '<div class="card">Card 4</div>',
      };
      function render(p) {
        document.getElementById('list').innerHTML =
          '<div class="grid">' + pages[p] + '</div>' + (p === 1 ? '<button onclick="render(2)">Next</button>' : '');
      }
      render(1);
    </script>
  </body>`;
  browser = await Browser.open(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  const b = browser as Browser;
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const { collected } = await collectScan(b, new ScriptedJev(), plan("g"), "Card 4", recorder, {
    loadMore: loadMore(b, new Control(), plan("g"), "Next", recorder, 1),
  });
  recorder.close();
  expect(collected).toMatchObject({ stopped: "bottom", pages: 1, seen: 4 });
  expect(collected.seenRows).toEqual(["Card 1", "Card 2", "Card 3", "Card 4"]);
});
