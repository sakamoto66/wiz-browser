/** Unit tests for the wiz-browser MCP server (7 tools, schemas, compact formatting, JSON-RPC round-trip). */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, test, vi } from "vitest";
import { Browser } from "../src/browser/index.ts";
import { deps } from "../src/commands/context.ts";
import { sleep } from "../src/core/format.ts";
import { Decision } from "../src/core/types.ts";
import * as engines from "../src/engines/index.ts";
import { compactJson } from "../src/mcp/format.ts";
import { createMcpServer, newMcpSessionId, runMcpStdioServer } from "../src/mcp/server.ts";
import { MCP_TOOLS, type McpToolHooks, SERVER_INSTRUCTIONS } from "../src/mcp/tools.ts";
import {
  closeAllPersistentSessions,
  enablePersistentMode,
  executeDo,
  executeRead,
  executeSession,
  stopAllActiveRecordings,
} from "../src/service/index.ts";
import { acquirePersistentLock } from "../src/service/runtime.ts";
import * as session from "../src/storage/session.ts";
import { fileFor } from "../src/storage/session-paths.ts";
import { readEvents, tmpPath } from "./helpers.ts";

afterEach(async () => {
  enablePersistentMode(false);
  await stopAllActiveRecordings();
  await closeAllPersistentSessions();
});

