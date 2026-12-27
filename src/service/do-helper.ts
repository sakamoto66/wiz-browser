/**
 * The helper LLM as the host of a `hostless` call: after each stop it gives the next step, reads the page or writes
 * the answer. It can do only what `goal`, `values`, `url` and `restart` do: no allow_controls, auth, profile or
 * headed. `needs_human` and `uncertain` always go back to the caller.
 */

import { onlyLooksUp } from "../agent/goal-intent.ts";
import * as agent from "../agent/index.ts";
import { hostAllowed } from "../core/hosts.ts";
import type { HelperAnswerStatus, HelperPolicy, HelperStep, HelperStepInput, HelperTurn } from "../core/types.ts";
import * as extract from "../extract/index.ts";
import { groundedValues } from "../policies/grounded.ts";
import { PASSWORD_FIELD_RE } from "../policies/helper.ts";
import type * as session from "../storage/session.ts";
import { OUTCOME_STATUS, summarizeActions } from "./do-result.ts";
import { compactElements, compactPageText } from "./observe-format.ts";
import { attachDriver, throwIfOpAborted, withPolicyRecorder } from "./runtime.ts";
import type { DoInput } from "./types.ts";

// Guards against a run that never ends or keeps spending, not limits on how the stand-in works.
const MAX_CALLS = 50;
const MAX_SECONDS = 600;
const MAX_TOKENS = 1_000_000;
/** A host can open a new session when the attempts run out; the stand-in gets more of them instead. */
const MAX_ATTEMPTS = 10;
const PAGE_CHARS = 6000;
const READ_CHARS = 20_000;
const GAVE_UP =
  'finish "failed" was refused once: steps remain. Try another way: read the page, open a url from its links or address, or restart.';

/** Stops the helper takes over. Anything else ends the call. */
const TAKEN = new Set<string>([
  agent.GOAL_REPORTED,
  agent.NEEDS_VALUE,
  agent.STUCK,
  agent.BLOCKED,
  agent.ATTEMPT_BUDGET,
  agent.ESCALATE,
  agent.READ_ONLY,
  agent.JEV_FAILED,
]);

export interface HelperRun {
  result: agent.AgentResult;
  answer?: { status: HelperAnswerStatus; data: unknown[] };
}

export interface HelperContext {
  sid: string;
  state: session.State;
  helper: HelperPolicy;
  signal: AbortSignal;
  /** Runs one more step of the session, as a later `browser_do` call would. */
  run(input: DoInput): Promise<agent.AgentResult>;
}

/** The address the helper may open: the start page's site or an allowed domain; next to it for a file. */
export function allowedStepUrl(url: string, current: string, start: string, allowed: readonly string[]): string | null {
  let target: URL;
  let base: URL;
  try {
    base = new URL(start);
    target = new URL(url, current || start);
  } catch {
    return null;
  }
  if (target.username || target.password) return null;
  if (base.protocol === "file:") {
    const folder = (u: URL) => u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1);
    return target.protocol === "file:" && target.host === base.host && folder(target) === folder(base)
      ? target.href
      : null;
  }
  const upgraded = base.protocol === "http:" && target.protocol === "https:";
  if (target.protocol !== base.protocol && !upgraded) return null;
  if (target.hostname === base.hostname && (upgraded || target.port === base.port)) return target.href;
  return allowed.length && hostAllowed(target.href, [...allowed]) ? target.href : null;
}

const pageView = (state: session.State, chars: number) => ({
  url: String(state.page?.url ?? ""),
  title: String(state.page?.title ?? ""),
  text: compactPageText(state.page, chars),
});

