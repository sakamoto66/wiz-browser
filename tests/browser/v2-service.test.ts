/** Real headless Chrome E2E tests for wiz-browser v2's 7 core verbs (CLI & service layer). No paid API calls. */

import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { CHECK_FAIL, deps, OK } from "../../src/commands/context.ts";
import { Decision, type Page, type Plan } from "../../src/core/types.ts";
import { createMcpServer } from "../../src/mcp/server.ts";
import { executeAct } from "../../src/service/act.ts";
import {
  closeAllPersistentSessions,
  enablePersistentMode,
  executeDo,
  executeInspect,
  executeRead,
  executeSession,
} from "../../src/service/index.ts";
import { executePlaybook } from "../../src/service/playbook.ts";
import { executeVerify } from "../../src/service/verify.ts";
import { SiteMemory } from "../../src/storage/memory.ts";
import { call, command, tmpPath } from "../helpers.ts";
import { isolate, ScriptedJev } from "../jev.ts";

const GOAL_ITEMS = [{ id: "goal", what: "Achieve the goal", done_when: "The goal is achieved." }];
const ITEMS_ARG = JSON.stringify(GOAL_ITEMS);

const APP_HTML = `<!doctype html>
<html>
<head><title>Demo Shop</title></head>
<body>
  <main>
    <h1>Demo Shop</h1>
    <form id="search-form" method="get">
      <label for="city">City</label>
      <input id="city" name="city" type="text" value="">
      <label for="tier">Tier</label>
      <select id="tier"><option value="std">Standard</option><option value="vip">VIP</option></select>
      <button id="go" type="button" onclick="applySearch()">Search</button>
    </form>
    <p id="status">Ready</p>
    <table id="plans">
      <thead><tr><th>Plan</th><th>Price</th></tr></thead>
      <tbody>
        <tr><td>Standard</td><td>$100</td><td><a href="/detail/1">Details</a></td></tr>
        <tr><td>Deluxe</td><td>$200</td><td><a href="/detail/2">Details</a></td></tr>
      </tbody>
    </table>
    <button id="log-btn" type="button" onclick="console.error('boom-error'); fetch('/fail-500');">Trigger Error</button>
    <button id="cookie-btn" type="button" onclick="document.cookie='demo_auth=yes; path=/'; localStorage.setItem('u','alice'); document.getElementById('status').textContent='SignedIn';">Sign In</button>
    <div style="height:1200px"></div>
  </main>
  <script>
    function applySearch() {
      const c = document.getElementById('city').value || 'All';
      document.getElementById('status').textContent = 'Results for ' + c;
    }
    if (document.cookie.includes('demo_auth=yes')) {
      document.getElementById('status').textContent = 'SignedIn';
    }
  </script>
</body>
</html>`;

const DETAIL_HTML = (id: string) => `<!doctype html>
<html>
<head><title>Plan ${id}</title></head>
<body>
  <main>
    <h1>Plan ${id}</h1>
    <dl>
      <dt>SKU</dt><dd>SKU-${id}</dd>
      <dt>Rating</dt><dd>${id === "1" ? "4.5" : "4.9"}</dd>
    </dl>
    <table>
      <thead><tr><th>Item</th><th>Qty</th><th>Price</th></tr></thead>
      <tbody><tr><td>Seat ${id}</td><td>${id}</td><td>$${id}0</td></tr></tbody>
    </table>
  </main>
</body>
</html>`;

let server: Server;
let baseUrl: string;
let cleanup: () => Promise<void>;
const startDirectory = process.cwd();

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === "/fail-500") {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("server error");
      return;
    }
    if (req.url?.startsWith("/detail/")) {
      const id = req.url.slice("/detail/".length);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(DETAIL_HTML(id));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(APP_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  ({ cleanup } = isolate());
  // The fixture pages are local, so saved playbooks belong to a project: give each test a throwaway one.
  const project = tmpPath();
  mkdirSync(project, { recursive: true });
  process.chdir(project);
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await cleanup();
  process.chdir(startDirectory);
});

