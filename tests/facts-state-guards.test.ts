/** Unit tests for Layer 1 (`dom-facts.ts`, `diff.ts`, `candidates.ts`, `state.ts`) and `guards.ts` 0-step latch regression. */

import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { execute } from "../src/agent/execute.ts";
import {
  buildAllUsableCandidates,
  classifyZone,
  selectBalancedCandidates,
  summarizeZones,
} from "../src/agent/facts/candidates.ts";
import { actionSig, addedOffscreenText, computeLastActionDiff } from "../src/agent/facts/diff.ts";
import {
  extractDateFacts,
  extractDomFacts,
  extractNumericTarget,
  extractScrollRegions,
  isStrictSignInGate,
} from "../src/agent/facts/dom-facts.ts";
import { missingValue, revealedNewContent, samePage, stopReason } from "../src/agent/guards.ts";
import { type Actor, Budget } from "../src/agent/outcomes.ts";
import { isPureNavigationFilterGoal } from "../src/agent/scans.ts";
import { AgentState } from "../src/agent/state.ts";
import { Recorder } from "../src/core/metrics.ts";
import { type Action, Decision, type HistoryEntry, type Page } from "../src/core/types.ts";
import { tmpPath } from "./helpers.ts";

describe("candidates: 9 semantic UI zones & balanced selection", () => {
  test("classifyZone classifies controls into all 9 ZoneKinds", () => {
    expect(classifyZone({ kind: "fill", role: "searchbox", label: "Search catalog" })).toBe("HEADER_SEARCH");
    expect(classifyZone({ kind: "click", role: "button", label: "Search" })).toBe("HEADER_SEARCH");
    expect(classifyZone({ kind: "hover", role: "menuitem", label: "Electronics" })).toBe("CATEGORY_MENU");
    expect(classifyZone({ kind: "click", label: "$10 - $20", context: "Shopping Options" })).toBe("SIDEBAR_FILTERS");
    expect(classifyZone({ kind: "click", label: "Set Ascending Direction" })).toBe("TOOLBAR_SORT");
    expect(classifyZone({ kind: "select", label: "Sort By → Price" })).toBe("TOOLBAR_SORT");
    expect(classifyZone({ kind: "click", label: "My Orders" })).toBe("ACCOUNT_ORDERS");
    expect(classifyZone({ kind: "fill", role: "textbox", label: "Email" })).toBe("FORMS_INPUTS");
    expect(classifyZone({ kind: "click", role: "tab", label: "Reviews 5" })).toBe("PAGINATION_TABS");
    expect(classifyZone({ kind: "click", region: "footer", label: "Privacy Policy" })).toBe("FOOTER");
    expect(classifyZone({ kind: "click", region: "footer#1", label: "Subscribe" })).toBe("FOOTER");
    expect(classifyZone({ kind: "click", region: "aside", label: "Subscribe" })).toBe("SIDEBAR_FILTERS");
    expect(classifyZone({ kind: "click", region: "aside:Project navigation", label: "Issues" })).toBe(
      "SIDEBAR_FILTERS",
    );
    expect(classifyZone({ kind: "click", region: "nav#2", label: "Submit" })).toBe("CATEGORY_MENU");
    expect(classifyZone({ kind: "click", region: "header/nav", label: "Forums" })).toBe("CATEGORY_MENU");
    expect(classifyZone({ kind: "click", region: "main:f space/nav#2", label: "77 comments" })).toBe("MAIN_CONTENT");
    expect(classifyZone({ kind: "click", role: "button", label: "Add to Cart" })).toBe("MAIN_CONTENT");
  });

  test("buildAllUsableCandidates filters wait/skip links, deduplicates giant selects, masks passwords, and keeps metadata", () => {
    const actions: Action[] = [
      { id: "w", kind: "wait", label: "Wait" },
      { id: "sk", kind: "click", node: 1, label: "Skip to main content" },
      { id: "pw", kind: "fill", node: 2, role: "password", label: "Password", value: "s3cr3t" },
      { id: "f", kind: "fill", node: 3, role: "textbox", label: "Qty", value: "1", placeholder: "1..9" },
      { id: "s1", kind: "select", node: 4, label: "Country → France", current_value: "Japan" },
      { id: "s2", kind: "select", node: 4, label: "Country → Germany", current_value: "Japan" },
      { id: "s3", kind: "select", node: 4, label: "Country → Italy", current_value: "Japan" },
      { id: "s4", kind: "select", node: 4, label: "Country → Portugal", current_value: "Japan" },
      { id: "s5", kind: "select", node: 4, label: "Country → Price", current_value: "Japan" },
      { id: "hv", kind: "click", node: 5, label: "Submenu Item" },
      { id: "ex", kind: "click", node: 6, role: "link", label: "NASA News", ext: "astronomy.com" },
      { id: "im", kind: "click", node: 7, role: "link", label: "Photo", media: "image" },
    ];
    const usable = buildAllUsableCandidates(
      actions,
      "Ship to Portugal",
      new Set(["click:Submenu Item"]),
      new Map([["click:Submenu Item", 2]]),
      new Set(["Qty"]),
    );
    expect(usable.map((u) => u.raw.id)).toEqual(["pw", "f", "s1", "s2", "s4", "s5", "hv", "ex", "im"]);
    expect(usable[0].summary).not.toContain("s3cr3t");
    expect(usable[1].revertedOnBlur).toBe(true);
    expect(usable[1].summary).toContain("REVERTED_ON_BLUR_DO_NOT_TYPE");
    const hv = usable.find((u) => u.raw.id === "hv");
    expect(hv?.newlyRevealed).toBe(true);
    expect(hv?.failCount).toBe(2);
    expect(hv?.summary).toContain("NEWLY_REVEALED");
    expect(hv?.summary).toContain("FAILED_2x");
    expect(usable.find((u) => u.raw.id === "ex")?.summary).toContain("ext=astronomy.com");
    expect(usable.find((u) => u.raw.id === "im")?.summary).toContain("media=image");

    const balanced = selectBalancedCandidates(usable, "Portugal", 4, { CATEGORY_MENU: 4 });
    expect(balanced.map((b) => b.key)).toEqual(["A1", "A2", "A3", "A4"]);
    const summaries = summarizeZones(usable);
    expect(summaries.FORMS_INPUTS).toContain("controls");
  });

  test("selectBalancedCandidates deprioritizes media and external links unless requested by the goal", () => {
    const actions: Action[] = [
      { id: "img", kind: "click", node: 1, role: "link", label: "Space topic", media: "image" },
      { id: "ext", kind: "click", node: 2, role: "link", label: "Space topic", ext: "astronomy.com" },
      { id: "local", kind: "click", node: 3, role: "link", label: "Space topic" },
    ];
    const normal = selectBalancedCandidates(buildAllUsableCandidates(actions, "Open space topic"), "Open space topic");
    expect(normal.map((c) => c.raw.id)).toEqual(["local", "ext", "img"]);

    const wantsImage = selectBalancedCandidates(
      buildAllUsableCandidates(actions, "Open space topic image"),
      "Open space topic image",
    );
    expect(wantsImage[0]?.raw.id).toBe("img");

    const wantsExternal = selectBalancedCandidates(
      buildAllUsableCandidates(actions, "Visit astronomy.com space topic"),
      "Visit astronomy.com space topic",
    );
    expect(wantsExternal.slice(0, 2).map((c) => c.raw.id)).toContain("ext");
  });

  test("numbers duplicate contextual controls (#1, #2, ...) and keeps visible #1 ahead of offscreen stopword matches", () => {
    const goal =
      "Go to the gadgets forum, sort by top of all time, and downvote the top post. Stop once the downvote is registered.";
    const actions: Action[] = [
      {
        id: "d1",
        kind: "click",
        node: 1,
        role: "button",
        label: "Downvote",
        context: "A custom gaming PC built inside",
      },
      { id: "d2", kind: "click", node: 2, role: "button", label: "Downvote", context: "Solar battery pack review" },
      ...Array.from({ length: 18 }, (_, i) => ({
        id: `d${i + 3}`,
        kind: "click",
        node: i + 3,
        role: "button",
        label: "Downvote",
        offscreen: true,
        // Packed with English stopwords ("the", "to", "of", "in", "on", "for", "and", "all") and substring noise
        context: `The photo of all gadgets in the box to go on for and with item ${i + 3}`,
      })),
    ];
    const usable = buildAllUsableCandidates(actions, goal);
    expect(usable[0]?.summary).toContain('#1, ctx="A custom gaming PC');
    expect(usable[1]?.summary).toContain('#2, ctx="Solar battery pack');
    expect(usable[19]?.summary).toContain("#20, ctx=");

    const selected = selectBalancedCandidates(usable, goal, 5);
    expect(selected[0]?.raw.id).toBe("d1");
    expect(selected[1]?.raw.id).toBe("d2");

    // Genuine entity match in an offscreen item still wins when the goal names that item.
    const namedGoal = "Downvote the Solar battery pack review post";
    const namedSel = selectBalancedCandidates(buildAllUsableCandidates(actions, namedGoal), namedGoal, 5);
    expect(namedSel[0]?.raw.id).toBe("d2");
  });
});

