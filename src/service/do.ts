/**
 * `browser_do`: unified 1-call goal-driven execution.
 *
 * - Auto-opens an isolated session if none is active
 * - Auto-matches approved Playbooks & Site Profiles directly into Jev (no `needs_plan` round-trip)
 * - Runs the 4-layer agent loop with inline `checks` verification; the Layer 4 helper (`deps.helper`) joins only
 *   a `hostless` call
 * - Supports `close: true` for 1-turn one-shot completion
 */

import * as agent from "../agent/index.ts";
import * as readonly from "../agent/readonly.ts";
import type { Driver } from "../browser/driver.ts";
import * as check from "../check/index.ts";
import { CliExit, deps, type Hooks } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { HelperPolicy, Page, Policy } from "../core/types.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { brokenPlaybooks, resolvePlaybookUrl } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { firstCall, laterCall } from "./do-entry.ts";
import { helperHost } from "./do-helper.ts";
import { recordHostInput, recordHostReply } from "./do-log.ts";
import { addDelta, buildDoResult, snapshotSession } from "./do-result.ts";
import { refreshFacts, siteKnowledge } from "./knowledge.ts";
import {
  attachDriver,
  getHooks,
  isSessionClosing,
  jevDiagnostic,
  runSessionOp,
  saveActiveSession,
  throwIfOpAborted,
  useSession,
  withPolicyRecorder,
} from "./runtime.ts";
import { executeSession } from "./session.ts";
import type { DoInput, DoResult } from "./types.ts";

const VISUAL_PREFIX = "visual:";

/** The page this call opens before the loop: the start page on a restart, or a new `url`. */
function targetUrlFor(input: DoInput, state: session.State): string | null {
  const rawTargetUrl = input.restart ? state.start_url : input.url && input.url !== state.page?.url ? input.url : null;
  return rawTargetUrl && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawTargetUrl)
    ? resolvePlaybookUrl(rawTargetUrl, process.cwd(), { mustExist: true })
    : rawTargetUrl;
}

/** What one attempt runs with. */
interface AttemptDeps {
  driver: Driver;
  policy: Policy;
  helper: HelperPolicy | null;
  recorder: Recorder;
  signal: AbortSignal;
  memory: SiteMemory | undefined;
  captureShots: boolean;
}

