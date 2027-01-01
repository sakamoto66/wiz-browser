/** Fast unit tests exercising validation, error, and edge-case branches across `src/service/*` and `src/commands/*`. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parseKv } from "../research/cli/kv.ts";
import { Browser } from "../src/browser/index.ts";
import { TabManager } from "../src/browser/tabs.ts";
import { CHECK_INCONCLUSIVE, CliExit, deps, OK } from "../src/commands/context.ts";
import { sleep } from "../src/core/format.ts";
import { safeUrl } from "../src/core/metrics.ts";
import { type PerceptionRequest, StalePage } from "../src/core/types.ts";
import { home } from "../src/core/workspace.ts";
import * as engines from "../src/engines/index.ts";
import { JevPolicy } from "../src/policies/jev.ts";
import { textBlocks } from "../src/scans/text-blocks.ts";
import { executeDo } from "../src/service/do.ts";
import { closeAllPersistentSessions, enablePersistentMode, stopAllActiveRecordings } from "../src/service/index.ts";
import { executeInspect } from "../src/service/inspect.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { executeRead } from "../src/service/read.ts";
import {
  allPagesClosedFor,
  attachDriver,
  compactElements,
  liveDriverFor,
  markAllPagesClosed,
  resolveEngine,
} from "../src/service/runtime.ts";
import { closeOpenSessionsForShutdown, executeSession } from "../src/service/session.ts";
import { executeVerify } from "../src/service/verify.ts";
import { SiteMemory } from "../src/storage/memory.ts";
import { savePlaybook, saveSite } from "../src/storage/playbook.ts";
import * as session from "../src/storage/session.ts";
import { tabPathFor } from "../src/storage/session-paths.ts";
import { call, cli, command, tmpPath } from "./helpers.ts";

function seedFakeSession(id = "default", overrides: Record<string, unknown> = {}) {
  const dir = tmpPath();
  session.use(id);
  const state: session.State = {
    id,
    state_version: session.STATE_VERSION,
    engine: "chrome",
    start_url: "https://demo.test/",
    page: {
      url: "https://demo.test/",
      title: "Demo",
      text: "Hello World",
      w: 1280,
      h: 720,
      actions: [
        { id: "e1", kind: "click", node: 1, role: "button", label: "Save", value: "", change: "control" },
        { id: "e2", kind: "fill", node: 2, role: "textbox", label: "Name", value: "" },
        { id: "e3", kind: "upload", node: 3, role: "button", label: "File", value: "" },
        { id: "wait", kind: "wait", label: "Wait" },
      ],
    },
    plan: {
      goal: "Demo goal",
      values: [],
      notes: [],
      attempt: 1,
    },
    history: [],
    decisions: 0,
    max_attempts: 2,
    max_actions: 30,
    max_decisions: 60,
    log: join(dir, "run.jsonl"),
    ...overrides,
  };
  session.save(state);
  return state;
}

function mockAttach(driver: Record<string, unknown>) {
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => ({ close: async () => {}, ...driver }) as never,
  });
}

beforeEach(() => {
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => ({
        goalDone: 1,
        hasBlocker: 0,
        scores: new Map(req.candidates.map((c) => [c.key, 0])),
        destructive: new Map(),
        fillValue: null,
        confidence: 1,
      }),
    }) as never;
});

afterEach(async () => {
  enablePersistentMode(false);
  await closeAllPersistentSessions();
  await stopAllActiveRecordings();
  vi.restoreAllMocks();
});

test("parseKv validates KEY=VALUE syntax", () => {
  expect(parseKv(undefined, "value")).toBeUndefined();
  expect(parseKv(["a=1", "b=2=3"], "value")).toEqual({ a: "1", b: "2=3" });
  expect(() => parseKv(["noequals"], "value")).toThrow(CliExit);
  expect(() => parseKv(["=empty"], "value")).toThrow(CliExit);
});

test("executeDo validates conflicting flags, draft playbooks, and attempt limits", async () => {
  await expect(executeDo({ url: "https://a.test", goal: "g", auth: "a", profile: "p" })).rejects.toThrow("both");
  await expect(executeDo({ goal: "g" })).rejects.toThrow("`url` is required");
  await expect(executeDo({ url: "https://a.test" })).rejects.toThrow("`goal` is required");
  await expect(executeDo({ playbook: "missing/pb" })).rejects.toThrow("Playbook not found");

  savePlaybook(
    {
      id: "draft/only",
      title: "Draft",
      status: "draft",
      domains: ["a.test"],
      start_url: "https://a.test/",
      mode: "normal",
      facts: [],
      params: {},
      steps: [],
    },
    "user",
  );
  await expect(executeDo({ playbook: "draft/only" })).rejects.toThrow("still draft");

  // Exceeding attempt limit on restart
  seedFakeSession("limit", { max_attempts: 1, plan: { goal: "g", values: [], notes: [], attempt: 1 } });
  await expect(executeDo({ session: "limit", restart: true })).rejects.toThrow("Attempt limit");

  // Outcome mapping branches (needs_human, blocked, stuck)
  seedFakeSession("out-human", {
    page: {
      url: "https://demo.test/login",
      title: "Sign in",
      text: "Sign in",
      w: 1280,
      h: 720,
      status: { kind: "sign_in" },
      actions: [{ id: "p", kind: "fill", node: 1, role: "password", label: "Password" }],
    },
  });
  mockAttach({ observe: async () => session.load("out-human")?.page, fresh: async () => true });
  expect((await executeDo({ session: "out-human" })).status).toBe("needs_human");

  for (const [hasBlocker, expectedStatus] of [
    [0.95, "blocked"],
    [0, "stuck"],
  ] as const) {
    seedFakeSession("out");
    mockAttach({
      observe: async () => session.load()?.page,
      fresh: async () => true,
    });
    deps.policy = () =>
      ({
        name: "stub",
        calls: [],
        config: () => ({ chooser: "stub" }),
        perceive: async (req: PerceptionRequest) => ({
          goalDone: 0,
          hasBlocker,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.95,
        }),
      }) as never;
    const res = await executeDo({ session: "out", human_done: true });
    expect(res.status).toBe(expectedStatus);
  }
});

test("executeRead, executeVerify, executeInspect, executePlaybook, and executeSession error/fallback branches", async () => {
  seedFakeSession("misc");
  mockAttach({
    observe: async () => session.load()?.page,
    fresh: async () => true,
    listTabs: async () => [{ index: 1, active: true, url: "", title: "" }],
  });

  // Read visual errors
  await expect(executeRead({ session: "misc", mode: "visual" })).rejects.toThrow("`question` is required");
  await expect(executeRead({ session: "misc", mode: "visual", question: "Red?" })).rejects.toThrow("JPEG");

  // Verify errors & inconclusive visual check without JPEG engine
  await expect(executeVerify({ session: "misc" })).rejects.toThrow("No conditions provided");
  await expect(executeVerify({ session: "misc", playbook: "nope" })).rejects.toThrow("Playbook not found");
  await expect(executeVerify({ session: "misc", expect: ["visual:"] })).rejects.toThrow("Empty visual check");
  const inc = await executeVerify({ session: "misc", expect: ["visual:Something"] });
  expect(inc.overall).toBe("NOT CONFIRMED");
  expect(inc.exit_code).toBe(CHECK_INCONCLUSIVE);

  // Inspect non-Browser driver fallback branches (tabs, console, network, downloads)
  const tabs = await executeInspect({ session: "misc", what: "tabs" });
  expect(tabs.tabs).toHaveLength(1);
  const cons = await executeInspect({ session: "misc", what: "console" });
  expect(cons.note).toContain("only available on local");
  const net = await executeInspect({ session: "misc", what: "network" });
  expect(net.note).toContain("only available on local");
  const dl = await executeInspect({ session: "misc", what: "downloads" });
  expect(dl.downloads).toEqual([]);

  // Playbook validation errors
  await expect(executePlaybook({ action: "get" })).rejects.toThrow("`id` is required");
  await expect(executePlaybook({ action: "save" })).rejects.toThrow("`id` is required");
  await expect(executePlaybook({ action: "approve" })).rejects.toThrow("`id` is required");
  await expect(executePlaybook({ action: "record" })).rejects.toThrow("`id` and `url`");

  // Session validation errors
  await expect(executeSession({ action: "profile_delete" })).rejects.toThrow("`name` is required");
  await expect(executeSession({ action: "profile_delete", name: "missing_prof" })).rejects.toThrow("Profile not found");
  await expect(executeSession({ action: "profile_login" })).rejects.toThrow("`name` is required");
  await expect(executeSession({ action: "auth_delete" })).rejects.toThrow("`name` is required");
  await expect(executeSession({ action: "auth_delete", name: "missing_auth" })).rejects.toThrow(
    "Saved login not found",
  );
  await expect(executeSession({ action: "auth_save" })).rejects.toThrow("`name` is required");

  // CLI help
  const helpRes = await cli("--help");
  expect(helpRes.code).toBe(OK);
  expect(helpRes.out).toContain("mcp");

  // textBlocks & JevPolicy.scoreNoul & CLI option-parsing branches
  expect(textBlocks({ text: "Heading\n\nParagraph 1\n\nParagraph 2" }).length).toBeGreaterThanOrEqual(1);
  expect(textBlocks({ text: "" })).toEqual([]);
  const noulPolicy = new JevPolicy({
    fetch: async () => ({ status: 200, json: async () => ({ model: "jev-latest", answers: { a: { noul: 0.75 } } }) }),
  });
  expect((await noulPolicy.scoreNoul({ x: 1 }, [{ key: "a", instructions: "ok?" }])).get("a")).toBe(0.75);
  expect((await noulPolicy.scoreNoul({ x: 1 }, [])).size).toBe(0);

  // Exercise CLI flag conversion branches on `do` and `read`
  seedFakeSession("flags");
  mockAttach({ observe: async () => session.load()?.page, fresh: async () => true });
  const doFlags = await command(
    "do",
    "--id",
    "flags",
    "--goal",
    "Updated goal",
    "--check",
    "text:Hello",
    "--value",
    "City=Kyoto",
    "--focus",
    "main",
    "--skip",
    "footer",
    "--read",
    "text",
  );
  expect(doFlags.code).toBe(OK);

  const readFlags = await call(executeRead, { session: "flags", mode: "elements", read_kinds: ["text"], all: true });
  expect(readFlags.code).toBe(OK);
});

test("resolveEngine resolves auto, compactElements surfaces scroll areas, and close unwraps Verdict", async () => {
  // resolveEngine never returns unresolved "auto"
  const eng = resolveEngine({});
  expect(eng).not.toBe("auto");
  expect(() => engines.engineFor(eng)).not.toThrow();
  expect(resolveEngine({ headed: true })).toBe("chrome");

  // Scroll area surfacing
  const pageWithArea = {
    url: "https://demo.test/terms",
    title: "Terms",
    text: "Terms of sale",
    w: 1280,
    h: 720,
    actions: [
      { id: "e1", kind: "click", node: 1, role: "button", label: "Print", value: "" },
      { id: "scroll_area_2_down", kind: "scroll_element", label: "Scroll area 2 down" },
    ],
  };
  expect(compactElements(pageWithArea).items.some((i) => i.includes("SCROLL_AREA_2_DOWN"))).toBe(true);

  // session close unwraps { success, evidence } into boolean verified in run_end
  const state = seedFakeSession("verdict");
  mockAttach({ observe: async () => state.page });
  const closed = await executeSession(
    { action: "close", session: "verdict", status: "done", reason: "ok" },
    { verify: async () => ({ success: true, evidence: { placed: "yes" } }) as never },
  );
  expect(closed.verified).toBe(true);
  const { readFileSync } = await import("node:fs");
  const lines = readFileSync(state.log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const end = lines.find((l) => l.type === "run_end");
  expect(end?.verified).toBe(true);
  expect(end?.evidence).toEqual({ placed: "yes" });

  // hideVerified omits verified from SessionResult while still recording run_end.verified in the log
  const hidden = seedFakeSession("verdict-hidden");
  mockAttach({ observe: async () => hidden.page });
  const hiddenClose = await executeSession(
    { action: "close", session: "verdict-hidden", status: "done", reason: "ok" },
    { hideVerified: true, verify: async () => ({ success: false, evidence: { placed: "no" } }) as never },
  );
  expect("verified" in hiddenClose).toBe(false);
  const hiddenLines = readFileSync(hidden.log, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const hiddenEnd = hiddenLines.find((l) => l.type === "run_end");
  expect(hiddenEnd?.verified).toBe(false);
  expect(hiddenEnd?.evidence).toEqual({ placed: "no" });
});

test("compactElements shows the format hints and states actionSpace carries, and leaves plain elements unchanged", () => {
  const page = {
    url: "https://demo.test/delivery",
    title: "Delivery",
    text: "Delivery",
    w: 1280,
    h: 720,
    actions: [
      {
        id: "d1",
        kind: "fill",
        node: 1,
        role: "textbox",
        label: "Delivery date",
        value: "",
        placeholder: "DD/MM/YYYY",
        pattern: "\\d{2}/\\d{2}/\\d{4}",
      },
      {
        id: "d2",
        kind: "click",
        node: 2,
        role: "button",
        label: "Schedule delivery",
        value: "",
        context: "Order of 1 Notebook",
      },
      { id: "d3", kind: "click", node: 3, role: "tab", label: "Details", value: "", selected: true, expanded: false },
      { id: "d4", kind: "fill", node: 4, role: "textbox", label: "Notes", value: "", placeholder: "" },
    ],
  };
  const { items } = compactElements(page, { all: true });
  expect(items[0]).toContain('placeholder="DD/MM/YYYY"');
  expect(items[0]).toContain('pattern="\\\\d{2}/\\\\d{2}/\\\\d{4}"');
  expect(items[1]).toContain('context="Order of 1 Notebook"');
  expect(items[2]).toContain("selected=true");
  expect(items[2]).toContain("expanded=false");
  // No hints on the element: nothing extra is printed.
  expect(items[3]).not.toContain("placeholder=");
  expect(items[3]).not.toContain("pattern=");
  expect(items[3]).not.toContain("selected=");
  // Searching by a placeholder finds the element and now shows why it matched.
  const found = compactElements(page, { all: true, query: "DD/MM/YYYY" }).items;
  expect(found).toHaveLength(1);
  expect(found[0]).toContain('placeholder="DD/MM/YYYY"');
});

test("browser_do returns needs_value when a field needs a value, then runs once the host supplies it", async () => {
  let qtyVal = "1";
  seedFakeSession("numeric-missing", {
    page: {
      url: "https://demo.test/notebook",
      title: "Notebook",
      text: "Notebook Quantity Place order",
      w: 1280,
      h: 720,
      actions: [
        { id: "q", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value: "1" },
        { id: "place", kind: "click", node: 2, role: "button", label: "Place order", value: "" },
      ],
    },
    plan: {
      goal: "Order 3 Notebooks: set the quantity to 3 and press Place order",
      values: [],
      notes: [],
      attempt: 1,
    },
  });
  mockAttach({
    observe: async () => ({
      url: "https://demo.test/notebook",
      title: "Notebook",
      text: "Notebook Quantity Place order",
      w: 1280,
      h: 720,
      actions: [
        { id: "q", kind: "fill", node: 1, role: "spinbutton", label: "Quantity", value: qtyVal },
        { id: "place", kind: "click", node: 2, role: "button", label: "Place order", value: "" },
      ],
    }),
    fresh: async () => true,
    act: async (action: { label?: string }, _page: unknown, text?: string | null) => {
      if (action.label === "Quantity" && text) qtyVal = text;
    },
  });
  let perceiveCalls = 0;
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        perceiveCalls++;
        if (req.facts.numericTarget?.targetReached) {
          return {
            goalDone: 0.95,
            hasBlocker: 0,
            scores: new Map(req.candidates.map((c) => [c.key, 0])),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        }
        const qtyCand = req.candidates.find((c) => c.raw.label === "Quantity");
        const supplied = req.values.find((v) => v.label === "Quantity")?.value ?? null;
        return {
          goalDone: 0,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, c.key === qtyCand?.key ? 4 : 0])),
          destructive: new Map(),
          fillValue: supplied,
          confidence: 0.9,
        };
      },
    }) as never;

  const missing = await executeDo({ session: "numeric-missing" });
  expect(missing.status).toBe("needs_value");
  expect(missing.needs?.field).toMatchObject({ label: "Quantity", value: "1" });
  expect(missing.needs?.why).toContain("no value from the plan fits this field");
  expect(perceiveCalls).toBe(1);

  const supplied = await executeDo({ session: "numeric-missing", values: { Quantity: "3" } });
  expect(supplied.status).toBe("done");
  expect(perceiveCalls).toBeGreaterThanOrEqual(2);
});

test("MCP-exit fallback closes open sessions via resolver, checks SiteMemory confirmation rules, and deduplicates concurrent close", async () => {
  const readEnd = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

  // 1. verified=true confirms SiteMemory on shutdown fallback.
  const mem = new SiteMemory();
  mem.record({ from: "https://demo.test/", to: "https://demo.test/done", kind: "click", label: "Save", changed: true });
  const state = seedFakeSession("shutdown-fallback", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Save", url: "https://demo.test/", page_changed: true }],
  });
  mockAttach({ observe: async () => state.page });
  enablePersistentMode(true);
  const { release } = await attachDriver(state, null, state.view);
  await release();

  let afterRuns = 0;
  await closeOpenSessionsForShutdown(async (sid) => {
    expect(sid).toBe("shutdown-fallback");
    return {
      hooks: { verify: async () => ({ success: true, evidence: { placed: "yes" } }) as never },
      after: () => {
        afterRuns++;
      },
    };
  });

  session.use("shutdown-fallback");
  expect(session.load()).toBe(null);
  const end = readEnd(state.log).find((l) => l.type === "run_end");
  expect(end?.status).toBe("shutdown");
  expect(end?.reason).toBe("MCP exited without session close");
  expect(end?.verified).toBe(true);
  expect(end?.evidence).toEqual({ placed: "yes" });
  expect(afterRuns).toBe(1);
  expect(new SiteMemory().hosts().find((h) => h.host === "demo.test")?.worked).toBe(1);

  // 2. verified=false does NOT confirm SiteMemory on shutdown fallback.
  const mem2 = new SiteMemory();
  mem2.record({
    from: "https://other.test/",
    to: "https://other.test/done",
    kind: "click",
    label: "Go",
    changed: true,
  });
  const failState = seedFakeSession("shutdown-unverified", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url: "https://other.test/", page_changed: true }],
  });
  mockAttach({ observe: async () => failState.page });
  const { release: releaseFail } = await attachDriver(failState, null, failState.view);
  await releaseFail();
  await closeOpenSessionsForShutdown(async () => ({
    hooks: { verify: async () => ({ success: false, evidence: { placed: "no" } }) as never },
  }));
  expect(new SiteMemory().hosts().find((h) => h.host === "other.test")?.worked).toBe(0);

  // 3. Concurrent explicit close + shutdown fallback deduplicate to one run_end and one verify call.
  const dupState = seedFakeSession("concurrent-close");
  mockAttach({ observe: async () => dupState.page });
  const { release: releaseDup } = await attachDriver(dupState, null, dupState.view);
  await releaseDup();
  let verifyCalls = 0;
  let fallbackAfterCalls = 0;
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((resolve) => {
    releaseVerify = resolve;
  });
  const explicitPromise = executeSession(
    { action: "close", session: "concurrent-close", status: "done" },
    {
      verify: async () => {
        verifyCalls++;
        await verifyGate;
        return { success: true, evidence: "ok" } as never;
      },
    },
  );
  const shutdownPromise = closeOpenSessionsForShutdown(async () => ({
    hooks: {
      verify: async () => {
        verifyCalls++;
        return { success: true, evidence: "dup" } as never;
      },
    },
    after: () => {
      fallbackAfterCalls++;
    },
  }));
  releaseVerify();
  const [explicitResult] = await Promise.all([explicitPromise, shutdownPromise]);
  expect(explicitResult.status).toBe("done");
  expect(verifyCalls).toBe(1);
  expect(fallbackAfterCalls).toBe(0);
  expect(readEnd(dupState.log).filter((l) => l.type === "run_end")).toHaveLength(1);

  // 4. External callers cannot inject internal shutdown / closed_by_page statuses.
  seedFakeSession("reject-internal-status");
  await expect(
    executeSession({ action: "close", session: "reject-internal-status", status: "closed_by_page" as never }),
  ).rejects.toThrow("Invalid close status");
  await expect(
    executeSession({ action: "close", session: "reject-internal-status", status: "shutdown" as never }),
  ).rejects.toThrow("Invalid close status");
});

test("a session whose tabs all closed is recorded with snake_case evidence and skips verify on both host close and shutdown; executeDo persists progress on StalePage; closeAllPersistentSessions clears registry", async () => {
  const readEnds = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "run_end");

  // Host-initiated close keeps the host's status, skips verify, and writes snake_case self-close evidence.
  const hostState = seedFakeSession("page-closed-host", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Close", url: "https://demo.test/", page_changed: true }],
  });
  mockAttach({ observe: async () => hostState.page });
  markAllPagesClosed("page-closed-host", "https://demo.test/popup?token=secret");
  let hostVerifyCalls = 0;
  const closed = await executeSession(
    { action: "close", session: "page-closed-host", status: "done", reason: "ok" },
    {
      verify: async () => {
        hostVerifyCalls++;
        return { success: true, evidence: { placed: "yes" } } as never;
      },
    },
  );
  expect(closed.status).toBe("done");
  expect(hostVerifyCalls).toBe(0);
  const hostEnd = readEnds(hostState.log)[0];
  expect(hostEnd?.status).toBe("done");
  expect(hostEnd?.verified).toBe(null);
  expect(hostEnd?.evidence).toEqual({
    page_closed: true,
    page_closed_url: "https://demo.test/popup?token=%3Credacted%3E",
    snapshot_url: "https://demo.test/",
    snapshot_title: "Demo",
    snapshot_step: 1,
  });

  // executeDo throwing StalePage("Every tab is closed") after an action still saves state before rethrowing,
  // so subsequent closeOpenSessionsForShutdown records accurate actions & snapshot_step.
  const doState = seedFakeSession("do-self-closed");
  let stepCount = 0;
  mockAttach({
    fresh: async () => true,
    act: async () => {
      stepCount++;
    },
    observe: async () => {
      if (stepCount > 0) {
        markAllPagesClosed("do-self-closed", "https://demo.test/");
        throw new StalePage("Every tab is closed");
      }
      return doState.page;
    },
  });
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        const key = req.candidates[0]?.key ?? "A1";
        return {
          goalDone: 0,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, c.key === key ? 4 : 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.9,
        };
      },
    }) as never;
  enablePersistentMode(true);
  await expect(executeDo({ session: "do-self-closed", goal: "Click Save" })).rejects.toThrow("Every tab is closed");
  let shutVerifyCalls = 0;
  await closeOpenSessionsForShutdown(async () => ({
    hooks: {
      verify: async () => {
        shutVerifyCalls++;
        return { success: true, evidence: { placed: "yes" } } as never;
      },
    },
  }));
  expect(shutVerifyCalls).toBe(0);
  const shutEnd = readEnds(doState.log)[0];
  expect(shutEnd?.status).toBe("closed_by_page");
  expect(shutEnd?.reason).toBe("Page closed itself");
  expect(shutEnd?.verified).toBe(null);
  expect(shutEnd?.actions).toBe(1);
  expect(shutEnd?.evidence).toEqual({
    page_closed: true,
    page_closed_url: "https://demo.test/",
    snapshot_url: "https://demo.test/",
    snapshot_title: "Demo",
    snapshot_step: 1,
  });

  // closeAllPersistentSessions clears allPagesClosedInfo so a later session with the same id starts clean.
  const leaked = seedFakeSession("reuse-id");
  mockAttach({ observe: async () => leaked.page });
  const { release } = await attachDriver(leaked, null, leaked.view);
  await release();
  markAllPagesClosed("reuse-id", "https://demo.test/old");
  await closeAllPersistentSessions();

  const reused = seedFakeSession("reuse-id");
  mockAttach({ observe: async () => reused.page });
  const closedReused = await executeSession(
    { action: "close", session: "reuse-id", status: "done" },
    { verify: async () => ({ success: true, evidence: { fresh: true } }) as never },
  );
  expect(closedReused.verified).toBe(true);
  expect(readEnds(reused.log)[0]?.evidence).toEqual({ fresh: true });
});

test("executePlaybook handles site CRUD, from_log, migrate, and recording lifecycle (record_start/stop & record)", async () => {
  const cwd = tmpPath();
  mkdirSync(cwd, { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);

  // Save & approve site profile via CLI + service
  const cliSite = await call(executePlaybook, {
    action: "save",
    id: "portal",
    start_url: "https://portal.test/",
    base_url: "https://portal.test/",
    url: "https://portal.test/",
    facts: ["SSO redirects once"],
    pages: [{ url: "https://portal.test/home", purpose: "Home page" }],
    login: { required: true, url: "https://portal.test/login" },
    kind: "site",
    description: "Internal portal",
  });
  expect(cliSite.code).toBe(OK);
  const siteJson = JSON.parse(cliSite.out);
  expect(siteJson.site.site).toBe("portal");
  expect(siteJson.site.status).toBe("draft");
  expect(siteJson.site.login).toEqual({ required: true, url: "https://portal.test/login" });

  const gotSite = await executePlaybook({ action: "get", id: "portal" });
  expect(gotSite.site?.site).toBe("portal");
  const approvedSite = await executePlaybook({ action: "approve", id: "portal" });
  expect(approvedSite.site?.status).toBe("approved");

  // Local relative site URLs note
  saveSite(
    {
      site: "localdoc",
      title: "Local Doc",
      description: "Local",
      status: "draft",
      base_url: "page.html",
      domains: [],
      pages: [{ url: "sub.html", purpose: "Sub" }],
      facts: [],
    },
    "project",
    cwd,
  );
  const localGot = await executePlaybook({ action: "get", id: "localdoc", kind: "site" });
  expect(localGot.note).toContain("file://");
  await expect(executePlaybook({ action: "get", id: "missing", kind: "site" })).rejects.toThrow(
    "Site profile not found",
  );

  // Save from_log + conflict guard
  const logFile = join(cwd, "sample-run.jsonl");
  writeFileSync(
    logFile,
    [
      JSON.stringify({ type: "run_start", goal: "Search portal", url: "https://portal.test/home" }),
      JSON.stringify({
        type: "step",
        step: 1,
        attempt: 1,
        kind: "fill",
        action: "Query",
        url: "https://portal.test/home",
      }),
      JSON.stringify({ type: "step_result", step: 1, page_changed: true }),
      JSON.stringify({ type: "run_end", status: "done", verified: true }),
    ].join("\n"),
  );
  await expect(
    executePlaybook({ action: "save", id: "portal/bad", from_session: true, from_log: logFile }),
  ).rejects.toThrow("Cannot combine");

  const fromLogRes = await executePlaybook({ action: "save", id: "portal/search", from_log: logFile });
  expect(fromLogRes.playbook?.steps).toEqual(['Fill "Query" with {query}']);
  expect(fromLogRes.distill_summary?.source).toBe("run");

  const pbWithSite = await executePlaybook({ action: "get", id: "portal/search" });
  expect(pbWithSite.site?.site).toBe("portal");

  // record_start / record_stop error paths
  await expect(
    executePlaybook({ action: "record_start", id: "portal/rec", url: "https://portal.test" }),
  ).rejects.toThrow("persistent MCP mode");
  await expect(executePlaybook({ action: "record_stop", id: "portal/rec" })).rejects.toThrow("No active recording");

  // Persistent record_start -> record_stop & sync record --save with mocked Chrome/Browser
  deps.startChrome = async () => ({ pid: 99999, port: 44444, engine: "chrome", headed: true }) as never;
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  vi.spyOn(Browser, "open").mockImplementation((async () => {
    let receive: ((src: unknown, ev: unknown) => void) | undefined;
    return {
      version: "Chrome/140",
      browser: { isConnected: () => true },
      context: {
        exposeBinding: async (_name: string, fn: (src: unknown, ev: unknown) => void) => {
          receive = fn;
        },
        addInitScript: async () => {},
        on: () => {},
        pages: () => [
          {
            waitForTimeout: async () => {
              await new Promise((r) => setTimeout(r, 10));
            },
          },
        ],
      },
      page: {
        goto: async () => {
          receive?.(null, { kind: "action", operation: "fill", label: "Search", value: "books", region: "main" });
          receive?.(null, { kind: "action", operation: "click", label: "Go", region: "main" });
        },
      },
      close: async () => {},
    } as never;
  }) as never);

  enablePersistentMode(true);
  const recStart = await executePlaybook({
    action: "record_start",
    id: "portal/recorded",
    url: "https://portal.test/home",
  });
  expect(recStart.action).toBe("record_start");
  expect(recStart.record_log).toBeTruthy();

  await expect(
    executePlaybook({ action: "record_start", id: "portal/recorded", url: "https://portal.test/home" }),
  ).rejects.toThrow("already active");

  const recStop = await executePlaybook({ action: "record_stop" });
  expect(recStop.action).toBe("record_stop");
  expect(recStop.playbook?.id).toBe("portal/recorded");
  expect(recStop.playbook?.steps).toEqual(['Fill "Search" with {search}', 'Click "Go"']);

  // Synchronous record --save with quick deadline
  const syncRec = await executePlaybook({
    action: "record",
    id: "portal/syncrec",
    url: "https://portal.test/home",
    save: true,
    max_minutes: 0.0001,
  });
  expect(syncRec.action).toBe("record");
  expect(syncRec.playbook?.id).toBe("portal/syncrec");
});

test("a new session with a goal executes immediately in 1 call and verifies inline checks", async () => {
  deps.startChrome = async () => ({ pid: 99991, port: 44441, engine: "chrome" }) as never;
  let pageText = "Pending";
  mockAttach({
    observe: async () => ({
      url: "https://demo.test/form",
      title: "Form",
      text: pageText,
      w: 1280,
      h: 720,
      actions: [
        { id: "f", kind: "fill", node: 1, role: "textbox", label: "Name", placeholder: "Your name" },
        { id: "p", kind: "fill", node: 2, role: "password", label: "Password" },
        { id: "c", kind: "click", node: 3, role: "button", label: "Save" },
      ],
    }),
    fresh: async () => true,
    act: async () => {
      pageText = "Saved";
    },
  });

  // Step 1 prematurely says goalDone=0.95 (rejected by verifyChecks), step 2 clicks Save, step 3 passes verifyChecks.
  let callCount = 0;
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        callCount++;
        const saveCand = req.candidates.find((c) => c.raw.label === "Save");
        if (callCount === 2 && saveCand) {
          return {
            goalDone: 0,
            hasBlocker: 0,
            scores: new Map(req.candidates.map((c) => [c.key, c.key === saveCand.key ? 4 : 0])),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        }
        return {
          goalDone: 0.95,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.95,
        };
      },
    }) as never;

  const res = await executeDo({
    session: "one-call-checks",
    url: "https://demo.test/form",
    goal: "Save the form",
    checkpoints: [{ expect: ["text:Saved"] }],
  });
  expect(res.status).toBe("done");
  expect(session.load("one-call-checks")?.checks_passed).toBe(true);
});

test("browser_do logs its final checkpoints without the typed values", async () => {
  deps.startChrome = async () => ({ pid: 99994, port: 44443, engine: "chrome" }) as never;
  mockAttach({
    observe: async () => ({
      url: "https://demo.test/form",
      title: "Form",
      text: "Saved alice@secret.example",
      w: 1280,
      h: 720,
      actions: [],
    }),
    fresh: async () => true,
  });

  const res = await executeDo({
    session: "masked-finals",
    url: "https://demo.test/form",
    goal: "Check the saved address",
    values: { email: "alice@secret.example" },
    checkpoints: [{ expect: ["text:alice@secret.example"], reason: "alice@secret.example is missing" }],
  });
  expect(res.status).toBe("done");
  const logged = readFileSync(session.load("masked-finals")?.log ?? "", "utf8")
    .split("\n")
    .filter((line) => /"type":"(checkpoints|verify|host_input)"/.test(line));
  expect(logged).toHaveLength(3);
  expect(logged.join("\n")).not.toContain("alice@secret.example");
  expect(logged.join("\n")).toContain("text:{email}");
});

test("a repeat browser_do on an unchanged page returns a delta instead of resending text", async () => {
  deps.startChrome = async () => ({ pid: 99995, port: 44444, engine: "chrome" }) as never;
  let clicked = false;
  mockAttach({
    observe: async () => ({
      url: "https://demo.test/form",
      title: "Form",
      text: clicked ? "Saved" : "Ready",
      w: 1280,
      h: 720,
      actions: [{ id: "c", kind: "click", node: 3, role: "button", label: "Save" }],
    }),
    fresh: async () => true,
    act: async () => {
      clicked = true;
    },
  });
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        if (!clicked) {
          const saveCand = req.candidates.find((c) => c.raw.label === "Save");
          return {
            goalDone: 0,
            hasBlocker: 0,
            scores: new Map(req.candidates.map((c) => [c.key, c.key === saveCand?.key ? 4 : 0])),
            destructive: new Map(),
            fillValue: null,
            confidence: 0.95,
          };
        }
        return {
          goalDone: 0.95,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 0.95,
        };
      },
    }) as never;

  const first = await executeDo({
    session: "delta-return",
    url: "https://demo.test/form",
    goal: "Save the form",
    checkpoints: [{ expect: ["text:Saved"] }],
  });
  expect(first.status).toBe("done");
  expect(first.text).toContain("Saved");

  const second = await executeDo({ session: "delta-return" });
  expect(second.status).toBe("done");
  expect(second.delta?.page_text_changed).toBe(false);
  expect(second.delta?.text_unchanged).toBe(true);
  expect(second.text).toBeUndefined();
  expect(second.elements).toBeUndefined();
});

test("executeDo enforces explicit allowed_domains only, safely skips unmet-param auto-match, and resolves local relative URLs", async () => {
  const cwd = tmpPath();
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "local.html"), "<h1>Local</h1>");
  vi.spyOn(process, "cwd").mockReturnValue(cwd);

  mkdirSync(home(), { recursive: true });
  writeFileSync(join(home(), "browsers.json"), JSON.stringify({ browsers: { mine: { type: "local", command: "x" } } }));

  // Bug #1: inferred `domains` does NOT trigger a local browser's allowed_domains refusal; explicit `allowed_domains` DOES
  savePlaybook(
    {
      id: "site/inferred-only",
      title: "Inferred only",
      status: "approved",
      domains: ["demo.test"],
      start_url: "https://demo.test/",
      mode: "normal",
      facts: [],
      params: {},
      steps: [],
    },
    "project",
    cwd,
  );
  deps.startChrome = async () => {
    throw new CliExit("START_REACHED");
  };
  await expect(executeDo({ playbook: "site/inferred-only", browser: "mine" })).rejects.toThrow("START_REACHED");

  savePlaybook(
    {
      id: "site/explicit-allow",
      title: "Explicit allow",
      status: "approved",
      domains: ["demo.test"],
      allowed_domains: ["demo.test"],
      start_url: "https://demo.test/",
      mode: "normal",
      facts: [],
      params: {},
      steps: [],
    },
    "project",
    cwd,
  );
  await expect(executeDo({ playbook: "site/explicit-allow", browser: "mine" })).rejects.toThrow(
    "does not support allowed_domains enforcement",
  );

  // Bug #2 & #4: approved parameterized playbook with relative start_url & site inheritance
  saveSite(
    {
      site: "local",
      title: "Local Site",
      description: "Fixture site",
      status: "approved",
      base_url: "local.html",
      domains: [],
      pages: [{ url: "local.html", purpose: "Home" }],
      facts: ["Site fact"],
    },
    "project",
    cwd,
  );
  savePlaybook(
    {
      id: "local/flow",
      title: "Search {term}",
      status: "approved",
      domains: [],
      start_url: "local.html",
      mode: "normal",
      facts: ["Flow fact"],
      focus: ["main"],
      params: { term: "Search term" },
      steps: ["Fill {term}"],
    },
    "project",
    cwd,
  );

  let capturedState: session.State | null = null;
  deps.startChrome = async () => ({ pid: 99998, port: 44445, engine: "chrome" }) as never;
  mockAttach({
    observe: async () => ({ url: "file:///local.html", title: "Local", text: "Local", w: 1280, h: 720, actions: [] }),
    fresh: async () => true,
  });

  // Auto-match without {term}: does NOT crash on missing param, still attaches site + domainFacts
  const autoRes = await executeDo({
    url: "local.html",
    goal: "Search books",
    checkpoints: [{ expect: ["text:Local"] }],
  });
  expect(autoRes.status).toBe("done");
  expect(autoRes.matched_site).toBe("local");
  expect(autoRes.matched_playbook).toBeUndefined();
  capturedState = session.load();
  expect(capturedState?.plan?.service?.facts).toEqual(["Site fact", "Flow fact"]);
  session.clear();

  // Explicit playbook with missing local file throws PlaybookError
  savePlaybook(
    {
      id: "local/broken",
      title: "Broken",
      status: "approved",
      domains: [],
      start_url: "nonexistent.html",
      mode: "normal",
      facts: [],
      params: {},
      steps: [],
    },
    "project",
    cwd,
  );
  await expect(executeDo({ playbook: "local/broken" })).rejects.toThrow("Playbook URL file not found");
});

test("Round 1 hardening: SiteMemory confirm guards, runVerifyHook attachDriver failure, and openNewSession failure cleanup", async () => {
  const readEnds = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "run_end");

  // 1. SiteMemory.confirm does NOT confirm on abandoned/blocked (even with verified=true) or done with effectivePageClosed.
  for (const [sid, status, host, selfClosed] of [
    ["mem-abandoned", "abandoned", "abandoned.test", false],
    ["mem-blocked", "blocked", "blocked.test", false],
    ["mem-selfclosed", "done", "selfclosed.test", true],
  ] as const) {
    new SiteMemory().record({
      from: `https://${host}/`,
      to: `https://${host}/next`,
      kind: "click",
      label: "Go",
      changed: true,
    });
    const st = seedFakeSession(sid, {
      history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url: `https://${host}/`, page_changed: true }],
    });
    mockAttach({ observe: async () => st.page });
    if (selfClosed) markAllPagesClosed(sid, `https://${host}/`);
    await executeSession(
      { action: "close", session: sid, status },
      { verify: async () => ({ success: true, evidence: {} }) as never },
    );
    expect(new SiteMemory().hosts().find((h) => h.host === host)?.worked, `${sid} (${status})`).toBe(0);
  }

  // 2. runVerifyHook throwing inside attachDriver still writes run_end (verified: false) and clears session.
  const attachFailState = seedFakeSession("verify-attach-fail");
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => {
      throw new Error("attach boom");
    },
  });
  const closedOnFail = await executeSession(
    { action: "close", session: "verify-attach-fail", status: "done" },
    { verify: async () => ({ success: true, evidence: {} }) as never },
  );
  expect(closedOnFail.verified).toBe(false);
  expect(session.load("verify-attach-fail")).toBeNull();
  const failEnd = readEnds(attachFailState.log)[0];
  expect(failEnd?.verified).toBe(false);
  expect(failEnd?.evidence).toBe("attach boom");

  // 3. openNewSession failure during attachDriver cleans up Chrome, persistent driver, and allPagesClosedInfo.
  deps.startChrome = async () => ({ pid: 77777, port: 44447, engine: "chrome" }) as never;
  const stopSpy = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => {
      markAllPagesClosed("open-attach-fail", "https://broken.test/");
      throw new Error("initial goto failed");
    },
  });
  enablePersistentMode(true);
  await expect(executeDo({ session: "open-attach-fail", url: "https://broken.test/", goal: "Open" })).rejects.toThrow(
    "initial goto failed",
  );
  expect(stopSpy).toHaveBeenCalledTimes(1);
  expect(liveDriverFor("open-attach-fail")).toBeUndefined();
  expect(allPagesClosedFor("open-attach-fail")).toBeUndefined();
  expect(session.load("open-attach-fail")).toBeNull();
});

test("Round 2 hardening: shutdown parallel/catch/har_error/SiteMemory guards, handleClose Recorder failure cleanup, TabManager sid scoping, and markAllPagesClosed update", async () => {
  const readEnds = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "run_end");

  // 1. Concurrent closeOpenSessionsForShutdown across multiple sessions runs after() hooks and cleans up both even on catch/raw fallback.
  enablePersistentMode(true);
  const s1 = seedFakeSession("multi-1");
  const s2BadLogDir = join(tmpPath(), "file-as-dir");
  writeFileSync(s2BadLogDir, "not-a-directory");
  const s2 = seedFakeSession("multi-2", { log: join(s2BadLogDir, "run.jsonl") });
  const stopChromeSpy = vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  mockAttach({ observe: async () => s1.page });
  await attachDriver(s1, null, s1.view, "multi-1");
  await attachDriver(s2, null, s2.view, "multi-2");

  const afterClosed: string[] = [];
  await closeOpenSessionsForShutdown(async (sid) => ({
    after: () => {
      afterClosed.push(sid);
    },
  }));
  expect(afterClosed.sort()).toEqual(["multi-1", "multi-2"]);
  expect(session.load("multi-1")).toBeNull();
  expect(session.load("multi-2")).toBeNull();
  expect(stopChromeSpy).toHaveBeenCalledTimes(2);
  expect(readEnds(s1.log)[0]?.status).toBe("shutdown");

  // 2. Explicit handleClose still stops Chrome and clears session.json even when Recorder fails.
  const badLogFile = join(tmpPath(), "blocker");
  writeFileSync(badLogFile, "not-a-dir");
  seedFakeSession("explicit-log-fail", { log: join(badLogFile, "run.jsonl") });
  stopChromeSpy.mockClear();
  await expect(executeSession({ action: "close", session: "explicit-log-fail", status: "done" })).rejects.toThrow();
  expect(stopChromeSpy).toHaveBeenCalledTimes(1);
  expect(session.load("explicit-log-fail")).toBeNull();

  // 3. SiteMemory.confirm swallows I/O errors without aborting run_end, and skips confirm on done+verified=false.
  new SiteMemory().record({
    from: "https://fail-done.test/",
    to: "https://fail-done.test/end",
    kind: "click",
    label: "Go",
    changed: true,
  });
  const failDone = seedFakeSession("done-verified-false", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url: "https://fail-done.test/", page_changed: true }],
  });
  mockAttach({ observe: async () => failDone.page });
  await executeSession(
    { action: "close", session: "done-verified-false", status: "done" },
    { verify: async () => ({ success: false, evidence: {} }) as never },
  );
  expect(new SiteMemory().hosts().find((h) => h.host === "fail-done.test")?.worked).toBe(0);

  vi.spyOn(SiteMemory.prototype, "confirm").mockImplementation(() => {
    throw new Error("disk full");
  });
  const memErr = seedFakeSession("mem-io-err", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url: "https://demo.test/", page_changed: true }],
  });
  mockAttach({ observe: async () => memErr.page });
  await executeSession({ action: "close", session: "mem-io-err", status: "done" });
  expect(readEnds(memErr.log)[0]?.status).toBe("done");
  vi.restoreAllMocks();

  // 4. har_error is recorded in run_end when HAR stop fails, and executeDo(close: true) handles effectivePageClosed & already_closed.
  const harErrState = seedFakeSession("har-err-close", { har: { path: join(tmpPath(), "x.har") } });
  mockAttach({
    observe: async () => harErrState.page,
    stopHar: async () => ({ entries: 0, error: "no HAR" }),
  });
  await attachDriver(harErrState, null, harErrState.view, "har-err-close");
  await executeSession({ action: "close", session: "har-err-close", status: "done" });
  expect(readEnds(harErrState.log)[0]?.har_error).toBeTruthy();

  const doSelfClose = seedFakeSession("do-close-self");
  let doSelfVerify = 0;
  mockAttach({
    fresh: async () => true,
    observe: async () => doSelfClose.page,
  });
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        markAllPagesClosed("do-close-self", "https://demo.test/self");
        return {
          goalDone: 1,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        };
      },
    }) as never;
  const doSelfRes = await executeDo(
    { session: "do-close-self", close: true },
    {
      verify: async () => {
        doSelfVerify++;
        return { success: true, evidence: {} } as never;
      },
    },
  );
  expect(doSelfRes.closed).toBe(true);
  expect(doSelfVerify).toBe(0);
  expect(readEnds(doSelfClose.log)[0]?.evidence).toMatchObject({
    page_closed: true,
    page_closed_url: "https://demo.test/self",
  });

  // executeDo(close: true) does not set result.closed=true if close returns status="already_closed".
  const raceState = seedFakeSession("do-already-closed");
  mockAttach({ fresh: async () => true, observe: async () => raceState.page });
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async (req: PerceptionRequest) => {
        session.clear("do-already-closed");
        return {
          goalDone: 1,
          hasBlocker: 0,
          scores: new Map(req.candidates.map((c) => [c.key, 0])),
          destructive: new Map(),
          fillValue: null,
          confidence: 1,
        };
      },
    }) as never;
  const raceRes = await executeDo({ session: "do-already-closed", close: true });
  expect(raceRes.closed).toBeUndefined();

  // 5. TabManager scoped by sessionId ignores global session.use() changes across awaits.
  session.use("tab-s1");
  const tabs = new TabManager("tab-s1");
  const fakePage1 = { isClosed: () => false } as never;
  const fakePage2 = { isClosed: () => false } as never;
  const fakeCtx = {
    pages: () => [fakePage1, fakePage2],
    newCDPSession: async (p: unknown) => ({
      send: async () => ({ targetInfo: { targetId: p === fakePage1 ? "t1" : "t2" } }),
      detach: async () => {},
    }),
  } as never;
  session.use("tab-s2"); // Mutate global currentId away from tab-s1.
  await tabs.rememberTab(fakeCtx, fakePage2, true, true);
  expect(readFileSync(tabPathFor("tab-s1"), "utf8")).toBe("t2");
  expect(await tabs.rememberedTab(fakeCtx)).toBe(fakePage2);

  // 6. markAllPagesClosed updates to the latest URL when called again after recovery.
  markAllPagesClosed("reclosed", "https://demo.test/first");
  markAllPagesClosed("reclosed", "https://demo.test/second");
  expect(allPagesClosedFor("reclosed")?.url).toBe("https://demo.test/second");

  // 7. stopAllActiveRecordings stops multiple recordings concurrently via Promise.allSettled.
  vi.mocked(engines.engineFor).mockRestore(); // Recording attaches through the engine.
  deps.startChrome = async () => ({ pid: 99990, port: 44490, engine: "chrome", headed: true }) as never;
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  vi.spyOn(Browser, "open").mockImplementation((async () => ({
    version: "Chrome/140",
    context: {
      exposeBinding: async () => {},
      addInitScript: async () => {},
      on: () => {},
      pages: () => [{ waitForTimeout: async () => sleep(150) }],
    },
    page: { goto: async () => {} },
    close: async () => {},
  })) as never);
  enablePersistentMode(true);
  await executePlaybook({ action: "record_start", id: "rec/one", url: "https://demo.test/" });
  await executePlaybook({ action: "record_start", id: "rec/two", url: "https://demo.test/" });
  const t0 = performance.now();
  await stopAllActiveRecordings();
  expect(performance.now() - t0).toBeLessThan(1000);
});

test("Round 3 hardening: SiteMemory shutdown+null skip, resolveHooks throw, safeUrl hash/userinfo redaction, explicit close serialization, and 0-tab rememberedTab", async () => {
  const readEnds = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "run_end");

  // 1. SiteMemory.confirm() is NOT called on status="shutdown" with verified=null (non-research MCP exit).
  new SiteMemory().record({
    from: "https://shut-null.test/",
    to: "https://shut-null.test/next",
    kind: "click",
    label: "Go",
    changed: true,
  });
  seedFakeSession("shut-null", {
    history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url: "https://shut-null.test/", page_changed: true }],
  });
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  enablePersistentMode(true);
  mockAttach({ observe: async () => session.load("shut-null")?.page });
  await attachDriver(session.load("shut-null") as session.State, null, null, "shut-null");
  await closeOpenSessionsForShutdown();
  expect(new SiteMemory().hosts().find((h) => h.host === "shut-null.test")?.worked).toBe(0);

  // 2. closeOpenSessionsForShutdown still closes & clears session when resolveHooks throws.
  const hookErrState = seedFakeSession("resolve-hooks-err");
  await attachDriver(hookErrState, null, null, "resolve-hooks-err");
  await closeOpenSessionsForShutdown(async () => {
    throw new Error("resolveHooks boom");
  });
  expect(session.load("resolve-hooks-err")).toBeNull();
  expect(readEnds(hookErrState.log)[0]?.status).toBe("shutdown");

  // 3. safeUrl redacts query values, #key=val hashes, and strips URL userinfo.
  expect(safeUrl("https://alice:s3cr3t@demo.test/cb?code=xyz#access_token=abc")).toBe(
    "https://demo.test/cb?code=%3Credacted%3E#%3Credacted%3E",
  );
  expect(safeUrl("https://alice@demo.test/path#section")).toBe("https://demo.test/path#section");

  // 4. Explicit handleClose waits for active non-closing session ops on the same sid before running performClose.
  const serState = seedFakeSession("close-ser");
  const eventsOrder: string[] = [];
  let releaseRead!: () => void;
  const readPaused = new Promise<void>((r) => {
    releaseRead = r;
  });
  let readStarted = () => {};
  const waitReadStarted = new Promise<void>((r) => {
    readStarted = r;
  });
  mockAttach({
    observe: async () => {
      readStarted();
      await readPaused;
      eventsOrder.push("read_done");
      return serState.page;
    },
  });
  const readPromise = executeRead({ session: "close-ser", mode: "summary" });
  await waitReadStarted;
  const closePromise = executeSession(
    { action: "close", session: "close-ser", status: "done" },
    {
      verify: async () => {
        eventsOrder.push("verify");
        return { success: true, evidence: {} } as never;
      },
    },
  );
  await sleep(30);
  expect(eventsOrder).toEqual([]);
  releaseRead();
  await Promise.all([readPromise, closePromise]);
  expect(eventsOrder).toEqual(["read_done", "verify"]);
  expect(session.load("close-ser")).toBeNull();

  // 6. TabManager.rememberedTab throws StalePage("Every tab is closed") cleanly when 0 tabs remain.
  const emptyTabs = new TabManager("empty-tabs");
  await expect(emptyTabs.rememberedTab({ pages: () => [] } as never)).rejects.toThrow("Every tab is closed");
});

test("site memory counts a done close as worked unless unconfirmed without checks_passed", async () => {
  const worked = (host: string) => new SiteMemory().hosts().find((h) => h.host === host)?.worked;
  const closeAs = async (host: string, input: { unconfirmed?: boolean }, checksPassed = false) => {
    const url = `https://${host}/`;
    new SiteMemory().record({ from: url, to: `${url}next`, kind: "click", label: "Go", changed: true });
    const state = seedFakeSession(host.replace(".test", ""), {
      history: [{ step: 1, attempt: 1, kind: "click", action: "Go", url, page_changed: true }],
      checks_passed: checksPassed,
    });
    session.save(state);
    mockAttach({ observe: async () => state.page });
    await executeSession({ action: "close", session: host.replace(".test", ""), status: "done", ...input });
  };

  await closeAs("host-says.test", {});
  expect(worked("host-says.test")).toBe(1);

  await closeAs("jev-only.test", { unconfirmed: true }, false);
  expect(worked("jev-only.test")).toBe(0);

  await closeAs("checked.test", { unconfirmed: true }, true);
  expect(worked("checked.test")).toBe(1);
});

test("an approved playbook injects steps and facts immediately on the first call, and a stop carries site knowledge", async () => {
  deps.startChrome = async () => ({ pid: 99994, port: 44443, engine: "chrome" }) as never;
  mockAttach({
    observe: async () => ({ url: "https://steps.test/", title: "Steps", text: "Go", w: 1280, h: 720, actions: [] }),
    fresh: async () => true,
  });
  savePlaybook(
    {
      id: "steps/go",
      title: "Go",
      status: "approved",
      domains: ["steps.test"],
      allowed_domains: [],
      start_url: "https://steps.test/",
      mode: "normal",
      facts: ["Terms first"],
      params: {},
      steps: ["Open the terms", "[person] Sign the terms"],
    },
    "user",
  );
  deps.policy = () =>
    ({
      name: "stub",
      calls: [],
      config: () => ({ chooser: "stub" }),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0.9,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
    }) as never;

  const stopped = await executeDo({ session: "steps", playbook: "steps/go" });
  expect(stopped.status).toBe("blocked");
  expect(stopped.site_knowledge?.facts).toEqual(["Terms first"]);
  expect(session.load("steps")?.plan.notes).toEqual(["Open the terms", "[person] Sign the terms"]);
  expect(session.load("steps")?.plan.service?.facts).toEqual(["Terms first"]);
});

test("a session whose browser refuses the connection says to close it and start a new one", async () => {
  const state = seedFakeSession("left-by-1-0");
  const realChrome = engines.engineFor("chrome");
  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => {
      throw new Error("browserType.connectOverCDP: connect ECONNREFUSED 127.0.0.1:57006");
    },
  });
  const refused = attachDriver(state, null, state.view, "left-by-1-0");
  await expect(refused).rejects.toThrow('The browser of session "left-by-1-0" is not running');
  await expect(refused).rejects.not.toThrow("ECONNREFUSED");

  vi.spyOn(engines, "engineFor").mockReturnValue({
    ...realChrome,
    attach: async () => {
      throw new Error("attach boom");
    },
  });
  await expect(attachDriver(state, null, state.view, "left-by-1-0")).rejects.toThrow("attach boom");
});

test("browser_read summary says when it leaves part of the page out", async () => {
  const page = (shown_chars: number) => ({
    url: "https://example.test/",
    title: "Example",
    text: "Top",
    actions: [],
    regions: [{ key: "main", actions: 0, shown_chars, text_chars: 100 }],
  });
  seedFakeSession("hint");
  for (const [shown, hint] of [
    [20, expect.stringContaining('mode="extract"')],
    [100, undefined],
  ] as const) {
    mockAttach({ observe: async () => page(shown) });
    expect((await executeRead({ session: "hint" })).hint).toEqual(hint);
  }
});

test("performClose still writes run_end with har_error and clears session when stopHar or review throws", async () => {
  const readEnds = (log: string) =>
    readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "run_end");

  const harThrowState = seedFakeSession("har-throw-close", { har: { path: join(tmpPath(), "x.har") } });
  vi.spyOn(session, "stopChrome").mockResolvedValue(undefined);
  enablePersistentMode(true);
  mockAttach({
    observe: async () => harThrowState.page,
    stopHar: async () => {
      throw new Error("stopHar crashed");
    },
  });
  await attachDriver(harThrowState, null, harThrowState.view, "har-throw-close");
  await executeSession({ action: "close", session: "har-throw-close", status: "done" });
  expect(session.load("har-throw-close")).toBeNull();
  expect(readEnds(harThrowState.log)[0]).toMatchObject({ status: "done", har_error: "stopHar crashed" });

  // keepCandidate / SiteMemory.recordLesson throwing must not skip finishHar or run_end.
  vi.spyOn(SiteMemory.prototype, "recordLesson").mockImplementation(() => {
    throw new Error("lesson write failed");
  });
  const lessonErrState = seedFakeSession("lesson-throw-close", {
    har: { path: join(tmpPath(), "y.har") },
    page: { url: "https://example.test/p", title: "P", text: "ok", actions: [] },
  });
  let harStopped = false;
  mockAttach({
    observe: async () => lessonErrState.page,
    stopHar: async () => {
      harStopped = true;
      return { entries: 3 };
    },
  });
  await attachDriver(lessonErrState, null, lessonErrState.view, "lesson-throw-close");
  await executeSession({
    action: "close",
    session: "lesson-throw-close",
    status: "done",
    lesson: "Keep going",
  });
  expect(harStopped).toBe(true);
  expect(session.load("lesson-throw-close")).toBeNull();
  expect(readEnds(lessonErrState.log)[0]).toMatchObject({ status: "done", har_entries: 3 });
});

test("MCP-exit fallback also closes a session on disk left by a dead MCP process, and leaves a live one alone", async () => {
  const orphan = seedFakeSession("mcp-999999999-orphan1");
  const otherLive = seedFakeSession(`mcp-${process.ppid}-live0001`);
  const seen: string[] = [];
  await closeOpenSessionsForShutdown(async (sid) => {
    seen.push(sid);
    return { hooks: {} };
  });
  expect(seen).toContain("mcp-999999999-orphan1");
  expect(seen).not.toContain(`mcp-${process.ppid}-live0001`);
  expect(orphan.id).toBe("mcp-999999999-orphan1");
  expect(otherLive.id).toBe(`mcp-${process.ppid}-live0001`);
  session.use("mcp-999999999-orphan1");
  session.clear();
  session.use(`mcp-${process.ppid}-live0001`);
  session.clear();
});

test("executeVerify passes policy and recorder for negated model checks (not:visual:, not:aux:, not:aux-visual:)", async () => {
  seedFakeSession("neg-verify");
  mockAttach({
    observe: async () => session.load("neg-verify")?.page,
    fresh: async () => true,
    screenshotJpeg: async () => "ZmFrZS1qcGVn",
  });

  let policyCreated = 0;
  deps.policy = () => {
    policyCreated += 1;
    return {
      name: "stub-vision",
      calls: [],
      config: () => ({ chooser: "stub-vision" }),
      perceive: async () => ({
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map(),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      }),
      verifyVisualClaims: async (_jpeg: string, claims: string[]) =>
        new Map<string, { verdict: "MET" | "NOT_MET" | "INCONCLUSIVE"; confidence: number }>(
          claims.map((c: string) => [
            c,
            c === "error banner" ? { verdict: "NOT_MET", confidence: 0.1 } : { verdict: "MET", confidence: 0.95 },
          ]),
        ),
    } as never;
  };

  // not:visual: receives policy -> NOT_MET becomes PASS, MET becomes FAIL.
  const visPass = await executeVerify({ session: "neg-verify", expect: ["not:visual:error banner"] });
  expect(policyCreated).toBe(1);
  expect(visPass.overall).toBe("ACCEPT");
  expect(visPass.exit_code).toBe(OK);
  expect(visPass.items[0]).toMatchObject({ check: "not:visual:error banner", verdict: "PASS" });

  const visFail = await executeVerify({ session: "neg-verify", expect: ["not:visual:loading spinner"] });
  expect(policyCreated).toBe(2);
  expect(visFail.overall).toBe("REJECT");
  expect(visFail.items[0]).toMatchObject({ check: "not:visual:loading spinner", verdict: "FAIL" });

  // not:aux: and not:aux-visual: also trigger policy/recorder creation (not missing-recorder error).
  const auxInc = await executeVerify({
    session: "neg-verify",
    expect: ["not:aux:has typo", "not:aux-visual:broken chart"],
  });
  expect(policyCreated).toBe(3);
  expect(auxInc.overall).toBe("NOT CONFIRMED");
  expect(auxInc.exit_code).toBe(CHECK_INCONCLUSIVE);
  expect(auxInc.items[0]).toMatchObject({ check: "not:aux:has typo", verdict: "INCONCLUSIVE", reason: "aux_disabled" });
  expect(auxInc.items[0].evidence).not.toContain("active recorder");
  expect(auxInc.items[1]).toMatchObject({
    check: "not:aux-visual:broken chart",
    verdict: "INCONCLUSIVE",
    reason: "aux_disabled",
  });
  expect(auxInc.items[1].evidence).not.toContain("active recorder");
});