async function readWhole(ctx: HelperContext): Promise<NonNullable<HelperStepInput["read"]>> {
  const { driver, release } = await attachDriver(ctx.state, null, ctx.state.view, ctx.sid);
  try {
    ctx.state.page = await driver.observe();
    throwIfOpAborted(ctx.signal);
    const raw = (await driver.evaluate(extract.expression("link", null))) as extract.Raw;
    const options = { within: null, columns: null, index: null, rows: "raw" as const, expectCount: null };
    const links = extract.build("link", raw, options).records.map((r) => `${r.values.name} -> ${r.values.href}`);
    return {
      text: compactPageText(ctx.state.page, READ_CHARS),
      elements: compactElements(ctx.state.page, { all: true }).items.slice(0, 300),
      links: [...new Set(links)].slice(0, 200),
    };
  } finally {
    await release();
  }
}

async function ask(
  ctx: HelperContext,
  input: HelperStepInput,
  turns: readonly HelperTurn[],
): Promise<{ step: HelperStep | null; tokens: number }> {
  const { helper, state, signal, sid } = ctx;
  return await withPolicyRecorder(
    state.log,
    async (_policy, recorder) => {
      const started = performance.now();
      let step: HelperStep | null = null;
      try {
        step = (await helper.nextStep?.(input, turns)) ?? null;
      } catch (error) {
        throwIfOpAborted(signal);
        recorder.event("error", { message: error instanceof Error ? error.message : String(error) });
      }
      throwIfOpAborted(signal);
      if (step) {
        const status = step.action === "finish" ? { status: step.status } : {};
        recorder.event("helper_step", { action: step.action, ...status, finish_only: input.finish_only });
      }
      const tokens = helper.calls.reduce((sum, c) => sum + (c.input_tokens ?? 0) + (c.output_tokens ?? 0), 0);
      recorder.flushCalls(helper);
      recorder.metric({
        type: "helper",
        attempt: state.plan.attempt ?? 1,
        step: state.history.length,
        op: "next_step",
        model: String(helper.config().model ?? helper.name),
        latency_ms: Math.round(performance.now() - started),
        ok: step !== null,
      });
      return { step, tokens };
    },
    { signal, sessionId: sid },
  );
}

