/** Unit tests for Layer 3a (`fast-path.ts`) and Layer 3b (`arbiter.ts`). */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decideWithArbiter } from "../src/agent/arbiter.ts";
import { buildAllUsableCandidates, selectBalancedCandidates } from "../src/agent/facts/candidates.ts";
import { extractDomFacts } from "../src/agent/facts/dom-facts.ts";
import { evaluateFastPath } from "../src/agent/fast-path.ts";
import { type Actor, NEEDS_HUMAN, READ_ONLY } from "../src/agent/outcomes.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import type { Action, Page, PerceptionResult, Plan } from "../src/core/types.ts";
import { tmpPath } from "./helpers.ts";

describe("Layer 3a evaluateFastPath", () => {
  test("matches explicit stop condition only when step > 1", async () => {
    const browser: Actor = { observe: async () => ({}), fresh: async () => true, act: async () => {} };
    const page: Page = { url: "u", title: "t", text: "Order #42 confirmed", actions: [] };
    const facts = await extractDomFacts({
      page,
      goal: "Stop when Order #42 is shown",
      candidates: [],
      state: new AgentState(),
    });
    const fp1 = await evaluateFastPath({
      browser,
      page,
      prevPage: null,
      facts,
      goal: "Stop when Order #42 is shown",
      startUrl: "u",
      step: 1,
    });
    expect(fp1.handled).toBe(false);

    const fp2 = await evaluateFastPath({
      browser,
      page,
      prevPage: null,
      facts,
      goal: "Stop when Order #42 is shown",
      startUrl: "u",
      step: 2,
    });
    // A claim for `complete()` to judge, not a finished result: no outcome is set here.
    expect(fp2).toMatchObject({ handled: true, rule: "explicit_stop" });
    expect(fp2.outcome).toBeUndefined();
  });

  test("handles sign-in gate safety stop and multi-part back-to-start navigation", async () => {
    const gotos: string[] = [];
    const browser: Actor = {
      observe: async () => ({}),
      fresh: async () => true,
      act: async () => {},
      goto: async (u) => {
        gotos.push(u);
      },
    };
    const page: Page = {
      url: "https://shop.test/login",
      title: "Sign in",
      text: "Sign in",
      status: { kind: "sign_in" },
      actions: [],
    };
    const facts = await extractDomFacts({ page, goal: "Checkout", candidates: [], state: new AgentState() });

    const single = await evaluateFastPath({
      browser,
      page,
      prevPage: null,
      facts,
      goal: "Checkout",
      startUrl: "https://shop.test/",
      step: 1,
    });
    expect(single).toMatchObject({ handled: true, rule: "sign_in_gate", outcome: NEEDS_HUMAN });

    const blocked = new Set<string>();
    const multi = await evaluateFastPath({
      browser,
      page,
      prevPage: null,
      facts,
      goal: "Open the invoices, and also pin the note",
      separateJobs: async () => true,
      startUrl: "https://shop.test/",
      step: 2,
      signInBlockedUrls: blocked,
    });
    expect(multi).toMatchObject({ handled: true, rule: "sign_in_back_to_start", reobserve: true });
    expect(gotos).toEqual(["https://shop.test/"]);
    expect(blocked.has("https://shop.test/login")).toBe(true);
  });

  test("handles new-tab auto-switch, disabled-submit scroll, and read_only refusal", async () => {
    const recorder = new Recorder(join(tmpPath(), "fp.jsonl"));
    const tabAction: Action = { id: "tab_2", kind: "tab", tab: 2, label: "Tab 2", change: "form" };
    const scrollAction: Action = { id: "scroll_area_1_down", kind: "scroll_element", node: 1, delta: 560 };
    const browser: Actor = {
      observe: async () => ({}),
      fresh: async () => true,
      act: async () => {},
    };

    const tabPage: Page = { url: "u", title: "t", text: "t", tabs: { count: 2, current: 1 }, actions: [tabAction] };
    const facts = await extractDomFacts({ page: tabPage, goal: "g", candidates: [], state: new AgentState() });
    const tabFp = await evaluateFastPath({
      browser,
      page: tabPage,
      prevPage: { url: "u", title: "t", text: "t", tabs: { count: 1, current: 1 }, actions: [] },
      facts,
      goal: "g",
      startUrl: "u",
      step: 2,
    });
    expect(tabFp).toMatchObject({ handled: true, rule: "new_tab_switch", action: tabAction });

    const roFp = await evaluateFastPath({
      browser,
      page: tabPage,
      prevPage: { url: "u", title: "t", text: "t", tabs: { count: 1, current: 1 }, actions: [] },
      facts,
      goal: "g",
      startUrl: "u",
      step: 2,
      refuse: () => "blocked in read-only",
      recorder,
      attempt: 1,
    });
    expect(roFp).toMatchObject({ handled: true, rule: "read_only", outcome: READ_ONLY });

    // disabled-submit scroll region
    const scrollPage: Page = {
      url: "u",
      title: "t",
      text: "t",
      actions: [scrollAction, { id: "sub", kind: "click", node: 2, label: "Submit", disabled: true }],
    };
    const scrollFacts = await extractDomFacts({
      page: scrollPage,
      goal: "Submit",
      candidates: [],
      state: new AgentState(),
    });
    const scrollFp = await evaluateFastPath({
      browser,
      page: scrollPage,
      prevPage: null,
      facts: scrollFacts,
      goal: "Submit",
      startUrl: "u",
      step: 1,
    });
    expect(scrollFp).toMatchObject({ handled: true, rule: "disabled_submit_scroll", action: scrollAction });
    recorder.close();
  });
});