test("MCP server exposes exactly 7 compact browser_* tools and concise instructions", async () => {
  const server = createMcpServer();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      "browser_do",
      "browser_read",
      "browser_act",
      "browser_verify",
      "browser_inspect",
      "browser_playbook",
      "browser_session",
    ]);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(1550);
    expect(SERVER_INSTRUCTIONS).toContain("checklist_edits");
    expect(SERVER_INSTRUCTIONS).not.toContain("resume: true");
    expect(SERVER_INSTRUCTIONS).toContain("allow_draft");
    // The checklist schema is part of browser_do now; keep the whole tool list compact without it.
    // download_dir has no other way in since the CLI's `do` was removed.
    expect(JSON.stringify(MCP_TOOLS).length).toBeLessThan(11900);
    const playbookDesc = listed.tools.find((t) => t.name === "browser_playbook")?.description ?? "";
    expect(playbookDesc).toContain("record_start");
    expect(playbookDesc).toContain("allow_draft");
    expect(playbookDesc).toContain("approve");
    const doProps = listed.tools.find((t) => t.name === "browser_do")?.inputSchema.properties as Record<
      string,
      { type?: string }
    >;
    expect(doProps?.screenshots?.type).toBe("boolean");
    expect(doProps?.har?.type).toBe("boolean");
    expect(doProps?.checklist?.type).toBe("array");
    expect(doProps?.checklist_edits?.type).toBe("object");
    expect(doProps?.completed_items?.type).toBe("array");
    for (const legacy of ["steps", "expect", "list_mode", "items", "item_edits"])
      expect(doProps).not.toHaveProperty(legacy);

    // Call browser_playbook(save -> list -> approve) over live MCP JSON-RPC
    const saved = await client.callTool({
      name: "browser_playbook",
      arguments: {
        action: "save",
        id: "mcp/demo",
        scope: "user",
        title: "MCP Demo",
        start_url: "https://demo.test/",
        steps: ["Click Start"],
      },
    });
    expect(saved.isError).not.toBe(true);
    const savedPayload = JSON.parse((saved.content as { text: string }[])[0].text);
    expect(savedPayload.playbook.status).toBe("draft");

    const approved = await client.callTool({
      name: "browser_playbook",
      arguments: { action: "approve", id: "mcp/demo" },
    });
    expect(JSON.parse((approved.content as { text: string }[])[0].text).playbook.status).toBe("approved");

    const listedPb = await client.callTool({
      name: "browser_playbook",
      arguments: { action: "list" },
    });
    const listPayload = JSON.parse((listedPb.content as { text: string }[])[0].text);
    expect(listPayload.playbooks.some((p: { id: string }) => p.id === "mcp/demo")).toBe(true);

    // Call browser_session(list) & error path
    const sessions = await client.callTool({
      name: "browser_session",
      arguments: { action: "list" },
    });
    expect(sessions.isError).not.toBe(true);

    const err = await client.callTool({
      name: "browser_playbook",
      arguments: { action: "get", id: "nonexistent/id" },
    });
    expect(err.isError).toBe(true);
    expect((err.content as { text: string }[])[0].text).toContain("Playbook not found");

    // Verify on-demand MCP prompt `teach_playbook`
    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toContain("teach_playbook");
    const teachPrompt = await client.getPrompt({
      name: "teach_playbook",
      arguments: { source: "record", id: "demo/flow" },
    });
    expect(teachPrompt.messages[0]?.content).toMatchObject({
      type: "text",
      text: expect.stringContaining("record_start"),
    });

    // Exercise dispatch error paths for remaining MCP tools (no active session / unknown tool)
    for (const [name, args] of [
      ["browser_do", { goal: "Missing url" }],
      ["browser_read", { mode: "summary" }],
      ["browser_act", { action: "wait" }],
      ["browser_verify", { checks: ["text:OK"] }],
      ["browser_inspect", { what: "tabs" }],
      ["unknown_tool", {}],
    ] as const) {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError, name).toBe(true);
    }

    // Exercise session profile_list / auth_list / close already_closed, and reject internal close statuses
    for (const action of ["profile_list", "auth_list"] as const) {
      const res = await client.callTool({ name: "browser_session", arguments: { action } });
      expect(res.isError, action).not.toBe(true);
    }
    const missingClose = await client.callTool({ name: "browser_session", arguments: { action: "close" } });
    expect(missingClose.isError).toBe(true);
    expect((missingClose.content as { text: string }[])[0].text).toContain("`session` is required");
    const alreadyClosed = await client.callTool({
      name: "browser_session",
      arguments: { action: "close", session: "missing-session" },
    });
    expect(alreadyClosed.isError).not.toBe(true);

    for (const internalStatus of ["shutdown", "closed_by_page"]) {
      const rejected = await client.callTool({
        name: "browser_session",
        arguments: { action: "close", session: "missing-session", status: internalStatus },
      });
      expect(rejected.isError, internalStatus).toBe(true);
      expect((rejected.content as { text: string }[])[0].text).toContain("Invalid close status");
    }

    // Enforce boolean-only `har` and `screenshots` on MCP client inputs
    const badHar = await client.callTool({
      name: "browser_do",
      arguments: { goal: "x", url: "https://example.test", har: "/tmp/evil.har" },
    });
    expect(badHar.isError).toBe(true);
    expect((badHar.content as { text: string }[])[0].text).toContain("`har` must be a boolean");

    const badShots = await client.callTool({
      name: "browser_do",
      arguments: { goal: "x", url: "https://example.test", screenshots: "yes" },
    });
    expect(badShots.isError).toBe(true);
    expect((badShots.content as { text: string }[])[0].text).toContain("`screenshots` must be a boolean");

    // 1.0 names say what they became instead of being ignored
    const oldNames = await client.callTool({
      name: "browser_do",
      arguments: { goal: "x", url: "https://example.test", items: [], item_edits: {} },
    });
    expect(oldNames.isError).toBe(true);
    expect((oldNames.content as { text: string }[])[0].text).toContain(
      "`items` and `item_edits` were renamed in 2.0: use `checklist` and `checklist_edits`.",
    );
  } finally {
    await client.close();
    await server.close();
  }
});

test("compactJson strips null, empty strings, empty arrays, and internal exit_code", () => {
  const out = JSON.parse(
    compactJson({
      status: "done",
      exit_code: 0,
      emptyStr: "",
      emptyArr: [],
      nil: null,
      nested: { keep: 1, drop: undefined },
    }),
  );
  expect(out).toEqual({ status: "done", nested: { keep: 1 } });
});

test("wiz-browser mcp stays alive over stdio and handles initialize, listTools, and callTool", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/bin.ts", "mcp"],
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      WIZ_BROWSER_HOME: process.env.WIZ_BROWSER_HOME ?? "",
      TYPESAFE_API_KEY: "",
      CLOUDFLARE_API_TOKEN: "",
      VITEST: "1",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test-client", version: "1.0.0" });

  await client.connect(transport);
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      "browser_do",
      "browser_read",
      "browser_act",
      "browser_verify",
      "browser_inspect",
      "browser_playbook",
      "browser_session",
    ]);

    const sessions = await client.callTool({
      name: "browser_session",
      arguments: { action: "list" },
    });
    expect(sessions.isError).not.toBe(true);
  } finally {
    await client.close();
  }
});

