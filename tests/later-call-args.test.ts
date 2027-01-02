/**
 * Stage 1 of the completion contract: every `browser_do` argument has a declared policy for a call
 * on an already-open session (`apply`, `same_only`, `call`, or `custom`), and a `same_only`
 * argument given a different value is refused before anything is applied — never silently ignored.
 */

import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import type { AgentResult } from "../src/agent/outcomes.ts";
import { laterCall } from "../src/service/do-entry.ts";
import { assertLaterCallArgs, firstCallArgs, LATER_CALL } from "../src/service/do-later.ts";
import { noteStoppedFields } from "../src/service/do-result.ts";
import { expandPlaybookSpec } from "../src/service/do-spec.ts";
import type { DoInput } from "../src/service/types.ts";
import { approvePlaybook, loadPlaybook, savePlaybook } from "../src/storage/playbook.ts";
import type * as session from "../src/storage/session.ts";
import * as sessionStore from "../src/storage/session.ts";
import { STATE_VERSION } from "../src/storage/state.ts";
import { finalCheckpoint } from "./helpers.ts";

const PARAMS = { name: "X", date: "2026-01-01" };

function makeState(options: { playbook?: boolean; baseline?: Record<string, unknown> } = {}): session.State {
  const playbook = options.playbook ?? true;
  return {
    state_version: STATE_VERSION,
    engine: "chrome",
    headed: false,
    saved_profile: null,
    har: null,
    download_dir: null,
    read_only: null,
    playbook: playbook ? "portal/one" : null,
    max_attempts: 3,
    max_actions: 10,
    screenshots: false,
    first_call_args: {
      playbook: playbook ? "portal/one" : null,
      params: { ...PARAMS },
      mode: "normal",
      browser: "chrome",
      headed: false,
      profile: null,
      auth: null,
      har: false,
      download_dir: null,
      ...options.baseline,
    },
    page: { url: "https://example.com/" },
    plan: {
      goal: "Reserve a room",
      values: [
        { label: "name", value: "X" },
        { label: "date", value: "2026-01-01" },
      ],
      attempt: 1,
      step_cursor: 0,
      steps: [
        { action: "fill", actor: "agent", target: "Date", value: "2026-01-01", what: "Fill the date" },
        { action: "click", actor: "agent", target: "Reserve", what: "Reserve" },
      ],
    },
  };
}

describe("the later-call argument table", () => {
  test("classifies every browser_do argument exactly as the design lists them", () => {
    const byPolicy = (policy: string) =>
      Object.entries(LATER_CALL)
        .filter(([, value]) => value === policy)
        .map(([key]) => key)
        .sort();
    expect(byPolicy("same_only")).toEqual(
      ["auth", "browser", "download_dir", "har", "headed", "mode", "params", "playbook", "profile"].sort(),
    );
    expect(byPolicy("apply")).toEqual(
      [
        "allow_controls",
        "allow_domains",
        "checkpoints",
        "files",
        "focus",
        "max_actions",
        "note",
        "phases",
        "read",
        "screenshots",
        "skip",
        "stop_if",
        "wait_ms",
      ].sort(),
    );
    expect(byPolicy("call")).toEqual(["allow_draft", "aux", "aux_vision", "close", "lesson"].sort());
    expect(byPolicy("custom")).toEqual(
      ["goal", "human_done", "restart", "resume_stop", "session", "url", "values"].sort(),
    );
    expect(Object.keys(LATER_CALL)).toHaveLength(34);
  });

  test("firstCallArgs records the effective first-call values used as the baseline", () => {
    expect(
      firstCallArgs(
        { params: { a: "1" }, headed: true, profile: "work", auth: "login", download_dir: "dl", har: " out.har " },
        { browser: "chrome", mode: "read_only", playbook: "portal/one", har: "out.har" },
      ),
    ).toEqual({
      playbook: "portal/one",
      params: { a: "1" },
      mode: "read_only",
      browser: "chrome",
      headed: true,
      profile: "work",
      auth: "login",
      har: "out.har",
      download_dir: resolve("dl"),
    });
    // A browser named by the caller is kept as given; an omitted one records the resolved engine.
    expect(
      firstCallArgs({ browser: "mine" }, { browser: "chrome", mode: "normal", playbook: null, har: false }).browser,
    ).toBe("mine");
    expect(firstCallArgs({}, { browser: "chrome", mode: "normal", playbook: null, har: false })).toMatchObject({
      params: {},
      headed: false,
      profile: null,
      auth: null,
      har: false,
      download_dir: null,
    });
  });
});

