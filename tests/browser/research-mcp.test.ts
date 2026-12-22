/** Real headless Chrome E2E tests for MCP-only research & WebArena runs (`research/wiz-browser.ts`, `research/webarena-wiz-browser.ts`). */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { readSessions } from "../../research/batch/sessions.ts";
import { startSharedChrome, writeSharedBrowserConfig } from "../../research/batch/shared-browser.ts";
import { loadTask } from "../../research/tasks.ts";
import { acquireResearchWeb, downResearchWeb } from "../../research/web.ts";
import { createWebArenaMcpHooks } from "../../research/webarena-wiz-browser.ts";
import { createResearchMcpHooks } from "../../research/wiz-browser.ts";
import type { HarDocument } from "../../src/browser/har.ts";
import type { Browser } from "../../src/browser/index.ts";
import { createMcpServer, runMcpStdioServer } from "../../src/mcp/server.ts";
import type { McpToolHooks } from "../../src/mcp/tools.ts";
import { closeAllPersistentSessions, enablePersistentMode, executeDo } from "../../src/service/index.ts";
import { liveDriverFor } from "../../src/service/runtime.ts";
import * as session from "../../src/storage/session.ts";
import { processGone, ROOT, readEvents, tmpPath } from "../helpers.ts";
import { isolate, type Move, ScriptedJev } from "../jev.ts";

const HOTEL_FILTER_MOVES: Move[] = [
  ["TYPE_TEXT", "Destination", "Destination"],
  ["CLICK", "Find stays", null],
  ["SELECT", "Design", null],
  ["CLICK", "Free cancellation", null],
  ["CLICK", "View Casa Flora", null],
  ["DONE", null, null],
];

/** One natural-language item: ScriptedJev answers its done verdict MET on DONE. */
const GOAL_ITEMS = [{ id: "goal", what: "Achieve the goal", done_when: "The goal is achieved." }];

/** One predicate item per hotel_filter step, so each becomes done as its move lands. */
const HOTEL_ITEMS = [
  { id: "search", what: "Destination is Lisbon", done_when: "field:Destination=Lisbon" },
  { id: "cat", what: "Category is Design", done_when: "field:Stay category=Design" },
  { id: "free", what: "Free cancellation is on", done_when: "checked:Free cancellation" },
  { id: "open", what: "Casa Flora is open", done_when: "text:Casa Flora" },
];

let cleanup: () => Promise<void>;
let activeServer: Server | null = null;

