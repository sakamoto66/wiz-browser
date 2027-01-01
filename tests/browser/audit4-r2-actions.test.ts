/** Regressions found by the fourth audit, round 2: what is remembered about a press between `browser_do` calls. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { runAgent } from "../../src/agent/index.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import { closeAllPersistentSessions, enablePersistentMode, executeDo } from "../../src/service/index.ts";
import { type PlaybookSpec, savePlaybook } from "../../src/storage/playbook.ts";
import { inDirectory, tmpPath } from "../helpers.ts";
import { isolate, type Move, ScriptedJev } from "../jev.ts";

let cleanup: () => Promise<void>;
let server: Server;
let url: string;
let sent: string[];
/** Until when the page after an order keeps reloading itself. */
let busy = 0;
let busyFor = 0;

/** "Upvote" sends a request and shows nothing; "Add" shows what it did; the others do nothing. */
const ORDER = `<!doctype html><meta charset=utf-8><title>Shop</title><form method="post" action="/order"><button>Place order</button></form>`;
const WAIT =
  "<!doctype html><title>Processing</title><p>Processing</p><script>setTimeout(() => location.reload(), 30)</script>";
const ICON = `<!doctype html><title>Post</title><button aria-label="Upvote" onclick="fetch('/upvote', { method: 'POST' })"><svg width="24" height="24"><rect width="24" height="24"/></svg></button>`;
const HTML = `<!doctype html><meta charset=utf-8><title>Post</title><p id="n">0</p>
<button onclick="fetch('/upvote', { method: 'POST' })">Upvote</button>
<button onclick="fetch('/add', { method: 'POST' }); n.textContent = Number(n.textContent) + 1">Add</button>
<button>One</button><button>Two</button><button>Three</button>`;