test("do --close completes a goal in a single turn; Jev's DONE alone does not make SiteMemory count it as worked", async () => {
  ScriptedJev.moves = [
    ["TYPE_TEXT", "City", "City"],
    ["CLICK", "Search", null],
    ["DONE", null, null],
  ];
  const { code, out } = await command(
    "do",
    "--checklist",
    ITEMS_ARG,
    "--url",
    baseUrl,
    "--goal",
    "Search Kyoto",
    "--value",
    "City=Kyoto",
    "--close",
  );
  expect(code).toBe(OK);
  const res = JSON.parse(out);
  expect(res.status).toBe("done");
  expect(res.closed).toBe(true);
  expect(res.text).toContain("Results for Kyoto");

  // SiteMemory recorded the click on Search, but a close that only follows Jev's DONE does not count it as worked
  const mem = JSON.parse((await call(executePlaybook, { action: "memory" })).out);
  expect(mem.memory.hosts.length).toBeGreaterThanOrEqual(1);
  expect(mem.memory.hosts[0].worked).toBe(0);
});

test("read (summary, elements --query, extract), act (fill/clear/click/press), and verify (DOM + Playbook regression)", async () => {
  ScriptedJev.moves = [["DONE", null, null]];
  const started = await command("do", "--checklist", ITEMS_ARG, "--url", baseUrl, "--goal", "Open shop");
  expect(started.code).toBe(OK);

  // read summary
  const summary = JSON.parse((await call(executeRead, { mode: "summary" })).out);
  expect(summary.text).toContain("Demo Shop");

  // read elements with keyword query
  const found = JSON.parse((await call(executeRead, { mode: "elements", query: "City" })).out);
  expect(found.elements.length).toBe(1);
  expect(found.elements[0]).toContain('"City"');
  const cityIndex = /^\[(\d+)\]/.exec(found.elements[0])?.[1] as string;

  // read extract table + write CSV file
  const csvOut = join(tmpPath(), "plans.csv");
  const extracted = JSON.parse(
    (await call(executeRead, { mode: "extract", kind: "table", format: "csv", out: csvOut })).out,
  );
  expect(extracted.extraction.result).toBe("COMPLETE");
  expect(extracted.extraction.count).toBe(2);
  expect(existsSync(csvOut)).toBe(true);
  expect(readFileSync(csvOut, "utf8")).toContain("Standard");

  // act fill + clear + fill + click Search
  expect((await call(executeAct, { action: "fill", target: cityIndex, text: "Osaka" })).code).toBe(OK);
  expect((await call(executeAct, { action: "fill", target: cityIndex, text: "" })).code).toBe(OK);
  expect((await call(executeAct, { action: "fill", target: cityIndex, text: "Sapporo" })).code).toBe(OK);
  const searchEls = JSON.parse((await call(executeRead, { mode: "elements", query: "Search" })).out);
  const searchIndex = /^\[(\d+)\]/.exec(searchEls.elements[0])?.[1] as string;
  const clicked = JSON.parse((await call(executeAct, { action: "click", target: searchIndex })).out);
  expect(clicked.ok).toBe(true);
  expect(clicked.text).toContain("Results for Sapporo");

  // verify deterministic DOM assertions
  const verified = await call(executeVerify, { checks: ["text:Results for Sapporo", "field:City=Sapporo"] });
  expect(verified.code).toBe(OK);
  expect(JSON.parse(verified.out).overall).toBe("ACCEPT");

  // Save draft playbook from session, approve it, and run regression check (PASS -> NEW FAIL)
  const saved = JSON.parse(
    (
      await call(executePlaybook, {
        action: "save",
        id: "demo/shop",
        from_session: true,
        checks: ["text:Results for Sapporo"],
      })
    ).out,
  );
  expect(saved.playbook.status).toBe("draft");
  expect((await call(executePlaybook, { action: "approve", id: "demo/shop" })).code).toBe(OK);

  const reg1 = await call(executeVerify, { playbook: "demo/shop" });
  expect(reg1.code).toBe(OK);
  expect(JSON.parse(reg1.out).overall).toBe("NO REGRESSION");

  // Change state so the saved expectation breaks -> NEW FAIL / REGRESSION
  await call(executeAct, { action: "fill", target: cityIndex, text: "Tokyo" });
  await call(executeAct, { action: "click", target: searchIndex });
  const reg2 = await call(executeVerify, { playbook: "demo/shop", read_whole: true });
  expect(reg2.code).toBe(CHECK_FAIL);
  const reg2Json = JSON.parse(reg2.out);
  expect(reg2Json.overall).toBe("REGRESSION");
  expect(reg2Json.items[0].regression).toBe("NEW FAIL");

  // Close session
  expect((await command("session", "close", "--status", "done", "--reason", "Verified")).code).toBe(OK);
});