/** Evaluates inline DOM + `visual:` checks before accepting `GOAL_REPORTED`. */
async function evaluateInlineChecks(
  page: Page,
  checks: string[],
  driver: Driver,
  policy: Policy,
  recorder: Recorder,
): Promise<{ ok: boolean; failed: string[] }> {
  const domChecks: string[] = [];
  const visualChecks: string[] = [];
  const failed: string[] = [];
  for (const raw of checks) {
    if (raw.toLowerCase().startsWith(VISUAL_PREFIX)) {
      const claim = raw.slice(VISUAL_PREFIX.length).trim();
      if (claim) visualChecks.push(claim);
      else failed.push(raw);
    } else {
      domChecks.push(raw);
    }
  }
  for (const raw of domChecks) {
    try {
      const outcome = check.evaluate(page, check.parseExpectation(raw));
      if (outcome.verdict !== "PASS") {
        failed.push(`${raw} (${outcome.verdict}: ${outcome.evidence || outcome.reason || "failed"})`);
      }
    } catch (error) {
      failed.push(`${raw} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  if (visualChecks.length > 0) {
    if (!driver.screenshotJpeg || !policy.verifyVisualClaims) {
      for (const claim of visualChecks) failed.push(`${VISUAL_PREFIX}${claim} (visual verification unsupported)`);
    } else {
      const jpeg = await driver.screenshotJpeg(70);
      const verdicts = await policy.verifyVisualClaims(jpeg, visualChecks);
      recorder.flushCalls(policy);
      for (const claim of visualChecks) {
        const v = verdicts.get(claim);
        if (v?.verdict !== "MET") {
          failed.push(`${VISUAL_PREFIX}${claim} (${v?.verdict ?? "UNKNOWN"})`);
        }
      }
    }
  }
  return { ok: failed.length === 0, failed };
}

/** Runs Jev's loop on the plan. */
async function runJevLoop(state: session.State, attemptDeps: AttemptDeps): Promise<agent.AgentResult> {
  const { driver, policy, helper, recorder, signal, memory, captureShots } = attemptDeps;
  const checks = state.plan.checks;
  return await agent.runAgent(
    driver,
    policy,
    state.plan,
    recorder,
    new agent.Budget(state.max_actions, state.max_decisions),
    {
      history: state.history,
      page: state.page,
      decisions: state.decisions,
      onChange: (p: Page) => {
        state.page = p;
      },
      onDecision: (count: number) => {
        state.decisions = count;
      },
      memory,
      readOnly: readonly.inForce(state),
      screenshots: captureShots,
      signal,
      helper,
      ...(checks?.length
        ? {
            verifyChecks: async (page: Page) => {
              const res = await evaluateInlineChecks(page, checks, driver, policy, recorder);
              state.checks_passed = res.ok;
              return res;
            },
          }
        : {}),
    },
  );
}

/** Records on the session and in the log what the loop left behind. */
async function noteLoopResult(state: session.State, res: agent.AgentResult, attemptDeps: AttemptDeps): Promise<void> {
  const { driver, recorder, signal } = attemptDeps;
  throwIfOpAborted(signal);
  state.page = res.page;
  state.ran = true;
  if (agent.CHECKED_OUTCOMES.includes(res.outcome)) {
    await agent.checkPage(driver, recorder, "escalation", state.plan.attempt ?? 1, state.page.url);
    throwIfOpAborted(signal);
  }
  if (res.jev) recorder.event("jev_failed", { attempt: state.plan.attempt ?? 1, ...res.jev });
}

/** One call's work on the open page, from opening the page to the loop's result. */
async function runAttempt(
  sid: string,
  input: DoInput,
  state: session.State,
  targetUrl: string | null,
  attemptDeps: AttemptDeps,
): Promise<agent.AgentResult> {
  const { driver, recorder, signal, captureShots } = attemptDeps;
  try {
    recordHostInput(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? []);
    if (targetUrl) {
      state.page = await driver.observe();
      throwIfOpAborted(signal);
    }
    if (input.restart && captureShots) {
      await agent.captureScreenshot(
        driver,
        recorder,
        state.history.length,
        state.plan.attempt ?? 1,
        "restart",
        state.page?.url,
        0,
        true,
      );
      throwIfOpAborted(signal);
    }
    const res = await runJevLoop(state, attemptDeps);
    await noteLoopResult(state, res, attemptDeps);
    recordHostReply(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? [], res);
    return res;
  } catch (error) {
    if (!signal.aborted && !isSessionClosing(sid) && session.load(sid)) {
      const err = error instanceof Error ? error : new Error(String(error));
      recorder.event("error", { message: err.message, ...jevDiagnostic(err) });
    }
    // Persist progress made before the error (e.g. StalePage("Every tab is closed")),
    // unless a concurrent shutdown already cleared or is closing the session.
    saveActiveSession(sid, state);
    throw error;
  }
}

/** The helper LLM for a `hostless` call. A hosted call uses none: the caller plans and retries. */
function helperFor(input: DoInput, signal: AbortSignal): HelperPolicy | null {
  if (!input.hostless) return null;
  const helper = deps.helper?.({ signal }) ?? null;
  if (!helper) {
    throw new CliExit(
      "`hostless` needs WIZ_BROWSER_HELPER_API_KEY, or OPENAI_API_KEY for api.openai.com. Omit `hostless` to run without a helper LLM.",
    );
  }
  return helper;
}

/** Attaches to the session's browser for one attempt and releases it, whatever happens. */
async function driveSession(
  sid: string,
  input: DoInput,
  state: session.State,
  signal: AbortSignal,
  helper: HelperPolicy | null,
  targetUrl = targetUrlFor(input, state),
): Promise<agent.AgentResult> {
  const { driver, release } = await attachDriver(state, targetUrl, state.view, sid);
  const memory = memoryEnabled() ? new SiteMemory(undefined, memoryUseEnabled()) : undefined;
  const captureShots =
    typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1";
  try {
    throwIfOpAborted(signal);
    return await withPolicyRecorder(
      state.log,
      async (policy, recorder) => {
        try {
          return await runAttempt(sid, input, state, targetUrl, {
            driver,
            policy,
            helper,
            recorder,
            signal,
            memory,
            captureShots,
          });
        } finally {
          if (helper?.calls.length) recorder.flushCalls(helper);
        }
      },
      { signal, sessionId: sid },
    );
  } finally {
    await release();
  }
}

/** Closes the session for `close: true` and carries the close's log and artifacts into the result. */
async function closeSession(result: DoResult, sid: string, reason: string, hooks: Hooks): Promise<void> {
  const closed = await executeSession(
    { action: "close", session: sid, status: "done", reason, unconfirmed: true },
    hooks,
  );
  if (closed.status !== "already_closed") {
    result.closed = true;
  }
  result.log = closed.log ?? result.log;
  if (closed.har) result.har = closed.har;
  if (closed.review) result.review = closed.review;
  if (closed.screenshots) result.screenshots = closed.screenshots;
}

const NOT_REPLANNED = new Set<string>([agent.GOAL_REPORTED, agent.UNCERTAIN]);

/** Saves what the call left on the session and builds the reply. */
function replyFor(
  sid: string,
  state: session.State,
  before: ReturnType<typeof snapshotSession>,
  agentResult: agent.AgentResult,
): DoResult {
  const stopped = !NOT_REPLANNED.has(agentResult.outcome);
  if (stopped) refreshFacts(state);
  saveActiveSession(sid, state);
  const result = buildDoResult(state, sid, before.actions, agentResult);
  addDelta(result, before, state);
  const knowledge = stopped ? siteKnowledge(state) : undefined;
  if (knowledge) result.site_knowledge = knowledge;
  return result;
}

export async function executeDo(input: DoInput, hooksOverride?: Hooks, parentSignal?: AbortSignal): Promise<DoResult> {
  const sid = useSession(input.session);
  const hooks = getHooks(hooksOverride);
  return await runSessionOp(
    sid,
    async ({ signal, markClosing }) => {
      // Before the session opens, so a `hostless` call without a key leaves nothing behind.
      const helper = helperFor(input, signal);
      try {
        const loaded = session.load(sid);
        const state = loaded ? laterCall(loaded, input) : await firstCall(sid, input, hooks, signal);
        const before = snapshotSession(state);
        const first = await driveSession(sid, input, state, signal, helper);
        const hosted = helper
          ? await helperHost(
              {
                sid,
                state,
                helper,
                signal,
                run: async (next) => {
                  // The helper's `url` also holds on a restart: it opens that page with a fresh budget.
                  const url = targetUrlFor(next.url ? { ...next, restart: false } : next, state);
                  laterCall(state, next);
                  return await driveSession(sid, next, state, signal, helper, url);
                },
              },
              first,
            )
          : { result: first };
        const agentResult = hosted.result;
        const result = replyFor(sid, state, before, agentResult);
        if (hosted.answer) result.answer = hosted.answer;
        if (input.close && result.status === "done" && !signal.aborted && !isSessionClosing(sid)) {
          markClosing();
          await closeSession(result, sid, agentResult.detail ?? "Goal completed", hooks);
        }
        // A broken playbook is otherwise silent: the run goes on without its steps, facts and allowed_domains.
        const broken = brokenPlaybooks();
        return broken.length ? { ...result, broken_files: broken } : result;
      } finally {
        await helper?.close?.();
      }
    },
    parentSignal,
  );
}
