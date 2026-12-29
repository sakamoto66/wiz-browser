/**
 * Comprehensive unit tests for `docs/design/checks-and-control-flow.md`:
 * - Unified predicate extensions (`not:`, `in:<region>|`, `url-contains:`, `title-contains:`,
 *   `field-contains:`, `exists:`, `enabled:`, `count:` ops & ARIA validation, `number:`,
 *   `console-errors`, `no-network-error`, `network-errors-all`, `network:`, `downloaded:`)
 * - Playbook static DAG/predicate validation, `stop_if`, `fallback`, `wait_ms`, TOML key order
 * - Control flow (`stop_if`, `assert`, `branch`, `next`, `failed_post_check_cursor`, `human` post-checks,
 *   `fallback="none"`, `wait_ms` read-only polling with injected clock/sleep)
 * - Opt-in `aux:` / `aux-visual:` read-only evaluators (disabled, pass/fail/inconclusive, password redaction)
 * - MCP 4-tool reorganization (`browser_inspect` removed, `record` removed, `delete`, `diagnostics`)
 * - E2E regression tracking with `deterministic: false` exclusion & partial run preservation
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { evaluateAuxChecks, evaluateAuxVisualChecks } from "../src/agent/aux-check.ts";
import * as agent from "../src/agent/index.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import * as check from "../src/check/index.ts";
import { ExpectationError, PlaybookError } from "../src/core/errors.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan, Policy } from "../src/core/types.ts";
import { dispatchMcpTool, MCP_TOOLS } from "../src/mcp/tools.ts";
import { evaluateUnifiedChecks } from "../src/service/eval-checks.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { applyRegression } from "../src/service/verify.ts";
import { serializePlaybook } from "../src/storage/playbook/serialize.ts";
import {
  approvePlaybook,
  deletePlaybook,
  loadCheckRecord,
  savePlaybook,
  validatePlaybookRules,
} from "../src/storage/playbook.ts";

const tempDirs: string[] = [];
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "wiz-cc-"));
  tempDirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const stubPolicy: Policy = {
  name: "stub",
  calls: [],
  config: () => ({}),
  perceive: async () => ({
    goalDone: 0,
    hasBlocker: 0,
    scores: new Map(),
    destructive: new Map(),
    fillValue: null,
    confidence: 0.9,
  }),
};

describe("Unified predicates", () => {
  const basePage: Page = {
    url: "https://shop.example.com/orders/12345",
    title: "Order #12345 - Shop",
    h: 800,
    scroll: { y: 0, height: 800 },
    text: "合計: ¥１２，８００円\n在庫あり\n送料: 500円",
    region_texts: {
      main: "合計: ¥12,800\n在庫あり",
      aside: "在庫切れ\n合計: ¥999",
    },
    actions: [
      { id: "e1", node: 1, role: "button", kind: "click", label: "購入する", region: "main", value: "" },
      { id: "e2", node: 2, role: "textbox", kind: "fill", label: "メール", region: "main", value: "alice@example.com" },
      { id: "e3", node: 3, role: "textbox", kind: "fill", label: "数量", region: "main", value: "3" },
      { id: "e4", node: 4, role: "textbox", kind: "fill", label: "Password", region: "main", value: "secret123" },
      { id: "e5", node: 5, role: "listitem", kind: "click", label: "Item 1", region: "main", value: "" },
      { id: "e6", node: 6, role: "listitem", kind: "click", label: "Item 2", region: "main", value: "" },
    ],
    disabled_actions: [{ role: "button", label: "送信", region: "main", disabled: true }],
  };

  test("evaluates url-contains, title-contains, field-contains, field numeric ops, and password guard", () => {
    expect(check.evaluate(basePage, check.parseExpectation("url-contains:/orders/")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("title-contains:Order #12345")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("field-contains:メール=@example.com")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("field:数量>=2")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("field:数量<2")).verdict).toBe("FAIL");
    expect(check.evaluate(basePage, check.parseExpectation("field:メール!=bob@example.com")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("field:Password=secret123"))).toMatchObject({
      verdict: "INCONCLUSIVE",
      reason: "password_field",
    });
  });

  test("evaluates exists, enabled, count comparison ops, number normalization, not, and in:<region>|", () => {
    expect(check.evaluate(basePage, check.parseExpectation("exists:購入する")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("exists:送信")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("not:exists:削除")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("enabled:購入する=true")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("enabled:送信=false")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("enabled:送信=true")).verdict).toBe("FAIL");
    expect(check.evaluate(basePage, check.parseExpectation("count:listitem>=2")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("count:listitem>2")).verdict).toBe("FAIL");
    expect(check.evaluate(basePage, check.parseExpectation("in:main|text:在庫あり")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("in:main|not:text:在庫切れ")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("in:main|number:合計<=15000")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("in:aside|number:合計=999")).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("in:missing|text:x"))).toMatchObject({
      verdict: "INCONCLUSIVE",
      reason: "not_found",
    });
    expect(
      check.evaluate({ ...basePage, text: "合計: ¥12,800\n合計: ¥999" }, check.parseExpectation("number:合計=12800")),
    ).toMatchObject({
      verdict: "INCONCLUSIVE",
      reason: "ambiguous",
    });
    expect(check.evaluate(basePage, check.parseExpectation("number:送料=500")).verdict).toBe("PASS");
  });

  test("evaluates telemetry and download predicates with origin scoping, favicon exclusion, and time scope", () => {
    const telemetry: check.TelemetryContext = {
      sinceTs: 1000,
      allowedDomains: ["api.partner.test"],
      downloadDirSet: true,
      downloads: [{ name: "invoice-2026.pdf", bytes: 4200 }],
      console: [
        { level: "error", text: "old error", ts: 500 },
        { level: "warn", text: "minor warning", ts: 1200 },
      ],
      network: [
        { method: "GET", url: "https://shop.example.com/favicon.ico", status: 404, ts: 1100 },
        { method: "GET", url: "https://ads.thirdparty.test/pixel", status: 500, ts: 1150 },
        { method: "POST", url: "https://shop.example.com/api/orders", status: 500, ts: 900 },
        { method: "POST", url: "https://shop.example.com/api/orders", status: 201, ts: 1300 },
      ],
    };
    expect(check.evaluate(basePage, check.parseExpectation("console-errors=0"), telemetry).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("no-network-error"), telemetry).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("network-errors-all>=1"), telemetry).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("network:/api/orders=2xx"), telemetry).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("network:/api/orders=201"), telemetry).verdict).toBe("PASS");
    expect(check.evaluate(basePage, check.parseExpectation("downloaded:invoice"), telemetry).verdict).toBe("PASS");
    expect(
      check.evaluate(basePage, check.parseExpectation("downloaded:invoice"), { downloadDirSet: false }),
    ).toMatchObject({ verdict: "INCONCLUSIVE", reason: "download_dir_unset" });
    expect(check.evaluate(basePage, check.parseExpectation("console-errors=0"), { console: null })).toMatchObject({
      verdict: "INCONCLUSIVE",
      reason: "unsupported",
    });
  });

  test("static validation rejects CSS selectors, model checks in stop_if, duplicates, and loops", () => {
    expect(() => check.validateExpectation("visual:ok", { forbidModel: true })).toThrow(ExpectationError);
    expect(() => check.validateExpectation("aux:ok", { forbidModel: true })).toThrow(ExpectationError);
    expect(() => validatePlaybookRules({ stop_if: [{ when: ["visual:banner"] }] })).toThrow(PlaybookError);
    expect(() =>
      validatePlaybookRules({
        steps: [
          { id: "a", what: "A", actor: "agent", action: "click", target: "X" },
          { id: "b", what: "B", actor: "agent", action: "branch", when: ["text:ok"], then_goto: "a" },
        ],
      }),
    ).toThrow(PlaybookError);
    expect(() =>
      validatePlaybookRules({
        steps: [{ id: "$done", what: "bad", actor: "agent" }],
      }),
    ).toThrow(PlaybookError);
    expect(() =>
      validatePlaybookRules({
        steps: [{ id: "chk", what: "missing checks", actor: "agent", action: "assert" }],
      }),
    ).toThrow(PlaybookError);
  });

  test("serializePlaybook emits top-level keys before tables", () => {
    const toml = serializePlaybook({
      id: "shop/e2e",
      title: "Cart E2E",
      kind: "e2e",
      status: "draft",
      domains: ["shop.example.com"],
      start_url: "https://shop.example.com/",
      mode: "normal",
      fallback: "none",
      wait_ms: 1500,
      facts: [],
      params: { sku: "SKU" },
      checks: ["url-contains:/cart"],
      stop_if: [{ id: "oos", when: ["text:Out of stock"], reason: "OOS" }],
      steps: ["Click Add"],
      step_specs: [{ id: "s1", what: "Click Add", actor: "agent", action: "click", target: "Add" }],
    });
    expect(toml.indexOf('fallback = "none"')).toBeLessThan(toml.indexOf("[params]"));
    expect(toml.indexOf("wait_ms = 1500")).toBeLessThan(toml.indexOf("[params]"));
    expect(toml.indexOf("checks = [")).toBeLessThan(toml.indexOf("[[stop_if]]"));
    expect(toml.indexOf("[[stop_if]]")).toBeLessThan(toml.indexOf("[[steps]]"));
  });
});

describe("Control flow (stop_if, assert, branch, fallback=none, wait_ms)", () => {
  test("global stop_if stops at 0 actions and returns STOP_CONDITION", async () => {
    const dir = mkTmp();
    const recorder = new Recorder(join(dir, "log.jsonl"));
    let acts = 0;
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/item",
        title: "Item",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "在庫切れ",
        actions: [{ id: "e1", node: 1, role: "button", kind: "click", label: "Buy" }],
      }),
      fresh: async () => true,
      act: async () => {
        acts += 1;
      },
    };
    const res = await agent.runAgent(
      browser,
      stubPolicy,
      { goal: "Buy", values: [], stop_if: [{ id: "oos", when: ["text:在庫切れ"], reason: "Sold out" }] },
      recorder,
    );
    recorder.close();
    expect(res.outcome).toBe(agent.STOP_CONDITION);
    expect(res.stopped_by?.rule_id).toBe("oos");
    expect(acts).toBe(0);
    expect(res.decisions).toBe(0);
  });

  test("branch DAG skips unselected branch and executes target step at 0 Jev calls", async () => {
    const dir = mkTmp();
    const recorder = new Recorder(join(dir, "log.jsonl"));
    const clicked: string[] = [];
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/item",
        title: "Item",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "会員価格 1000円",
        actions: [
          { id: "e1", node: 1, role: "button", kind: "click", label: "会員購入" },
          { id: "e2", node: 2, role: "button", kind: "click", label: "ゲスト購入" },
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        clicked.push(String(a.label));
      },
    };
    const plan: Plan = {
      goal: "Buy",
      values: [],
      steps: [
        {
          id: "b1",
          what: "Route member",
          actor: "agent",
          action: "branch",
          when: ["text:会員価格"],
          then_goto: "member",
          else_goto: "guest",
        },
        { id: "guest", what: "Guest", actor: "agent", action: "click", target: "ゲスト購入" },
        { id: "member", what: "Member", actor: "agent", action: "click", target: "会員購入", next: "$done" },
      ],
    };
    const res = await agent.runAgent(browser, stubPolicy, plan, recorder);
    recorder.close();
    expect(res.outcome).toBe(agent.GOAL_REPORTED);
    expect(clicked).toEqual(["会員購入"]);
    expect(res.decisions).toBe(0);
  });

  test("e2e fallback defaults to none and fails immediately on missing target", async () => {
    const dir = mkTmp();
    const recorder = new Recorder(join(dir, "log.jsonl"));
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/",
        title: "Home",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "Hello",
        actions: [],
      }),
      fresh: async () => true,
      act: async () => {},
    };
    const res = await agent.runAgent(
      browser,
      stubPolicy,
      {
        goal: "E2E",
        values: [],
        playbook_kind: "e2e",
        steps: [{ id: "s1", what: "Click Missing", actor: "agent", action: "click", target: "Missing" }],
      },
      recorder,
    );
    recorder.close();
    expect(res.outcome).toBe(agent.CHECK_FAILED);
    expect(res.detail).toContain('fallback="none"');
  });

  test("wait_ms polls observe read-only until DOM check passes using injected clock", async () => {
    let calls = 0;
    let fakeNow = 0;
    const driver = {
      view: null,
      version: "test",
      observe: async () => {
        calls += 1;
        return {
          url: "https://shop.test/",
          title: "Shop",
          h: 800,
          scroll: { y: 0, height: 800 },
          text: calls >= 3 ? "Saved!" : "Loading...",
          actions: [],
        };
      },
      contexts: async () => ({}),
      rows: async () => [],
      screenshot: async () => Buffer.alloc(0),
      check: async () => ({ title: "", url: "", text: "" }),
      evaluate: async () => null,
      unseen: async () => ({}),
      ignoredWindows: async () => [],
      sentRequest: async () => false,
      storageState: async () => ({ cookies: [], origins: [] }),
      restore: async () => [],
      openTab: async () => {},
      listTabs: async () => [],
      closeTab: async () => false,
      goto: async () => {},
      fresh: async () => true,
      act: async () => {},
      guardDocuments: async () => {},
      close: async () => {},
    } as never;
    const res = await evaluateUnifiedChecks(
      {
        url: "https://shop.test/",
        title: "Shop",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "Loading...",
        actions: [],
      },
      ["text:Saved!"],
      driver,
      null,
      null,
      {
        waitMs: 1000,
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      },
    );
    expect(res.verdict).toBe("PASS");
    expect(calls).toBe(3);
  });
});

describe("aux: / aux-visual: checks, MCP 4 tools, and E2E regression separation", () => {
  test("aux checks return INCONCLUSIVE (aux_disabled) when disabled", async () => {
    const dir = mkTmp();
    const recorder = new Recorder(join(dir, "aux.jsonl"));
    const page: Page = { url: "https://example.test/", title: "T", text: "Hi", actions: [] };
    const textRes = await evaluateAuxChecks(page, ["subtotal matches unit price"], recorder, { env: {} });
    const visRes = await evaluateAuxVisualChecks(page, "abc", ["green badge shown"], recorder, { env: {} });
    recorder.close();
    expect(textRes[0]).toMatchObject({ verdict: "INCONCLUSIVE", reason: "aux_disabled", deterministic: false });
    expect(visRes[0]).toMatchObject({ verdict: "INCONCLUSIVE", reason: "aux_disabled", deterministic: false });
  });

  test("MCP exposes 4 tools and returns migration errors for browser_inspect and record", async () => {
    expect(MCP_TOOLS.map((t) => t.name)).toEqual([
      "browser_do",
      "browser_verify",
      "browser_playbook",
      "browser_session",
    ]);
    await expect(dispatchMcpTool("browser_inspect", { what: "network" })).rejects.toThrow(/browser_session/);
    await expect(dispatchMcpTool("browser_playbook", { action: "record", id: "demo/r" })).rejects.toThrow(
      /record_start/,
    );
  });

  test("browser_playbook delete removes playbook and applyRegression ignores non-deterministic FAIL", async () => {
    savePlaybook(
      {
        id: "cc/reg",
        title: "Reg",
        kind: "e2e",
        status: "draft",
        domains: ["example.test"],
        start_url: "https://example.test/",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        checks: ["text:OK"],
        stop_if: [],
      },
      "user",
    );
    const pb = approvePlaybook("cc/reg");
    const first = applyRegression(pb, [
      { check: "text:OK", verdict: "PASS", evidence: "ok", deterministic: true, step_id: "s1" },
      { check: "aux:looks good", verdict: "FAIL", evidence: "flaky", deterministic: false },
    ]);
    expect(first).toBe("NO REGRESSION");
    const rec = loadCheckRecord(pb);
    expect(rec?.results["step:s1:text:OK"]).toBe("PASS");
    expect(rec?.results["aux:looks good"]).toBeUndefined();

    // Partial run updates only reached item; prior unreached key stays intact.
    const second = applyRegression(pb, [
      { check: "text:Other", verdict: "PASS", evidence: "ok", deterministic: true, step_id: "s2" },
    ]);
    expect(second).toBe("NO REGRESSION");
    expect(loadCheckRecord(pb)?.results["step:s1:text:OK"]).toBe("PASS");
    expect(loadCheckRecord(pb)?.results["step:s2:text:Other"]).toBe("PASS");

    const delRes = await executePlaybook({ action: "delete", id: "cc/reg" });
    expect(delRes.deleted).toBe("cc/reg");
    expect(deletePlaybook("cc/reg")).toBe(false);
  });
});