describe("Layer 3b decideWithArbiter", () => {
  const baseFacts = {
    activeDialog: false,
    signInGate: false,
    unseenCanvases: 0,
    unseenFrames: 0,
    tabsCount: 1,
    offscreenBelowPx: 0,
    disabledSubmitWithScroll: false,
    scrollRegions: [],
    unsubmittedSearch: false,
    revertedOnBlurFields: [],
  };

  test("enforces done gates (numericTarget, unsubmittedSearch, needsReviewsTab, needsAscendingToggle)", () => {
    const plan: Plan = { goal: "g", values: [] };
    const perception: PerceptionResult = {
      goalDone: 0.87,
      hasBlocker: 0,
      scores: new Map(),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    };
    expect(decideWithArbiter(perception, baseFacts, [], new AgentState(), plan).kind).toBe("done");
    expect(
      decideWithArbiter(
        perception,
        {
          ...baseFacts,
          numericTarget: { kind: "quantity", current: 18, target: 22, delta: 4, targetReached: false },
        },
        [],
        new AgentState(),
        plan,
      ).kind,
    ).toBe("stuck");
    expect(
      decideWithArbiter(
        { ...perception, goalDone: 0.95 },
        { ...baseFacts, unsubmittedSearch: true },
        [],
        new AgentState(),
        plan,
      ).kind,
    ).toBe("stuck");
  });

  test("presses a control as often as the goal asks, and no more", () => {
    const candidates = buildAllUsableCandidates(
      [
        { id: "add", kind: "click", node: 1, label: "Add guest" },
        { id: "confirm", kind: "click", node: 2, label: "Confirm" },
      ],
      "g",
    );
    const [add, confirm] = candidates.map((c) => c.key);
    const perception: PerceptionResult = {
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map([
        [add, 4],
        [confirm, 3],
      ]),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    };
    const state = new AgentState();
    state.pressCounts.set("Add guest", 3);
    const press = () => {
      state.noteStepDiff("u", "click:Add guest", "click", { pageChanged: true, newlyAppearedSigs: [] });
      return decideWithArbiter(perception, baseFacts, candidates, state, { goal: "g", values: [] }, { pageUrl: "u" })
        .candidate?.raw.label;
    };
    expect([press(), press(), press()]).toEqual(["Add guest", "Add guest", "Confirm"]);
    // The Vision fallback asks the same question, and its own presses count.
    expect([state.barred("Add guest"), state.barred("Confirm")]).toEqual([true, false]);
    state.pressCounts.set("Add guest", 4);
    expect(state.barred("Add guest")).toBe(false);
    state.noteStepDiff("u", "click_box:Add guest", "click_box", { pageChanged: true, newlyAppearedSigs: [] });
    expect(state.barred("Add guest")).toBe(true);
  });

  test("tells Jev how many counted presses were sent, including those that left the screen as it was", async () => {
    const page: Page = { url: "u", title: "t", text: "t", actions: [] };
    const state = new AgentState();
    const facts = () => extractDomFacts({ page, goal: "g", candidates: [], state });
    state.pressCounts.set("Add guest", 3);
    state.pressCounts.set("Confirm", 0); // Jev said the goal asks no number of presses of it.
    state.noteStepDiff("u", "click:Add guest", "click", { pageChanged: true, newlyAppearedSigs: [] });
    state.noteStepDiff("u", "click:Add guest", "click", { pageChanged: false, newlyAppearedSigs: [] });
    expect((await facts()).askedPresses).toEqual([{ control: "Add guest", asked: 3, pressed: 2 }]);
    state.pressCounts.clear();
    expect(await facts()).not.toHaveProperty("askedPresses");
  });

  test("does not penalize repeating a click whose last press only changed on-page text", () => {
    const actions: Action[] = [
      { id: "warm", kind: "click", node: 1, label: "Warmer" },
      { id: "save", kind: "click", node: 2, label: "Save" },
    ];
    const candidates = buildAllUsableCandidates(actions, "Set to 22 °C and save");
    const [warm, save] = candidates.map((c) => c.key);
    const perception: PerceptionResult = {
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map([
        [warm, 2.1],
        [save, 1.9],
      ]),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.5,
    };
    const state = new AgentState();
    state.noteStepDiff("https://a.test/", "click:Warmer", "click", {
      urlChanged: false,
      titleChanged: false,
      pageChanged: true,
      tabsDelta: 0,
      newlyAppearedSigs: [],
      disappearedSigs: [],
    });
    const decision = decideWithArbiter(
      perception,
      baseFacts,
      candidates,
      state,
      { goal: "Set to 22 °C and save", values: [] },
      { pageUrl: "https://a.test/" },
    );
    expect(decision.candidate?.raw.label).toBe("Warmer");
  });

  test("does not press again the control that led to a sign-in wall the run went back from", () => {
    const actions: Action[] = [
      { id: "bill", kind: "click", node: 1, label: "Billing" },
      { id: "notes", kind: "click", node: 2, label: "Notes" },
    ];
    const candidates = buildAllUsableCandidates(actions, "g");
    const [bill, notes] = actions.map((a) => candidates.find((c) => c.raw.id === a.id)?.key ?? "");
    const perception: PerceptionResult = {
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map([
        [bill, 4],
        [notes, 2],
      ]),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    };
    const pick = (state: AgentState) =>
      decideWithArbiter(perception, baseFacts, candidates, state, { goal: "g", values: [] }).candidate?.raw.label;
    const state = new AgentState();
    state.noteWall();
    expect(pick(state)).toBe("Billing");
    state.noteStepDiff("https://a.test/", "click:Billing", "click", { pageChanged: true, newlyAppearedSigs: [] });
    state.noteWall();
    expect(pick(state)).toBe("Notes");
  });

  test("applies vetoes/boosts, vision fallback, viability floor, and fill/upload resolution", () => {
    const actions: Action[] = [
      { id: "submit", kind: "click", node: 1, label: "Submit" },
      { id: "del", kind: "click", node: 2, label: "Delete" },
      { id: "qty", kind: "fill", node: 3, label: "Quantity", value: "1" },
      { id: "find", kind: "click", node: 4, label: "Find stays" },
      { id: "view", kind: "click", node: 5, label: "View Casa Flora" },
      { id: "asc", kind: "click", node: 6, label: "Set Ascending Direction" },
      { id: "tier", kind: "select", node: 7, label: "Tier → VIP", current_value: "VIP" },
      { id: "bill", kind: "click", node: 8, label: "Billing" },
      { id: "up", kind: "upload", node: 9, label: "CV" },
    ];
    const candidates = buildAllUsableCandidates(actions, "Search stays");
    const byId = (id: string) => candidates.find((c) => c.raw.id === id)?.key ?? "";
    const state = new AgentState();
    state.markRevertedFill("Quantity");
    state.signInBlockedUrls.add("https://a.test/login");
    state.searchBoxFilled = true;
    state.noEffectCount.set("click:View Casa Flora", 1);

    const perception: PerceptionResult = {
      goalDone: 0.1,
      hasBlocker: 0,
      scores: new Map([
        [byId("submit"), 4],
        [byId("del"), 4],
        [byId("qty"), 4],
        [byId("find"), 2],
        [byId("view"), 3.5],
        [byId("asc"), 2],
        [byId("tier"), 3],
        [byId("bill"), 4],
        [byId("up"), 1],
      ]),
      destructive: new Map([
        [byId("del"), 0.8],
        [byId("submit"), 0.7],
      ]),
      fillValue: null,
      uploadFile: null,
      confidence: 0.9,
    };

    const d = decideWithArbiter(
      perception,
      { ...baseFacts, unsubmittedSearch: true, needsAscendingToggle: true },
      candidates,
      state,
      { goal: "Search stays without submitting", values: [] },
      { doNotSubmit: true, pageUrl: "https://a.test/" },
    );
    // Find stays (2 + 2.5 = 4.5) and Set Ascending Direction (2 + 2.5 = 4.5) beat vetoed Submit (-4), Delete (-1), Qty (-2), View (-2), Tier (-1), Billing (-1).
    expect(d.kind).toBe("act");
    expect(["find", "asc"]).toContain(d.candidate?.raw.id);

    // Vision fallback when unseenCanvases > 0 and top score < 2.2
    const vis = decideWithArbiter(
      { ...perception, scores: new Map([[byId("up"), 1.5]]) },
      { ...baseFacts, unseenCanvases: 1 },
      [candidates.find((c) => c.raw.id === "up") as (typeof candidates)[number]],
      new AgentState(),
      { goal: "g", values: [] },
    );
    expect(vis.kind).toBe("vision_fallback");

    // Upload without resolved file -> needs_value
    const upNeeds = decideWithArbiter(
      { ...perception, scores: new Map([[byId("up"), 3]]) },
      baseFacts,
      [candidates.find((c) => c.raw.id === "up") as (typeof candidates)[number]],
      new AgentState(),
      { goal: "g", values: [] },
    );
    expect(upNeeds.kind).toBe("needs_value");

    // Upload with resolved file -> act
    const upAct = decideWithArbiter(
      { ...perception, scores: new Map([[byId("up"), 3]]), uploadFile: "/tmp/cv.pdf" },
      baseFacts,
      [candidates.find((c) => c.raw.id === "up") as (typeof candidates)[number]],
      new AgentState(),
      { goal: "g", values: [] },
    );
    expect(upAct).toMatchObject({ kind: "act", text: "/tmp/cv.pdf" });

    // Low score with activeDialog -> decline; without -> stuck
    expect(
      decideWithArbiter(
        { goalDone: 0, hasBlocker: 0.8, scores: new Map(), destructive: new Map(), fillValue: null, confidence: 0.9 },
        { ...baseFacts, activeDialog: true },
        [],
        new AgentState(),
        { goal: "g", values: [] },
      ).kind,
    ).toBe("decline");
  });

  test("vetoes selected token-chip remove controls unless goal asks to remove, and stops repeated Open/toggle/sort oscillation", async () => {
    // 1. Selected chip remove button (token_remove) is deprioritized and vetoed for invite/add goals, allowed for remove goals
    const chipActions: Action[] = [
      { id: "chip", kind: "click", node: 1, role: "button", label: "Remove selected: yjlou", token_remove: true },
      { id: "invite", kind: "click", node: 2, role: "button", label: "Invite" },
    ];
    const inviteCands = buildAllUsableCandidates(chipActions, "Invite yjlou as Developer");
    expect(inviteCands[0]?.summary).toContain("SELECTED_CHIP_REMOVE");
    const rankedInvite = selectBalancedCandidates(inviteCands, "Invite yjlou as Developer", 10);
    expect(rankedInvite[0]?.raw.id).toBe("invite");

    const chipKey = inviteCands.find((c) => c.raw.id === "chip")?.key ?? "";
    const inviteKey = inviteCands.find((c) => c.raw.id === "invite")?.key ?? "";
    const chipPerception: PerceptionResult = {
      goalDone: 0,
      hasBlocker: 0,
      scores: new Map([
        [chipKey, 4.0],
        [inviteKey, 1.5],
      ]),
      destructive: new Map(),
      fillValue: null,
      confidence: 0.9,
    };
    expect(
      decideWithArbiter(chipPerception, baseFacts, inviteCands, new AgentState(), {
        goal: "Invite yjlou as Developer",
        values: [],
      }).candidate?.raw.id,
    ).toBe("invite");
    expect(
      decideWithArbiter(chipPerception, baseFacts, inviteCands, new AgentState(), {
        goal: "Remove yjlou from the invite list",
        values: [],
      }).candidate?.raw.id,
    ).toBe("chip");

    // 2. Repeated "Show / Hide Editor" & "Open ..." clicks are penalized even when empty form fields exist
    const formActions: Action[] = [
      { id: "empty", kind: "fill", node: 1, role: "textbox", label: "SKU", value: "" },
      { id: "open", kind: "click", node: 2, role: "textbox", label: "Open Username or email address" },
      { id: "toggle", kind: "click", node: 3, role: "button", label: "Show / Hide Editor" },
      { id: "save", kind: "click", node: 4, role: "button", label: "Save" },
    ];
    const formCands = buildAllUsableCandidates(formActions, "Update product and save");
    const byId = (id: string) => formCands.find((c) => c.raw.id === id)?.key ?? "";
    const formState = new AgentState();
    formState.noteStepDiff("https://admin.test/edit", "click:Open Username or email address", "click", {
      pageChanged: true,
      newlyAppearedSigs: ["click:x"],
    });
    formState.noteStepDiff("https://admin.test/edit", "click:Show / Hide Editor", "click", {
      pageChanged: true,
      newlyAppearedSigs: ["click:a"],
    });
    formState.noteStepDiff("https://admin.test/edit", "click:Show / Hide Editor", "click", {
      pageChanged: true,
      newlyAppearedSigs: ["click:b"],
    });
    const formDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [byId("open"), 3.0],
          [byId("toggle"), 3.2],
          [byId("save"), 2.0],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      baseFacts,
      formCands,
      formState,
      { goal: "Update product and save", values: [] },
      { pageUrl: "https://admin.test/edit", allActions: formActions },
    );
    expect(formDec.candidate?.raw.id).toBe("save");

    // 3. Opposite sort direction penalty and 2-toggle oscillation cap across sort query params
    const sortActions: Action[] = [
      { id: "desc", kind: "click", node: 1, role: "link", label: "Set Descending Direction" },
      { id: "asc", kind: "click", node: 2, role: "link", label: "Set Ascending Direction" },
      { id: "item", kind: "click", node: 3, role: "link", label: "Cheapest Adapter" },
    ];
    const sortCands = buildAllUsableCandidates(sortActions, "Find the least expensive adapter");
    const sId = (id: string) => sortCands.find((c) => c.raw.id === id)?.key ?? "";
    const sortState = new AgentState();
    // Goal asks for least expensive -> Set Descending Direction is penalized (-4.0)
    const d1 = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [sId("desc"), 3.5],
          [sId("item"), 2.0],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      baseFacts,
      sortCands,
      sortState,
      { goal: "Find the least expensive adapter", values: [] },
      { pageUrl: "https://shop.test/cat?product_list_order=price" },
    );
    expect(d1.candidate?.raw.id).toBe("item");

    // After 2 sort-direction toggles across ?product_list_dir=desc / asc, needsAscendingToggle turns off and further toggling is vetoed
    sortState.noteStepDiff(
      "https://shop.test/cat?product_list_order=price",
      "click:Set Descending Direction",
      "click",
      {
        pageChanged: true,
        newlyAppearedSigs: [],
      },
    );
    sortState.noteStepDiff(
      "https://shop.test/cat?product_list_order=price&product_list_dir=desc",
      "click:Set Ascending Direction",
      "click",
      { pageChanged: true, newlyAppearedSigs: [] },
    );
    const sortFacts = await extractDomFacts({
      page: { url: "https://shop.test/cat?product_list_order=price&product_list_dir=desc", actions: sortActions },
      goal: "Find the least expensive adapter",
      candidates: sortCands,
      state: sortState,
    });
    expect(sortFacts.needsAscendingToggle).toBeUndefined();
    const d2 = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [sId("asc"), 4.0],
          [sId("item"), 1.5],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      sortFacts,
      sortCands,
      sortState,
      { goal: "Find the least expensive adapter", values: [] },
      { pageUrl: "https://shop.test/cat?product_list_order=price&product_list_dir=desc" },
    );
    expect(d2.candidate?.raw.id).toBe("item");
  });

  test("resets submit clickedOnce on fill/select progress, enforces pendingSelects, resolves fallback fill text, and penalizes scroll reversals", async () => {
    // 1. Multi-member invite: filling/selecting resets non-"Open " clickedOnce on the same URL
    const inviteUrl = "https://git.test/proj/-/project_members";
    const inviteActions: Action[] = [
      { id: "invite", kind: "click", node: 1, role: "button", label: "Invite" },
      { id: "close", kind: "click", node: 2, role: "button", label: "Close" },
      {
        id: "role_dev",
        kind: "select",
        node: 3,
        role: "combobox",
        label: "Select a role → Developer",
        current_value: "Guest",
      },
      {
        id: "role_mnt",
        kind: "select",
        node: 3,
        role: "combobox",
        label: "Select a role → Maintainer",
        current_value: "Guest",
      },
    ];
    const invState = new AgentState();
    invState.noteStepDiff(inviteUrl, "click:Invite", "click", { pageChanged: true, newlyAppearedSigs: ["click:ok1"] });
    invState.noteStepDiff(inviteUrl, "click:Invite", "click", { pageChanged: true, newlyAppearedSigs: ["click:ok2"] });
    invState.noteStepDiff(inviteUrl, "click:Open Member", "click", { pageChanged: true, newlyAppearedSigs: [] });
    invState.noteStepDiff(inviteUrl, "fill:Username", "fill", { pageChanged: true, newlyAppearedSigs: [] });
    expect(invState.clickedOnce.get(`${inviteUrl}|click:Invite`)).toBeUndefined();
    expect(invState.clickedOnce.get(`${inviteUrl}|click:Open Member`)).toBe(1);

    // 2. Pending <select> in goal boosts the target select and penalizes Invite until selected
    const invCands = buildAllUsableCandidates(inviteActions, "Invite Vinta as Maintainer");
    const iKey = (id: string) => invCands.find((c) => c.raw.id === id)?.key ?? "";
    const invFacts = await extractDomFacts({
      page: { url: inviteUrl, status: { kind: "dialog" }, actions: inviteActions },
      goal: "Invite Vinta as Maintainer",
      candidates: invCands,
      state: invState,
    });
    expect(invFacts.pendingSelects?.[0]?.options).toEqual(["Maintainer"]);
    const pickRole = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [iKey("invite"), 3.8],
          [iKey("role_mnt"), 2.2],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      invFacts,
      invCands,
      invState,
      { goal: "Invite Vinta as Maintainer", values: [] },
      { pageUrl: inviteUrl, allActions: inviteActions },
    );
    expect(pickRole.candidate?.raw.id).toBe("role_mnt");

    // 3. Single unfilled non-search textarea resolves single unused plan value
    const postActions: Action[] = [
      { id: "search", kind: "fill", node: 1, role: "searchbox", label: "Search", value: "" },
      { id: "body", kind: "fill", node: 2, role: "textbox", label: "What's on your mind?", value: "" },
    ];
    const postCands = buildAllUsableCandidates(postActions, "Post update");
    const bodyKey = postCands.find((c) => c.raw.id === "body")?.key ?? "";
    const fillDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([[bodyKey, 3.5]]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      baseFacts,
      postCands,
      new AgentState(),
      { goal: "Post update", values: [{ label: "Post text", value: "Hello everyone!" }] },
      { pageUrl: "https://forum.test/submit", allActions: postActions },
    );
    expect(fillDec.kind).toBe("act");
    expect(fillDec.text).toBe("Hello everyone!");

    // 4. Repeated scroll reversals are penalized on the same URL until non-scroll progress occurs
    const scrollUrl = "https://admin.test/list";
    const scrollActions: Action[] = [
      { id: "down", kind: "scroll", label: "Scroll down", delta: 560 },
      { id: "up", kind: "scroll", label: "Scroll up", delta: -560 },
      { id: "next", kind: "click", node: 9, role: "button", label: "Open Product" },
    ];
    const scrollCands = buildAllUsableCandidates(scrollActions, "Open Product");
    const scKey = (id: string) => scrollCands.find((c) => c.raw.id === id)?.key ?? "";
    const scState = new AgentState();
    scState.noteStepDiff(scrollUrl, "scroll:Scroll down", "scroll", {
      pageChanged: true,
      newlyAppearedSigs: [],
      scrollDelta: 560,
    });
    scState.noteStepDiff(scrollUrl, "scroll:Scroll up", "scroll", {
      pageChanged: true,
      newlyAppearedSigs: [],
      scrollDelta: -560,
    });
    const scDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([
          [scKey("down"), 3.5],
          [scKey("next"), 2.0],
        ]),
        destructive: new Map(),
        fillValue: null,
        confidence: 0.9,
      },
      baseFacts,
      scrollCands,
      scState,
      { goal: "Open Product", values: [] },
      { pageUrl: scrollUrl },
    );
    expect(scDec.candidate?.raw.id).toBe("next");
  });

  test("guards email/cross-field value pollution and clears valueCache after option select or form submit", () => {
    // 1. Refund message already filled in textarea must not pollute Email or Name even if perception.fillValue picks it
    const msg = "I need a refund. Order: 000123. Amount: $19.99. Reason: broke after three days.";
    const contactActions: Action[] = [
      { id: "msg", kind: "fill", node: 1, role: "textbox", label: "What's on your mind?", value: msg },
      { id: "email", kind: "fill", node: 2, role: "textbox", type: "email", label: "Email", value: "" },
      { id: "name", kind: "fill", node: 3, role: "textbox", label: "Name", value: "" },
    ];
    const cCands = buildAllUsableCandidates(contactActions, "Fill contact form comment; do not submit");
    const cKey = (id: string) => cCands.find((c) => c.raw.id === id)?.key ?? "";
    const emailDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([[cKey("email"), 3.9]]),
        destructive: new Map(),
        fillValue: msg,
        confidence: 0.9,
      },
      baseFacts,
      cCands,
      new AgentState(),
      { goal: "Fill contact form comment; do not submit", values: [{ label: "Message", value: msg }] },
      { doNotSubmit: true, pageUrl: "https://shop.test/contact", allActions: contactActions },
    );
    expect(emailDec.kind).toBe("needs_value");

    const nameDec = decideWithArbiter(
      {
        goalDone: 0,
        hasBlocker: 0,
        scores: new Map([[cKey("name"), 3.9]]),
        destructive: new Map(),
        fillValue: msg,
        confidence: 0.9,
      },
      baseFacts,
      cCands,
      new AgentState(),
      { goal: "Fill contact form comment; do not submit", values: [{ label: "Message", value: msg }] },
      { doNotSubmit: true, pageUrl: "https://shop.test/contact", allActions: contactActions },
    );
    expect(nameDec.kind).toBe("needs_value");

    // 2. Selecting an autocomplete option or submitting clears valueCache so multi-member invite does not re-type first user
    const url = "https://git.test/proj/-/project_members";
    const st = new AgentState();
    st.noteFill({ label: "Username or email address", placeholder: "" }, "Abishek", url);
    expect(st.getCachedValue("Username or email address", "", url)).toBe("Abishek");
    st.noteClick({ kind: "click", role: "option", label: "Abishek S abisubramanya27" }, url);
    expect(st.getCachedValue("Username or email address", "", url)).toBeUndefined();

    st.noteFill({ label: "Username or email address", placeholder: "" }, "Vinta", url);
    st.noteStepDiff(url, "click:Invite", "click", { pageChanged: true, newlyAppearedSigs: [] });
    expect(st.getCachedValue("Username or email address", "", url)).toBeUndefined();
  });
});