beforeEach(async () => {
  ({ cleanup } = isolate());
  enablePersistentMode(true);
  sent = [];
  busyFor = 0;
  server = createServer((request, response) => {
    if (request.method === "POST") {
      sent.push(String(request.url));
      busy = Date.now() + busyFor;
      if (request.url === "/order") response.writeHead(303, { location: "/ordered" }).end();
      else response.writeHead(200).end();
    } else if (request.url === "/shop" || request.url === "/ordered") {
      const done = request.url === "/ordered" ? "<p>Order placed</p>" : "";
      response.writeHead(200, { "content-type": "text/html" }).end(done && Date.now() < busy ? WAIT : ORDER + done);
    } else if (request.url === "/icon") {
      response.writeHead(200, { "content-type": "text/html" }).end(ICON);
    } else response.writeHead(200, { "content-type": "text/html" }).end(HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterEach(async () => {
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  server.close();
  await cleanup();
});

const press = (...labels: string[]): Move[] => labels.map((label) => ["CLICK", label, null]);

test("a silent request is not sent again by the calls after a stuck guard stopped the run", async () => {
  ScriptedJev.moves = press("Upvote", "One", "Two", "Three");
  const first = await executeDo({ session: "s", url, goal: "Upvote the post" });
  expect(first.status).toBe("stuck");
  expect(sent).toEqual(["/upvote"]);
  // The next call reaches Jev, which wants the button again; so does the one after a call that did something else.
  ScriptedJev.moves = press("Upvote");
  const second = await executeDo({ session: "s", note: "Go on" });
  expect(second.status).toBe("stuck");
  expect(ScriptedJev.moves).toHaveLength(0);
  ScriptedJev.moves = [...press("One"), ["STUCK", null, null]];
  await executeDo({ session: "s", note: "Try One" });
  ScriptedJev.moves = press("Upvote");
  await executeDo({ session: "s", note: "Go on" });
  expect(ScriptedJev.moves).toHaveLength(0);
  expect(sent).toEqual(["/upvote"]);
  // A new attempt is the caller's word that repeating is wanted.
  ScriptedJev.moves = [...press("Upvote"), ["DONE", null, null]];
  await executeDo({ session: "s", restart: true });
  expect(sent).toEqual(["/upvote", "/upvote"]);
});

test("a request press that no stuck guard followed can still be made again in the next call", async () => {
  ScriptedJev.moves = [...press("Add"), ["STUCK", null, null]];
  expect((await executeDo({ session: "s", url, goal: "Add the item" })).status).toBe("stuck");
  ScriptedJev.moves = [...press("Add"), ["DONE", null, null]];
  expect((await executeDo({ session: "s", note: "Add another one" })).status).toBe("done");
  expect(sent).toEqual(["/add", "/add"]);
});

const orderPlaybook = (step: object, rest: object[] = []): PlaybookSpec => ({
  id: "s/order",
  title: "Order",
  status: "draft",
  domains: [],
  start_url: `${url}shop`,
  mode: "normal",
  facts: [],
  params: {},
  steps: [],
  step_specs: [
    { what: "Order", actor: "agent", action: "click", target: "Place order", ...step },
    ...rest,
  ] as PlaybookSpec["step_specs"],
});
const runPlaybook = (spec: PlaybookSpec) =>
  inDirectory(tmpPath(), () => {
    savePlaybook(spec);
    return executeDo({ session: "s", playbook: spec.id, allow_draft: true });
  });
const PLACED = { what: "Placed", actor: "agent", action: "checkpoint", expect: ["text:Order placed"] };

test("an order whose page keeps reloading for a while is neither sent again nor told to Jev as not pressed", async () => {
  // The real quiet time: a shorter one can end between two reloads on a slow machine, on the "Processing" page.
  vi.stubEnv("WIZ_BROWSER_SETTLE_QUIET_MS", "150");
  busyFor = 4_000;
  expect((await runPlaybook(orderPlaybook({}, [PLACED]))).status).toBe("done");
  expect(sent).toEqual(["/order"]);
  ScriptedJev.moves = [...press("Place order"), ["DONE", null, null]];
  await executeDo({ session: "j", url: `${url}shop`, goal: "Place the order" });
  expect(ScriptedJev.states.at(-1)?.history).toEqual([expect.objectContaining({ kind: "click", page_changed: true })]);
  expect(sent).toEqual(["/order", "/order"]);
}, 40_000);

test("a playbook press whose page could not be read is not made again by the next call", async () => {
  busyFor = 15_000;
  await expect(runPlaybook(orderPlaybook({}, [PLACED]))).rejects.toThrow("Page did not settle");
  busy = 0;
  expect((await executeDo({ session: "s" })).status).toBe("done");
  expect(sent).toEqual(["/order"]);
}, 40_000);

test("a press that ends the playbook by `next` is not made again by a call that does not resume", async () => {
  expect((await runPlaybook(orderPlaybook({ next: "$stop" }, [PLACED]))).status).toBe("stopped");
  expect((await executeDo({ session: "s", note: "Go on" })).status).toBe("stopped");
  expect(sent).toEqual(["/order"]);
  expect((await executeDo({ session: "s", resume_stop: true })).status).toBe("done");
  expect(sent).toEqual(["/order"]);
});

test("the same press is not made again when a `stop_if` ended the call before its `next` could", async () => {
  const spec = orderPlaybook({ next: "$stop" }, [PLACED]);
  spec.stop_if = [{ id: "placed", when: ["text:Order placed"] }];
  expect((await runPlaybook(spec)).status).toBe("stopped");
  expect((await executeDo({ session: "s", stop_if: [], resume_stop: true })).status).toBe("done");
  expect(sent).toEqual(["/order"]);
});

test("the icon of a button found by Vision counts as that button", async () => {
  const icon = `<svg width="24" height="24"><rect width="24" height="24"/></svg>`;
  const html = `<!doctype html><title>Post</title><button id="up" aria-label="Upvote">${icon}</button><a href="#x" aria-label="Share">${icon}</a><button id="bare">${icon}</button><div style="cursor:pointer" onclick="1"><b id="card">Card</b> send</div>`;
  const browser = await Browser.open(`data:text/html,${encodeURIComponent(html)}`);
  try {
    const page = await browser.observe();
    const at = async (selector: string) => {
      const [x, y] = await browser.evaluate(
        `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`,
      );
      return (await browser.inspectPoint(x, y)) as { label: string; change: string | null; tag: string };
    };
    expect(page.actions.map((a: { label: string }) => a.label)).toContain("Upvote");
    expect((await at("#up svg")).label).toBe("Upvote");
    expect((await at("a svg")).label).toBe("Share");
    expect((await at("#up")).label).toBe("Upvote");
    expect((await at("#bare svg")).label).toBe("");
    expect((await at("#card")).label).toBe("Card");
  } finally {
    await browser.close();
  }
});

test("a silent request is not sent again through the icon Vision finds", async () => {
  const browser = await Browser.open(`${url}icon`);
  let asked = 0;
  // biome-ignore lint/suspicious/noExplicitAny: a stand-in for Jev with only the parts the loop calls.
  const policy: any = {
    name: "fake",
    calls: [],
    config: () => ({}),
    perceive: async (req: { candidates: { key: string; raw: { label: string } }[] }) => {
      asked += 1;
      const score = (label: string) => (asked === 1 && label === "Upvote" ? 4 : 0);
      return {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, score(c.raw.label)])),
        destructive: new Map(),
        fillValue: null,
        confidence: 1,
      };
    },
    locateBox: async () => {
      const [x, y] = await browser.evaluate(
        "(() => { const r = document.querySelector('svg').getBoundingClientRect(); return [(r.x + r.width / 2) / innerWidth, (r.y + r.height / 2) / innerHeight]; })()",
      );
      return { visible: 1, confidence: 1, box: { left: x, right: x, top: y, bottom: y } };
    },
  };
  try {
    const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
    const result = await runAgent(browser, policy, { goal: "Upvote the post", values: [] }, recorder);
    expect(result.outcome).toBe("STUCK");
    expect(sent).toEqual(["/upvote"]);
  } finally {
    await browser.close();
  }
});