async function withMcpClient(
  toolHooks: McpToolHooks,
  fn: (call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<void>,
): Promise<void> {
  const server = createMcpServer({ toolHooks });
  const client = new Client({ name: "research-mcp-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const primed = new Set<string>();
  try {
    await fn(async (name, args) => {
      // New MCP sessions always pause at needs_plan first; prime once per session so the
      // checklist-bearing call below is the second call, as in the specified flow.
      const sessionId = typeof args.session === "string" ? args.session : null;
      if (name === "browser_do" && sessionId && args.checklist && !primed.has(sessionId)) {
        primed.add(sessionId);
        const { checklist: _checklist, checklist_edits: _ce, close: _close, ...primeArgs } = args;
        const prime = await client.callTool({ name, arguments: primeArgs });
        expect(prime.isError, `prime ${name} failed: ${JSON.stringify(prime)}`).not.toBe(true);
        const primeBody = JSON.parse((prime.content as { text: string }[])[0].text) as Record<string, unknown>;
        expect(primeBody.status).toBe("needs_plan");
      }
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError, `${name} failed: ${JSON.stringify(res)}`).not.toBe(true);
      return JSON.parse((res.content as { text: string }[])[0].text) as Record<string, unknown>;
    });
  } finally {
    await client.close();
    await server.close();
  }
}

function findRunLogs(home: string): { stamp: string; file: string; path: string }[] {
  const runsDir = join(home, "runs");
  if (!existsSync(runsDir)) return [];
  const entries: { stamp: string; file: string; path: string }[] = [];
  for (const stamp of readdirSync(runsDir).sort()) {
    const dir = join(runsDir, stamp);
    for (const file of readdirSync(dir).sort()) {
      if (file.endsWith(".jsonl")) entries.push({ stamp, file, path: join(dir, file) });
    }
  }
  return entries;
}

beforeEach(() => {
  ({ cleanup } = isolate());
  vi.stubEnv("WIZ_BROWSER_LOG", "");
  enablePersistentMode(true);
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await cleanup();
  if (activeServer) {
    const srv = activeServer;
    activeServer = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("browser_do(..., close: true) via createResearchMcpHooks preserves host goal/url, writes <task>.jsonl, and runs verify()", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;
  ScriptedJev.moves = [...HOTEL_FILTER_MOVES];

  await withMcpClient(createResearchMcpHooks("hotel_filter"), async (call) => {
    const result = await call("browser_do", {
      session: "temp-hotel-1",
      checklist: HOTEL_ITEMS,
      goal: "Custom host goal",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
      close: true,
    });
    expect(result.status).toBe("done");
    expect(result.closed).toBe(true);
    expect("verified" in result).toBe(false);
  });

  const logs = findRunLogs(home);
  expect(logs).toHaveLength(1);
  expect(logs[0].file).toBe("hotel_filter.jsonl");
  const events = readEvents(logs[0].path);
  const start = events.find((e) => e.type === "run_start");
  const end = events.find((e) => e.type === "run_end");
  expect(start?.task).toBe("hotel_filter");
  expect(start?.goal).toBe("Custom host goal");
  expect(end?.status).toBe("done");
  expect(end?.verified).toBe(true);
});

test("browser_session(close) records run_end.verified in <task>.jsonl while hiding verified from host tool response", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;

  await withMcpClient(createResearchMcpHooks("hotel_filter"), async (call) => {
    // Unmet goal -> verified=false in log, omitted from tool response
    ScriptedJev.moves = [["DONE", null, null]];
    const doUnmet = await call("browser_do", {
      session: "two-turn-unmet",
      checklist: GOAL_ITEMS,
      goal: "Unmet attempt",
      url: task.startUrl(ROOT),
    });
    expect(doUnmet.status).toBe("done");
    const closeUnmet = await call("browser_session", {
      action: "close",
      session: "two-turn-unmet",
      status: "done",
    });
    expect(closeUnmet.status).toBe("done");
    expect("verified" in closeUnmet).toBe(false);

    // Met goal -> verified=true in log, omitted from tool response
    ScriptedJev.moves = [...HOTEL_FILTER_MOVES];
    await call("browser_do", {
      session: "two-turn-met",
      checklist: HOTEL_ITEMS,
      goal: "Met attempt",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
    });
    const closeMet = await call("browser_session", {
      action: "close",
      session: "two-turn-met",
      status: "done",
    });
    expect(closeMet.status).toBe("done");
    expect("verified" in closeMet).toBe(false);

    const sessions = readSessions(home, "hotel_filter");
    expect(sessions).toHaveLength(2);
    expect(sessions.find((s) => s.log === doUnmet.log)?.verified).toBe(false);
    expect(sessions.find((s) => s.log === closeMet.log)?.verified).toBe(true);
  });

  const logs = findRunLogs(home);
  expect(logs.map((l) => l.file)).toEqual(["hotel_filter.jsonl", "hotel_filter.jsonl"]);
});

test("multiple sessions in one MCP server record sequential hotel_filter.jsonl files with [false, true]", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;

  await withMcpClient(createResearchMcpHooks("hotel_filter"), async (call) => {
    ScriptedJev.moves = [["DONE", null, null]];
    const first = await call("browser_do", {
      session: "s1",
      checklist: GOAL_ITEMS,
      goal: "First session",
      url: task.startUrl(ROOT),
    });
    await call("browser_session", { action: "close", session: "s1", status: "done" });

    ScriptedJev.moves = [...HOTEL_FILTER_MOVES];
    const second = await call("browser_do", {
      session: "s2",
      checklist: HOTEL_ITEMS,
      goal: "Second session",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
      close: true,
    });
    expect(second.closed).toBe(true);

    const sessions = readSessions(home, "hotel_filter");
    expect(sessions).toHaveLength(2);
    expect(sessions.find((s) => s.log === first.log)?.verified).toBe(false);
    expect(sessions.find((s) => s.log === second.log)?.verified).toBe(true);
  });

  const logs = findRunLogs(home);
  expect(logs).toHaveLength(2);
  expect(logs.every((l) => l.file === "hotel_filter.jsonl")).toBe(true);
});

test("research/wiz-browser.ts mcp runs cleanly over stdio with WIZ_BROWSER_TASK set", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["research/wiz-browser.ts", "mcp"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WIZ_BROWSER_HOME: process.env.WIZ_BROWSER_HOME ?? "",
      WIZ_BROWSER_TASK: "hotel_filter",
      TYPESAFE_API_KEY: "",
      CLOUDFLARE_API_TOKEN: "",
      VITEST: "1",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "research-stdio-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("browser_do");
    const sessions = await client.callTool({ name: "browser_session", arguments: { action: "list" } });
    expect(sessions.isError).not.toBe(true);
  } finally {
    await client.close();
  }
});

test("createWebArenaMcpHooks attaches preAuthenticate, HAR recording, and wiz-browser.jsonl while keeping host goal/url", async () => {
  const seenHeaders: Array<{ url: string; authHeader?: string; cookie?: string }> = [];
  activeServer = createServer((req, res) => {
    const url = req.url ?? "/";
    seenHeaders.push({
      url,
      authHeader: typeof req.headers["x-test-auto-login"] === "string" ? req.headers["x-test-auto-login"] : undefined,
      cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    });
    if (url === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "wa_auth=ok; Path=/",
      });
      res.end("<h1>Pre-auth</h1>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>WA Task</title></head><body><p id=\"s\">Ready</p><button onclick=\"document.getElementById('s').textContent='Done'\">Finish</button></body></html>",
    );
  });
  await new Promise<void>((resolve) => activeServer?.listen(0, "127.0.0.1", resolve));
  const { port } = activeServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const waRoot = tmpPath();
  const outDir = join(waRoot, "out");
  mkdirSync(waRoot, { recursive: true });
  const datasetPath = join(waRoot, "dataset.json");
  const configPath = join(waRoot, "config.json");
  writeFileSync(
    datasetPath,
    JSON.stringify([
      {
        task_id: 108,
        sites: ["reddit"],
        start_urls: ["__REDDIT__/task"],
        intent: "Default dataset intent",
        intent_template_id: 1,
        eval: [],
      },
    ]),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      environments: {
        reddit: {
          urls: [baseUrl],
          use_header_login: false,
          extra: { auto_login_header: { name: "x-test-auto-login", value: "secret-user" } },
        },
      },
    }),
  );
  vi.stubEnv("WEBARENA_DATASET", datasetPath);
  vi.stubEnv("WEBARENA_CONFIG", configPath);

  ScriptedJev.moves = [
    ["CLICK", "Finish", null],
    ["DONE", null, null],
  ];

  await withMcpClient(createWebArenaMcpHooks("108", outDir), async (call) => {
    const result = await call("browser_do", {
      session: "wa-mcp-1",
      checklist: GOAL_ITEMS,
      url: `${baseUrl}task`,
      goal: "Custom WA goal",
      close: true,
    });
    expect(result.status).toBe("done");
    expect(result.closed).toBe(true);
  });

  const taskDir = join(outDir, "108");
  const logPath = join(taskDir, "wiz-browser.jsonl");
  const harFiles = readdirSync(taskDir).filter((name) => /^network-[^/]+\.har$/.test(name));
  const canonicalHarPath = join(taskDir, "network.har");
  expect(existsSync(logPath)).toBe(true);
  expect(harFiles).toHaveLength(1);
  expect(existsSync(canonicalHarPath)).toBe(true);
  expect(statSync(canonicalHarPath).mode & 0o777).toBe(0o600);
  const harPath = join(taskDir, harFiles[0]);

  const events = readEvents(logPath);
  const start = events.find((e) => e.type === "run_start");
  const end = events.find((e) => e.type === "run_end");
  expect(start?.task).toBe("webarena_108");
  expect(start?.goal).toBe("Custom WA goal");
  expect(end?.status).toBe("done");

  const har = JSON.parse(readFileSync(harPath, "utf8")) as HarDocument;
  expect(har.log.entries.some((entry) => entry.request.url.includes("/task"))).toBe(true);
  expect(JSON.stringify(har)).not.toContain("secret-user");

  const authHit = seenHeaders.find((h) => h.url === "/");
  const taskHit = seenHeaders.find((h) => h.url === "/task");
  expect(authHit?.authHeader).toBe("secret-user");
  expect(taskHit?.cookie).toContain("wa_auth=ok");
});

