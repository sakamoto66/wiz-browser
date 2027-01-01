/**
 * `browser_do`: unified 1-call goal-driven execution.
 *
 * - Auto-opens an isolated session if none is active
 * - Auto-matches approved Playbooks & Site Profiles directly into Jev (no `needs_plan` round-trip)
 * - Runs the 3-layer agent loop with inline checkpoint evaluation (calls Jev only, no LLM)
 * - Supports `close: true` for 1-turn one-shot completion
 */

import { type AuxSelection, validateAuxSelection } from "../agent/aux-config.ts";
import * as agent from "../agent/index.ts";
import * as readonly from "../agent/readonly.ts";
import type { Driver } from "../browser/driver.ts";
import type { Hooks } from "../commands/context.ts";
import { maskCheckpoints } from "../core/mask.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, Policy } from "../core/types.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { brokenPlaybooks, loadPlaybook } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { firstCall, laterCall, targetUrlFor } from "./do-entry.ts";
import {
  buildDeterministicPageExtract,
  EXTRACT_OUTCOMES,
  isAutoPageExtractEnabled,
  saveDoDrilldown,
} from "./do-extract.ts";
import { maskFor, recordFailure, recordHostInput, recordHostReply, redactorForState } from "./do-log.ts";
import { applyPlaybookReceipt, computeVerified, judgedFinalStep, passedCheckpoints } from "./do-receipt.ts";
import { addDelta, buildDoResult, latestCheckItems, noteStoppedFields, snapshotSession } from "./do-result.ts";
import { buildLoopEvalCallbacks } from "./do-spec.ts";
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
import type { CheckItemResult, DoDrilldownResult, DoInput, DoPageExtractResult, DoResult } from "./types.ts";

/** What one attempt runs with. */
interface AttemptDeps {
  driver: Driver;
  policy: Policy;
  recorder: Recorder;
  signal: AbortSignal;
  memory: SiteMemory | undefined;
  captureShots: boolean;
  resumed: boolean; // The session was already open before this call.
  aux?: AuxSelection;
}

