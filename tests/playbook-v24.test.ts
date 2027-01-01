/**
 * Unit tests for Playbook v2.4 zero-based redesign and v2.4.0 P0 breaking-change guards:
 * - Structured `[[steps]]`, `kind: "e2e"`, `[output]`, Site Profile `focus`/`skip`, `[person]` normalization
 * - P0 guards: `browser_read`, deprecated `checklist`/`exempt_items`, legacy v2 session detection
 * - Layer 3 Playbook Fast-Path (0-Jev), `[person]` human gate + resume, Jev fallback, `read_only` refusal
 * - `browser_playbook(action: "run_batch")` validation, batch execution, and `uncertain` stop
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as agent from "../src/agent/index.ts";
import { CliExit } from "../src/commands/context.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Page, PerceptionResult, Plan, Policy } from "../src/core/types.ts";
import { dispatchMcpTool } from "../src/mcp/tools.ts";
import { ScriptedPolicy } from "../src/policies/scripted.ts";
import { laterCall } from "../src/service/do-entry.ts";
import { applyPlaybookReceipt, assertEngineCapabilities, expandPlaybookSteps } from "../src/service/do-receipt.ts";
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
import { STATE_VERSION } from "../src/storage/state.ts";
import { finalCheckpoint } from "./helpers.ts";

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
          },
          finalCheckpoint(["field:Status={status}"]),
          { id: "human_otp", what: "Enter approval OTP", actor: "human" },
          { id: "save", what: 'Click "Save"', actor: "agent", action: "click", target: "Save", role: "button" },
          finalCheckpoint(["text:Saved", "field:Status={status}"]),
        ],
        output: { fields: ["Order ID", "Status"] },
      },
      "user",
    );

    const reloaded = loadPlaybook("portal/update-order");
    expect(reloaded).not.toBeNull();
    expect(reloaded?.kind).toBe("e2e");
    expect(reloaded?.step_specs).toHaveLength(5);
    expect(reloaded?.step_specs[0]).toMatchObject({
      id: "fill_status",
      action: "select",
      target: "Status",
      value: "{status}",
    });
    expect(reloaded?.step_specs[1]).toMatchObject({ action: "checkpoint", expect: ["field:Status={status}"] });
    expect(reloaded?.step_specs[2]).toMatchObject({ id: "human_otp", actor: "human", what: "Enter approval OTP" });
    expect(reloaded?.output).toEqual({ fields: ["Order ID", "Status"] });
    expect(reloaded?.steps).toEqual([
      "Select status {status}",
      "Checkpoint field:Status={status}",
      "[person] Enter approval OTP",
      'Click "Save"',
      "Checkpoint text:Saved, field:Status={status}",
    ]);

    const approved = approvePlaybook(saved.id);
    expect(approved.status).toBe("approved");
    expect(approved.kind).toBe("e2e");
    expect(approved.step_specs).toHaveLength(5);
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

  test("P2-4: laterCall rejects switching or attaching a different playbook mid-session", () => {
    const pb = approvePlaybook(
      savePlaybook(
        {
          id: "portal/one",
          title: "One",
          status: "draft",
          domains: ["portal.example.com"],
          start_url: "https://portal.example.com/",
          mode: "normal",
          facts: [],
          params: {},
          steps: [],
          step_specs: [finalCheckpoint(["text:Done"])],
        },
        "user",
      ).id,
    );
    approvePlaybook(
      savePlaybook(
        {
          id: "portal/two",
          title: "Two",
          status: "draft",
          domains: ["portal.example.com"],
          start_url: "https://portal.example.com/2",
          mode: "normal",
          facts: [],
          params: {},
          steps: [],
          step_specs: [finalCheckpoint(["text:Done"])],
        },
        "user",
      ).id,
    );
    // Attaching a playbook to a non-playbook session fails explicitly.
    expect(() =>
      laterCall(
        { state_version: STATE_VERSION, playbook: null, plan: { goal: "g", values: [] } },
        { session: "s1", playbook: "portal/one" },
      ),
    ).toThrow(/Cannot attach playbook "portal\/one"/);
    // Switching from one playbook to another mid-session fails explicitly.
    expect(() =>
      laterCall(
        { state_version: STATE_VERSION, playbook: pb.id, plan: { goal: "g", values: [] } },
        { session: "s1", playbook: "portal/two" },
      ),
    ).toThrow(/Cannot switch playbook from "portal\/one" to "portal\/two"/);
    // Continuing the same playbook succeeds.
    const updated = laterCall(
      { state_version: STATE_VERSION, playbook: pb.id, plan: { goal: "g", values: [] } },
      { session: "s1", playbook: "portal/one", note: "continue" },
    );
    expect(updated.plan.instructions).toEqual(["continue"]);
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
      plan.checkpoints = [{ expect: ["text:Saved successfully"], on_fail: "stop" }];
      const second = await agent.runAgent(browser, policy, plan, recorder);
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

  test("P0-1: validates upload step paths on expandPlaybookSteps, engine capabilities, and before Fast-Path execution", async () => {
    writeFileSync(join(tmpHome, ".env"), "SECRET=1\n");
    writeFileSync(join(tmpHome, "safe.txt"), "hello\n");

    const pbOutside = savePlaybook(
      {
        id: "portal/upload-outside",
        title: "Upload outside cwd",
        status: "draft",
        domains: ["portal.example.com"],
        start_url: "https://portal.example.com/upload",
        mode: "normal",
        facts: [],
        params: { file: "File" },
        steps: [],
        step_specs: [{ what: "Upload file", actor: "agent", action: "upload", target: "Attachment", value: "{file}" }],
      },
      "user",
    );
    expect(() => expandPlaybookSteps(pbOutside, { file: "/etc/passwd" })).toThrow(CliExit);
    expect(() => expandPlaybookSteps(pbOutside, { file: ".env" })).toThrow(CliExit);
    const expanded = expandPlaybookSteps(pbOutside, { file: "safe.txt" });
    expect(expanded?.[0]?.value).toMatch(/safe\.txt$/);

    // Remote browsers without `files` capability must refuse playbooks containing upload steps.
    writeFileSync(
      join(tmpHome, "browsers.json"),
      JSON.stringify({
        browsers: {
          remotebox: {
            type: "remote",
            session: {
              create: { url: "https://example.test/create" },
              url_from: "ws",
              id_from: "id",
              delete: { url: "https://example.test/{session_id}" },
            },
          },
        },
      }),
    );
    expect(() =>
      assertEngineCapabilities({ goal: "upload", url: "https://portal.example.com/upload" }, "remotebox", [], expanded),
    ).toThrow(/remote browser cannot read your files/);

    // Even if a Plan reaches runAgent directly with an unvalidated secret/outside upload path, Fast-Path refuses it.
    const acts: Array<{ kind: string; text: string | null }> = [];
    const browser: agent.Actor = {
      observe: async () => ({
        url: "https://portal.example.com/upload",
        title: "Upload",
        text: "Upload form",
        actions: [{ index: 1, kind: "upload", role: "button", label: "Attachment", operations: ["upload"] }],
      }),
      fresh: async () => true,
      act: async (a, _p, text) => {
        acts.push({ kind: String(a.kind), text: text ?? null });
      },
    };
    const recorder = new Recorder(join(tmpHome, "upload-guard.jsonl"));
    try {
      await expect(
        agent.runAgent(
          browser,
          new ScriptedPolicy([]),
          {
            goal: "Upload",
            values: [],
            steps: [{ what: "Upload secret", actor: "agent", action: "upload", target: "Attachment", value: ".env" }],
            step_cursor: 0,
          },
          recorder,
        ),
      ).rejects.toThrow(/Refusing to upload potential secret file/);
      expect(acts).toHaveLength(0);
    } finally {
      recorder.close();
    }
  });

  test("P0-3: enforces [person] human gate even when preceding step is prose-only or falls back to Jev, and blocks explicit_stop/done/mutating clicks", async () => {
    const pages: Page[] = [
      {
        url: "https://portal.example.com/cart",
        title: "Cart",
        text: "Cart ready",
        actions: [{ index: 1, kind: "click", role: "button", label: "Proceed to Checkout", operations: ["click"] }],
      },
      {
        url: "https://portal.example.com/checkout",
        title: "Checkout",
        text: "Order summary shown",
        actions: [{ index: 1, kind: "click", role: "button", label: "Confirm Payment", operations: ["click"] }],
      },
    ];
    const { browser, acts } = makeMockBrowser(pages);

    // 1. Preceding step is prose-only -> Jev clicks Proceed to Checkout, then explicit_stop matches on page 2 -> blocked by pending human gate!
    let turn = 0;
    const mockPolicy: Policy = {
      name: "mock",
      calls: [],
      config: () => ({}),
      async perceive(req): Promise<PerceptionResult> {
        turn += 1;
        const scores = new Map<string, number>();
        for (const c of req.candidates) scores.set(c.key, 3.8);
        return {
          goalDone: turn >= 3 ? 0.99 : 0,
          hasBlocker: 0,
          scores,
          destructive: new Map(),
          fillValue: null,
          confidence: 0.9,
        };
      },
    };
    const plan: Plan = {
      goal: "Stop when Order summary is shown",
      values: [],
      steps: [
        { what: "Navigate to checkout", actor: "agent" },
        { id: "pay", what: "Enter card and confirm payment", actor: "human" },
      ],
      step_cursor: 0,
    };
    const recorder = new Recorder(join(tmpHome, "human-gate.jsonl"));
    try {
      const res = await agent.runAgent(browser, mockPolicy, plan, recorder);
      expect(res.outcome).toBe(agent.NEEDS_HUMAN);
      expect(res.detail).toContain("Enter card and confirm payment");
      expect(plan.awaiting_human_cursor).toBe(1);
      // Proceed to Checkout ran, but Confirm Payment was NEVER clicked and explicit_stop did NOT finish!
      expect(acts).toEqual([{ kind: "click", label: "Proceed to Checkout", text: null }]);

      // Resuming with human_done advances step_cursor past the human gate (index 1 -> 2) and allows completion.
      plan.human_step_done_cursor = plan.awaiting_human_cursor;
      plan.awaiting_human_cursor = undefined;
      const doneRes = await agent.runAgent(browser, mockPolicy, plan, recorder);
      expect(doneRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(plan.step_cursor).toBe(2);
    } finally {
      recorder.close();
    }

    // 2. Without explicit_stop, Jev clicking a finalizing button ("Confirm Payment") across a human boundary is also blocked!
    turn = 0;
    const { browser: browser2, acts: acts2 } = makeMockBrowser(pages);
    const mutPlan: Plan = {
      goal: "Complete order",
      values: [],
      steps: [
        { what: "Navigate to checkout", actor: "agent" },
        { id: "pay", what: "Enter card and confirm payment", actor: "human" },
      ],
      step_cursor: 0,
    };
    const recorderMut = new Recorder(join(tmpHome, "human-gate-mut.jsonl"));
    try {
      const res = await agent.runAgent(browser2, mockPolicy, mutPlan, recorderMut);
      expect(res.outcome).toBe(agent.NEEDS_HUMAN);
      expect(res.detail).toContain("Enter card and confirm payment");
      expect(acts2).toEqual([{ kind: "click", label: "Proceed to Checkout", text: null }]);
    } finally {
      recorderMut.close();
    }

    // 3. Drifted structured step falls back to Jev, and Jev immediately tries `done` -> still blocked by pending human gate!
    const donePolicy: Policy = {
      name: "done-early",
      calls: [],
      config: () => ({}),
      async perceive(): Promise<PerceptionResult> {
        return {
          goalDone: 0.99,
          hasBlocker: 0,
          scores: new Map(),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.9,
        };
      },
    };
    const driftPlan: Plan = {
      goal: "Checkout",
      values: [],
      steps: [
        { what: 'Click "Old Checkout"', actor: "agent", action: "click", target: "Old Checkout" },
        { what: "Approve payment", actor: "human" },
      ],
      step_cursor: 0,
    };
    const recorder2 = new Recorder(join(tmpHome, "human-gate-done.jsonl"));
    try {
      const res = await agent.runAgent(makeMockBrowser(pages).browser, donePolicy, driftPlan, recorder2);
      expect(res.outcome).toBe(agent.NEEDS_HUMAN);
      expect(res.detail).toContain("Approve payment");
      expect(driftPlan.awaiting_human_cursor).toBe(1);
    } finally {
      recorder2.close();
    }
  });

  test("P1-2: Playbook Fast-Path detects blur revert, records jev_fallback ('blur revert'), does not advance step_cursor, and lets Jev use stepper", async () => {
    let qty = 1;
    let submittedQty: number | null = null;
    const acts: string[] = [];
    const browser: agent.Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://shop.test/cart",
        title: "Cart",
        text: submittedQty !== null ? `Order placed qty=${submittedQty}` : `Quantity: ${qty}`,
        marker: { qty, submittedQty },
        actions:
          submittedQty !== null
            ? []
            : [
                { index: 1, node: 1, kind: "fill", role: "textbox", label: "Quantity", value: String(qty) },
                { index: 2, node: 2, kind: "click", role: "button", label: "+" },
                { index: 3, node: 3, kind: "click", role: "button", label: "Place Order" },
              ],
      }),
      fresh: async () => true,
      evaluate: async (expr) => {
        if (expr.includes("field.blur()")) {
          // Simulate blur reverting typed fill back to 1.
          qty = 1;
          return "blurred";
        }
        return null;
      },
      act: async (action, _page, text) => {
        acts.push(`${String(action.kind)}:${String(action.label)}${text ? `=${text}` : ""}`);
        if (action.kind === "fill" && text) qty = Number(text);
        else if (action.kind === "click" && action.label === "+") qty += 1;
        else if (action.kind === "click" && action.label === "Place Order") submittedQty = qty;
      },
    };
    const stepperPolicy: Policy = {
      name: "stepper",
      calls: [],
      config: () => ({}),
      async perceive(req): Promise<PerceptionResult> {
        const plus = req.candidates.find((c) => c.raw.label === "+");
        const scores = new Map<string, number>();
        if (plus) scores.set(plus.key, 3.8);
        return { goalDone: 0, hasBlocker: 0, scores, destructive: new Map(), fillValue: null, confidence: 0.9 };
      },
    };
    const plan: Plan = {
      goal: "Order quantity 3",
      values: [{ label: "Quantity", value: "3" }],
      steps: [
        { id: "qty", what: 'Fill "Quantity" with 3', actor: "agent", action: "fill", target: "Quantity", value: "3" },
        { id: "order", what: 'Click "Place Order"', actor: "agent", action: "click", target: "Place Order" },
      ],
      step_cursor: 0,
    };
    const recorder = new Recorder(join(tmpHome, "blur-revert-pb.jsonl"));
    try {
      const res = await agent.runAgent(browser, stepperPolicy, plan, recorder);
      expect(res.outcome).toBe(agent.GOAL_REPORTED);
      expect(submittedQty).toBe(3);
      expect(acts).toEqual(["fill:Quantity=3", "click:+", "click:+", "click:Place Order"]);
      expect(res.step_traces).toContainEqual(
        expect.objectContaining({ index: 0, id: "qty", mode: "jev_fallback", reason: "blur revert" }),
      );
      expect(res.step_traces).toContainEqual(expect.objectContaining({ index: 1, id: "order", mode: "fast_path" }));
    } finally {
      recorder.close();
    }
  });

  test("P2-1: Playbook select step matches step.value uniquely and never picks a wrong option", async () => {
    const acts: Array<{ kind: string; label: string; value?: unknown }> = [];
    let selected = "Pending";
    const browser: agent.Actor = {
      observe: async (): Promise<Page> => ({
        url: "https://portal.example.com/order",
        title: "Order",
        text: `Status: ${selected}`,
        marker: { selected },
        actions: [
          ...(selected !== "Shipped"
            ? [
                {
                  index: 1,
                  node: 1,
                  kind: "select",
                  role: "combobox",
                  label: "Status → Shipped",
                  value: "shipped",
                  current_value: selected,
                },
              ]
            : []),
          ...(selected !== "Cancelled"
            ? [
                {
                  index: 2,
                  node: 1,
                  kind: "select",
                  role: "combobox",
                  label: "Status → Cancelled",
                  value: "cancelled",
                  current_value: selected,
                },
              ]
            : []),
        ],
      }),
      fresh: async () => true,
      act: async (a) => {
        acts.push({ kind: String(a.kind), label: String(a.label), value: a.value });
        if (a.value === "shipped") selected = "Shipped";
        if (a.value === "cancelled") selected = "Cancelled";
      },
    };
    const recorder = new Recorder(join(tmpHome, "select-pb.jsonl"));
    try {
      // 1. Multi-option select resolves uniquely by step.value at 0 Jev calls.
      const res = await agent.runAgent(
        browser,
        new ScriptedPolicy([]),
        {
          goal: "Mark order shipped",
          values: [],
          steps: [{ what: "Select Shipped", actor: "agent", action: "select", target: "Status", value: "Shipped" }],
          step_cursor: 0,
        },
        recorder,
      );
      expect(res.outcome).toBe(agent.GOAL_REPORTED);
      expect(res.decisions).toBe(0);
      expect(acts).toEqual([{ kind: "select", label: "Status → Shipped", value: "shipped" }]);

      // 2. 2-option select where step.value is already selected ("Shipped") does NOT click the other option ("Cancelled").
      acts.length = 0;
      const alreadyRes = await agent.runAgent(
        browser,
        new ScriptedPolicy([]),
        {
          goal: "Ensure Shipped",
          values: [],
          steps: [{ what: "Select Shipped", actor: "agent", action: "select", target: "Status", value: "Shipped" }],
          step_cursor: 0,
        },
        recorder,
      );
      expect(alreadyRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(alreadyRes.decisions).toBe(0);
      expect(acts).toHaveLength(0);

      // 3. 2-option select where step.value is a non-existent option ("Archived") NEVER selects "Cancelled".
      acts.length = 0;
      const missingRes = await agent.runAgent(
        browser,
        {
          name: "none",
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
        },
        {
          goal: "Select Archived",
          values: [],
          steps: [{ what: "Select Archived", actor: "agent", action: "select", target: "Status", value: "Archived" }],
          step_cursor: 0,
        },
        recorder,
      );
      expect(missingRes.outcome).toBe(agent.STUCK);
      expect(acts).toHaveLength(0);
    } finally {
      recorder.close();
    }
  });

  test("P2-2: Playbook goto step validates URL scheme, resolves relative paths, and evaluates step.checks after reobserve", async () => {
    writeFileSync(join(tmpHome, "local.html"), "<html><body>Dashboard</body></html>");

    // 1. Disallowed scheme is rejected in expandPlaybookSteps and in runAgent.
    const badPb = savePlaybook(
      {
        id: "portal/bad-goto",
        title: "Bad goto",
        status: "draft",
        domains: ["portal.example.com"],
        start_url: "https://portal.example.com/",
        mode: "normal",
        facts: [],
        params: {},
        steps: [],
        step_specs: [{ what: "XSS goto", actor: "agent", action: "goto", value: "javascript:alert(1)" }],
      },
      "user",
    );
    expect(() => expandPlaybookSteps(badPb, {})).toThrow(/Unsupported playbook goto URL scheme/);

    const gotos: string[] = [];
    let pageText = "Home";
    const browser: agent.Actor = {
      observe: async (): Promise<Page> => ({
        url: gotos.at(-1) ?? "https://portal.example.com/",
        title: "Page",
        text: pageText,
        actions: [],
      }),
      fresh: async () => true,
      act: async () => {},
      goto: async (u) => {
        gotos.push(u);
        pageText = u.includes("denied") ? "Access Denied" : "Dashboard Ready";
      },
    };
    const recorder = new Recorder(join(tmpHome, "goto-pb.jsonl"));
    try {
      await expect(
        agent.runAgent(
          browser,
          new ScriptedPolicy([]),
          {
            goal: "Open js",
            values: [],
            steps: [{ what: "Bad goto", actor: "agent", action: "goto", value: "javascript:alert(1)" }],
            step_cursor: 0,
          },
          recorder,
        ),
      ).rejects.toThrow(/Unsupported playbook goto URL scheme/);
      expect(gotos).toHaveLength(0);

      // 2. Relative path resolves to file:// and passes post-reobserve step.checks.
      const okPlan: Plan = {
        goal: "Open local",
        values: [],
        steps: [
          {
            id: "nav",
            what: "Open local dashboard",
            actor: "agent",
            action: "goto",
            value: "local.html",
          },
          finalCheckpoint(["text:Dashboard Ready"]),
        ],
        step_cursor: 0,
      };
      const okRes = await agent.runAgent(browser, new ScriptedPolicy([]), okPlan, recorder);
      expect(okRes.outcome).toBe(agent.GOAL_REPORTED);
      expect(okRes.decisions).toBe(0);
      expect(gotos[0]).toMatch(/^file:\/\/.*local\.html$/);
      expect(okPlan.step_cursor).toBe(2);

      // 3. Failing post-reobserve check records jev_fallback, does NOT advance step_cursor, and does NOT loop goto.
      gotos.length = 0;
      const failPlan: Plan = {
        goal: "Open dashboard",
        values: [],
        steps: [
          {
            id: "nav_fail",
            what: "Open dashboard",
            actor: "agent",
            action: "goto",
            value: "https://portal.example.com/denied",
          },
          finalCheckpoint(["text:Dashboard Ready"]),
        ],
        step_cursor: 0,
      };
      const failRes = await agent.runAgent(
        browser,
        {
          name: "none",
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
        },
        failPlan,
        recorder,
      );
      expect(failRes.outcome).toBe(agent.CHECK_FAILED);
      // The cursor stays on the checkpoint, so calling again judges it without repeating the action.
      expect(failPlan.step_cursor).toBe(1);
      expect(gotos).toEqual(["https://portal.example.com/denied"]);
      expect(failRes.step_traces).toContainEqual(expect.objectContaining({ index: 1, mode: "checkpoint" }));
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
          step_specs: [
            { what: 'Click "Save"', actor: "agent", action: "click", target: "Save" },
            finalCheckpoint(["text:Saved"]),
          ],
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
      plan: { checkpoints: [{ expect: ["text:Saved"], on_fail: "stop" }] },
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
      },
      "user",
    );
    await expect(executePlaybook({ action: "run_batch", playbook: "portal/draft-task", items: [{}] })).rejects.toThrow(
      /still draft/,
    );
    await expect(executePlaybook({ action: "run_batch" })).rejects.toThrow(/requires/);
  });
});