async function driveStdioMcp(
  toolHooks: McpToolHooks | undefined,
  fn: (
    call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
    shutdownAndEmitSigterm: () => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  let buf = "";
  fakeOut.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry?.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else entry?.resolve(msg.result);
      }
    }
  });
  let nextId = 1;
  const request = (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  };
  const notify = (method: string, params?: Record<string, unknown>) => {
    fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  };
  const running = runMcpStdioServer({ toolHooks, stdin: fakeIn, stdout: fakeOut });
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "stdio-driver", version: "1.0.0" },
  });
  notify("notifications/initialized");
  let closed = false;
  const shutdownAndEmitSigterm = async () => {
    if (closed) return;
    closed = true;
    fakeIn.end();
    await new Promise((r) => setTimeout(r, 20));
    process.emit("SIGTERM", "SIGTERM");
    await running;
  };
  try {
    const callOnce = async (name: string, args: Record<string, unknown>) => {
      const res = (await request("tools/call", { name, arguments: args })) as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      expect(res.isError, `${name} failed: ${JSON.stringify(res)}`).not.toBe(true);
      return JSON.parse(res.content[0].text) as Record<string, unknown>;
    };
    const primed = new Set<string>();
    await fn(async (name, args) => {
      const sessionId = typeof args.session === "string" ? args.session : null;
      if (name === "browser_do" && sessionId && args.checklist && !primed.has(sessionId)) {
        primed.add(sessionId);
        const { checklist: _checklist, checklist_edits: _ce, close: _close, ...primeArgs } = args;
        const primeBody = await callOnce(name, primeArgs);
        expect(primeBody.status).toBe("needs_plan");
      }
      return callOnce(name, args);
    }, shutdownAndEmitSigterm);
  } finally {
    await shutdownAndEmitSigterm();
  }
}