describe("same_only arguments on an open session", () => {
  const cases: { key: keyof DoInput; same: DoInput; different: DoInput; baseline?: Record<string, unknown> }[] = [
    { key: "params", same: { params: { ...PARAMS } }, different: { params: { name: "Y", date: "2026-01-01" } } },
    { key: "mode", same: { mode: "normal" }, different: { mode: "read_only" } },
    { key: "browser", same: { browser: "chrome" }, different: { browser: "other-browser" } },
    { key: "headed", same: { headed: false }, different: { headed: true } },
    { key: "profile", same: { profile: "work" }, different: { profile: "other" }, baseline: { profile: "work" } },
    { key: "auth", same: { auth: "login" }, different: { auth: "other" }, baseline: { auth: "login" } },
    { key: "har", same: { har: false }, different: { har: true } },
    { key: "har", same: { har: "out.har" }, different: { har: "other.har" }, baseline: { har: "out.har" } },
    {
      key: "download_dir",
      same: { download_dir: "dl" },
      different: { download_dir: "elsewhere" },
      baseline: { download_dir: resolve("dl") },
    },
  ];

  test.each(cases)(
    "$key: the same value passes, a different value is refused with guidance",
    ({ same, different, baseline }) => {
      expect(() => laterCall(makeState({ baseline }), { session: "s", ...same })).not.toThrow();
      expect(() => laterCall(makeState({ baseline }), { session: "s", ...different })).toThrow(
        /Close this session and start a new session/,
      );
    },
  );

  test("a different playbook is refused (existing guard) and omitting arguments is never compared", () => {
    expect(() => laterCall(makeState(), { session: "s", playbook: "portal/two" })).toThrow(
      /Cannot switch playbook from "portal\/one" to "portal\/two"/,
    );
    expect(() => laterCall(makeState({ playbook: false }), { session: "s", playbook: "portal/one" })).toThrow(
      /Cannot attach playbook "portal\/one"/,
    );
    expect(() => laterCall(makeState(), { session: "s", note: "continue" })).not.toThrow();
  });

  test("null counts as omitted (the research CLI passes null for options not given)", () => {
    const input = {
      session: "s",
      mode: null,
      profile: null,
      auth: null,
      download_dir: null,
      goal: null,
      max_actions: null,
    } as unknown as DoInput;
    const state = laterCall(makeState(), input);
    expect(state.max_actions).toBe(10);
  });

  test("a refused params change names the fields but never writes their values, and changes nothing", () => {
    const state = makeState({
      baseline: { params: { secret_name: "topsecret-current" } },
    });
    state.plan.values = [{ label: "secret_name", value: "topsecret-current" }];
    let message = "";
    try {
      laterCall(state, { session: "s", params: { secret_name: "topsecret-new" } });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("params");
    expect(message).toContain("secret_name");
    expect(message).not.toContain("topsecret-current");
    expect(message).not.toContain("topsecret-new");
    expect(message).toContain("Close this session and start a new session");
    expect(state.plan.values).toEqual([{ label: "secret_name", value: "topsecret-current" }]);
  });

  test("restart: true does not swap in new params (T1)", () => {
    expect(() =>
      laterCall(makeState(), { session: "s", restart: true, params: { name: "Y", date: "2026-01-01" } }),
    ).toThrow(/params/);
    const restarted = laterCall(makeState(), { session: "s", restart: true, note: "again" });
    expect(restarted.plan.attempt).toBe(2);
  });
});

describe("session state version", () => {
  test.each([undefined, 0, 3])("a state with version %s is refused", (version) => {
    const state = makeState();
    if (version === undefined) delete state.state_version;
    else state.state_version = version;
    expect(() => laterCall(state, { session: "s", note: "continue" })).toThrow(/older wiz-browser version/);
  });

  test("saving an old state does not stamp the current version onto it", () => {
    const state = makeState();
    delete state.state_version;
    sessionStore.save(state, "old-state");
    try {
      const loaded = sessionStore.load("old-state");
      expect(loaded?.state_version).toBeUndefined();
      expect(() => laterCall(loaded as session.State, { session: "old-state", note: "continue" })).toThrow(
        /older wiz-browser version/,
      );
    } finally {
      sessionStore.clear("old-state");
    }
  });
});

describe("goal and values on a playbook session (custom)", () => {
  test("a changed goal is refused; the same goal passes; extra guidance goes through note", () => {
    expect(() => laterCall(makeState(), { session: "s", goal: "Reserve a room" })).not.toThrow();
    expect(() => laterCall(makeState(), { session: "s", goal: "Book a flight instead" })).toThrow(/note/);
    const noted = laterCall(makeState(), { session: "s", note: "Book a flight instead" });
    expect(noted.plan.instructions).toContain("Book a flight instead");
    expect(noted.plan.goal).toBe("Reserve a room");
  });

  test("a changed goal still applies on a non-playbook session", () => {
    const state = laterCall(makeState({ playbook: false }), { session: "s", goal: "A new goal" });
    expect(state.plan.goal).toBe("A new goal");
  });

  test("values carrying a params name with a different value are refused; other values apply", () => {
    // The cursor sits on the click step, so no field stopped the run: this is a params change in disguise.
    const state = makeState();
    state.plan.step_cursor = 1;
    expect(() => laterCall(state, { session: "s", values: { date: "2026-02-02" } })).toThrow(/params|note/);

    expect(() => laterCall(makeState(), { session: "s", values: { name: "X" } })).not.toThrow();
    const withNote = laterCall(makeState(), { session: "s", values: { Notes: "hello" } });
    expect(withNote.plan.values).toContainEqual({ label: "Notes", value: "hello" });
  });

  test("correcting the field the last call stopped on is accepted and replaces the step value", () => {
    const byMarker = makeState();
    byMarker.plan.step_cursor = 1;
    byMarker.plan.awaiting_value_fields = ["date"];
    const corrected = laterCall(byMarker, { session: "s", values: { date: "2026-02-02" } });
    expect(corrected.plan.steps[0].value).toBe("2026-02-02");
    expect(corrected.plan.values).toContainEqual({ label: "date", value: "2026-02-02" });
    expect(corrected.first_call_args.params.date).toBe("2026-02-02");

    // No such stop was recorded: sitting on the field's fill step is not enough to rewrite it.
    const byCursor = makeState();
    expect(() => laterCall(byCursor, { session: "s", values: { Date: "2026-03-03" } })).toThrow(/params|note/);
    expect(byCursor.plan.steps[0].value).toBe("2026-01-01");
  });

  test("a field recorded from an escalate result can be corrected like a needs_value field", () => {
    const state = makeState();
    state.plan.step_cursor = 1;
    const result: AgentResult = {
      outcome: "ESCALATE",
      detail: "mismatch",
      page: {},
      actions: 0,
      decisions: 0,
      elapsed_ms: 0,
      field: { label: "date" },
    };
    noteStoppedFields(state, result);
    expect(state.plan.awaiting_value_fields).toEqual(["date"]);
    const corrected = laterCall(state, { session: "s", values: { date: "2026-02-02" } });
    expect(corrected.plan.steps[0].value).toBe("2026-02-02");
  });

  test("values naming a step field outside params and the stopped field are refused, not ignored", () => {
    const withSteps = () => {
      const state = makeState();
      state.plan.steps = [
        { action: "fill", actor: "agent", target: "Room", value: "double", what: "Room" },
        { action: "fill", actor: "agent", target: "Notes", what: "Notes" },
        { action: "click", actor: "agent", target: "Reserve", what: "Reserve" },
      ];
      return state;
    };
    const refused = withSteps();
    expect(() => laterCall(refused, { session: "s", values: { Room: "single" } })).toThrow(/ignored/);
    expect(refused.plan.values).not.toContainEqual({ label: "Room", value: "single" });
    // A step without its own value may still take the value from `values` through Jev.
    expect(() => laterCall(withSteps(), { session: "s", values: { Notes: "hello" } })).not.toThrow();
  });

  test("files naming a playbook step field are refused unless that field stopped the run", () => {
    const withUpload = () => {
      const state = makeState();
      state.plan.steps = [
        { action: "upload", actor: "agent", target: "CV", value: "cv-old.txt", what: "Upload CV" },
        { action: "click", actor: "agent", target: "Reserve", what: "Reserve" },
      ];
      return state;
    };
    expect(() => laterCall(withUpload(), { session: "s", files: { CV: "package.json" } })).toThrow(/files/);
    expect(() => laterCall(withUpload(), { session: "s", files: { date: "package.json" } })).toThrow(/files/);

    const stopped = withUpload();
    stopped.plan.awaiting_value_fields = ["CV"];
    const corrected = laterCall(stopped, { session: "s", files: { CV: "package.json" } });
    expect(corrected.plan.steps[0].value).toContain("package.json");
    expect(corrected.plan.files).toHaveLength(1);
  });

  test("correcting a stopped field re-expands the playbook with the corrected params", () => {
    const saved = savePlaybook(
      {
        id: "portal/reserve",
        title: "Reserve",
        status: "draft",
        domains: ["portal.example.com"],
        start_url: "https://portal.example.com/",
        mode: "normal",
        facts: [],
        params: { date: "Date" },
        steps: [],
        step_specs: [
          { what: "Fill check-in {date}", actor: "agent", action: "fill", target: "Check-in", value: "{date}" },
          {
            id: "confirm",
            what: "Confirm {date}",
            actor: "agent",
            action: "checkpoint",
            expect: ["text:Date {date} is set"],
            when: ["text:Date {date} is set"],
          },
          { what: "Reserve", actor: "agent", action: "click", target: "Reserve" },
          finalCheckpoint(["text:Booked {date}"]),
        ],
        stop_if: [{ when: ["text:Fully booked {date}"], reason: "Full on {date}" }],
      },
      "user",
    );
    approvePlaybook(saved.id);
    const pb = loadPlaybook(saved.id);
    if (!pb) throw new Error("fixture playbook missing");

    const reserveState = () => {
      const expanded = expandPlaybookSpec(pb, { date: "2026-01-01" });
      const state = makeState({ baseline: { playbook: pb.id, params: { date: "2026-01-01" } } });
      state.playbook = pb.id;
      state.plan.values = [{ label: "date", value: "2026-01-01" }];
      state.plan.steps = expanded.steps;
      state.plan.checkpoints = [...expanded.checkpoints, { expect: ["text:User added"], on_fail: "stop" }];
      state.plan.stop_if = [...expanded.stopIf, { when: ["text:User stop"], reason: "user" }];
      state.plan.notes = [...expanded.notes, "added later"];
      state.plan.instructions = ["keep me"];
      state.plan.step_cursor = 1;
      state.plan.awaiting_value_fields = ["Check-in"];
      return state;
    };

    const corrected = laterCall(reserveState(), { session: "s", values: { "Check-in": "2026-02-02" } });
    // Progress and later-call additions survive; everything expanded from params takes the correction.
    expect(corrected.plan.step_cursor).toBe(1);
    expect(corrected.plan.instructions).toEqual(["keep me"]);
    expect(corrected.plan.steps[0]).toMatchObject({ value: "2026-02-02", what: "Fill check-in 2026-02-02" });
    expect(corrected.plan.steps[1].expect).toEqual(["text:Date 2026-02-02 is set"]);
    expect(corrected.plan.steps[1].when).toEqual(["text:Date 2026-02-02 is set"]);
    expect(corrected.plan.checkpoints[0].expect).toEqual(["text:Booked 2026-02-02"]);
    expect(corrected.plan.checkpoints[1].expect).toEqual(["text:User added"]);
    expect(corrected.plan.stop_if[0].when).toEqual(["text:Fully booked 2026-02-02"]);
    expect(corrected.plan.stop_if[1].when).toEqual(["text:User stop"]);
    expect(corrected.plan.notes).toContain("Fill check-in 2026-02-02");
    expect(corrected.plan.notes).toContain("added later");
    expect(corrected.first_call_args.params.date).toBe("2026-02-02");

    // A checkpoints override carried by the correcting call itself still wins over the re-expansion.
    const overridden = laterCall(reserveState(), {
      session: "s",
      values: { "Check-in": "2026-02-02" },
      checkpoints: [{ expect: ["text:Override"] }],
    });
    expect(overridden.plan.checkpoints).toEqual([{ expect: ["text:Override"], on_fail: "continue_work" }]);
    expect(overridden.plan.steps[0].value).toBe("2026-02-02");
  });
});

describe("apply arguments on an open session", () => {
  const cases: { key: string; input: DoInput; check: (state: session.State) => void; playbook?: boolean }[] = [
    {
      key: "files",
      input: { files: { CV: "package.json" } },
      check: (s) => expect(s.plan.files).toHaveLength(1),
    },
    {
      key: "checkpoints",
      input: { checkpoints: [{ expect: ["text:Done"] }] },
      check: (s) => expect(s.plan.checkpoints[0].expect).toEqual(["text:Done"]),
    },
    {
      key: "stop_if",
      input: { stop_if: [{ when: ["text:Stop"] }] },
      check: (s) => expect(s.plan.stop_if).toHaveLength(1),
    },
    {
      key: "phases",
      input: { phases: [{ goal: "First phase" }] },
      playbook: false,
      check: (s) => expect(s.plan.steps[0].what).toBe("First phase"),
    },
    { key: "wait_ms", input: { wait_ms: 250 }, check: (s) => expect(s.plan.wait_ms).toBe(250) },
    {
      key: "allow_domains",
      input: { allow_domains: ["example.com"] },
      check: (s) => expect(s.allowed_domains).toContain("example.com"),
    },
    {
      key: "focus",
      input: { focus: ["Main"] },
      check: (s) => expect(s.view.focus).toEqual(["Main"]),
    },
    {
      key: "skip",
      input: { skip: ["Ads"] },
      check: (s) => expect(s.view.skip).toEqual(["Ads"]),
    },
    {
      key: "read",
      input: { read: ["extract"] },
      check: (s) => expect(s.view.read).toEqual(["extract"]),
    },
    { key: "screenshots", input: { screenshots: true }, check: (s) => expect(s.screenshots).toBe(true) },
    {
      key: "note",
      input: { note: "try again" },
      check: (s) => expect(s.plan.instructions).toContain("try again"),
    },
    { key: "max_actions", input: { max_actions: 5 }, check: (s) => expect(s.max_actions).toBe(5) },
  ];

  test.each(cases)("$key is applied to the open session", ({ input, check, playbook }) => {
    check(laterCall(makeState({ playbook }), { session: "s", ...input }));
  });

  test("allow_controls widens a read-only session", () => {
    const state = makeState({ baseline: { mode: "read_only" } });
    state.read_only = { allow: ["More"] };
    const updated = laterCall(state, { session: "s", allow_controls: ["Next"] });
    expect(updated.read_only.allow).toEqual(["More", "Next"]);
  });
});

describe("call-only arguments on an open session", () => {
  test.each([
    { aux: "some-model" },
    { aux_vision: "some-vision-model" },
    { allow_draft: true },
    { close: true },
    { lesson: "A fact about this page" },
  ] as DoInput[])("a call-only argument takes effect for this call and is not stored: %j", (input) => {
    const state = makeState();
    const before = structuredClone(state.first_call_args);
    expect(() => laterCall(state, { session: "s", ...input })).not.toThrow();
    expect(state.first_call_args).toEqual(before);
    expect(state.aux).toBeUndefined();
    expect(state.close).toBeUndefined();
  });
});

describe("spellings that name what the session already has", () => {
  test.each([{ playbook: "" }, { browser: "" }, { har: "" }, { playbook: "portal/one/" }] as DoInput[])(
    "is not refused as a change: %j",
    (input) => {
      // Asked of the refusal itself: laterCall would also load the playbook file.
      expect(() =>
        assertLaterCallArgs(makeState({ baseline: { har: true } }), { session: "s", ...input }),
      ).not.toThrow();
    },
  );

  test("the resolved engine is accepted when the first call named it another way", () => {
    const state = makeState({ baseline: { browser: "auto" } });
    expect(() => laterCall(state, { session: "s", browser: "chrome" })).not.toThrow();
  });
});

describe("a correction spelled differently from the params name", () => {
  test("leaves no old value behind for the guards to accept", () => {
    const state = makeState();
    state.plan.awaiting_value_fields = ["Date"];
    const corrected = laterCall(state, { session: "s", values: { Date: "2026-02-02" } });
    expect(corrected.plan.values.filter((v: { label: string }) => v.label.toLowerCase() === "date")).toEqual([
      { label: "Date", value: "2026-02-02" },
    ]);
  });

  test("a required-field mark does not slip a params rewrite past the refusal", () => {
    expect(() => laterCall(makeState(), { session: "s", values: { "Date *": "2026-02-02" } })).toThrow(/params/);
  });

  test("correcting a stopped field whose label is not a params name replaces its step value", () => {
    const state = makeState();
    state.plan.steps[0].target = "Check-in";
    state.plan.awaiting_value_fields = ["Check-in"];
    const corrected = laterCall(state, { session: "s", values: { "Check-in": "2026-02-02" } });
    expect(corrected.plan.steps[0].value).toBe("2026-02-02");
    // The step's value was the `date` param expanded, so the baseline follows the correction.
    expect(corrected.first_call_args.params).toEqual({ ...PARAMS, date: "2026-02-02" });
  });
});
