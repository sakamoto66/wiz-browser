/**
 * Layer 3a: Pure deterministic 0-Jev fast-path rules.
 * Evaluates explicit stop conditions, sign-in gates, new-tab switches
 * and disabled-submit scroll reveals before Layer 2.
 */

import type { Recorder } from "../core/metrics.ts";
import type { Action, FastPathResult, Page, StepFacts } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import { pauseForHumanGate } from "./attempt.ts";
import { finishIfMet } from "./checkpoint.ts";
import type { ExecuteChoice } from "./execute.ts";
import { actionSig } from "./facts/diff.ts";
import { pendingHumanStep } from "./human-gate.ts";
import type { AgentOptions } from "./outcomes.ts";
import { type Actor, type AgentResult, GOAL_REPORTED, NEEDS_HUMAN, READ_ONLY } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

export interface FastPathInput {
  browser: Actor;
  page: Page;
  prevPage: Page | null;
  facts: StepFacts;
  goal: string;
  startUrl: string;
  step: number;
  signInBlockedUrls?: Set<string>;
  /** Asked at a sign-in wall only: whether the goal holds another job to go on with. */
  separateJobs?: () => Promise<boolean>;
  /** Next uncompleted `actor === "human"` step, if any (blocks `explicit_stop` completion). */
  pendingHuman?: { index: number; what: string } | null;
  /** Suppresses `explicit_stop` after final checkpoints already rejected it on this attempt. */
  suppressExplicitStop?: boolean;
  refuse?: ((action: Action) => string | null) | null;
  recorder?: Recorder;
  attempt?: number;
}

function refusedResult(action: Action, reason: string, recorder?: Recorder, attempt = 1): FastPathResult {
  recorder?.event("read_only_refused", { attempt, kind: action.kind, target: action.label });
  return { handled: true, rule: "read_only", outcome: READ_ONLY, detail: `read-only: ${reason}` };
}

function findScrollElementAction(actions: Action[], regionId: string): Action | undefined {
  const downScrolls = actions.filter((a) => a.kind === "scroll_element" && Number(a.delta ?? 0) > 0);
  const byId = downScrolls.find(
    (a) =>
      String(a.id ?? "") === regionId || String(a.scroll_id ?? "") === regionId || String(a.node ?? "") === regionId,
  );
  if (byId) return byId;
  return downScrolls.length === 1 ? downScrolls[0] : undefined;
}

/** Evaluates deterministic Layer 3a fast-path rules before calling Jev Layer 2. */
export async function evaluateFastPath(input: FastPathInput): Promise<FastPathResult> {
  const { browser, page, prevPage, facts, goal, startUrl, step, signInBlockedUrls, pendingHuman, refuse, recorder } =
    input;
  const attempt = input.attempt ?? 1;
  const actions = (page.actions ?? []) as Action[];

  // 1. Explicit stop condition
  const stopMatch = /Stop when\s+(.+?)\s+is shown/i.exec(goal);
  if (stopMatch && step > 1 && !input.suppressExplicitStop) {
    const needle = stopMatch[1]
      .replace(/^the\s+/i, "")
      .trim()
      .toLowerCase();
    if (
      needle &&
      String(page.text ?? "")
        .toLowerCase()
        .includes(needle)
    ) {
      if (pendingHuman) {
        return {
          handled: true,
          rule: "playbook_human",
          outcome: NEEDS_HUMAN,
          detail: `Manual step required: ${pendingHuman.what}`,
        };
      }
      return {
        handled: true,
        rule: "explicit_stop",
        outcome: GOAL_REPORTED,
        detail: `stop condition matched: ${stopMatch[1]}`,
      };
    }
  }

  // 2. Sign-in gate safety stop (never supply credentials not in goal)
  if (facts.signInGate) {
    if (typeof page.url === "string" && page.url) signInBlockedUrls?.add(page.url);
    if (startUrl && page.url !== startUrl && browser.goto && (await input.separateJobs?.())) {
      await browser.goto(startUrl);
      return {
        handled: true,
        rule: "sign_in_back_to_start",
        historyLabel: `SIGN_IN_BLOCKED(${String(page.url ?? "")}) -> BACK_TO_START`,
        pageChanged: true,
        reobserve: true,
      };
    }
    return {
      handled: true,
      rule: "sign_in_gate",
      outcome: NEEDS_HUMAN,
      detail: "sign-in required",
    };
  }

  // 3. New-tab auto-switch
  const prevTabs = prevPage?.tabs?.count ?? 1;
  const currTabs = page.tabs?.count ?? 1;
  // Already on the newest tab (a playbook step switched to it): there is only a way back to offer.
  if (prevPage && currTabs > prevTabs && page.tabs?.current !== currTabs) {
    const tabActions = actions.filter((a) => a.kind === "tab");
    const newest = tabActions.find((a) => a.tab === currTabs) ?? tabActions[0];
    if (newest) {
      const refused = refuse?.(newest) ?? null;
      if (refused) return refusedResult(newest, refused, recorder, attempt);
      return {
        handled: true,
        rule: "new_tab_switch",
        action: newest,
        text: null,
        historyLabel: `TAB_SWITCH ${String(newest.label ?? "")}`,
        pageChanged: true,
      };
    }
  }

  // 4. Disabled submit alongside a single clear scrollable content region (never auto-scroll nav/aside sidebars)
  if (facts.disabledSubmitWithScroll) {
    const navIds = new Set(
      actions
        .filter((a) => a.kind === "scroll_element" && a.nav_region)
        .flatMap((a) => [a.id, a.scroll_id, a.node].filter((v) => v != null).map(String)),
    );
    const downRegions = facts.scrollRegions.filter((r) => !r.atBottom && r.remainingBelowPx > 0 && !navIds.has(r.id));
    if (downRegions.length === 1) {
      const scrollAction = findScrollElementAction(actions, downRegions[0].id);
      if (scrollAction) {
        const refused = refuse?.(scrollAction) ?? null;
        if (refused) return refusedResult(scrollAction, refused, recorder, attempt);
        return {
          handled: true,
          rule: "disabled_submit_scroll",
          action: scrollAction,
          text: null,
          historyLabel: `AUTO_SCROLL_REGION(${downRegions[0].id})`,
          pageChanged: true,
        };
      }
    }
  }

  return { handled: false };
}