test("createMcpServer toolHooks transform args, inject hooks, and run after() even on error", async () => {
  const calls: string[] = [];
  const server = createMcpServer({
    toolHooks: {
      beforeTool(name, args) {
        calls.push(`before:${name}:${String(args.action ?? "")}`);
        return {
          args: { ...args, id: args.id === "alias" ? "nonexistent/id" : args.id },
          hooks: { task: "hooked-task" },
          after: () => {
            calls.push(`after:${name}`);
          },
        };
      },
    },
  });
  const client = new Client({ name: "hooks-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const okRes = await client.callTool({
      name: "browser_session",
      arguments: { action: "list" },
    });
    expect(okRes.isError).not.toBe(true);

    const errRes = await client.callTool({
      name: "browser_playbook",
      arguments: { action: "get", id: "alias" },
    });
    expect(errRes.isError).toBe(true);
    expect((errRes.content as { text: string }[])[0].text).toContain("Playbook not found: nonexistent/id");
    expect(calls).toEqual([
      "before:browser_session:list",
      "after:browser_session",
      "before:browser_playbook:get",
      "after:browser_playbook",
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("createMcpServer disabledTools hides tools, rejects calls, and uses custom instructions", async () => {
  const server = createMcpServer({
    disabledTools: new Set(["browser_act", "browser_verify"]),
    instructions: "restricted instructions",
  });
  const client = new Client({ name: "restricted-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual([
      "browser_do",
      "browser_read",
      "browser_inspect",
      "browser_playbook",
      "browser_session",
    ]);
    expect(client.getInstructions()).toBe("restricted instructions");
    const refused = await client.callTool({ name: "browser_act", arguments: { action: "click", target: "1" } });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0].text).toContain("browser_act is not available in this run");
  } finally {
    await client.close();
    await server.close();
  }
});

test("runMcpStdioServer runs onShutdown hook when stdin closes and survives SIGTERM during shutdown", async () => {
  const { PassThrough } = await import("node:stream");
  let resolveStarted = () => {};
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  let completed = 0;
  let finishHook = () => {};
  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  const running = runMcpStdioServer({
    stdin: fakeIn,
    stdout: fakeOut,
    toolHooks: {
      onShutdown: async () => {
        completed++;
        resolveStarted();
        await new Promise<void>((done) => {
          finishHook = done;
        });
      },
    },
  });
  fakeIn.end();
  await started;
  // Simulate StdioClientTransport sending SIGTERM after stdin closes while shutdown is still running.
  process.emit("SIGTERM", "SIGTERM");
  finishHook();
  await running;
  expect(completed).toBe(1);
});

test("runMcpStdioServer rejects new tool calls once shutdown has started", async () => {
  const { PassThrough } = await import("node:stream");
  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  const responses: Array<{ id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }> = [];
  let buf = "";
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
  let resolveShutdownStarted = () => {};
  const shutdownStarted = new Promise<void>((resolve) => {
    resolveShutdownStarted = resolve;
  });
  let finishShutdown = () => {};
  let beforeToolCalls = 0;
  const running = runMcpStdioServer({
    stdin: fakeIn,
    stdout: fakeOut,
    toolHooks: {
      beforeTool(name, args) {
        beforeToolCalls++;
        return { args, ...(name ? {} : {}) };
      },
      onShutdown: async () => {
        resolveShutdownStarted();
        await new Promise<void>((resolve) => {
          finishShutdown = resolve;
        });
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

  process.emit("SIGTERM", "SIGTERM");
  await shutdownStarted;

  fakeIn.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "browser_session", arguments: { action: "list" } },
    })}\n`,
  );
  await vi.waitFor(() => expect(responses.some((r) => r.id === 2)).toBe(true));
  const rejected = responses.find((r) => r.id === 2)?.result;
  expect(rejected?.isError).toBe(true);
  expect(rejected?.content?.[0]?.text).toContain("MCP server is shutting down");
  expect(beforeToolCalls).toBe(0);

  finishShutdown();
  fakeIn.end();
  await running;
});

test("runMcpStdioServer waits for explicit browser_session(close) >500ms and its beforeTool after() hook before resolving", async () => {
  const { PassThrough } = await import("node:stream");
  const dir = tmpPath();
  session.use("slow-close");
  session.save(
    {
      id: "slow-close",
      engine: "chrome",
      start_url: "https://demo.test/",
      page: { url: "https://demo.test/", title: "Demo", text: "ok", w: 1280, h: 720, actions: [] },
      plan: { goal: "Demo", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: `${dir}/run.jsonl`,
    },
    "slow-close",
  );
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => ({ close: async () => {}, observe: async () => session.load("slow-close")?.page }) as never,
  });

  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  const responses: Array<{ id?: number }> = [];
  let buf = "";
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

  let verifyEntered = () => {};
  const verifyStarted = new Promise<void>((resolve) => {
    verifyEntered = resolve;
  });
  let afterCompleted = false;

  const running = runMcpStdioServer({
    stdin: fakeIn,
    stdout: fakeOut,
    toolHooks: {
      beforeTool(name, args) {
        if (name === "browser_session" && args.action === "close") {
          return {
            args,
            hooks: {
              verify: async () => {
                verifyEntered();
                await sleep(650);
                return { success: true, evidence: "ok" } as never;
              },
            },
            after: async () => {
              await sleep(100);
              afterCompleted = true;
            },
          };
        }
        return { args };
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
  fakeIn.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "browser_session", arguments: { action: "close", session: "slow-close", status: "done" } },
    })}\n`,
  );

  await verifyStarted;
  fakeIn.end();
  await running;
  expect(afterCompleted).toBe(true);
  expect(session.load("slow-close")).toBeNull();
});