test("MCP-exit fallback closes open sessions with research verify() even when SIGTERM arrives mid-shutdown", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;
  ScriptedJev.moves = [...HOTEL_FILTER_MOVES];

  let pid = 0;
  await driveStdioMcp(createResearchMcpHooks("hotel_filter"), async (call, shutdownAndEmitSigterm) => {
    const res = await call("browser_do", {
      session: "mcp-exit-research",
      checklist: HOTEL_ITEMS,
      goal: "Custom host goal",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
    });
    expect(res.status).toBe("done");
    session.use("mcp-exit-research");
    pid = Number(session.load()?.pid);
    expect(pid).toBeGreaterThan(0);

    await shutdownAndEmitSigterm();
  });

  await processGone(pid);
  session.use("mcp-exit-research");
  expect(session.load()).toBeNull();
  const logs = findRunLogs(home);
  expect(logs).toHaveLength(1);
  const end = readEvents(logs[0].path).find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(true);
});

test("MCP-exit fallback without verify hooks records status=shutdown and verified=null", async () => {
  ScriptedJev.moves = [["DONE", null, null]];
  let pid = 0;
  let logPath = "";

  await driveStdioMcp(undefined, async (call, shutdownAndEmitSigterm) => {
    const res = await call("browser_do", {
      session: "mcp-exit-plain",
      checklist: GOAL_ITEMS,
      goal: "Open page",
      url: "data:text/html,<title>Plain</title><p>Hello</p>",
    });
    expect(res.status).toBe("done");
    logPath = String(res.log);
    session.use("mcp-exit-plain");
    pid = Number(session.load()?.pid);
    expect(pid).toBeGreaterThan(0);

    await shutdownAndEmitSigterm();
  });

  await processGone(pid);
  session.use("mcp-exit-plain");
  expect(session.load()).toBeNull();
  const end = readEvents(logPath).find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(null);
});