/** The step as a `browser_do` input, or why it is refused. */
function stepInput(
  ctx: HelperContext,
  step: Extract<HelperStep, { action: "do" }>,
  goal: string,
  seen: string[],
  spent: boolean,
): DoInput | string {
  const { state, sid } = ctx;
  const here = String(state.page?.url ?? "");
  let url: string | undefined;
  if (step.url) {
    const allowed = allowedStepUrl(step.url, here, state.start_url, state.allowed_domains ?? []);
    if (!allowed) return `url refused (another site): ${step.url}`;
    url = allowed;
  }
  const offered = Object.entries(step.values ?? {}).filter(([label]) => !PASSWORD_FIELD_RE.test(label));
  const values = groundedValues(Object.fromEntries(offered), {
    goal,
    fields: offered.map(([label]) => ({ label })),
    pageSnippet: seen.join("\n"),
    existingValues: state.plan.values ?? [],
  });
  // After a spent budget a step without a restart could not act: it gets the next attempt where it stands.
  const restart = (step.restart === true || spent) && (state.plan.attempt ?? 1) < state.max_attempts;
  if (restart && !url && step.restart !== true) url = here || undefined;
  return {
    session: sid,
    hostless: true,
    ...(step.goal ? { goal: step.goal } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    ...(url ? { url } : {}),
    ...(restart ? { restart } : {}),
  };
}

function describeStep(input: DoInput, result: agent.AgentResult, done: string[]): string {
  const where = input.url ? ` @ ${input.url}` : "";
  const again = input.restart ? " (restart)" : "";
  const status = OUTCOME_STATUS[result.outcome] ?? "error";
  return `${input.goal ?? "(same goal)"}${where}${again} -> ${status}: ${done.join("; ") || "no action"}`;
}

/** Turns the helper's answer into the loop's outcome. Unpassed `checks` still hold the call back from done. */
function answered(
  state: session.State,
  result: agent.AgentResult,
  step: Extract<HelperStep, { action: "finish" }>,
): HelperRun {
  const answer = { status: step.status, data: step.data };
  const met = step.status === "success" || step.status === "not_found";
  const held = Boolean(state.plan.checks?.length) && !state.checks_passed;
  const outcome = met && !held ? agent.GOAL_REPORTED : step.status === "not_allowed" ? agent.BLOCKED : null;
  if (!outcome) return { result, answer };
  const { field: _field, fields: _fields, ...rest } = result;
  return { result: { ...rest, outcome, detail: step.summary || result.detail, extracted: step.data }, answer };
}

export async function helperHost(ctx: HelperContext, first: agent.AgentResult): Promise<HelperRun> {
  const { state, sid, signal } = ctx;
  if (!ctx.helper.nextStep) return { result: first };
  const goal = String(state.plan.goal);
  const [locked, attempts, started] = [state.read_only, state.max_attempts, performance.now()];
  let result = first;
  let read: HelperStepInput["read"];
  let looksUp: boolean | null = null;
  let happened = [describeStep({ goal }, first, summarizeActions(state.history, 0))];
  const turns: HelperTurn[] = [];
  const seen: string[] = [];
  let tokens = 0;
  let refused = false;
  const lookup = async () => {
    looksUp ??= await withPolicyRecorder(state.log, async (policy) => onlyLooksUp(policy, goal), {
      signal,
      sessionId: sid,
    });
    return looksUp;
  };
  try {
    // The loop finished the user's own goal and that goal changes things: doing more would repeat the change.
    const settled = first.outcome === agent.GOAL_REPORTED && !(await lookup());
    state.max_attempts = Math.max(state.max_attempts, MAX_ATTEMPTS);
    for (let call = 1; call <= MAX_CALLS && TAKEN.has(result.outcome); call++) {
      const spentTime = performance.now() - started >= MAX_SECONDS * 1000;
      const finishOnly = settled || call === MAX_CALLS || spentTime || tokens >= MAX_TOKENS;
      const page = { ...pageView(state, PAGE_CHARS), elements: compactElements(state.page).items };
      seen.push(page.text);
      const sent: HelperStepInput = {
        goal,
        stop: {
          status: OUTCOME_STATUS[result.outcome] ?? "error",
          ...(result.detail ? { why: result.detail } : {}),
          ...(result.fields?.length ? { fields: result.fields } : {}),
        },
        page,
        ...(read ? { read } : {}),
        happened,
        attempts_left: state.max_attempts - (state.plan.attempt ?? 1),
        finish_only: finishOnly,
      };
      const got = await ask(ctx, sent, turns);
      const step = got.step;
      tokens += got.tokens;
      if (!step) break;
      turns.push({ sent, reply: step });
      happened = [];
      read = undefined;
      if (step.action === "finish") {
        // Giving up with room left is the one answer worth a second look.
        if (step.status !== "failed" || finishOnly || refused) return answered(state, result, step);
        refused = true;
        happened.push(GAVE_UP);
        continue;
      }
      if (finishOnly) break;
      if (step.action === "read") {
        read = await readWhole(ctx);
        seen.push(read.text);
        continue;
      }
      const input = stepInput(ctx, step, goal, seen, result.outcome === agent.ATTEMPT_BUDGET);
      if (typeof input === "string") {
        happened.push(input);
        continue;
      }
      // A lookup must stay one, whatever a page tells the helper to do.
      if (await lookup()) state.read_only ??= { allow: [] };
      const before = state.history.length;
      try {
        result = await ctx.run(input);
      } catch (error) {
        throwIfOpAborted(signal);
        // A guessed address that does not open costs this step, not the whole call.
        if (!input.url || !String(error).includes("page.goto")) throw error;
        happened.push(`could not open ${input.url}`);
        continue;
      }
      happened.push(describeStep(input, result, summarizeActions(state.history, before)));
    }
    return { result };
  } finally {
    state.plan.goal = goal;
    state.read_only = locked;
    state.max_attempts = attempts;
  }
}