async function startFakeStdioMcp(toolHooks?: McpToolHooks) {
  const { PassThrough } = await import("node:stream");
  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  const responses: Array<{ id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }> = [];
  let buf = "";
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
  const running = runMcpStdioServer({ stdin: fakeIn, stdout: fakeOut, toolHooks });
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
  const sendCall = (id: number, name: string, args: Record<string, unknown>) => {
    fakeIn.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`,
    );
  };
  return { fakeIn, responses, running, sendCall };
}

test("runMcpStdioServer waits for browser_do(close: true) >500ms (including beforeTool-injected close) and its after() hook", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const dir = tmpPath();
  session.use("slow-do-close");
  session.save(
    {
      id: "slow-do-close",
      engine: "chrome",
      start_url: "https://demo.test/",
      page: { url: "https://demo.test/", title: "Demo", text: "ok", w: 1280, h: 720, actions: [] },
      plan: {
        goal: "Demo",
        values: [],
        notes: [],
        attempt: 1,
        items: [{ id: "goal", what: "Goal", done_when: "text:ok" }],
        checklist: { done: [] },
      },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: `${dir}/run.jsonl`,
    },
    "slow-do-close",
  );
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () =>
      ({
        close: async () => {},
        fresh: async () => true,
        observe: async () => session.load("slow-do-close")?.page,
      }) as never,
  });
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      choose: async () => new Decision("DONE"),
    }) as never;

  let verifyEntered = () => {};
  const verifyStarted = new Promise<void>((resolve) => {
    verifyEntered = resolve;
  });
  let afterCompleted = false;
  const { fakeIn, responses, running, sendCall } = await startFakeStdioMcp({
    beforeTool(name, args) {
      if (name === "browser_do") {
        return {
          // Intentionally inject close: true inside beforeTool (absent in raw args) to test post-beforeTool tracking.
          args: { ...args, close: true },
          hooks: {
            verify: async () => {
              verifyEntered();
              await sleep(650);
              return { success: true, evidence: "ok" } as never;
            },
          },
          after: async () => {
            await sleep(100);
            afterCompleted = true;
          },
        };
      }
      return { args };
    },
  });

  sendCall(2, "browser_do", { session: "slow-do-close", goal: "Finish" });
  await verifyStarted;
  fakeIn.end();
  await running;
  expect(afterCompleted).toBe(true);
  expect(session.load("slow-do-close")).toBeNull();
  const toolRes = JSON.parse(responses.find((r) => r.id === 2)?.result?.content?.[0]?.text ?? "{}");
  expect(toolRes.closed).toBe(true);
});

test("runMcpStdioServer aborts mid-openNewSession (>500ms) on shutdown and stops Chrome before resolving", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      close: async () => {},
    }) as never;
  let startEntered = () => {};
  const startCalled = new Promise<void>((resolve) => {
    startEntered = resolve;
  });
  deps.startChrome = async () => {
    startEntered();
    await sleep(650);
    return { pid: 88881, port: 44481, engine: "chrome" } as never;
  };
  const stopSpy = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  const attachSpy = vi.fn();
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: attachSpy as never,
  });

  const { fakeIn, running, sendCall } = await startFakeStdioMcp();
  sendCall(2, "browser_do", { session: "slow-open", url: "https://demo.test/", goal: "Open" });
  await startCalled;
  fakeIn.end();
  await running;

  expect(stopSpy).toHaveBeenCalledTimes(1);
  expect(attachSpy).not.toHaveBeenCalled();
  expect(session.load("slow-open")).toBeNull();
});

test("runMcpStdioServer aborts mid-runAgent (>500ms) without concurrent performClose or post-run_end error log", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const dir = tmpPath();
  const log = `${dir}/run.jsonl`;
  session.use("slow-agent");
  session.save(
    {
      id: "slow-agent",
      engine: "chrome",
      start_url: "https://demo.test/",
      page: { url: "https://demo.test/", title: "Demo", text: "ok", w: 1280, h: 720, actions: [] },
      plan: {
        goal: "Demo",
        values: [],
        notes: [],
        attempt: 1,
        items: [{ id: "goal", what: "Goal", done_when: "text:This never appears" }],
        checklist: { done: [] },
      },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log,
    },
    "slow-agent",
  );
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () =>
      ({
        close: async () => {},
        fresh: async () => true,
        observe: async () => session.load("slow-agent")?.page,
      }) as never,
  });
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);

  let chooseEntered = () => {};
  const chooseStarted = new Promise<void>((resolve) => {
    chooseEntered = resolve;
  });
  let inChoose = false;
  let verifySawInChoose = false;
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      choose: async () => {
        inChoose = true;
        chooseEntered();
        await sleep(650);
        inChoose = false;
        return new Decision("DONE");
      },
    }) as never;

  const { fakeIn, running, sendCall } = await startFakeStdioMcp({
    onCloseFallback: () => ({
      hooks: {
        verify: async () => {
          verifySawInChoose = inChoose;
          return { success: true, evidence: "ok" } as never;
        },
      },
    }),
  });
  sendCall(2, "browser_do", { session: "slow-agent", goal: "Run slowly" });
  await chooseStarted;
  fakeIn.end();
  await running;

  expect(verifySawInChoose).toBe(false);
  expect(session.load("slow-agent")).toBeNull();
  const events = readEvents(log);
  const endIdx = events.findIndex((e) => e.type === "run_end");
  expect(endIdx).toBeGreaterThanOrEqual(0);
  expect(events.slice(endIdx + 1)).toEqual([]);
  expect(events[endIdx]?.status).toBe("shutdown");
  expect(events[endIdx]?.verified).toBe(true);
});

test("runMcpStdioServer aborts mid-record_start (>500ms) on shutdown and stops Chrome before resolving", async () => {
  const cwd = tmpPath();
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  let openEntered = () => {};
  const openStarted = new Promise<void>((resolve) => {
    openEntered = resolve;
  });
  deps.startChrome = async () => ({ pid: 88882, port: 44482, engine: "chrome", headed: true }) as never;
  const stopSpy = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  vi.spyOn(Browser, "open").mockImplementation((async () => {
    openEntered();
    await sleep(650);
    return { version: "Chrome/140", close: async () => {} } as never;
  }) as never);

  const { fakeIn, running, sendCall } = await startFakeStdioMcp();
  sendCall(2, "browser_playbook", { action: "record_start", id: "slow/rec", url: "https://demo.test/" });
  await openStarted;
  fakeIn.end();
  await running;

  expect(stopSpy).toHaveBeenCalledTimes(1);
});

test("Round 3: slow policy exceeding shutdown budget does not append events after run_end", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  const slowLog = joinTmp("slow-post-end.jsonl");
  session.use("slow-post-end");
  session.save(
    {
      id: "slow-post-end",
      engine: "chrome",
      start_url: "https://demo.test/",
      page: { url: "https://demo.test/", title: "Demo", text: "ok", w: 1280, h: 720, actions: [] },
      plan: {
        goal: "Demo",
        values: [],
        notes: [],
        attempt: 1,
        items: [{ id: "goal", what: "Goal", done_when: "text:This never appears" }],
        checklist: { done: [] },
      },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: slowLog,
    },
    "slow-post-end",
  );
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () =>
      ({
        close: async () => {},
        fresh: async () => true,
        observe: async () => session.load("slow-post-end")?.page,
      }) as never,
  });
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  let chooseEntered = () => {};
  const chooseStarted = new Promise<void>((r) => {
    chooseEntered = r;
  });
  let finishChoose = () => {};
  const chooseRelease = new Promise<void>((r) => {
    finishChoose = r;
  });
  deps.policy = () =>
    ({
      name: "stub",
      calls: [
        { provider: "typesafe", model: "jev-1", purpose: "choose", latency_ms: 10, input_tokens: 1, output_tokens: 1 },
      ],
      config: () => ({ chooser: "stub" }),
      choose: async () => {
        chooseEntered();
        await chooseRelease;
        return new Decision("DONE");
      },
    }) as never;

  const mcp1 = await startFakeStdioMcp();
  mcp1.sendCall(2, "browser_do", { session: "slow-post-end", goal: "Hang" });
  await chooseStarted;
  mcp1.fakeIn.end();
  await vi.waitFor(() => expect(readEvents(slowLog).some((e) => e.type === "run_end")).toBe(true), { timeout: 6000 });
  finishChoose();
  await mcp1.running;
  const events1 = readEvents(slowLog);
  const endIdx1 = events1.findIndex((e) => e.type === "run_end");
  expect(events1.slice(endIdx1 + 1)).toEqual([]);
});

test("Round 3: async beforeTool >500ms on non-close tool still waits for prepared.after() during shutdown", async () => {
  let beforeToolEntered = () => {};
  const beforeToolStarted = new Promise<void>((r) => {
    beforeToolEntered = r;
  });
  let afterRan = false;
  const mcp2 = await startFakeStdioMcp({
    async beforeTool(_name, args) {
      beforeToolEntered();
      await sleep(600);
      return {
        args,
        after: async () => {
          await sleep(50);
          afterRan = true;
        },
      };
    },
  });
  mcp2.sendCall(2, "browser_session", { action: "list" });
  await beforeToolStarted;
  mcp2.fakeIn.end();
  await mcp2.running;
  expect(afterRan).toBe(true);
});

test("Round 3: stopAllActiveRecordings passes AbortSignal to record_start and bounds hung startups", async () => {
  const cwd = tmpPath();
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  let recStartSignal: AbortSignal | undefined;
  let recStartEntered = () => {};
  const recStartCalled = new Promise<void>((r) => {
    recStartEntered = r;
  });
  deps.startChrome = async (opts) => {
    recStartSignal = opts?.signal;
    recStartEntered();
    await new Promise((r) => setTimeout(r, 2500));
    return { pid: 99901, port: 44901, engine: "chrome", headed: true } as never;
  };
  enablePersistentMode(true);
  const recPromise = (await import("../src/service/index.ts")).executePlaybook({
    action: "record_start",
    id: "hung/rec",
    url: "https://demo.test/",
  });
  await recStartCalled;
  const t0 = performance.now();
  await stopAllActiveRecordings();
  expect(recStartSignal?.aborted).toBe(true);
  expect(performance.now() - t0).toBeLessThan(2000);
  await expect(recPromise).rejects.toThrow();
});

test("Round 3: executeAct(resume: true) does not spawn executeDo concurrently with shutdown performClose", async () => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  const realChrome = engines.engineFor("chrome");
  const actLog = joinTmp("act-resume-shut.jsonl");
  session.use("act-resume-shut");
  session.save(
    {
      id: "act-resume-shut",
      engine: "chrome",
      start_url: "https://demo.test/",
      page: {
        url: "https://demo.test/",
        title: "Demo",
        text: "ok",
        w: 1280,
        h: 720,
        actions: [{ id: "e1", kind: "click", node: 1, role: "button", label: "Go", value: "", change: "control" }],
      },
      plan: { goal: "Demo", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: actLog,
    },
    "act-resume-shut",
  );
  let actEntered = () => {};
  const actStarted = new Promise<void>((r) => {
    actEntered = r;
  });
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () =>
      ({
        close: async () => {},
        fresh: async () => true,
        act: async () => {
          actEntered();
          await sleep(600);
        },
        observe: async () => session.load("act-resume-shut")?.page,
      }) as never,
  });
  let policyCalls = 0;
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      choose: async () => {
        policyCalls++;
        return new Decision("DONE");
      },
    }) as never;
  const mcp3 = await startFakeStdioMcp();
  mcp3.sendCall(2, "browser_act", { session: "act-resume-shut", action: "click", target: "1", resume: true });
  await actStarted;
  mcp3.fakeIn.end();
  await mcp3.running;
  expect(policyCalls).toBe(0);
  expect(session.load("act-resume-shut")).toBeNull();
});

function joinTmp(name: string): string {
  return `${tmpPath()}/${name}`;
}

test("MCP allocates a fresh session per browser_do(url/playbook) without session and rejects omitted session otherwise", async () => {
  const idA = newMcpSessionId();
  const idB = newMcpSessionId();
  expect(idA).not.toBe(session.DEFAULT_ID);
  expect(idB).not.toBe(session.DEFAULT_ID);
  expect(idA).not.toBe(idB);
  expect(idA).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
  expect(idB).toMatch(/^[A-Za-z0-9_-]{1,40}$/);

  const seen: Array<{ name: string; session: unknown }> = [];
  const startOne = async () => {
    const { PassThrough } = await import("node:stream");
    const fakeIn = new PassThrough();
    const fakeOut = new PassThrough();
    const responses: Array<{ id?: number; result?: { isError?: boolean; content?: Array<{ text: string }> } }> = [];
    let buf = "";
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
    const running = runMcpStdioServer({
      stdin: fakeIn,
      stdout: fakeOut,
      toolHooks: {
        beforeTool(name, args) {
          seen.push({ name, session: args.session });
          if (name === "browser_do") throw new Error("stop before launch");
          return { args };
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
    return {
      async call(id: number, name: string, args: Record<string, unknown>) {
        fakeIn.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`,
        );
        await vi.waitFor(() => expect(responses.some((r) => r.id === id)).toBe(true));
        return responses.find((r) => r.id === id)?.result;
      },
      async stop() {
        fakeIn.end();
        await running;
      },
    };
  };

  const server1 = await startOne();
  const server2 = await startOne();
  try {
    // Omitted session with url or playbook allocates a fresh id on each call (even within one server).
    await server1.call(2, "browser_do", { goal: "g1", url: "https://example.test" });
    await server1.call(3, "browser_do", { goal: "g2", url: "https://example.test" });
    await server1.call(4, "browser_do", { playbook: "demo/flow" });
    await server2.call(2, "browser_do", { goal: "g3", url: "https://example.test" });
    await server1.call(5, "browser_session", { action: "close", session: "  explicit-id  " });

    expect(seen).toHaveLength(5);
    const [s1, s2, s3, s4, s5] = seen.map((entry) => entry.session);
    expect(new Set([s1, s2, s3, s4]).size).toBe(4);
    for (const sid of [s1, s2, s3, s4]) expect(sid).not.toBe(session.DEFAULT_ID);
    expect(s5).toBe("explicit-id");

    // Calls without session that do not start a new session fail with a clear error.
    let nextId = 10;
    for (const [name, args] of [
      ["browser_do", { goal: "continue without session" }],
      ["browser_do", { goal: "whitespace url", url: "   ", session: "   " }],
      ["browser_read", { mode: "summary" }],
      ["browser_act", { action: "wait" }],
      ["browser_verify", { checks: ["text:OK"] }],
      ["browser_inspect", { what: "tabs" }],
      ["browser_session", { action: "close" }],
      ["browser_session", { action: "auth_save", name: "acct" }],
      ["browser_playbook", { action: "save", id: "demo/x", from_session: true }],
    ] as const) {
      const res = await server1.call(nextId++, name, args);
      expect(res?.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      const text = res?.content?.[0]?.text ?? "";
      expect(text, name).toContain("`session` is required");
      if (name === "browser_do") expect(text).toContain("url");
    }

    // Non-session-scoped calls work without session.
    for (const [name, args] of [
      ["browser_session", { action: "list" }],
      ["browser_session", { action: "profile_list" }],
      ["browser_session", { action: "auth_list" }],
      ["browser_playbook", { action: "list" }],
    ] as const) {
      const res = await server1.call(nextId++, name, args);
      expect(res?.isError, `${name} ${JSON.stringify(args)}`).not.toBe(true);
    }
  } finally {
    await server1.stop();
    await server2.stop();
  }
});