test("persistent MCP mode preserves live console, network, and tab inspection across calls", async () => {
  enablePersistentMode(true);
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      choose: async (_p: Page, pl: Plan) => {
        const decision = new Decision("DONE");
        decision.itemVerdicts = new Map((pl.ask_done ?? []).map((id) => [id, "MET" as const]));
        return decision;
      },
    }) as never;

  const d = await executeDo({ url: baseUrl, goal: "Open demo", checklist: GOAL_ITEMS });
  expect(d.status).toBe("done");

  // Click Trigger Error via read+act in persistent mode -> console & network logs captured!
  const els = await executeRead({ mode: "elements", query: "Trigger Error" });
  const btnIdx = /^\[(\d+)\]/.exec(els.elements?.[0] ?? "")?.[1] as string;
  const { executeAct } = await import("../../src/service/act.ts");
  await executeAct({ action: "click", target: btnIdx });
  await executeAct({ action: "wait" });

  const consoleRes = await executeInspect({ what: "console", filter: "boom" });
  expect(consoleRes.console?.some((c) => c.text.includes("boom-error"))).toBe(true);

  const netRes = await executeInspect({ what: "network", filter: "500" });
  expect(netRes.network?.some((n) => n.status === 500)).toBe(true);

  // Tabs new -> list -> close
  const newTab = await executeInspect({ what: "tabs", tab_action: "new", url: baseUrl });
  expect(newTab.tabs?.length).toBe(2);
  const closedTab = await executeInspect({ what: "tabs", tab_action: "close", tab_index: 2 });
  expect(closedTab.tabs?.length).toBe(1);

  const closed = await executeSession({ action: "close", status: "done" });
  expect(closed.status).toBe("done");
});

test("session auth_save and do --auth restore login cookies across sessions", async () => {
  ScriptedJev.moves = [
    ["CLICK", "Sign In", null],
    ["DONE", null, null],
  ];
  expect((await command("do", "--checklist", ITEMS_ARG, "--url", baseUrl, "--goal", "Sign in")).code).toBe(OK);
  expect((await command("session", "auth_save", "demo_login")).code).toBe(OK);
  expect((await command("session", "close", "--status", "done")).code).toBe(OK);

  const authList = JSON.parse((await command("session", "auth_list")).out);
  expect(authList.auths).toContain("demo_login");

  // New throwaway session restores saved login
  ScriptedJev.moves = [["DONE", null, null]];
  const restored = JSON.parse(
    (
      await command(
        "do",
        "--checklist",
        ITEMS_ARG,
        "--url",
        baseUrl,
        "--goal",
        "Check signed in",
        "--auth",
        "demo_login",
        "--close",
      )
    ).out,
  );
  expect(restored.text).toContain("SignedIn");

  expect((await command("session", "auth_delete", "demo_login")).code).toBe(OK);
});

