/** Regressions found by the third audit in `browser_do`, on real Chrome with Jev stubbed. */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { Browser } from "../../src/browser/index.ts";
import { deps } from "../../src/commands/context.ts";
import type { PerceptionRequest } from "../../src/core/types.ts";
import { createMcpServer } from "../../src/mcp/server.ts";
import { closeAllPersistentSessions, enablePersistentMode, executeDo } from "../../src/service/index.ts";
import { liveDriverFor } from "../../src/service/runtime.ts";
import * as session from "../../src/storage/session.ts";
import { readEvents } from "../helpers.ts";
import { isolate } from "../jev.ts";

const SIGN_IN = `<title>Sign in</title><h1>Sign in</h1><form><label>Email<input type="email"></label>
  <label>Password<input type="password"></label><button>Sign in</button></form>`;
let html: string;
let server: Server;
let url: string;
let cleanup: () => Promise<void>;

const reload = (id: string) => (liveDriverFor(id) as Browser).page.reload();

beforeEach(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  ({ cleanup } = isolate());
  enablePersistentMode(true);
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async (request: PerceptionRequest) => ({
        goalDone: 0.99,
        hasBlocker: 0,
        scores: new Map(request.candidates.map((c) => [c.key, 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      }),
    }) as never;
});

afterEach(async () => {
  await closeAllPersistentSessions();
  enablePersistentMode(false);
  await cleanup();
  await new Promise<void>((done) => server.close(() => done()));
});

test("a call after human_done sees the page the person left", async () => {
  html = SIGN_IN;
  const first = await executeDo({ session: "in", url, goal: "Show my orders" });
  expect(first.status).toBe("needs_human");
  html = "<title>Home</title><h1>Welcome back</h1><p>Your orders</p>";
  await reload("in");
  const next = await executeDo({ session: "in", human_done: true });
  expect(next).toMatchObject({ status: "done", title: "Home" });
});

test("a condition the person met passes, and the earlier fail does not stay", async () => {
  html = "<h1>Order</h1><p>Pending</p>";
  const checkpoints = [{ expect: ["text:Approved"], on_fail: "human" as const }];
  const first = await executeDo({ session: "ok", url, goal: "Order", checkpoints });
  expect(first).toMatchObject({ status: "needs_human", verified: false });
  html = "<h1>Order</h1><p>Approved</p>";
  await reload("ok");
  const next = await executeDo({ session: "ok", human_done: true });
  expect(next).toMatchObject({ status: "done", verified: true });
  expect(next.checks?.map((c) => c.verdict)).toEqual(["PASS"]);
});

test("the start of the run log holds no typed value of a stop rule", async () => {
  html = "<h1>Order</h1>";
  const stop_if = [{ when: ["text:Welcome Taro Yamada"], reason: "Taro Yamada is there" }];
  const res = await executeDo({ session: "log", url, goal: "Order", values: { Name: "Taro Yamada" }, stop_if });
  const start = readEvents(res.log as string).find((e) => e.type === "run_start");
  expect(start.stop_if).toEqual([{ when: ["text:Welcome {Name}"], reason: "{Name} is there" }]);
});

test("an error in the call that opened a session names the session", async () => {
  html = "<h1>Order</h1>";
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({}),
      perceive: async () => {
        throw new Error("boom");
      },
    }) as never;
  const mcp = createMcpServer();
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(b), client.connect(a)]);
  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: "browser_do", arguments: args });
    return JSON.parse((res.content as { text: string }[])[0].text);
  };
  const failed = await call({ url, goal: "Order" });
  expect(failed.error).toBe("boom");
  expect(failed.session).toMatch(/^mcp-/);
  expect(session.load(failed.session)).not.toBeNull();
  // Refused before a session is open: there is nothing to close.
  expect(await call({ url, goal: "Order", mode: "readonly" })).not.toHaveProperty("session");
  await client.close();
});