describe("diff & AgentState", () => {
  test("computeLastActionDiff detects url/title/page/tabs/newlyAppeared/disappeared changes", () => {
    const p1: Page = {
      url: "https://a.test/1",
      title: "One",
      marker: [1],
      tabs: { count: 1, current: 1 },
      actions: [
        { kind: "click", label: "Old" },
        { kind: "wait", label: "Wait" },
      ],
    };
    const p2: Page = {
      url: "https://a.test/2",
      title: "Two",
      marker: [2],
      tabs: { count: 2, current: 1 },
      actions: [{ kind: "click", label: "Submenu" }],
    };
    expect(computeLastActionDiff(null, p2)).toMatchObject({
      urlChanged: false,
      pageChanged: false,
      newlyAppearedSigs: [],
    });
    expect(computeLastActionDiff(p1, p2)).toEqual({
      urlChanged: true,
      titleChanged: true,
      pageChanged: true,
      tabsDelta: 1,
      newlyAppearedSigs: ["click:Submenu"],
      disappearedSigs: ["click:Old"],
    });
    expect(actionSig({ kind: "scroll", id: "scroll_down" })).toBe("scroll:scroll_down");
  });

  test("AgentState clears noEffectCount when page changes or submenu reveals, caches values, and deduplicates evidence", () => {
    const st = new AgentState();
    st.noteStepDiff("https://a.test", "click:X", "click", { pageChanged: false, newlyAppearedSigs: [] });
    st.noteActionError("click:X");
    expect(st.noEffectCount.get("click:X")).toBe(2);
    expect(st.consecutiveNoChange).toBe(2);

    st.noteStepDiff("https://a.test", "hover:Menu", "hover", {
      pageChanged: false,
      newlyAppearedSigs: ["click:Sub"],
    });
    expect(st.noEffectCount.size).toBe(0);
    expect(st.consecutiveNoChange).toBe(0);
    expect(st.newlyAppearedSigs.has("click:Sub")).toBe(true);

    st.noteFill({ role: "searchbox", label: "Search", placeholder: "q" }, "books", "https://a.test");
    expect(st.searchBoxFilled).toBe(true);
    expect(st.searchSubmitted).toBe(false);
    expect(st.getCachedValue("Search", "q", "https://a.test")).toBe("books");
    st.noteClick({ label: "Find stays" });
    expect(st.searchSubmitted).toBe(true);
  });
});

