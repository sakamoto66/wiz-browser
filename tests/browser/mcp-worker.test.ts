/** `wiz-browser mcp` as shipped: the sessions live in its child process. No call here reaches Jev. */

import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "vitest";
import { processGone, ROOT, tmpPath } from "../helpers.ts";

const childrenOf = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map(Number);
  } catch {
    return [];
  }
};

test("a session is held by a child of the server, which survives that child being killed", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end("<title>held</title><button>Go</button>");
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  // The child of a vitest run would refuse to make a Jev client at all. None of these calls reaches Jev.
  const { VITEST: _vitest, ...env } = process.env as Record<string, string>;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "src/bin.ts"), "mcp"],
    cwd: tmpPath(),
    env: { ...env, WIZ_BROWSER_HOME: tmpPath(), TYPESAFE_API_KEY: "test-only" },
  });
  const client = new Client({ name: "mcp-worker-test", version: "1.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { error: Boolean(result.isError), text: (result.content as { text: string }[])[0].text };
  };
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const opened = await call("browser_do", { goal: "g", url });
    expect(opened.text).toContain("needs_plan");
    expect((await call("browser_read", { mode: "elements" })).text).toContain("Go");

    const [worker] = childrenOf(transport.pid as number);
    const browsers = childrenOf(worker);
    expect(browsers.length).toBeGreaterThan(0);
    process.kill(worker, "SIGKILL");
    await processGone(browsers[0]); // The server stops what the dead process could not.

    const after = await call("browser_read", { mode: "elements" });
    expect(after).toMatchObject({ error: true });
    expect(after.text).toContain("No active session");
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  } finally {
    await client.close();
    server.close();
  }
}, 90_000);

test("two MCP server processes get isolated default sessions and block cross-process access to locked sessions", async () => {
  const server = createServer((req, response) => {
    const label = req.url === "/two" ? "PageTwo" : "PageOne";
    response.writeHead(200, { "content-type": "text/html" }).end(`<title>${label}</title><button>${label}</button>`);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = tmpPath();
  const { VITEST: _vitest, ...env } = process.env as Record<string, string>;

  const startClient = async (name: string) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(ROOT, "src/bin.ts"), "mcp"],
      cwd: tmpPath(),
      env: { ...env, WIZ_BROWSER_HOME: home, TYPESAFE_API_KEY: "test-only" },
    });
    const client = new Client({ name, version: "1.0.0" });
    await client.connect(transport);
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: args });
      return { error: Boolean(result.isError), text: (result.content as { text: string }[])[0].text };
    };
    return { client, transport, call };
  };

  const c1 = await startClient("mcp-iso-1");
  const c2 = await startClient("mcp-iso-2");
  try {
    const open1 = await c1.call("browser_do", { goal: "open one", url: `${baseUrl}/one` });
    const open2 = await c2.call("browser_do", { goal: "open two", url: `${baseUrl}/two` });
    expect(open1.error).toBe(false);
    expect(open2.error).toBe(false);

    const s1 = JSON.parse(open1.text).session as string;
    const s2 = JSON.parse(open2.text).session as string;
    expect(s1).not.toBe("default");
    expect(s2).not.toBe("default");
    expect(s1).not.toBe(s2);

    // Each client reads only its own default session.
    expect((await c1.call("browser_read", { mode: "elements" })).text).toContain("PageOne");
    expect((await c2.call("browser_read", { mode: "elements" })).text).toContain("PageTwo");

    // Client 2 cannot hijack, read, or close Client 1's locked session by explicit name.
    const hijackDo = await c2.call("browser_do", { session: s1, goal: "hijack", url: `${baseUrl}/two` });
    expect(hijackDo.error).toBe(true);
    expect(hijackDo.text).toContain("is busy");
    const hijackRead = await c2.call("browser_read", { session: s1, mode: "elements" });
    expect(hijackRead.error).toBe(true);
    expect(hijackRead.text).toContain("is busy");
    const hijackClose = await c2.call("browser_session", { action: "close", session: s1, status: "abandoned" });
    expect(hijackClose.error).toBe(true);
    expect(hijackClose.text).toContain("is busy");

    // Killing Client 2's worker must not tear down Client 1's session.
    const [worker2] = childrenOf(c2.transport.pid as number);
    process.kill(worker2, "SIGKILL");
    await processGone(worker2);
    expect((await c1.call("browser_read", { mode: "elements" })).text).toContain("PageOne");

    // Closing Client 1's session succeeds and releases the lock.
    const close1 = await c1.call("browser_session", { action: "close", status: "abandoned" });
    expect(close1.error).toBe(false);
    expect(JSON.parse(close1.text).session).toBe(s1);
  } finally {
    await c2.client.close();
    await c1.client.close();
    server.close();
  }
}, 90_000);