/** Runs Jev's loop on the plan. */
async function runJevLoop(state: session.State, attemptDeps: AttemptDeps): Promise<agent.AgentResult> {
  const { driver, policy, recorder, signal, memory, captureShots, aux, resumed } = attemptDeps;
  if (!Array.isArray(state.step_traces)) state.step_traces = [];
  if (!Array.isArray(state.check_items)) state.check_items = [];
  if (!Array.isArray(state.downloads)) state.downloads = [];
  const { step_traces: stepTraces, check_items: checkItems, downloads } = state;
  const { evalChecks } = buildLoopEvalCallbacks({
    state,
    driver,
    policy,
    recorder,
    aux,
    signal,
  });
  return await agent.runAgent(
    driver,
    policy,
    state.plan,
    recorder,
    new agent.Budget(state.max_actions, state.max_decisions),
    {
      history: state.history,
      resumed,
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
      stepTraces,
      checkItems,
      downloads,
      evalChecks,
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
  checkItems?: CheckItemResult[];
}

/** One call's work on the open page, from opening the page to the loop's result. */
async function runAttempt(
  sid: string,
  input: DoInput,
  state: session.State,
  targetUrl: string | null,
  attemptDeps: AttemptDeps,
): Promise<AttemptOutput> {
  const { driver, recorder, signal, captureShots, resumed } = attemptDeps;
  try {
    recordHostInput(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? [], targetUrl);
    // Between calls a person may have signed in, or the page may have moved on.
    if (targetUrl || (resumed && state.page)) {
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
    if (res.check_items) state.check_items = res.check_items = latestCheckItems(res.check_items);
    const checkItems: CheckItemResult[] | undefined = res.check_items?.length ? res.check_items : undefined;
    const mask = maskFor(input, state.plan.values ?? []);
    if (checkItems?.length) {
      recorder.event("verify", {
        attempt: state.plan.attempt ?? 1,
        scope: "final",
        checks: checkItems.map((i) => mask(i.check)),
        verified: computeVerified(checkItems),
      });
    }
    // Met final checkpoints are evidence of success.
    if (state.plan.checkpoints) {
      // Distilling a playbook keeps only the checkpoints that held, with typed values masked.
      const passed = maskCheckpoints(passedCheckpoints(state.plan.checkpoints, checkItems), mask);
      recorder.event("checkpoints", { attempt: state.plan.attempt ?? 1, passed });
      if (res.outcome === agent.GOAL_REPORTED && checkItems) state.checks_passed = true;
    } else if (
      res.outcome === agent.GOAL_REPORTED &&
      checkItems &&
      judgedFinalStep(state.plan.steps ?? [], checkItems) &&
      computeVerified(checkItems) === true
    ) {
      state.checks_passed = true;
    }
    await noteLoopResult(state, res, attemptDeps);
    const drilldown = res.drilldown ? saveDoDrilldown(sid, state, res.drilldown, false) : undefined;
    const isCleanPlaybookDone = Boolean(state.playbook && res.outcome === agent.GOAL_REPORTED);
    let page_extract: DoPageExtractResult | undefined;
    if (
      isAutoPageExtractEnabled() &&
      !isCleanPlaybookDone &&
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
    return {
      agentResult: res,
      ...(drilldown ? { drilldown } : {}),
      ...(page_extract ? { page_extract } : {}),
      ...(checkItems ? { checkItems } : {}),
    };
  } catch (error) {
    if (!signal.aborted && !isSessionClosing(sid) && session.load(sid)) {
      const err = error instanceof Error ? error : new Error(String(error));
      recordFailure(recorder, input, state.plan.values ?? [], err.message, jevDiagnostic(err));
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
  resumed: boolean,
  signal: AbortSignal,
): Promise<AttemptOutput> {
  const targetUrl = targetUrlFor(input, state);
  const { driver, release } = await attachDriver(state, targetUrl, state.view, sid);
  const redactor = redactorForState(state); // Shared, so site memory also masks values generated mid-attempt.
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
          memory: memoryEnabled() ? new SiteMemory(undefined, memoryUseEnabled(), redactor) : undefined,
          captureShots,
          resumed,
          aux: { aux: input.aux, auxVision: input.aux_vision },
        });
      },
      { signal, sessionId: sid, redactor },
    );
  } finally {
    await release();
  }
}

/** Closes the session for `close: true` and carries the close's log and artifacts into the result. */
async function closeSession(
  result: DoResult,
  sid: string,
  reason: string,
  hooks: Hooks,
  keepResults = false,
): Promise<void> {
  const closed = await executeSession(
    {
      action: "close",
      session: sid,
      status: "done",
      reason,
      unconfirmed: true,
      ...(keepResults ? { keep_results: true } : {}),
    },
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
  input: DoInput,
): DoResult {
  const { agentResult, drilldown, page_extract, checkItems } = output;
  const stopped = !NOT_REPLANNED.has(agentResult.outcome);
  if (stopped) refreshFacts(state);
  if (agentResult.outcome === agent.UNCERTAIN) state.plan.uncertain_attempt = state.plan.attempt ?? 1;
  noteStoppedFields(state, agentResult);
  saveActiveSession(sid, state);
  const result = buildDoResult(state, sid, before.actions, agentResult, { drilldown, page_extract });
  addDelta(result, before, state);
  const knowledge = stopped ? siteKnowledge(state) : undefined;
  if (knowledge) result.site_knowledge = knowledge;
  if (state.suggested_playbook) result.suggested_playbook = state.suggested_playbook;
  if (state.playbook) {
    applyPlaybookReceipt({
      result,
      state,
      agentResult,
      playbook: loadPlaybook(state.playbook),
      checkItems,
      allowDraft: input.allow_draft,
    });
  } else if (checkItems?.length) {
    result.checks = checkItems;
    result.verified = computeVerified(checkItems);
  }
  return result;
}

export async function executeDo(input: DoInput, hooksOverride?: Hooks, parentSignal?: AbortSignal): Promise<DoResult> {
  validateAuxSelection({ aux: input.aux, auxVision: input.aux_vision });
  const sid = useSession(input.session);
  const hooks = getHooks(hooksOverride);
  return await runSessionOp(
    sid,
    async ({ signal, markClosing }) => {
      // Another session may have been selected while this call waited for its turn.
      useSession(sid);
      const loaded = session.load(sid);
      const state = loaded ? laterCall(loaded, input) : await firstCall(sid, input, hooks, signal);
      const before = snapshotSession(state);
      const output = await driveSession(sid, input, state, loaded !== null, signal);
      const result = replyFor(sid, state, before, output, input);
      const { drilldown, page_extract } = result;
      const hasTempResultFiles = Boolean(drilldown?.file || page_extract?.file || page_extract?.tables_file);
      if (input.close && result.status === "done" && !signal.aborted && !isSessionClosing(sid)) {
        markClosing();
        await closeSession(result, sid, output.agentResult.detail ?? "Goal completed", hooks, hasTempResultFiles);
      }
      // A broken playbook is otherwise silent: the run goes on without its steps, facts and allowed_domains.
      const broken = brokenPlaybooks();
      return broken.length ? { ...result, broken_files: broken } : result;
    },
    parentSignal,
  );
}