describe("dom-facts: strict sign-in, numeric targets, dates, scroll regions, and extractDomFacts", () => {
  test("isStrictSignInGate rejects booking forms with selects unless title or password_submit confirms sign-in", () => {
    expect(
      isStrictSignInGate({
        url: "u",
        title: "Book a room",
        text: "Guests",
        status: { kind: "sign_in" },
        actions: [{ kind: "select", label: "Room → Suite" }],
      }),
    ).toBe(false);
    expect(
      isStrictSignInGate({
        url: "u",
        title: "Sign in",
        text: "Enter password",
        status: { kind: "sign_in" },
        actions: [{ kind: "select", label: "Locale → EN" }],
      }),
    ).toBe(true);
  });

  test("extractNumericTarget compares the quantity field with the quantity the goal asks for", () => {
    const field = (value: string) => [{ kind: "fill", label: "Quantity", value }];
    expect(extractNumericTarget("Set quantity to 4", field("2"))).toEqual({
      kind: "quantity",
      current: 2,
      target: 4,
      delta: 2,
      targetReached: false,
      direction: "up",
    });
    expect(extractNumericTarget("Set qty to 4", field("4"))).toMatchObject({ targetReached: true, direction: "exact" });
    expect(extractNumericTarget("Set quantity to 1", field("3"))).toMatchObject({ delta: -2, direction: "down" });
    expect(extractNumericTarget("Open the settings", field("3"))).toBeUndefined();
  });

  test("extractDateFacts compares DD/MM/YYYY, YYYY-MM-DD, and Japanese dates against goal", () => {
    const facts = extractDateFacts("Check in on June 15, 2026", [
      { kind: "fill", label: "Check-in", placeholder: "DD/MM/YYYY", value: "14/06/2026" },
      {
        kind: "fill",
        label: "IsoDate",
        placeholder: "YYYY-MM-DD",
        pattern: "\\d{4}-\\d{1,2}-\\d{1,2}",
        value: "2026-06-15",
      },
      { kind: "fill", role: "password", label: "Password date", placeholder: "DD/MM/YYYY", value: "secret" },
    ]);
    expect(facts).toHaveLength(2);
    expect(facts?.[0]).toMatchObject({
      fieldLabel: "Check-in",
      parsedCurrentIso: "2026-06-14",
      targetIso: "2026-06-15",
      formattedTarget: "15/06/2026",
      diffDays: 1,
      matchesGoal: false,
    });
    expect(facts?.[1]).toMatchObject({ fieldLabel: "IsoDate", diffDays: 0, matchesGoal: true });
  });

  test("extractScrollRegions deduplicates regions and extractDomFacts populates review/sort/long-doc flags", async () => {
    const actions: Action[] = [
      {
        id: "scroll_area_1_down",
        kind: "scroll_element",
        node: 1,
        scroll_id: 1,
        delta: 300,
        target_state: { scrollTop: 100, scrollHeight: 800, clientHeight: 400 },
      },
      {
        id: "scroll_area_1_up",
        kind: "scroll_element",
        node: 1,
        scroll_id: 1,
        delta: -300,
        target_state: { scrollTop: 100, scrollHeight: 800, clientHeight: 400 },
      },
      { id: "sub", kind: "click", node: 2, label: "Submit", disabled: true },
      { id: "rev", kind: "click", node: 3, label: "Reviews (4)" },
      { id: "asc", kind: "click", node: 4, label: "Set Ascending Direction" },
    ];
    expect(extractScrollRegions(actions)).toEqual([
      { id: "scroll_area_1_down", remainingBelowPx: 300, atBottom: false },
    ]);

    const candidates = buildAllUsableCandidates(actions, "Check reviews and ascending price");
    const page: Page = {
      url: "https://shop.test/p",
      title: "Product",
      text: "Top",
      h: 720,
      scroll: { y: 0, height: 5000 },
      tabs: { count: 2, current: 1 },
      status: { kind: "dialog", unseen: { canvases: 1, frames: 2 } },
      actions,
    };
    const facts = await extractDomFacts({
      page,
      goal: "Read appendix at the end of the document, check reviews, sort ascending",
      candidates,
      state: new AgentState(),
      actor: { evaluate: async () => "Appendix A: details" },
      serviceFacts: ["Site fact"],
    });
    expect(facts).toMatchObject({
      activeDialog: true,
      unseenCanvases: 1,
      unseenFrames: 2,
      tabsCount: 2,
      disabledSubmitWithScroll: true,
      documentBottomExcerpt: "Appendix A: details",
      needsReviewsTab: true,
      needsAscendingToggle: true,
      serviceFacts: ["Site fact"],
    });
  });
});