test("MCP-exit fallback flushes WebArena HAR and materializes canonical network.har (0600)", async () => {
  activeServer = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "wa_auth=ok; Path=/" });
      res.end("<h1>Pre-auth</h1>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>WA</title></head><body><button onclick=\"this.textContent='Done'\">Finish</button></body></html>",
    );
  });
  await new Promise<void>((resolve) => activeServer?.listen(0, "127.0.0.1", resolve));
  const { port } = activeServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const waRoot = tmpPath();
  const outDir = join(waRoot, "out");
  mkdirSync(waRoot, { recursive: true });
  const datasetPath = join(waRoot, "dataset.json");
  const configPath = join(waRoot, "config.json");
  writeFileSync(
    datasetPath,
    JSON.stringify([
      {
        task_id: 109,
        sites: ["reddit"],
        start_urls: ["__REDDIT__/task"],
        intent: "Fallback WA",
        intent_template_id: 1,
        eval: [],
      },
    ]),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      environments: {
        reddit: {
          urls: [baseUrl],
          use_header_login: false,
          extra: { auto_login_header: { name: "x-test-auto-login", value: "secret-user" } },
        },
      },
    }),
  );
  vi.stubEnv("WEBARENA_DATASET", datasetPath);
  vi.stubEnv("WEBARENA_CONFIG", configPath);

  ScriptedJev.moves = [
    ["CLICK", "Finish", null],
    ["DONE", null, null],
  ];

  let pid = 0;
  await driveStdioMcp(createWebArenaMcpHooks("109", outDir), async (call, shutdownAndEmitSigterm) => {
    const res = await call("browser_do", {
      session: "mcp-exit-wa",
      checklist: GOAL_ITEMS,
      url: `${baseUrl}task`,
      goal: "Fallback WA goal",
    });
    expect(res.status).toBe("done");
    session.use("mcp-exit-wa");
    pid = Number(session.load()?.pid);
    await shutdownAndEmitSigterm();
  });

  await processGone(pid);
  session.use("mcp-exit-wa");
  expect(session.load()).toBeNull();
  const taskDir = join(outDir, "109");
  const end = readEvents(join(taskDir, "wiz-browser.jsonl")).find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.har_entries).toBeGreaterThan(0);

  const perRunHars = readdirSync(taskDir).filter((name) => /^network-[^/]+\.har$/.test(name));
  const canonicalHar = join(taskDir, "network.har");
  expect(perRunHars).toHaveLength(1);
  expect(existsSync(canonicalHar)).toBe(true);
  expect(statSync(canonicalHar).mode & 0o777).toBe(0o600);
  const harText = readFileSync(canonicalHar, "utf8");
  expect(harText).toContain("/task");
  expect(harText).not.toContain("secret-user");
});

test("popup self-close during session logs page_closed (remaining_tabs: 1) without skipping research verify() on MCP exit", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;
  ScriptedJev.moves = [...HOTEL_FILTER_MOVES];

  let pid = 0;
  await driveStdioMcp(createResearchMcpHooks("hotel_filter"), async (call, shutdownAndEmitSigterm) => {
    const res = await call("browser_do", {
      session: "mcp-exit-popup",
      checklist: HOTEL_ITEMS,
      goal: "Custom host goal",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
    });
    expect(res.status).toBe("done");
    session.use("mcp-exit-popup");
    pid = Number(session.load()?.pid);

    const driver = liveDriverFor("mcp-exit-popup") as Browser;
    const popup = await driver.context.newPage();
    await popup.goto("data:text/html,<title>popup</title>pop");
    await popup.close();
    await vi.waitFor(() => {
      const events = readEvents(String(res.log));
      expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 1)).toBe(true);
    });

    await shutdownAndEmitSigterm();
  });

  await processGone(pid);
  const logs = findRunLogs(home);
  expect(logs).toHaveLength(1);
  const events = readEvents(logs[0].path);
  expect(events.some((e) => e.type === "page_closed" && e.remaining_tabs === 1)).toBe(true);
  const end = events.find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.verified).toBe(true);
});

