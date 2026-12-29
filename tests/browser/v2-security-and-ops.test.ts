/** Real headless Chrome E2E tests for read_only guard and HAR recording in wiz-browser v2. */

import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { OK } from "../../src/commands/context.ts";
import { command, tmpPath } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";

const PAGE_HTML = `<!doctype html>
<html>
<head><title>Safety Test</title></head>
<body>
  <button id="ext" type="button" onclick="document.getElementById('out').textContent='Clicked'">Show More</button>
  <form method="post" action="/buy"><button type="submit">Buy Now</button></form>
  <p id="out">Initial</p>
</body>
</html>`;

let server: Server;
let baseUrl: string;
let hostPort: string;
let cleanup: () => Promise<void>;

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  hostPort = `127.0.0.1:${port}`;
  baseUrl = `http://${hostPort}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  ({ cleanup } = isolate());
});

afterEach(async () => {
  await cleanup();
});

test("mode=read_only refuses unapproved buttons and permits explicitly allowed controls", async () => {
  ScriptedJev.moves = [
    ["CLICK", "Show More", null],
    ["DONE", null, null],
  ];
  const refused = JSON.parse((await command("do", "--url", baseUrl, "--goal", "Show more", "--mode", "read_only")).out);
  expect(refused.status).toBe("read_only");
  expect(refused.text).toContain("Initial");

  // Grant user-approved --allow-control "Show More" and continue
  ScriptedJev.moves = [
    ["CLICK", "Show More", null],
    ["DONE", null, null],
  ];
  const allowed = JSON.parse((await command("do", "--allow-control", "Show More", "--close")).out);
  expect(allowed.status).toBe("done");
  expect(allowed.text).toContain("Clicked");
});

test("HAR recording writes valid HAR 1.2 on close", async () => {
  const harPath = join(tmpPath(), "trace.har");
  ScriptedJev.moves = [
    ["CLICK", "Show More", null],
    ["DONE", null, null],
  ];
  const ran = await command("do", "--url", baseUrl, "--goal", "Show more", "--har", harPath);
  expect(ran.code).toBe(OK);

  expect((await command("session", "close", "--status", "done")).code).toBe(OK);
  expect(existsSync(harPath)).toBe(true);
  const har = JSON.parse(readFileSync(harPath, "utf8"));
  expect(har.log.version).toBe("1.2");
  expect(har.log.entries.length).toBeGreaterThanOrEqual(1);
});