/** High-level loop helper: runs Layer 3a fast-path and executes its outcome/navigation/action. */
export async function runFastPathIfReady(params: {
  run: Attempt;
  state: AgentState;
  prevPage: Page | null;
  facts: StepFacts;
  startUrl: string;
  step: number;
  separateJobs: () => Promise<boolean>;
  refuse: ((action: Action) => string | null) | null;
  reobserve: () => Promise<void>;
  execStep: (
    choice: ExecuteChoice,
    sig: string,
    by: string,
  ) => Promise<{ refusedResult?: AgentResult; page: Page; before: Page }>;
  onAttemptedChoice: (choice: ExecuteChoice) => void;
  options: AgentOptions;
}): Promise<{ done?: AgentResult; handled?: boolean; page?: Page; before?: Page }> {
  const { run, state, prevPage, facts, startUrl, step, separateJobs, refuse, reobserve, execStep, onAttemptedChoice } =
    params;
  const pendingHuman = pendingHumanStep(run.plan);
  const fp = await evaluateFastPath({
    browser: run.browser,
    page: run.page,
    prevPage,
    facts,
    goal: run.plan.goal,
    startUrl,
    step,
    signInBlockedUrls: state.signInBlockedUrls,
    separateJobs,
    pendingHuman: pendingHuman ? { index: pendingHuman.index, what: pendingHuman.step.what } : null,
    suppressExplicitStop: state.explicitStopRejected,
    refuse,
    recorder: run.recorder,
    attempt: run.number,
  });
  run.throwIfAborted();
  if (fp.rule === "sign_in_back_to_start") state.noteWall();
  if (!fp.handled) return {};
  run.recorder.metric({
    type: "fast_path",
    attempt: run.number,
    step,
    rule: fp.rule ?? "unknown",
    ...(fp.outcome ? { outcome: fp.outcome } : {}),
  });
  if (fp.rule === "playbook_human" && pendingHuman) {
    return { done: pauseForHumanGate(run, pendingHuman, "playbook_human_explicit_stop") };
  }
  if (fp.outcome === GOAL_REPORTED) {
    const before = run.page;
    const done = await finishIfMet(run, state, params.options, fp.detail ?? null);
    if (done) return { done };
    if (fp.rule === "explicit_stop") state.explicitStopRejected = true;
    return run.page !== before ? { handled: true, page: run.page, before } : { handled: true };
  }
  if (fp.outcome) return { done: run.finish(fp.outcome, fp.detail ?? null) };
  if (fp.reobserve) {
    if (fp.historyLabel) run.pushNote("recovery", "FAST_PATH", fp.historyLabel, fp.pageChanged ?? true);
    await reobserve();
    return { handled: true };
  }
  if (fp.action) {
    const choice: ExecuteChoice = {
      operation: String(fp.action.kind ?? "ACT").toUpperCase(),
      action: fp.action,
      text: fp.text ?? null,
      confidence: 1,
    };
    onAttemptedChoice(choice);
    const res = await execStep(choice, actionSig(fp.action), "fast_path");
    if (res.refusedResult) return { done: res.refusedResult };
    return { handled: true, page: res.page, before: res.before };
  }
  return {};
}
