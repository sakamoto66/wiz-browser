/**
 * `browser_do`: unified goal-driven Jev execution.
 *
 * - Auto-opens an isolated session if none is active
 * - Auto-matches approved Playbooks & injects Site Memory directly into Jev (0 Host LLM tokens)
 * - Runs Jev's hybrid DOM + Vision loop with optional list compare/collect and self-verification
 * - Supports `close: true` for 1-turn one-shot completion
 */

import * as agent from "../agent/index.ts";
import * as readonly from "../agent/readonly.ts";
import type { Driver } from "../browser/driver.ts";
import type { Hooks } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page, Policy } from "../core/types.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { brokenPlaybooks, resolvePlaybookUrl } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { firstCall, laterCall, type Prepared } from "./do-entry.ts";
import { recordHostInput, recordHostReply } from "./do-log.ts";
import { decideNextAction, type NextAction } from "./do-next-action.ts";
import { planRequest } from "./do-plan-request.ts";
import { addDelta, buildDoResult, snapshotSession } from "./do-result.ts";
import { runChecklistScan } from "./do-scan.ts";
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
  recorder: Recorder;
  signal: AbortSignal;
  memory: SiteMemory | undefined;
  captureShots: boolean;
}

/** Runs Jev's loop on the plan. */
async function runJevLoop(state: session.State, deps: AttemptDeps): Promise<agent.AgentResult> {
  const { driver, policy, recorder, signal, memory, captureShots } = deps;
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
      runChecklistAction: (item) => runChecklistScan(state, driver, policy, recorder, item),
    },
  );
}

/** Records on the session and in the log what the loop left behind. */
async function noteLoopResult(state: session.State, res: agent.AgentResult, deps: AttemptDeps): Promise<void> {
  const { driver, recorder, signal } = deps;
  throwIfOpAborted(signal);
  state.page = res.page;
  if (res.pending_items?.length) state.pending_checklist_items = res.pending_items;
  state.ran = true;
  if (agent.CHECKED_OUTCOMES.includes(res.outcome)) {
    await agent.checkPage(driver, recorder, "escalation", state.plan.attempt ?? 1, state.page.url);
    throwIfOpAborted(signal);
  }
  if (res.jev) recorder.event("jev_failed", { attempt: state.plan.attempt ?? 1, ...res.jev });
}

/** What the attempt does next on the open page: NA's four values, with the steps around them. */
type AttemptEvent =
  { next: "open_page" } | { next: "decide" } | NextAction | { next: "note_result"; res: agent.AgentResult };

type AttemptHandled = AttemptEvent | agent.AgentResult;

interface AttemptContext {
  input: DoInput;
  prepared: Prepared;
  targetUrl: string | null;
  deps: AttemptDeps;
}

type AttemptHandlers = {
  [K in AttemptEvent["next"]]: (
    ctx: AttemptContext,
    event: Extract<AttemptEvent, { next: K }>,
  ) => AttemptHandled | Promise<AttemptHandled>;
};

const attemptHandlers: AttemptHandlers = {
  // The page this call opens, and the screenshot a restart takes.
  open_page: async ({ input, prepared: { state }, targetUrl, deps }) => {
    const { driver, recorder, signal, captureShots } = deps;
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
    return { next: "decide" };
  },
  // NA
  decide: ({ prepared, deps }) => decideNextAction(deps.recorder, prepared),
  // A needs_plan reply is not recorded like a loop result.
  plan_invalid: (_ctx, event) => event.result,
  needs_plan: (_ctx, event) => event.result,
  // A needs_value reply is recorded like a loop result.
  needs_value: (_ctx, event) => ({ next: "note_result", res: event.result }),
  plan_exec: async ({ prepared, deps }) => ({ next: "note_result", res: await runJevLoop(prepared.state, deps) }),
  note_result: async ({ prepared, deps }, event) => {
    await noteLoopResult(prepared.state, event.res, deps);
    return event.res;
  },
};