describe("guards: 0-step latch regression & helpers", () => {
  test("stuck() scopes to sinceAnswer(history, attempt).slice(-3) and does not latch after recovery/answer", () => {
    const noChange = (step: number, kind = "click"): HistoryEntry => ({
      step,
      attempt: 1,
      kind,
      operation: "CLICK",
      action: "Go",
      url: "u",
      page_changed: false,
    });
    const stuckHistory = [noChange(1), noChange(2), noChange(3)];
    expect(stopReason(stuckHistory, { actions: [] }, 1, new Budget(), 0)?.[0]).toBe("STUCK");

    // Regression: recovery/answer clears the prior 3 no-change entries so attempt doesn't permanently latch at 0 steps.
    const recoveredHistory: HistoryEntry[] = [
      ...stuckHistory,
      { step: 4, attempt: 1, kind: "recovery", operation: "STALL_DIAGNOSIS", action: "Try search", page_changed: true },
      noChange(5),
    ];
    expect(stopReason(recoveredHistory, { actions: [] }, 1, new Budget(), 0)).toBeNull();
  });

  test("Pillar 4 fail-fast guards: 2 alternating toggle round trips and 5 consecutive low-confidence actions", () => {
    const step = (n: number, action: string, confidence = 0.9, kind = "click"): HistoryEntry => ({
      step: n,
      attempt: 1,
      kind,
      operation: kind.toUpperCase(),
      action,
      url: "https://shop.test/",
      page_changed: true,
      confidence,
    });

    // 2 alternating round trips (My Cart <-> Close x2) trigger STUCK immediately
    const twoRoundTrips = [step(1, "My Cart"), step(2, "Close"), step(3, "My Cart"), step(4, "Close")];
    expect(stopReason(twoRoundTrips, { actions: [] }, 1, new Budget(), 0)?.[0]).toBe("STUCK");

    // 5 consecutive low-confidence wandering steps (< 0.5) trigger STUCK
    const drifting = [
      step(1, "Shoes", 0.35),
      step(2, "Storage", 0.4),
      step(3, "Racks", 0.25),
      step(4, "Boxes", 0.45),
      step(5, "Organizers", 0.3),
    ];
    expect(stopReason(drifting, { actions: [] }, 1, new Budget(), 0)).toEqual([
      "STUCK",
      "five consecutive low-confidence actions without form progress",
    ]);

    // Filling a field breaks drift
    const withFill = [...drifting.slice(0, 4), step(5, "Search", 0.3, "fill")];
    expect(stopReason(withFill, { actions: [] }, 1, new Budget(), 0)).toBeNull();

    // Confident navigation does not trigger drift
    const confident = drifting.map((d) => ({ ...d, confidence: 0.75 }));
    expect(stopReason(confident, { actions: [] }, 1, new Budget(), 0)).toBeNull();
  });

  test("revealedNewContent and missingValue handle new elements/lines and mask passwords", () => {
    expect(revealedNewContent({ actions: [], text: "A" }, { actions: [], text: "A\nB" })).toBe(true);
    expect(revealedNewContent({ actions: [], text: "A" }, { actions: [], text: "A" })).toBe(false);

    const fill = { id: "f1", kind: "fill", label: "City", role: "textbox", value: "" };
    const missing = missingValue(
      new Decision("TYPE_TEXT", fill),
      {
        actions: [
          fill,
          { id: "p", kind: "fill", label: "Password", role: "password" },
          { id: "k", kind: "fill", label: "Known", role: "textbox" },
        ],
      },
      [{ label: "Known", value: "v" }],
    );
    expect(missing?.fields.map((f) => f.label)).toEqual(["City"]);
  });

  test("samePage detects offscreen/beyond-TEXT_LIMIT updates via doc_text_sig, and execute marks AJAX POST mutations as page_changed", async () => {
    const base: Page = { url: "http://shop.test/order/299", marker: ["m"], doc_text_sig: "100:abcd" };
    expect(samePage(base, { ...base })).toBe(true);
    expect(samePage(base, { ...base, doc_text_sig: "128:ef01" })).toBe(false);
    expect(computeLastActionDiff(base, { ...base, doc_text_sig: "128:ef01" }).pageChanged).toBe(true);

    // Even when marker and doc_text_sig stay identical, a mutating click that sent a non-read request counts as changed,
    // while a scroll with a background request does not.
    const sameSnapshot: Page = { url: "http://shop.test/order/299", marker: ["m"], doc_text_sig: "100:abcd" };
    const browser: Actor = {
      observe: async () => ({ ...sameSnapshot }),
      fresh: async () => true,
      act: async () => {},
      sentRequest: async () => true,
    };
    const history: HistoryEntry[] = [];
    const recorder = new Recorder(join(tmpPath(), "ajax-change.jsonl"));
    await execute(
      browser,
      sameSnapshot,
      { operation: "CLICK", action: { id: "e1", kind: "click", label: "Submit Comment" } },
      history,
      recorder,
      { decidedBy: "jev", attempt: 1 },
    );
    await execute(
      browser,
      sameSnapshot,
      { operation: "SCROLL_DOWN", action: { id: "scroll_down", kind: "scroll", label: "Scroll down", delta: 400 } },
      history,
      recorder,
      { decidedBy: "jev", attempt: 1 },
    );
    recorder.close();
    expect(history[0]?.page_changed).toBe(true);
    expect(history[1]?.page_changed).toBe(false);
  });

  test("isPureNavigationFilterGoal skips read_list on filtered navigation goals without blocking retrieve goals", () => {
    expect(
      isPureNavigationFilterGoal(
        "Navigate to the project's Issues list showing all open issues filtered by label 'bug'. Stop on that page.",
      ),
    ).toBe(true);
    expect(isPureNavigationFilterGoal("Open the issues page filtered to open issues with help wanted label")).toBe(
      true,
    );
    expect(isPureNavigationFilterGoal("Count all open issues filtered by label 'bug'")).toBe(false);
    expect(isPureNavigationFilterGoal("Get the price range of wireless earphones")).toBe(false);
  });

  test("addedOffscreenText summarizes newly added off-viewport DOM lines even if viewport text shifted, skipping visible lines", () => {
    const before: Page = {
      url: "http://admin.test/order/299",
      text: "Order #299",
      doc_text_sig: "100:aaaa",
      doc_lines: ["Order #299", "Comments History"],
    };
    const after: Page = {
      url: "http://admin.test/order/299",
      text: "Order #299",
      doc_text_sig: "140:bbbb",
      doc_lines: ["Order #299", "Comments History", "Comment added: Refund approved"],
    };
    expect(addedOffscreenText(before, after)).toBe("Added off-viewport text: Comment added: Refund approved");
    expect(addedOffscreenText(before, { ...after, text: "Order #299 (form cleared)" })).toBe(
      "Added off-viewport text: Comment added: Refund approved",
    );
    expect(addedOffscreenText(before, { ...after, text: "Order #299\nComment added: Refund approved" })).toBeNull();
    expect(addedOffscreenText(before, { ...after, url: "http://admin.test/order/300" })).toBeNull();
    expect(addedOffscreenText(before, before)).toBeNull();
  });

  test("noteStepDiff does not mark silent sent_request or off-viewport clicks as inPlaceRepeatable", () => {
    const state = new AgentState();
    state.noteStepDiff("http://admin.test/order/299", "click:Submit Comment", "click", {
      pageChanged: true,
      domChanged: false,
      urlChanged: false,
      titleChanged: false,
      tabsDelta: 0,
      newlyAppearedSigs: [],
      disappearedSigs: [],
    });
    expect(state.clickedOnce.get("http://admin.test/order/299|click:Submit Comment")).toBe(1);
    expect(state.inPlaceRepeatable.has("http://admin.test/order/299|click:Submit Comment")).toBe(false);

    state.noteStepDiff("http://shop.test/item", "click:Add guest", "click", {
      pageChanged: true,
      domChanged: true,
      urlChanged: false,
      titleChanged: false,
      tabsDelta: 0,
      newlyAppearedSigs: [],
      disappearedSigs: [],
    });
    expect(state.inPlaceRepeatable.has("http://shop.test/item|click:Add guest")).toBe(true);
  });

  test("extractDomFacts ignores nav_region sidebars for disabledSubmitWithScroll and candidates demote unnamed fallback buttons", async () => {
    const navOnlyPage: Page = {
      url: "http://gitlab.test/repo/-/issues",
      title: "Issues",
      text: "Issues",
      actions: [
        {
          id: "scroll_area_1_down",
          kind: "scroll_element",
          node: 1,
          scroll_id: 1,
          delta: 560,
          nav_region: true,
          target_state: { scrollTop: 0, scrollHeight: 900, clientHeight: 400 },
        },
        { id: "sub", kind: "click", node: 2, label: "Submit", disabled: true },
      ],
    };
    const facts = await extractDomFacts({
      page: navOnlyPage,
      goal: "Filter issues by bug label",
      candidates: [],
      state: new AgentState(),
    });
    expect(facts.disabledSubmitWithScroll).toBe(false);

    const usable = buildAllUsableCandidates(
      [
        { id: "b1", kind: "click", role: "button", label: "button" },
        { id: "l1", kind: "click", role: "link", label: "Issues" },
        { id: "b2", kind: "click", role: "button", label: "Filter" },
      ],
      "Open the list",
    );
    const ranked = selectBalancedCandidates(usable, "Open the list");
    expect(ranked.map((c) => c.raw.label)).toEqual(["Filter", "Issues", "button"]);
  });
});