test("read drilldown, act (navigate/select/scroll/press/resume), and verify (RECOVERED/production refusal)", async () => {
  ScriptedJev.moves = [["DONE", null, null]];
  expect((await command("do", "--checklist", ITEMS_ARG, "--url", baseUrl, "--goal", "Open shop")).code).toBe(OK);

  // read drilldown visits detail pages and extracts SKU & Rating fields
  const dd = await call(executeRead, { mode: "drilldown", fields: ["SKU", "Rating"], link_text: "Details" });
  expect(dd.code).toBe(OK);
  const ddJson = JSON.parse(dd.out);
  expect(ddJson.drilldown.visited).toBe(2);
  // the rows are in a file, not in the reply
  expect(ddJson.drilldown.items).toBeUndefined();
  const rows = readFileSync(ddJson.drilldown.file, "utf8");
  expect(rows).toContain("SKU-1");
  expect(rows).toContain("4.9");

  // kind: "table" adds each detail page's tables, one line per table row, with the column filter of extract
  const withTables = JSON.parse(
    (
      await call(executeRead, {
        mode: "drilldown",
        link_text: "Details",
        kind: "table",
        columns: ["Item", "Price"],
        out: "../../rows.tsv",
      })
    ).out,
  ).drilldown;
  expect(withTables.file).toBe(join(dirname(ddJson.drilldown.file), "rows.tsv"));
  const lines = readFileSync(withTables.file, "utf8").trim().split("\n");
  expect(lines[0]).toBe("url\trow\ttitle\tItem\tPrice");
  expect(lines.filter((line) => line.includes("Seat 2"))).toEqual([expect.stringContaining("Deluxe $200 Details")]);
  expect(withTables.preview).toEqual(lines.slice(1));
  expect(withTables.notes).toContain("all 2 row(s) are in preview");
  await expect(call(executeRead, { mode: "drilldown", kind: "text" })).rejects.toThrow("only `kind");

  // act select, scroll, press, navigate, and --resume
  const tierEls = JSON.parse((await call(executeRead, { mode: "elements", query: "Tier" })).out);
  const optTarget = /opts=\[(\d+:\d+)/.exec(tierEls.elements[0])?.[1] as string;
  expect((await call(executeAct, { action: "select", target: optTarget })).code).toBe(OK);
  expect((await call(executeAct, { action: "scroll", direction: "down" })).code).toBe(OK);
  expect((await call(executeAct, { action: "scroll", direction: "up" })).code).toBe(OK);
  expect((await call(executeAct, { action: "press", key: "Tab" })).code).toBe(OK);

  ScriptedJev.moves = [["DONE", null, null]];
  const resumed = JSON.parse((await call(executeAct, { action: "wait", resume: true })).out);
  expect(resumed.resumed.status).toBe("done");

  const nav = JSON.parse((await call(executeAct, { action: "navigate", url: `${baseUrl}detail/2` })).out);
  expect(nav.url).toContain("/detail/2");

  // verify playbook production refusal (normal mode refused with --production)
  await call(executePlaybook, {
    action: "save",
    id: "demo/detail",
    start_url: `${baseUrl}detail/2`,
    base_url: `${baseUrl}detail/2`,
    url: `${baseUrl}detail/2`,
    checks: ["text:SKU-2"],
  });
  await call(executePlaybook, { action: "approve", id: "demo/detail" });
  await expect(call(executeVerify, { playbook: "demo/detail", production: true })).rejects.toThrow("read_only");

  // Verify PASS -> navigate to /detail/1 (NEW FAIL) -> back to /detail/2 (RECOVERED)
  expect(JSON.parse((await call(executeVerify, { playbook: "demo/detail" })).out).overall).toBe("NO REGRESSION");
  await call(executeAct, { action: "navigate", url: `${baseUrl}detail/1` });
  expect((await call(executeVerify, { playbook: "demo/detail" })).code).toBe(CHECK_FAIL);
  await call(executeAct, { action: "navigate", url: `${baseUrl}detail/2` });
  const recovered = JSON.parse((await call(executeVerify, { playbook: "demo/detail" })).out);
  expect(recovered.items[0].regression).toBe("RECOVERED");

  // inspect downloads + session list + close
  expect((await call(executeInspect, { what: "downloads" })).code).toBe(OK);
  expect(JSON.parse((await command("session", "list")).out).sessions.length).toBeGreaterThanOrEqual(1);
  expect((await command("session", "close", "--status", "done")).code).toBe(OK);
});

test("MCP browser_do captures screenshots and HAR beside log when screenshots/har args are true", async () => {
  ScriptedJev.moves = [
    ["TYPE_TEXT", "City", "City"],
    ["CLICK", "Search", null],
    ["DONE", null, null],
  ];
  const server = createMcpServer();
  const client = new Client({ name: "v2-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const prime = await client.callTool({
      name: "browser_do",
      arguments: { url: baseUrl, goal: "Search Sapporo with artifacts", screenshots: true, har: true },
    });
    const primePayload = JSON.parse((prime.content as { text: string }[])[0].text) as {
      status: string;
      session: string;
    };
    expect(primePayload.status).toBe("needs_plan");
    const res = await client.callTool({
      name: "browser_do",
      arguments: {
        session: primePayload.session,
        checklist: GOAL_ITEMS,
        url: baseUrl,
        goal: "Search Sapporo with artifacts",
        values: { City: "Sapporo" },
        screenshots: true,
        har: true,
        close: true,
      },
    });
    expect(res.isError).not.toBe(true);
    const payload = JSON.parse((res.content as { text: string }[])[0].text) as {
      status: string;
      closed?: boolean;
      log: string;
      har?: string;
      screenshots?: string;
    };
    expect(payload.status).toBe("done");
    expect(payload.closed).toBe(true);
    expect(payload.har).toMatch(/\.har$/);
    expect(payload.screenshots).toMatch(/-screenshots$/);
    expect(existsSync(payload.har as string)).toBe(true);
    const har = JSON.parse(readFileSync(payload.har as string, "utf8")) as {
      log: { version: string; entries: Array<{ request: { url: string } }> };
    };
    expect(har.log.version).toBe("1.2");
    expect(har.log.entries.some((e) => e.request.url.startsWith(baseUrl))).toBe(true);
    const pngs = readdirSync(payload.screenshots as string).filter((f) => f.endsWith(".png"));
    expect(pngs.length).toBeGreaterThanOrEqual(2);
    const events = readFileSync(payload.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; after?: string });
    expect(events.some((e) => e.type === "screenshot" && e.after === "start")).toBe(true);
    expect(events.some((e) => e.type === "screenshot" && e.after === "action")).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});

