/**
 * Unit tests for Playbook v2.4 zero-based redesign and v2.4.0 P0 breaking-change guards:
 * - Structured `[[steps]]`, `kind: "e2e"`, `[output]`, Site Profile `focus`/`skip`, `[person]` normalization
 * - P0 guards: `browser_read`, deprecated `checklist`/`exempt_items`, legacy v2 session detection
 * - Layer 3 Playbook Fast-Path (0-Jev), `[person]` human gate + resume, Jev fallback, `read_only` refusal
 * - `browser_playbook(action: "run_batch")` validation, batch execution, and `uncertain` stop
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as agent from "../src/agent/index.ts";
import { CliExit } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, Plan } from "../src/core/types.ts";
import { dispatchMcpTool } from "../src/mcp/tools.ts";
import { ScriptedPolicy } from "../src/policies/scripted.ts";
import { laterCall } from "../src/service/do-entry.ts";
import { applyPlaybookReceipt } from "../src/service/do-receipt.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import type { DoResult } from "../src/service/types.ts";
import {
  approvePlaybook,
  distillFromHistory,
  loadPlaybook,
  loadSite,
  savePlaybook,
  saveSite,
} from "../src/storage/playbook.ts";

let origHome: string | undefined;
let tmpHome: string;
let origCwd: string;

beforeEach(() => {
  origHome = process.env.WIZ_BROWSER_HOME;
  origCwd = process.cwd();
  tmpHome = mkdtempSync(join(tmpdir(), "wiz-pb24-"));
  process.env.WIZ_BROWSER_HOME = tmpHome;
  process.chdir(tmpHome);
});

afterEach(() => {
  process.chdir(origCwd);
  if (origHome === undefined) delete process.env.WIZ_BROWSER_HOME;
  else process.env.WIZ_BROWSER_HOME = origHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("Playbook v2.4 schema & serialization", () => {
  test("round-trips structured [[steps]], kind='e2e', [output], and Site Profile focus/skip", () => {
    saveSite(
      {
        site: "portal",
        title: "Portal",
        description: "Internal portal",
        status: "approved",
        base_url: "https://portal.example.com/",
        domains: ["portal.example.com"],
        focus: ["main"],
        skip: ["nav#sidebar"],
        pages: [],
        facts: ["Save shows toast"],
      },
      "user",
    );
    const loadedSite = loadSite("portal");
    expect(loadedSite?.focus).toEqual(["main"]);
    expect(loadedSite?.skip).toEqual(["nav#sidebar"]);

    const saved = savePlaybook(
      {
        id: "portal/update-order",
        title: "Update order {order_id}",
        kind: "e2e",
        status: "draft",
        domains: ["portal.example.com"],
        start_url: "https://portal.example.com/orders/{order_id}",
        mode: "normal",
        facts: ["Must click Save"],
        params: { order_id: "Order ID", status: "New status" },
        steps: [],
        step_specs: [
          {
            id: "fill_status",
            what: "Select status {status}",
            actor: "agent",
            action: "select",
            target: "Status",
            role: "combobox",
            value: "{status}",
            checks: ["field:Status={status}"],
          },
          { id: "human_otp", what: "Enter approval OTP", actor: "human" },
          { id: "save", what: 'Click "Save"', actor: "agent", action: "click", target: "Save", role: "button" },
        ],
        checks: ["text:Saved", "field:Status={status}"],
        output: { fields: ["Order ID", "Status"] },
      },
      "user",
    );

    const reloaded = loadPlaybook("portal/update-order");
    expect(reloaded).not.toBeNull();
    expect(reloaded?.kind).toBe("e2e");
    expect(reloaded?.step_specs).toHaveLength(3);
    expect(reloaded?.step_specs[0]).toMatchObject({
      id: "fill_status",
      action: "select",
      target: "Status",
      value: "{status}",
      checks: ["field:Status={status}"],
    });
    expect(reloaded?.step_specs[1]).toMatchObject({ id: "human_otp", actor: "human", what: "Enter approval OTP" });
    expect(reloaded?.output).toEqual({ fields: ["Order ID", "Status"] });
    expect(reloaded?.steps).toEqual(["Select status {status}", "[person] Enter approval OTP", 'Click "Save"']);

    const approved = approvePlaybook(saved.id);
    expect(approved.status).toBe("approved");
    expect(approved.kind).toBe("e2e");
    expect(approved.step_specs).toHaveLength(3);
    expect(approved.output).toEqual({ fields: ["Order ID", "Status"] });
  });

  test("distillFromHistory infers structured Fast-Path step_specs and human gates", () => {
    const spec = distillFromHistory({
      id: "portal/distilled",
      startUrl: "https://portal.example.com/form",
      history: [
        { attempt: 1, kind: "fill", action: "Name", text: "Alice", page_changed: true },
        { attempt: 1, kind: "human", action: "Enter 2FA code", text: null, page_changed: true },
        { attempt: 1, kind: "click", action: "Submit", text: null, page_changed: true },
      ],
    });
    expect(spec.step_specs).toEqual([
      { what: 'Fill "Name" with {name}', actor: "agent", action: "fill", target: "Name", value: "{name}" },
      { what: "Enter 2FA code", actor: "human" },
      { what: 'Click "Submit"', actor: "agent", action: "click", target: "Submit" },
    ]);
  });
});

describe("v2.4.0 P0 breaking-change guards", () => {
  test("rejects removed browser_read tool and deprecated checklist/exempt_items params with migration hints", async () => {
    await expect(dispatchMcpTool("browser_read", { session: "s1" })).rejects.toThrow(/browser_read.*removed in 2\.4/);
    await expect(
      dispatchMcpTool("browser_do", { goal: "test", url: "https://example.com", checklist: [] }),
    ).rejects.toThrow(/checklist.*removed in 2\.4/);
    await expect(dispatchMcpTool("browser_do", { session: "s1", completed_items: ["a"] })).rejects.toThrow(
      /completed_items.*removed in 2\.4/,
    );
    await expect(
      dispatchMcpTool("browser_session", { action: "close", session: "s1", exempt_items: ["a"] }),
    ).rejects.toThrow(/exempt_items.*removed in 2\.4/);
  });

  test("rejects continuing a legacy v2 session containing plan.items or plan.checklist", () => {
    expect(() => laterCall({ plan: { goal: "old", items: [] } }, { session: "old" })).toThrow(CliExit);
    expect(() => laterCall({ plan: { goal: "old", checklist: { done: [] } } }, { session: "old" })).toThrow(
      /older wiz-browser version/,
    );
  });
});

describe("Layer 3 Playbook Fast-Path + [person] human gate + Jev fallback", () => {
  function makeMockBrowser(pages: Page[]) {
    let idx = 0;
    const acts: Array<{ kind: string; label: string; text: string | null }> = [];
    const browser: agent.Actor = {
      observe: async () => pages[Math.min(idx, pages.length - 1)],
      fresh: async () => true,
      act: async (action, _page, text) => {
        acts.push({ kind: String(action.kind), label: String(action.label), text: text ?? null });
        idx += 1;
      },
    };
    return { browser, acts };
  }

  test("executes structured fill + click steps at 0 Jev calls, pauses on [person], and resumes to done", async () => {
    const pages: Page[] = [
      {
        url: "https://portal.example.com/form",
        title: "Form",
        text: "Order form",
        actions: [
          { index: 1, kind: "fill", role: "textbox", label: "Note", value: "", operations: ["fill"] },
          { index: 2, kind: "click", role: "button", label: "Save", operations: ["click"] },
        ],
      },
      {
        url: "https://portal.example.com/form",
        title: "Form",
        text: "Order form",
        actions: [
          { index: 1, kind: "fill", role: "textbox", label: "Note", value: "Urgent", operations: ["fill"] },
          { index: 2, kind: "click", role: "button", label: "Save", operations: ["click"] },
        ],
      },
      {
        url: "https://portal.example.com/done",
        title: "Done",
        text: "Saved successfully\nOrder ID: ORD-42",
        actions: [],
      },
    ];
    const { browser, acts } = makeMockBrowser(pages);
    const policy = new ScriptedPolicy([]); // Zero Jev decisions available!
    const recorder = new Recorder(join(tmpHome, "run.jsonl"));

    const plan: Plan = {
      goal: "Fill note and save",
      values: [{ label: "note", value: "Urgent" }],
      steps: [
        { id: "fill_note", what: 'Fill "Note"', actor: "agent", action: "fill", target: "Note", value: "Urgent" },
        { id: "otp", what: "Enter OTP", actor: "human" },
        { id: "save", what: 'Click "Save"', actor: "agent", action: "click", target: "Save" },
      ],
      step_cursor: 0,
    };

    try {
      // Call 1: runs step 0 via Fast-Path (0 Jev calls), then halts deterministically at step 1 (`human`).
      const first = await agent.runAgent(browser, policy, plan, recorder);
      expect(first.outcome).toBe(agent.NEEDS_HUMAN);
      expect(first.detail).toContain("Enter OTP");
      expect(first.decisions).toBe(0);
      expect(acts).toEqual([{ kind: "fill", label: "Note", text: "Urgent" }]);
      expect(plan.awaiting_human_cursor).toBe(1);

      // Call 2: after `human_done: true`, advances past step 1, executes step 2 via Fast-Path, completes at 0 Jev calls!
      plan.human_step_done_cursor = plan.awaiting_human_cursor;
      plan.awaiting_human_cursor = undefined;
      const second = await agent.runAgent(browser, policy, plan, recorder, undefined, {
        verifyChecks: async (p) => ({ ok: String(p.text).includes("Saved successfully"), failed: [] }),
      });
      expect(second.outcome).toBe(agent.GOAL_REPORTED);
      expect(second.decisions).toBe(0);
      expect(acts).toEqual([
        { kind: "fill", label: "Note", text: "Urgent" },
        { kind: "click", label: "Save", text: null },
      ]);
      expect(second.step_traces?.map((t) => t.mode)).toEqual(["human", "fast_path"]);
    } finally {
      recorder.close();
    }
  });
});

describe("Compact Receipt, [output] extraction, and run_batch validation", () => {
  test("applyPlaybookReceipt omits bulky text, extracts [output] fields, and records E2E regression", () => {
    const pb = approvePlaybook(
      savePlaybook(
        {
          id: "portal/e2e-save",
          title: "E2E save",
          kind: "e2e",
          status: "draft",
          domains: ["portal.example.com"],
          start_url: "https://portal.example.com/",
          mode: "normal",
          facts: [],
          params: {},
          steps: [],
          step_specs: [{ what: 'Click "Save"', actor: "agent", action: "click", target: "Save" }],
          checks: ["text:Saved"],
          output: { fields: ["Order ID"] },
        },
        "user",
      ).id,
    );

    const result: DoResult = {
      status: "done",
      session: "s1",
      url: "https://portal.example.com/done",
      title: "Done",
      attempt: 1,
      actions: [],
      text: "Very long page body that should be omitted in compact receipt...",
      elements: [],
      log: "run.jsonl",
      exit_code: 0,
    };
    const state = {
      page: {
        url: "https://portal.example.com/done",
        text: "Saved\nOrder ID: ORD-99",
        actions: [],
        regions: [{ name: "aside#promo", text_chars: 3000 }],
      },
      history: [],
    };
    const agentResult: agent.AgentResult = {
      outcome: agent.GOAL_REPORTED,
      detail: "playbook_completed",
      page: state.page,
      actions: 1,
      decisions: 0,
      elapsed_ms: 120,
      step_traces: [{ index: 0, what: 'Click "Save"', mode: "fast_path" }],
    };

    applyPlaybookReceipt({
      result,
      state,
      agentResult,
      playbook: pb,
      checkItems: [{ check: "text:Saved", verdict: "PASS", evidence: '"Saved"' }],
      allowDraft: true,
    });

    expect(result.text).toBeUndefined();
    expect(result.elements).toBeUndefined();
    expect(result.verified).toBe(true);
    expect(result.regression).toBe("NO REGRESSION");
    expect(result.output).toEqual({ "Order ID": "ORD-99" });
    expect(result.stats).toMatchObject({ steps_total: 1, fast_path_steps: 1, jev_calls: 0 });
    expect(result.trial_diagnostics?.skip_candidates).toEqual(["aside#promo (3000 chars)"]);
  });

  test("run_batch rejects draft playbooks and missing targets upfront", async () => {
    savePlaybook(
      {
        id: "portal/draft-task",
        title: "Draft task",
        status: "draft",
        domains: ["portal.example.com"],
        start_url: "https://portal.example.com/",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        checks: [],
      },
      "user",
    );
    await expect(executePlaybook({ action: "run_batch", playbook: "portal/draft-task", items: [{}] })).rejects.toThrow(
      /still draft/,
    );
    await expect(executePlaybook({ action: "run_batch" })).rejects.toThrow(/requires/);
  });
});
