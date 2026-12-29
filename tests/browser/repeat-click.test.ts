/**
 * Real-Chrome regression test for P1-4: a save button that fires a silent POST without DOM change,
 * followed by opening and closing an unrelated menu, must never be clicked a second time.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { REPEATED_CLICK, runAgent } from "../../src/agent/index.ts";
import { Browser } from "../../src/browser/index.ts";
import { Recorder } from "../../src/core/metrics.ts";
import type { PerceptionResult, Policy } from "../../src/core/types.ts";
import { readEvents, tmpPath } from "../helpers.ts";

let server: Server | undefined;
let browser: Browser | undefined;

afterEach(async () => {
  await browser?.close();
  server?.close();
});

const HTML = `<!doctype html><meta charset=utf-8><title>Order</title><body>
<button onclick="menu.hidden = false">System Messages</button>
<div id="menu" hidden><p>One message</p><button onclick="menu.hidden = true">Close</button></div>
<textarea aria-label="Comment">ready</textarea>
<button onclick="fetch('/comment', { method: 'POST', body: 'ready' })">Submit Comment</button>`;

function scriptedPerceive(labels: string[]): Policy {
  const left = [...labels];
  return {
    name: "scripted",
    calls: [],
    config: () => ({}),
    async perceive(req): Promise<PerceptionResult> {
      const label = left.shift();
      const scores = new Map<string, number>();
      if (label) {
        const cand = req.candidates.find((c) => c.raw.kind === "click" && c.raw.label === label);
        if (!cand) throw new Error(`No click named ${label}`);
        scores.set(cand.key, 4.0);
      }
      return {
        goalDone: label ? 0 : 0.99,
        hasBlocker: 0,
        scores,
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      };
    },
  };
}

test("a refused save is sent once, though a menu was opened and closed before it was chosen again", async () => {
  let saves = 0;
  server = createServer((request, response) => {
    if (request.method === "POST") {
      saves += 1;
      response.writeHead(200, { "content-type": "application/json" }).end('{"error":true}');
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(HTML);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  browser = await Browser.open(`http://127.0.0.1:${(server.address() as AddressInfo).port}/order`);
  const recorder = new Recorder(join(tmpPath(), "run.jsonl"));
  const policy = scriptedPerceive(["Submit Comment", "System Messages", "Close", "Submit Comment"]);

  const result = await runAgent(browser, policy, { goal: "Submit comment", values: [] }, recorder);
  recorder.close();

  expect(result.outcome).toBe("STUCK");
  expect(result.detail).toBe(REPEATED_CLICK);
  expect(saves).toBe(1);
  const events = readEvents(recorder.path);
  expect(events.filter((x) => x.type === "repeat_refused")).toHaveLength(1);
});