test("WIZ_BROWSER_HAR=1 and WIZ_BROWSER_SCREENSHOTS=1 save beside custom WIZ_BROWSER_LOG path", async () => {
  const customDir = join(tmpPath(), "custom-artifacts");
  const customLog = join(customDir, "custom-run.jsonl");
  vi.stubEnv("WIZ_BROWSER_LOG", customLog);
  vi.stubEnv("WIZ_BROWSER_HAR", "1");
  vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "1");
  try {
    ScriptedJev.moves = [["DONE", null, null]];
    const { code, out } = await command(
      "do",
      "--checklist",
      ITEMS_ARG,
      "--url",
      baseUrl,
      "--goal",
      "Inspect start page",
      "--close",
    );
    expect(code).toBe(OK);
    const res = JSON.parse(out) as { log: string; har?: string; screenshots?: string };
    expect(res.log).toBe(customLog);
    expect(res.har).toBe(join(customDir, "custom-run.har"));
    expect(res.screenshots).toBe(join(customDir, "custom-run-screenshots"));
    expect(existsSync(customLog)).toBe(true);
    expect(existsSync(res.har as string)).toBe(true);
    expect(existsSync(join(res.screenshots as string, "step-0000-attempt-1.png"))).toBe(true);
    const har = JSON.parse(readFileSync(res.har as string, "utf8")) as { log: { version: string } };
    expect(har.log.version).toBe("1.2");
  } finally {
    vi.stubEnv("WIZ_BROWSER_LOG", "");
    vi.stubEnv("WIZ_BROWSER_HAR", "");
    vi.stubEnv("WIZ_BROWSER_SCREENSHOTS", "");
  }
});

test("a lesson on the first call of a session is kept", async () => {
  ScriptedJev.moves = [["DONE", null, null]];
  await command("do", "--url", baseUrl, "--goal", "Look", "--checklist", ITEMS_ARG, "--lesson", "Dates are YYYY-MM-DD");
  expect(new SiteMemory().candidates(baseUrl)).toEqual(["Dates are YYYY-MM-DD"]);
});
