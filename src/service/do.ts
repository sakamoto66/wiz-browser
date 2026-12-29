/**
 * `browser_do`: unified 1-call goal-driven execution.
 *
 * - Auto-opens an isolated session if none is active
 * - Auto-matches approved Playbooks & Site Profiles directly into Jev (no `needs_plan` round-trip)
 * - Runs the 3-layer agent loop with inline `checks` verification (calls Jev only, no LLM)
 * - Supports `close: true` for 1-turn one-shot completion
 */

import { type AuxSelection, validateAuxSelection } from "../agent/aux-config.ts";
import * as agent from "../agent/index.ts";
import * as readonly from "../agent/readonly.ts";
import type { Driver } from "../browser/driver.ts";
import * as check from "../check/index.ts";
import type { Hooks } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, Policy } from "../core/types.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { brokenPlaybooks } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { firstCall, laterCall, targetUrlFor } from "./do-entry.ts";
import { buildDeterministicPageExtract, isAutoPageExtractEnabled, saveDoDrilldown } from "./do-extract.ts";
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
import type { DoDrilldownResult, DoInput, DoPageExtractResult, DoResult } from "./types.ts";

const VISUAL_PREFIX = "visual:";

/** What one attempt runs with. */
interface AttemptDeps {
  driver: Driver;
  policy: Policy;
  recorder: Recorder;
  signal: AbortSignal;
  memory: SiteMemory | undefined;
  captureShots: boolean;
  aux?: AuxSelection;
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
  const { driver, policy, recorder, signal, memory, captureShots, aux } = attemptDeps;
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
      allowedDomains: state.allowed_domains,
      screenshots: captureShots,
      signal,
      ...(aux ? { aux } : {}),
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

interface AttemptOutput {
  agentResult: agent.AgentResult;
  drilldown?: DoDrilldownResult;
  page_extract?: DoPageExtractResult;
}

/** One call's work on the open page, from opening the page to the loop's result. */
async function runAttempt(
  sid: string,
  input: DoInput,
  state: session.State,
  targetUrl: string | null,
  attemptDeps: AttemptDeps,
): Promise<AttemptOutput> {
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
    const drilldown = res.drilldown ? saveDoDrilldown(sid, state, res.drilldown, false) : undefined;
    const EXTRACT_OUTCOMES = new Set<string>([
      agent.GOAL_REPORTED,
      agent.NEEDS_VALUE,
      agent.STUCK,
      agent.ATTEMPT_BUDGET,
    ]);
    let page_extract: DoPageExtractResult | undefined;
    if (
      isAutoPageExtractEnabled() &&
      EXTRACT_OUTCOMES.has(res.outcome) &&
      !drilldown &&
      !res.extracted &&
      !res.list &&
      state.page
    ) {
      const ext = await buildDeterministicPageExtract(sid, state, driver, state.page, {
        goal: state.plan.goal,
        recorder,
        signal,
        ...attemptDeps.aux,
      });
      throwIfOpAborted(signal);
      page_extract = ext.page_extract;
      if (ext.extracted) res.extracted = ext.extracted;
    }
    recordHostReply(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? [], res);
    return { agentResult: res, ...(drilldown ? { drilldown } : {}), ...(page_extract ? { page_extract } : {}) };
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

/** Attaches to the session's browser for one attempt and releases it, whatever happens. */
async function driveSession(
  sid: string,
  input: DoInput,
  state: session.State,
  signal: AbortSignal,
): Promise<AttemptOutput> {
  const targetUrl = targetUrlFor(input, state);
  const { driver, release } = await attachDriver(state, targetUrl, state.view, sid);
  const memory = memoryEnabled() ? new SiteMemory(undefined, memoryUseEnabled()) : undefined;
  const captureShots =
    typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1";
  try {
    throwIfOpAborted(signal);
    return await withPolicyRecorder(
      state.log,
      async (policy, recorder) => {
        return await runAttempt(sid, input, state, targetUrl, {
          driver,
          policy,
          recorder,
          signal,
          memory,
          captureShots,
          aux: { aux: input.aux, auxVision: input.aux_vision },
        });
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
  output: AttemptOutput,
): DoResult {
  const { agentResult, drilldown, page_extract } = output;
  const stopped = !NOT_REPLANNED.has(agentResult.outcome);
  if (stopped) refreshFacts(state);
  saveActiveSession(sid, state);
  const result = buildDoResult(state, sid, before.actions, agentResult, { drilldown, page_extract });
  addDelta(result, before, state);
  const knowledge = stopped ? siteKnowledge(state) : undefined;
  if (knowledge) result.site_knowledge = knowledge;
  return result;
}

export async function executeDo(input: DoInput, hooksOverride?: Hooks, parentSignal?: AbortSignal): Promise<DoResult> {
  validateAuxSelection({ aux: input.aux, auxVision: input.aux_vision });
  const sid = useSession(input.session);
  const hooks = getHooks(hooksOverride);
  return await runSessionOp(
    sid,
    async ({ signal, markClosing }) => {
      const loaded = session.load(sid);
      const state = loaded ? laterCall(loaded, input) : await firstCall(sid, input, hooks, signal);
      const before = snapshotSession(state);
      const output = await driveSession(sid, input, state, signal);
      const result = replyFor(sid, state, before, output);
      if (input.close && result.status === "done" && !signal.aborted && !isSessionClosing(sid)) {
        markClosing();
        await closeSession(result, sid, output.agentResult.detail ?? "Goal completed", hooks);
      }
      // A broken playbook is otherwise silent: the run goes on without its steps, facts and allowed_domains.
      const broken = brokenPlaybooks();
      return broken.length ? { ...result, broken_files: broken } : result;
    },
    parentSignal,
  );
}