test("real StdioClientTransport subprocess (research/wiz-browser.ts mcp) closes open session with status=shutdown on client.close()", async () => {
  const task = await loadTask("hotel_filter");
  const home = process.env.WIZ_BROWSER_HOME as string;
  enablePersistentMode(false);
  ScriptedJev.moves = [...HOTEL_FILTER_MOVES];
  const doRes = await executeDo(
    {
      session: "stdio-subproc",
      checklist: HOTEL_ITEMS,
      goal: "Filter hotels",
      url: task.startUrl(ROOT),
      values: { Destination: "Lisbon" },
    },
    { task: "hotel_filter" },
  );
  const pid = Number(session.load("stdio-subproc")?.pid);
  expect(pid).toBeGreaterThan(0);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["research/wiz-browser.ts", "mcp"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WIZ_BROWSER_HOME: home,
      WIZ_BROWSER_TASK: "hotel_filter",
      TYPESAFE_API_KEY: "",
      CLOUDFLARE_API_TOKEN: "",
      VITEST: "1",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-fallback-client", version: "1.0.0" });
  await client.connect(transport);
  try {
    // browser_read attaches the live driver in the subprocess without invoking Jev.
    const readRes = await client.callTool({
      name: "browser_read",
      arguments: { session: "stdio-subproc", mode: "summary" },
    });
    expect(readRes.isError).not.toBe(true);
  } finally {
    await client.close();
  }

  await processGone(pid);
  expect(session.load("stdio-subproc")).toBeNull();
  const end = readEvents(String(doRes.log)).find((e) => e.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(true);
});

test("browser_do(close: true) releases existing research_web lease when closing the session", async () => {
  const task = await loadTask("hotel_filter");
  const isolatedWebRoot = tmpPath();
  mkdirSync(isolatedWebRoot, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(isolatedWebRoot);
  const lease = await acquireResearchWeb(isolatedWebRoot);
  try {
    enablePersistentMode(false);
    ScriptedJev.moves = [["ESCALATE", null, null]];
    await executeDo(
      {
        session: "lease-do-close",
        goal: "Filter hotels",
        url: task.startUrl(ROOT),
        values: { Destination: "Lisbon" },
      },
      { task: "hotel_filter", meta: { research_web: { pid: lease.pid, base: lease.base } } },
    );
    expect(existsSync(join(isolatedWebRoot, "runs", "research-web", "server.json"))).toBe(true);

    enablePersistentMode(true);
    ScriptedJev.moves = [...HOTEL_FILTER_MOVES];
    await withMcpClient(createResearchMcpHooks("hotel_filter"), async (call) => {
      const res = await call("browser_do", {
        session: "lease-do-close",
        checklist: HOTEL_ITEMS,
        goal: "Filter hotels",
        close: true,
      });
      expect(res.status).toBe("done");
      expect(res.closed).toBe(true);
    });

    await processGone(lease.pid);
    expect(session.load("lease-do-close")).toBeNull();
    expect(existsSync(join(isolatedWebRoot, "runs", "research-web", "server.json"))).toBe(false);
  } finally {
    await downResearchWeb(isolatedWebRoot).catch(() => {});
  }
});

test("research_web lease is released at most once even when browser_do(close: true) >500ms overlaps MCP shutdown", async () => {
  const task = await loadTask("hotel_filter");
  const isolatedWebRoot = tmpPath();
  mkdirSync(isolatedWebRoot, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(isolatedWebRoot);
  const lease1 = await acquireResearchWeb(isolatedWebRoot);
  const lease2 = await acquireResearchWeb(isolatedWebRoot);
  try {
    enablePersistentMode(false);
    ScriptedJev.moves = [["ESCALATE", null, null]];
    await executeDo(
      {
        session: "lease-race",
        goal: "Filter hotels",
        url: task.startUrl(ROOT),
        values: { Destination: "Lisbon" },
      },
      { task: "hotel_filter", meta: { research_web: { pid: lease1.pid, base: lease1.base } } },
    );
    const serverStatePath = join(isolatedWebRoot, "runs", "research-web", "server.json");
    expect(JSON.parse(readFileSync(serverStatePath, "utf8")).leases).toBe(2);

    enablePersistentMode(true);
    const fakeIn = new PassThrough();
    const fakeOut = new PassThrough();
    let buf = "";
    const responses: Array<{ id?: number }> = [];
    fakeOut.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) responses.push(JSON.parse(line));
      }
    });

    const baseHooks = createResearchMcpHooks("hotel_filter");
    let doEntered = false;
    const running = runMcpStdioServer({
      stdin: fakeIn,
      stdout: fakeOut,
      toolHooks: {
        ...baseHooks,
        async beforeTool(name, args) {
          if (name === "browser_do") doEntered = true;
          if (!baseHooks.beforeTool) return { args };
          return baseHooks.beforeTool(name, args);
        },
      },
    });
    fakeIn.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1.0.0" } },
      })}\n`,
    );
    await vi.waitFor(() => expect(responses.some((r) => r.id === 1)).toBe(true));
    fakeIn.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const { deps } = await import("../../src/commands/context.ts");
    const realPolicyFactory = deps.policy;
    deps.policy = () => {
      const p = realPolicyFactory();
      const origFn = p.choose.bind(p);
      p.choose = async (...args) => {
        await new Promise((r) => setTimeout(r, 650));
        return origFn(...args);
      };
      return p;
    };

    try {
      ScriptedJev.moves = [...HOTEL_FILTER_MOVES];
      fakeIn.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "browser_do",
            arguments: { session: "lease-race", goal: "Finish", close: true },
          },
        })}\n`,
      );
      await vi.waitFor(() => expect(doEntered).toBe(true));
      await new Promise((r) => setTimeout(r, 50));
      fakeIn.end();
      await running;
    } finally {
      deps.policy = realPolicyFactory;
    }

    expect(session.load("lease-race")).toBeNull();
    // Only lease1 was released (1 time, not 2), so lease2 still keeps leases === 1.
    expect(JSON.parse(readFileSync(serverStatePath, "utf8")).leases).toBe(1);
    await lease2.release();
    await processGone(lease1.pid);
    expect(existsSync(serverStatePath)).toBe(false);
  } finally {
    await downResearchWeb(isolatedWebRoot).catch(() => {});
  }
});

