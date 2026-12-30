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

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { evaluateAuxChecks, evaluateAuxVisualChecks } from "../src/agent/aux-check.ts";
import * as agent from "../src/agent/index.ts";
import type { Actor } from "../src/agent/outcomes.ts";
import * as check from "../src/check/index.ts";
import { ExpectationError, PlaybookError } from "../src/core/errors.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan, Policy, VisualClaimVerdict } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import { dispatchMcpTool, MCP_TOOLS } from "../src/mcp/tools.ts";
import { compilePhases } from "../src/service/do-spec.ts";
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
import { finalCheckpoint } from "./helpers.ts";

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
        steps: [{ id: "chk", what: "missing expect", actor: "agent", action: "checkpoint" }],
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
      stop_if: [{ id: "oos", when: ["text:Out of stock"], reason: "OOS" }],
      steps: ["Click Add"],
      step_specs: [
        { id: "s1", what: "Click Add", actor: "agent", action: "click", target: "Add" },
        finalCheckpoint(["url-contains:/cart"]),
      ],
    });
    expect(toml.indexOf('fallback = "none"')).toBeLessThan(toml.indexOf("[params]"));
    expect(toml.indexOf("wait_ms = 1500")).toBeLessThan(toml.indexOf("[params]"));
    expect(toml.indexOf("expect = [")).toBeGreaterThan(toml.indexOf("[[steps]]"));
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
        step_specs: [finalCheckpoint(["text:OK"])],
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

  test("not:visual:, not:aux:, and not:aux-visual: invert PASS<->FAIL, keep INCONCLUSIVE, and preserve raw check text", async () => {
    const dir = mkTmp();
    const recorder = new Recorder(join(dir, "neg-model.jsonl"));
    mkdirSync(home(), { recursive: true });
    writeFileSync(
      join(home(), "aux.json"),
      JSON.stringify({
        default: "luna",
        default_vision: "luna",
        models: {
          luna: {
            protocol: "openai-responses",
            model: "gpt-6-luna",
            api_key: "sk-test-stub",
            vision: true,
          },
        },
      }),
    );
    vi.stubEnv("WIZ_BROWSER_AUX", "");
    vi.stubEnv("WIZ_BROWSER_AUX_VISION", "");

    const page: Page = { url: "https://example.test/", title: "Demo", text: "Hello", actions: [] };
    const driver = {
      view: null,
      version: "test",
      observe: async () => page,
      screenshotJpeg: async () => "ZmFrZS1qcGVn",
    } as never;
    const visionPolicy: Policy = {
      ...stubPolicy,
      verifyVisualClaims: async (_jpeg, claims) =>
        new Map<string, VisualClaimVerdict>(
          claims.map((c) => {
            if (c === "banner shown") return [c, { verdict: "MET", confidence: 0.92 }];
            if (c === "error icon shown") return [c, { verdict: "NOT_MET", confidence: 0.12 }];
            return [c, { verdict: "UNKNOWN", confidence: 0.5 }];
          }),
        ),
    };

    const auxReplies = [
      JSON.stringify({
        results: [
          { claim: "shows discount", verdict: "PASS", evidence: "discount visible" },
          { claim: "shows out of stock", verdict: "FAIL", evidence: "in stock" },
          { claim: "unclear text", verdict: "INCONCLUSIVE", evidence: "ambiguous" },
        ],
      }),
      JSON.stringify({
        results: [
          { claim: "red badge visible", verdict: "PASS", evidence: "red badge" },
          { claim: "broken layout", verdict: "FAIL", evidence: "aligned" },
          { claim: "faint watermark", verdict: "INCONCLUSIVE", evidence: "too faint" },
        ],
      }),
    ];
    let fetchIdx = 0;
    const fetchFn = (async () => {
      const text = auxReplies[fetchIdx++] ?? "";
      return new Response(JSON.stringify({ output_text: text, usage: { input_tokens: 10, output_tokens: 10 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const res = await evaluateUnifiedChecks(
        page,
        [
          "not:visual:banner shown",
          "not:visual:error icon shown",
          "not:visual:blurry badge",
          "not:aux:shows discount",
          "not:aux:shows out of stock",
          "not:aux:unclear text",
          "not:aux-visual:red badge visible",
          "not:aux-visual:broken layout",
          "not:aux-visual:faint watermark",
        ],
        driver,
        visionPolicy,
        recorder,
        { fetchFn },
      );

      expect(res.items.map((i) => ({ check: i.check, verdict: i.verdict }))).toEqual([
        { check: "not:visual:banner shown", verdict: "FAIL" },
        { check: "not:visual:error icon shown", verdict: "PASS" },
        { check: "not:visual:blurry badge", verdict: "INCONCLUSIVE" },
        { check: "not:aux:shows discount", verdict: "FAIL" },
        { check: "not:aux:shows out of stock", verdict: "PASS" },
        { check: "not:aux:unclear text", verdict: "INCONCLUSIVE" },
        { check: "not:aux-visual:red badge visible", verdict: "FAIL" },
        { check: "not:aux-visual:broken layout", verdict: "PASS" },
        { check: "not:aux-visual:faint watermark", verdict: "INCONCLUSIVE" },
      ]);

      // Without policy/recorder, negated checks still stay INCONCLUSIVE and preserve raw text.
      const noRecorder = await evaluateUnifiedChecks(
        page,
        ["not:visual:banner shown", "not:aux:shows discount", "not:aux-visual:red badge visible"],
        { observe: async () => page } as never,
        null,
        null,
      );
      expect(noRecorder.items.map((i) => ({ check: i.check, verdict: i.verdict }))).toEqual([
        { check: "not:visual:banner shown", verdict: "INCONCLUSIVE" },
        { check: "not:aux:shows discount", verdict: "INCONCLUSIVE" },
        { check: "not:aux-visual:red badge visible", verdict: "INCONCLUSIVE" },
      ]);
    } finally {
      recorder.close();
    }
  });
});

describe("PR #478 Stage 1/2 P1 regression fixes", () => {
  test("runDoneGate enforces phase asserts and later phases (cannot skip via premature done)", async () => {
    const dir = mkTmp();
    const recorder1 = new Recorder(join(dir, "phases-fail.jsonl"));
    const recorder2 = new Recorder(join(dir, "phases-pass.jsonl"));
    const recorder3 = new Recorder(join(dir, "phases-checks.jsonl"));
    const recorder4 = new Recorder(join(dir, "steps-control.jsonl"));

    const alwaysDonePolicy: Policy = {
      ...stubPolicy,
      perceive: async () => ({
        goalDone: 0.99,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.95,
      }),
    };

    try {
      // 1. Premature done on Phase 1 triggers Phase 1 assert and fails with CHECK_FAILED (never runs Phase 2).
      const compiledFail = compilePhases([
        { id: "p1", goal: "Search Tokyo", checkpoints: [{ expect: ["text:Phase1Done"] }] },
        { id: "p2", goal: "Open detail", checkpoints: [{ expect: ["text:Phase2Done"] }] },
      ]);
      const browserFail: Actor = {
        observe: async () => ({
          url: "https://shop.test/",
          title: "Home",
          h: 800,
          scroll: { y: 0, height: 800 },
          text: "Home page only",
          actions: [],
        }),
        fresh: async () => true,
        act: async () => {},
      };
      const failPlan: Plan = {
        goal: "Search Tokyo -> Open detail",
        values: [],
        steps: compiledFail.steps,
        step_cursor: 0,
      };
      const failRes = await agent.runAgent(browserFail, alwaysDonePolicy, failPlan, recorder1);
      expect(failRes.outcome).toBe(agent.CHECK_FAILED);
      expect(failRes.detail).toContain("Phase 1 checkpoint");
      expect(failPlan.step_cursor).toBe(1);

      // 2. Completing Phase 1 -> assert passes -> Phase 2 executes -> assert passes -> GOAL_REPORTED.
      const compiledPass = compilePhases([
        { id: "p1", goal: "Search Tokyo", checkpoints: [{ expect: ["text:Phase1Done"] }] },
        { id: "p2", goal: "Open detail", checkpoints: [{ expect: ["text:Phase2Done"] }] },
      ]);
      let stage = 0;
      const acts: string[] = [];
      const browserPass: Actor = {
        observe: async () => ({
          url:
            stage === 0 ? "https://shop.test/" : stage === 1 ? "https://shop.test/search" : "https://shop.test/detail",
          title: "Shop",
          h: 800,
          scroll: { y: 0, height: 800 },
          text: stage === 0 ? "Start" : stage === 1 ? "Phase1Done" : "Phase1Done\nPhase2Done",
          actions:
            stage === 0
              ? [{ id: "e1", node: 1, role: "button", kind: "click", label: "Run Phase 1" }]
              : stage === 1
                ? [{ id: "e2", node: 2, role: "button", kind: "click", label: "Run Phase 2" }]
                : [],
        }),
        fresh: async () => true,
        act: async (a) => {
          acts.push(String(a.label));
          stage += 1;
        },
      };
      const phasePolicy: Policy = {
        ...stubPolicy,
        perceive: async (req) => {
          const btn = req.candidates[0];
          if (stage === 0 && btn?.raw.label === "Run Phase 1") {
            return {
              goalDone: 0,
              hasBlocker: 0,
              scores: new Map([[btn.key, 3.8]]),
              destructive: new Map(),
              fillValue: null,
              confidence: 0.9,
            };
          }
          if (
            stage === 1 &&
            req.instructions?.some((i) => i.includes("Open detail")) &&
            btn?.raw.label === "Run Phase 2"
          ) {
            return {
              goalDone: 0,
              hasBlocker: 0,
              scores: new Map([[btn.key, 3.8]]),
              destructive: new Map(),
              fillValue: null,
              confidence: 0.9,
            };
          }
          return {
            goalDone: 0.99,
            hasBlocker: 0,
            scores: new Map(),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        },
      };
      const passPlan: Plan = {
        goal: "Search Tokyo -> Open detail",
        values: [],
        steps: compiledPass.steps,
        step_cursor: 0,
      };
      const passRes = await agent.runAgent(browserPass, phasePolicy, passPlan, recorder2);
      expect(passRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(acts).toEqual(["Run Phase 1", "Run Phase 2"]);
      expect(passPlan.step_cursor).toBe(4);

      // 3. Phase with `checks` rejects premature done without advancing cursor, then advances once checks pass.
      const compiledChecks = compilePhases([
        { id: "p1", goal: "Prepare", checkpoints: [{ expect: ["text:Ready"], on_fail: "continue_work" }] },
        { id: "p2", goal: "Finish", checkpoints: [{ expect: ["text:Finished"] }] },
      ]);
      let ready = false;
      let finished = false;
      const browserChecks: Actor = {
        observe: async () => ({
          url: "https://shop.test/",
          title: "Shop",
          h: 800,
          scroll: { y: 0, height: 800 },
          text: finished ? "Ready\nFinished" : ready ? "Ready" : "Waiting",
          actions: !ready
            ? [{ id: "e1", node: 1, role: "button", kind: "click", label: "Make Ready" }]
            : !finished
              ? [{ id: "e2", node: 2, role: "button", kind: "click", label: "Finish Now" }]
              : [],
        }),
        fresh: async () => true,
        act: async (a) => {
          if (a.label === "Make Ready") ready = true;
          if (a.label === "Finish Now") finished = true;
        },
      };
      let checksTurn = 0;
      const checksPolicy: Policy = {
        ...stubPolicy,
        perceive: async (req) => {
          checksTurn += 1;
          // Turn 1 prematurely declares done while `Ready` is not on the page!
          if (checksTurn === 1) {
            return {
              goalDone: 0.99,
              hasBlocker: 0,
              scores: new Map(),
              destructive: new Map(),
              fillValue: null,
              confidence: 0.95,
            };
          }
          const btn = req.candidates[0];
          if (btn) {
            return {
              goalDone: 0,
              hasBlocker: 0,
              scores: new Map([[btn.key, 3.8]]),
              destructive: new Map(),
              fillValue: null,
              confidence: 0.9,
            };
          }
          return {
            goalDone: 0.99,
            hasBlocker: 0,
            scores: new Map(),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        },
      };
      const checksPlan: Plan = { goal: "Prepare -> Finish", values: [], steps: compiledChecks.steps, step_cursor: 0 };
      const checksRes = await agent.runAgent(browserChecks, checksPolicy, checksPlan, recorder3);
      expect(checksRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(ready).toBe(true);
      expect(finished).toBe(true);

      // 4. Drifted structured step followed by `assert` cannot be bypassed by premature done; prose step followed by `stop` stops cleanly.
      const stopPlan: Plan = {
        goal: "Review cart",
        values: [],
        steps: [
          { id: "prep", what: "Open cart", actor: "agent" },
          { id: "halt", what: "Stop before payment", actor: "agent", action: "stop", reason: "Check cart" },
        ],
        step_cursor: 0,
      };
      const stopRes = await agent.runAgent(browserFail, alwaysDonePolicy, stopPlan, recorder4);
      expect(stopRes.outcome).toBe(agent.STOP_CONDITION);
      expect(stopRes.stopped_by?.step_id).toBe("halt");

      const driftAssertPlan: Plan = {
        goal: "Submit and verify",
        values: [],
        steps: [
          { id: "s1", what: "Click Missing", actor: "agent", action: "click", target: "Missing" },
          { id: "s2", what: "Check saved", actor: "agent", action: "checkpoint", expect: ["text:Saved"] },
        ],
        step_cursor: 0,
      };
      const driftRes = await agent.runAgent(browserFail, alwaysDonePolicy, driftAssertPlan, recorder4);
      expect(driftRes.outcome).toBe(agent.CHECK_FAILED);
      expect(driftRes.detail).toContain("Premature completion rejected");
    } finally {
      recorder1.close();
      recorder2.close();
      recorder3.close();
      recorder4.close();
    }
  });

  test("resuming a [person] step without checks honors step.next forward jump, $done, and $stop", async () => {
    const dir = mkTmp();
    const recJump = new Recorder(join(dir, "human-jump.jsonl"));
    const recDone = new Recorder(join(dir, "human-done.jsonl"));
    const recStop = new Recorder(join(dir, "human-stop.jsonl"));
    const clicked: string[] = [];
    const browser: Actor = {
      observe: async () => ({
        url: "https://shop.test/checkout",
        title: "Checkout",
        h: 800,
        scroll: { y: 0, height: 800 },
        text: "Ready",
        actions: [
          { id: "e1", node: 1, role: "button", kind: "click", label: "Skipped Button" },
          { id: "e2", node: 2, role: "button", kind: "click", label: "Target Button" },
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        clicked.push(String(a.label));
      },
    };

    try {
      // 1. Forward step ID jump: skips `skipped` and runs `final` at 0 Jev calls.
      const jumpPlan: Plan = {
        goal: "Human jump",
        values: [],
        steps: [
          { id: "h1", what: "Approve manually", actor: "human", next: "final" },
          { id: "skipped", what: "Click Skipped", actor: "agent", action: "click", target: "Skipped Button" },
          { id: "final", what: "Click Target", actor: "agent", action: "click", target: "Target Button" },
        ],
        step_cursor: 0,
        human_step_done_cursor: 0,
      };
      const jumpRes = await agent.runAgent(browser, stubPolicy, jumpPlan, recJump);
      expect(jumpRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(jumpRes.decisions).toBe(0);
      expect(clicked).toEqual(["Target Button"]);
      expect(jumpPlan.step_cursor).toBe(3);

      // 2. `next: "$done"`: finishes cleanly at 0 Jev calls without running following steps (even prose steps).
      clicked.length = 0;
      const donePlan: Plan = {
        goal: "Human done",
        values: [],
        steps: [
          { id: "h1", what: "Approve manually", actor: "human", next: "$done" },
          { id: "later_prose", what: "Should not run", actor: "agent" },
          { id: "later_click", what: "Click Skipped", actor: "agent", action: "click", target: "Skipped Button" },
        ],
        step_cursor: 0,
        human_step_done_cursor: 0,
      };
      const doneRes = await agent.runAgent(browser, stubPolicy, donePlan, recDone);
      expect(doneRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(doneRes.decisions).toBe(0);
      expect(clicked).toEqual([]);
      expect(donePlan.step_cursor).toBe(3);

      // 3. `next: "$stop"`: stops cleanly with STOP_CONDITION and awaiting_stop_cursor set.
      clicked.length = 0;
      const stopPlan: Plan = {
        goal: "Human stop",
        values: [],
        steps: [
          { id: "h1", what: "Manual review", actor: "human", next: "$stop", reason: "Hold after manual review" },
          { id: "later_click", what: "Click Target", actor: "agent", action: "click", target: "Target Button" },
        ],
        step_cursor: 0,
        human_step_done_cursor: 0,
      };
      const stopRes = await agent.runAgent(browser, stubPolicy, stopPlan, recStop);
      expect(stopRes.outcome).toBe(agent.STOP_CONDITION);
      expect(stopRes.decisions).toBe(0);
      expect(stopRes.stopped_by).toMatchObject({
        source: "step_stop",
        step_id: "h1",
        step_index: 0,
        reason: "Hold after manual review",
      });
      expect(stopPlan.awaiting_stop_cursor).toBe(0);
      expect(clicked).toEqual([]);
    } finally {
      recJump.close();
      recDone.close();
      recStop.close();
    }
  });
});
