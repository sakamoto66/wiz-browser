/** Real headless Chrome E2E test for v3 1-call `browser_do` over MCP (auto-open, values, checks, close: true). */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { Browser } from "../../src/browser/index.ts";
import { deps } from "../../src/commands/context.ts";
import { MutationUncertain, type PerceptionRequest } from "../../src/core/types.ts";
import { createMcpServer } from "../../src/mcp/server.ts";
import { closeAllPersistentSessions, enablePersistentMode, executeDo } from "../../src/service/index.ts";
import * as session from "../../src/storage/session.ts";
import { isolate } from "../jev.ts";

let server: Server;
let baseUrl: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>v3 Shop</title></head><body>
      <h1>Order</h1>
      <label for="coupon">Coupon</label><input id="coupon" type="text" value="">
      <button type="button" onclick="document.getElementById('status').textContent='Total $42.00'">Apply</button>
      <p id="status">Total $50.00</p>
    </body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  ({ cleanup } = isolate());
  enablePersistentMode(true);
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await cleanup();
});

test("1-call browser_do executes with host values, verifies checks, and closes session", async () => {
  deps.policy = () =>
    ({
      name: "v3-stub",
      calls: [],
      config: () => ({ chooser: "v3-stub" }),
      perceive: async (req: PerceptionRequest) => {
        const text = String(req.page.text ?? "");
        const scores = new Map(req.candidates.map((c) => [c.key, 0]));
        if (text.includes("Total $42.00")) {
          return { goalDone: 0.95, hasBlocker: 0, scores, destructive: new Map(), fillValue: null, confidence: 0.95 };
        }
        const coupon = req.candidates.find((c) => c.raw.label === "Coupon");
        const apply = req.candidates.find((c) => c.raw.label === "Apply");
        if (coupon && String(coupon.raw.value ?? "") !== "SAVE8") {
          scores.set(coupon.key, 4);
          return {
            goalDone: 0,
            hasBlocker: 0,
            scores,
            destructive: new Map(),
            fillValue: req.values[0]?.value ?? null,
            confidence: 0.9,
          };
        }
        if (apply) scores.set(apply.key, 4);
        return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue: null, confidence: 0.9 };
      },
    }) as never;

  const serverMcp = createMcpServer();
  const client = new Client({ name: "v3-e2e", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([serverMcp.connect(st), client.connect(ct)]);

  try {
    const res = await client.callTool({
      name: "browser_do",
      arguments: {
        url: baseUrl,
        goal: "Apply the coupon SAVE8",
        values: { Coupon: "SAVE8" },
        checkpoints: [{ expect: ["text:Total $42.00"] }],
        close: true,
      },
    });
    expect(res.isError).not.toBe(true);
    const payload = JSON.parse((res.content as { text: string }[])[0].text);
    expect(payload.status).toBe("done");
    expect(payload.closed).toBe(true);
    expect(session.load(payload.session)).toBeNull();
  } finally {
    await client.close();
    await serverMcp.close();
  }
});

test("an uncertain press is kept on the session: going on is refused, and nothing is pressed again", async () => {
  deps.policy = () =>
    ({
      name: "uncertain-stub",
      calls: [],
      config: () => ({}),
      scoreNoul: async (_state: Record<string, unknown>, items: { key: string }[]) =>
        new Map(items.map((i) => [i.key, i.key === "commit_ok" ? 0.95 : 0])),
      perceive: async (req: PerceptionRequest) => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, c.raw.label === "Apply" ? 4 : 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    }) as never;
  const act = vi.spyOn(Browser.prototype, "act").mockRejectedValue(new MutationUncertain("click was interrupted"));
  const first = await executeDo({ url: baseUrl, goal: "Press Apply" });
  expect(first.status).toBe("uncertain");
  expect(act).toHaveBeenCalledTimes(1);
  await expect(executeDo({ session: first.session, note: "go on" })).rejects.toThrow(/may or may not have happened/);
  expect(act).toHaveBeenCalledTimes(1);
  await executeDo({ session: first.session, restart: true });
  expect(act).toHaveBeenCalledTimes(2);
});