test("WebArena two-turn MCP close, continuing do(close: true), and startup-failure stale-HAR protection", async () => {
  activeServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>WA</title></head><body><button onclick=\"this.textContent='Ok'\">Go</button></body></html>",
    );
  });
  await new Promise<void>((resolve) => activeServer?.listen(0, "127.0.0.1", resolve));
  const { port } = activeServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const waRoot = tmpPath();
  const outDir = join(waRoot, "out");
  mkdirSync(waRoot, { recursive: true });
  const datasetPath = join(waRoot, "dataset.json");
  const configPath = join(waRoot, "config.json");
  writeFileSync(
    datasetPath,
    JSON.stringify([
      {
        task_id: 110,
        sites: ["reddit"],
        start_urls: ["__REDDIT__/task"],
        intent: "Two-turn WA",
        intent_template_id: 1,
        eval: [],
      },
    ]),
  );
  writeFileSync(configPath, JSON.stringify({ environments: { reddit: { urls: [baseUrl], use_header_login: false } } }));
  vi.stubEnv("WEBARENA_DATASET", datasetPath);
  vi.stubEnv("WEBARENA_CONFIG", configPath);

  const taskDir = join(outDir, "110");
  const canonicalHar = join(taskDir, "network.har");

  // 1. Two-turn: browser_do (no close) -> browser_session(close) materializes canonical HAR (0600).
  ScriptedJev.moves = [["DONE", null, null]];
  await withMcpClient(createWebArenaMcpHooks("110", outDir), async (call) => {
    const r1 = await call("browser_do", {
      session: "wa-two-turn",
      checklist: GOAL_ITEMS,
      url: `${baseUrl}task`,
      goal: "Start",
    });
    expect(r1.status).toBe("done");
    expect(existsSync(canonicalHar)).toBe(false);
    const closed = await call("browser_session", { action: "close", session: "wa-two-turn", status: "done" });
    expect(closed.status).toBe("done");
  });
  expect(existsSync(canonicalHar)).toBe(true);
  expect(statSync(canonicalHar).mode & 0o777).toBe(0o600);

  // 2. Continuing existing session with browser_do(close: true) materializes newer HAR (0600).
  writeFileSync(canonicalHar, "older-canonical");
  ScriptedJev.moves = [
    ["ESCALATE", null, null],
    ["DONE", null, null],
  ];
  await withMcpClient(createWebArenaMcpHooks("110", outDir), async (call) => {
    const r1 = await call("browser_do", {
      session: "wa-resume-close",
      checklist: GOAL_ITEMS,
      url: `${baseUrl}task`,
      goal: "Part 1",
    });
    expect(r1.status).toBe("escalate");
    const r2 = await call("browser_do", { session: "wa-resume-close", goal: "Part 2", close: true });
    expect(r2.status).toBe("done");
    expect(r2.closed).toBe(true);
  });
  expect(readFileSync(canonicalHar, "utf8")).not.toBe("older-canonical");
  expect(statSync(canonicalHar).mode & 0o777).toBe(0o600);

  // 3. Failed new-session browser_do(close: true) before recording does NOT overwrite canonical HAR with stale HAR.
  writeFileSync(canonicalHar, "preserve-me");
  writeFileSync(join(taskDir, "network-20990101T000000-000-abcdef.har"), "stale-har-should-not-win");
  const server = createMcpServer({ toolHooks: createWebArenaMcpHooks("110", outDir) });
  const client = new Client({ name: "wa-fail-client", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    vi.stubEnv("TYPESAFE_API_KEY", "");
    const failed = await client.callTool({
      name: "browser_do",
      arguments: { session: "wa-fail-new", url: `${baseUrl}task`, goal: "Fail startup", close: true },
    });
    expect(failed.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
  expect(readFileSync(canonicalHar, "utf8")).toBe("preserve-me");
});

test("createWebArenaMcpHooks restores preAuthenticate storageState on shared-browser without leaking header to HAR", async () => {
  const seenHeaders: Array<{ url: string; authHeader?: string; cookie?: string }> = [];
  activeServer = createServer((req, res) => {
    const url = req.url ?? "/";
    seenHeaders.push({
      url,
      authHeader: typeof req.headers["x-test-auto-login"] === "string" ? req.headers["x-test-auto-login"] : undefined,
      cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
    });
    if (url === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "wa_shared=ok; Path=/",
      });
      res.end("<h1>Pre-auth</h1>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><head><title>WA Shared</title></head><body><p id=\"s\">Ready</p><button onclick=\"document.getElementById('s').textContent='Done'\">Finish</button></body></html>",
    );
  });
  await new Promise<void>((resolve) => activeServer?.listen(0, "127.0.0.1", resolve));
  const { port } = activeServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}/`;

  const waRoot = tmpPath();
  const outDir = join(waRoot, "out");
  mkdirSync(waRoot, { recursive: true });
  const datasetPath = join(waRoot, "dataset.json");
  const configPath = join(waRoot, "config.json");
  writeFileSync(
    datasetPath,
    JSON.stringify([
      {
        task_id: 111,
        sites: ["reddit"],
        start_urls: ["__REDDIT__/task"],
        intent: "Shared browser pre-auth",
        intent_template_id: 1,
        eval: [],
      },
    ]),
  );
  writeFileSync(
    configPath,
    JSON.stringify({
      environments: {
        reddit: {
          urls: [baseUrl],
          use_header_login: false,
          extra: { auto_login_header: { name: "x-test-auto-login", value: "secret-shared" } },
        },
      },
    }),
  );
  vi.stubEnv("WEBARENA_DATASET", datasetPath);
  vi.stubEnv("WEBARENA_CONFIG", configPath);

  const shared = await startSharedChrome();
  try {
    writeSharedBrowserConfig(process.env.WIZ_BROWSER_HOME ?? "", shared.url);
    ScriptedJev.moves = [
      ["CLICK", "Finish", null],
      ["DONE", null, null],
    ];
    await withMcpClient(createWebArenaMcpHooks("111", outDir), async (call) => {
      const result = await call("browser_do", {
        session: "wa-shared-1",
        browser: "shared-browser",
        checklist: GOAL_ITEMS,
        url: `${baseUrl}task`,
        goal: "Shared WA goal",
        close: true,
      });
      expect(result.status).toBe("done");
      expect(result.closed).toBe(true);
    });
  } finally {
    await shared.stop();
  }

  const taskDir = join(outDir, "111");
  const canonicalHarPath = join(taskDir, "network.har");
  expect(existsSync(canonicalHarPath)).toBe(true);
  const har = JSON.parse(readFileSync(canonicalHarPath, "utf8")) as HarDocument;
  expect(har.log.entries.some((entry) => entry.request.url.includes("/task"))).toBe(true);
  expect(JSON.stringify(har)).not.toContain("secret-shared");

  const authHit = seenHeaders.find((h) => h.url === "/");
  const taskHit = seenHeaders.find((h) => h.url === "/task");
  expect(authHit?.authHeader).toBe("secret-shared");
  expect(taskHit?.cookie).toContain("wa_shared=ok");
});