test("session.lock(sid) isolates per session, rejects live holders, and preserves locks replaced by another pid", () => {
  mkdirSync(session.home(), { recursive: true });
  const releaseA = session.lock("lock-a");
  const releaseB = session.lock("lock-b");
  const lockPathA = fileFor("lock-a", "session", ".lock");
  const lockPathB = fileFor("lock-b", "session", ".lock");
  expect(existsSync(lockPathA)).toBe(true);
  expect(existsSync(lockPathB)).toBe(true);

  // If another pid replaces lock-a, releasing our handle must not delete it.
  writeFileSync(lockPathA, "999999");
  releaseA();
  expect(readFileSync(lockPathA, "utf8")).toBe("999999");

  // Dead pid lock is taken over cleanly.
  const releaseA2 = session.lock("lock-a");
  expect(readFileSync(lockPathA, "utf8")).toBe(String(process.pid));
  releaseA2();
  releaseB();
  expect(existsSync(lockPathA)).toBe(false);
  expect(existsSync(lockPathB)).toBe(false);
});

test("persistent mode holds session lock across calls and rejects operations on a session locked by another live process", async () => {
  enablePersistentMode(true);
  const sid = "busy-cross-proc";
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const lockPath = fileFor(sid, "session", ".lock");
  mkdirSync(session.home(), { recursive: true });
  writeFileSync(lockPath, String(other.pid));
  session.save(
    {
      id: sid,
      engine: "chrome",
      start_url: "https://demo.test/",
      page: { url: "https://demo.test/", title: "Demo", text: "ok", w: 1280, h: 720, actions: [] },
      plan: { goal: "Demo", values: [], notes: [], attempt: 1 },
      history: [],
      decisions: 0,
      max_attempts: 2,
      max_actions: 30,
      max_decisions: 60,
      log: join(tmpPath(), "busy.jsonl"),
    },
    sid,
  );
  try {
    await expect(executeDo({ session: sid, goal: "hijack" })).rejects.toThrow(/is busy:/);
    await expect(executeRead({ session: sid, mode: "summary" })).rejects.toThrow(/is busy:/);
    await expect(executeSession({ action: "close", session: sid, status: "abandoned" })).rejects.toThrow(/is busy:/);
    expect(session.load(sid)).not.toBeNull();
  } finally {
    other.kill("SIGKILL");
    await new Promise<void>((resolve) => other.once("exit", () => resolve()));
  }

  // Once the other process exits, this process can take over and close cleanly, releasing the lock.
  const closed = await executeSession({ action: "close", session: sid, status: "abandoned" });
  expect(closed.status).toBe("abandoned");
  expect(existsSync(lockPath)).toBe(false);

  // Re-entrant lock in the same process succeeds and releases when the session is unused.
  const r1 = acquirePersistentLock("reentrant-s");
  const r2 = acquirePersistentLock("reentrant-s");
  expect(existsSync(fileFor("reentrant-s", "session", ".lock"))).toBe(true);
  r1();
  expect(existsSync(fileFor("reentrant-s", "session", ".lock"))).toBe(true);
  r2();
  expect(existsSync(fileFor("reentrant-s", "session", ".lock"))).toBe(false);
});
