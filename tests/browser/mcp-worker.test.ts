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
    expect(opened.error).toBe(false);
    expect(JSON.parse(opened.text).status).toBe("jev_failed");
    const sid = JSON.parse(opened.text).session as string;
    expect((await call("browser_verify", { session: sid, expect: ["text:Go"] })).text).toContain("ACCEPT");

    const [worker] = childrenOf(transport.pid as number);
    const browsers = childrenOf(worker);
    expect(browsers.length).toBeGreaterThan(0);
    process.kill(worker, "SIGKILL");
    await processGone(browsers[0]); // The server stops what the dead process could not.

    const after = await call("browser_verify", { session: sid, expect: ["text:Go"] });
    expect(after).toMatchObject({ error: true });
    expect(after.text).toContain("No active session");
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  } finally {
    await client.close();
    server.close();
  }
}, 90_000);

test("two MCP server processes allocate isolated sessions per url call and block cross-process access to locked sessions", async () => {
  const server = createServer((req, response) => {
    const label = req.url === "/two" ? "PageTwo" : req.url === "/three" ? "PageThree" : "PageOne";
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
    const open1b = await c1.call("browser_do", { goal: "open three", url: `${baseUrl}/three` });
    const open2 = await c2.call("browser_do", { goal: "open two", url: `${baseUrl}/two` });
    expect(open1.error).toBe(false);
    expect(open1b.error).toBe(false);
    expect(open2.error).toBe(false);

    const s1 = JSON.parse(open1.text).session as string;
    const s1b = JSON.parse(open1b.text).session as string;
    const s2 = JSON.parse(open2.text).session as string;
    expect(new Set([s1, s1b, s2, "default"]).size).toBe(4);

    // Omitting session on verify returns an error listing only this server's active sessions.
    const omittedVerify = await c1.call("browser_verify", { expect: ["text:PageOne"] });
    expect(omittedVerify.error).toBe(true);
    expect(omittedVerify.text).toContain("`session` is required");
    expect(omittedVerify.text).toContain(s1);
    expect(omittedVerify.text).toContain(s1b);
    expect(omittedVerify.text).not.toContain(s2);

    // Each client verifies only its own session handle.
    expect((await c1.call("browser_verify", { session: s1, expect: ["text:PageOne"] })).text).toContain("ACCEPT");
    expect((await c1.call("browser_verify", { session: s1b, expect: ["text:PageThree"] })).text).toContain("ACCEPT");
    expect((await c2.call("browser_verify", { session: s2, expect: ["text:PageTwo"] })).text).toContain("ACCEPT");

    // Client 2 cannot hijack, verify, or close Client 1's locked session by explicit name.
    const hijackDo = await c2.call("browser_do", { session: s1, goal: "hijack", url: `${baseUrl}/two` });
    expect(hijackDo.error).toBe(true);
    expect(hijackDo.text).toContain("is busy");
    const hijackVerify = await c2.call("browser_verify", { session: s1, expect: ["text:PageOne"] });
    expect(hijackVerify.error).toBe(true);
    expect(hijackVerify.text).toContain("is busy");
    const hijackClose = await c2.call("browser_session", { action: "close", session: s1, status: "abandoned" });
    expect(hijackClose.error).toBe(true);
    expect(hijackClose.text).toContain("is busy");

    // Killing Client 2's worker must not tear down Client 1's sessions.
    const [worker2] = childrenOf(c2.transport.pid as number);
    process.kill(worker2, "SIGKILL");
    await processGone(worker2);
    expect((await c1.call("browser_verify", { session: s1, expect: ["text:PageOne"] })).text).toContain("ACCEPT");

    // Closing Client 1's sessions succeeds and releases the locks.
    const close1 = await c1.call("browser_session", { action: "close", session: s1, status: "abandoned" });
    const close1b = await c1.call("browser_session", { action: "close", session: s1b, status: "abandoned" });
    expect(close1.error).toBe(false);
    expect(close1b.error).toBe(false);
    expect(JSON.parse(close1.text).session).toBe(s1);
  } finally {
    await c2.client.close();
    await c1.client.close();
    server.close();
  }
}, 90_000);