/** One call's work on the open page, from opening the page to the loop's result. */
async function runAttempt(
  sid: string,
  input: DoInput,
  prepared: Prepared,
  targetUrl: string | null,
  deps: AttemptDeps,
): Promise<agent.AgentResult> {
  const { state } = prepared;
  const { recorder, signal } = deps;
  const ctx = { input, prepared, targetUrl, deps };
  try {
    recordHostInput(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? []);
    let handled: AttemptHandled = { next: "open_page" };
    while ("next" in handled)
      handled = await (attemptHandlers[handled.next] as AttemptHandlers[typeof handled.next])(ctx, handled as never);
    recordHostReply(recorder, state.plan.attempt ?? 1, input, state.plan.values ?? [], handled);
    return handled;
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
  prepared: Prepared,
  signal: AbortSignal,
): Promise<agent.AgentResult> {
  const { state } = prepared;
  const targetUrl = targetUrlFor(input, state);
  const { driver, release } = await attachDriver(state, targetUrl, state.view, sid);
  const memory = memoryEnabled() ? new SiteMemory(undefined, memoryUseEnabled()) : undefined;
  const captureShots =
    typeof state.screenshots === "boolean" ? state.screenshots : process.env.WIZ_BROWSER_SCREENSHOTS === "1";
  try {
    throwIfOpAborted(signal);
    return await withPolicyRecorder(
      state.log,
      (policy, recorder) =>
        runAttempt(sid, input, prepared, targetUrl, { driver, policy, recorder, signal, memory, captureShots }),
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

/** Outcomes the host does not answer with a new checklist, or that already carry `plan_request`. */
const NOT_REPLANNED = new Set<string>([agent.GOAL_REPORTED, agent.UNCERTAIN, agent.NEEDS_PLAN, agent.PLAN_INVALID]);

/** RET / RH2: saves what the call left on the session and builds the reply. */
function replyFor(
  sid: string,
  state: session.State,
  before: ReturnType<typeof snapshotSession>,
  agentResult: agent.AgentResult,
): DoResult {
  // Persist the loop's final done set (state items judged by Jev are not rebuilt from the plan
  // alone), so a later done-close can tell judged-done items from never-completed ones.
  if (agentResult.checklist) state.plan.checklist = { done: [...agentResult.checklist.done] };
  const stopped = !NOT_REPLANNED.has(agentResult.outcome);
  if (stopped) refreshFacts(state);
  // Before the save: writing the request adds the facts of the page to the session.
  const planned = agentResult.outcome === agent.NEEDS_PLAN ? planRequest(state) : null;
  saveActiveSession(sid, state);
  const result = buildDoResult(state, sid, before.actions, agentResult);
  addDelta(result, before, state, agentResult);
  if (planned) result.plan_request = planned;
  const knowledge = stopped ? siteKnowledge(state) : undefined;
  if (knowledge) result.site_knowledge = knowledge;
  return result;
}

/** What the call does next, from the user's instruction to the reply. */
type CallEvent =
  | { next: "start" }
  | { next: "first_call" }
  | { next: "later_call"; loaded: session.State }
  | { next: "drive"; prepared: Prepared }
  | { next: "reply"; prepared: Prepared; before: ReturnType<typeof snapshotSession>; agentResult: agent.AgentResult }
  | { next: "close"; result: DoResult; agentResult: agent.AgentResult };

type CallHandled = CallEvent | DoResult;

interface CallContext {
  sid: string;
  input: DoInput;
  hooks: Hooks;
  signal: AbortSignal;
  markClosing: () => void;
}

type CallHandlers = {
  [K in CallEvent["next"]]: (
    ctx: CallContext,
    event: Extract<CallEvent, { next: K }>,
  ) => CallHandled | Promise<CallHandled>;
};

const callHandlers: CallHandlers = {
  // U: a session that is open takes the host's next call, else the call opens one.
  start: ({ sid }) => {
    const loaded = session.load(sid);
    return loaded ? { next: "later_call", loaded } : { next: "first_call" };
  },
  // H1, W1, NP
  first_call: async ({ sid, input, hooks, signal }) => ({
    next: "drive",
    prepared: await firstCall(sid, input, hooks, signal),
  }),
  // H2, A, NP
  later_call: ({ input }, event) => ({ next: "drive", prepared: laterCall(event.loaded, input) }),
  // R1, or the loop from NA
  drive: async ({ sid, input, signal }, event) => {
    const before = snapshotSession(event.prepared.state);
    const agentResult = await driveSession(sid, input, event.prepared, signal);
    return { next: "reply", prepared: event.prepared, before, agentResult };
  },
  // RET / RH2
  reply: ({ sid, input, signal }, { prepared, before, agentResult }) => {
    const result = replyFor(sid, prepared.state, before, agentResult);
    if (input.close && result.status === "done" && !signal.aborted && !isSessionClosing(sid)) {
      return { next: "close", result, agentResult };
    }
    return result;
  },
  close: async ({ sid, hooks, markClosing }, { result, agentResult }) => {
    markClosing();
    await closeSession(result, sid, agentResult.detail ?? "Goal completed", hooks);
    return result;
  },
};

export async function executeDo(input: DoInput, hooksOverride?: Hooks, parentSignal?: AbortSignal): Promise<DoResult> {
  const sid = useSession(input.session);
  const hooks = getHooks(hooksOverride);
  return await runSessionOp(
    sid,
    async ({ signal, markClosing }) => {
      const ctx = { sid, input, hooks, signal, markClosing };
      let handled: CallHandled = { next: "start" };
      while ("next" in handled)
        handled = await (callHandlers[handled.next] as CallHandlers[typeof handled.next])(ctx, handled as never);
      // A broken playbook is otherwise silent: the run goes on without its steps, facts and allowed_domains.
      const broken = brokenPlaybooks();
      return broken.length ? { ...handled, broken_files: broken } : handled;
    },
    parentSignal,
  );
}
