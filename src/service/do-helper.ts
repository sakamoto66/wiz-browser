/**
 * The helper LLM as the host of a `hostless` call: after a stop it gets the host's instructions and tools and ends
 * with `finish` (helper-tools.ts says what is refused). Which stops it takes, and whether it writes the answer, follow
 * the jobs of hostless.toml. `needs_human` and `uncertain` always go back to the caller.
 */

import { readFileSync } from "node:fs";
import { onlyLooksUp } from "../agent/goal-intent.ts";
import * as agent from "../agent/index.ts";
import { toJson } from "../core/format.ts";
import type { HelperAnswerStatus, HelperJobs, HelperMessage, HelperPolicy, HelperReply } from "../core/types.ts";
import type * as session from "../storage/session.ts";
import type { snapshotSession } from "./do-result.ts";
import { ANSWER_STATUSES, STAND_IN_PROMPT, STAND_IN_TOOLS, stepInput, textOf, toolArgs } from "./helper-tools.ts";
import { compactElements, compactPageText } from "./observe-format.ts";
import { throwIfOpAborted, withPolicyRecorder } from "./runtime.ts";
import type { DoInput, DoResult, ReadResult } from "./types.ts";

// Guards against a run that never ends or keeps spending, not limits on how the stand-in works.
const MAX_CALLS = 50;
const MAX_SECONDS = 600;
const MAX_TOKENS = 1_000_000;
/** A host can open a new session when the attempts run out; the stand-in gets more of them instead. */
const MAX_ATTEMPTS = 5;
/** A tool result longer than this is cut: the whole conversation is sent again on every turn. */
const RESULT_CHARS = 30_000;
const GAVE_UP =
  'finish "failed" was refused once: steps remain. Try another way: read the page, open a url from its links or address, or restart.';
const SETTLED = "The goal's change is already made: do not call browser_do again. Read if needed and call finish.";
const HOST_ANSWERS = "The caller writes the answer: get the page where it can be read, then finish without data.";

/** The job each stop belongs to. A stop that is in no job (needs_human, uncertain) is never taken over. */
const JOB_OF: Record<string, "values" | "continue" | "answer"> = {
  [agent.NEEDS_VALUE]: "values",
  [agent.GOAL_REPORTED]: "answer",
  [agent.STUCK]: "continue",
  [agent.BLOCKED]: "continue",
  [agent.ATTEMPT_BUDGET]: "continue",
  [agent.ESCALATE]: "continue",
  [agent.READ_ONLY]: "continue",
  [agent.JEV_FAILED]: "continue",
};

const takes = (jobs: HelperJobs | undefined, outcome: string): boolean => {
  const job = JOB_OF[outcome];
  return Boolean(job) && jobs?.[job as "values"] !== "host";
};

type Snapshot = ReturnType<typeof snapshotSession>;

export interface HelperRun {
  result: agent.AgentResult;
  answer?: { status: HelperAnswerStatus; data: unknown[] };
}

export interface HelperContext {
  sid: string;
  state: session.State;
  helper: HelperPolicy;
  signal: AbortSignal;
  /** What the first step was run with, when it was not the goal itself. */
  instruction?: string;
  /** Runs one more step of the session, as a later `browser_do` call would. */
  run(input: DoInput): Promise<agent.AgentResult>;
  /** What a host would be told about the step that ended with `result`, `before` being the history length then. */
  report(result: agent.AgentResult, before: Snapshot): DoResult;
  snapshot(): Snapshot;
  /** A tool other than `browser_do`, as the MCP server runs it. */
  tool(name: string, args: Record<string, unknown>): Promise<unknown>;
}

/** The tool result of a step: a `browser_do` reply without what belongs to the caller (log, files, session). */
function seenReport(ctx: HelperContext, result: agent.AgentResult, before: Snapshot): string {
  const reply = ctx.report(result, before) as unknown as Record<string, unknown>;
  const kept = [
    "status",
    "url",
    "title",
    "actions",
    "text",
    "elements",
    "needs",
    "extracted",
    "delta",
    "site_knowledge",
  ];
  const shown = Object.fromEntries(kept.filter((key) => reply[key] !== undefined).map((key) => [key, reply[key]]));
  return toJson({ ...shown, attempts_left: ctx.state.max_attempts - (ctx.state.plan.attempt ?? 1) });
}

/** Another tool's reply: drilldown rows that went to a file come back inline, and only this session is listed. */
function seenTool(reply: unknown, sid: string): string {
  const { session: _sid, exit_code: _code, ...rest } = reply as Record<string, unknown>;
  if (Array.isArray(rest.sessions)) {
    rest.sessions = rest.sessions.filter((one: { id?: string }) => one.id === sid);
  }
  const drilldown = rest.drilldown as ReadResult["drilldown"];
  if (!drilldown) return toJson(rest);
  const { file, preview: _preview, notes, ...shape } = drilldown;
  const kept = notes.filter((note) => !note.includes("preview"));
  return toJson({ ...rest, drilldown: { ...shape, notes: kept, rows: readFileSync(file, "utf8") } });
}

const capped = (text: string): string =>
  text.length <= RESULT_CHARS ? text : `${text.slice(0, RESULT_CHARS)}\n...(cut; narrow the read)`;

/** What a tool call asked for, for the run log: never the values to type. */
const logged = (args: Record<string, unknown> | null): Record<string, unknown> =>
  Object.fromEntries(
    ["status", "goal", "url", "restart", "mode", "kind", "what", "action"]
      .filter((key) => args?.[key] !== undefined)
      .map((key) => [key, args?.[key]]),
  );

async function ask(
  ctx: HelperContext,
  messages: readonly HelperMessage[],
  finishOnly: boolean,
): Promise<{ reply: HelperReply | null; tokens: number }> {
  const { helper, state, signal, sid } = ctx;
  return await withPolicyRecorder(
    state.log,
    async (_policy, recorder) => {
      const started = performance.now();
      let reply: HelperReply | null = null;
      try {
        reply = (await helper.converse?.(messages, STAND_IN_TOOLS, finishOnly ? "finish" : undefined)) ?? null;
      } catch (error) {
        throwIfOpAborted(signal);
        recorder.event("error", { message: error instanceof Error ? error.message : String(error) });
      }
      throwIfOpAborted(signal);
      const thought = reply?.message.reasoning_details;
      const reasoned = Array.isArray(thought) && thought.length > 0;
      for (const call of reply?.calls ?? []) {
        const what = { action: call.name, ...logged(call.args), finish_only: finishOnly, reasoned };
        recorder.event("helper_step", what);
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
        ok: reply !== null,
      });
      return { reply, tokens };
    },
    { signal, sessionId: sid },
  );
}

/** Turns the helper's answer into the loop's outcome. Unpassed `checks` still hold the call back from done. */
function answered(state: session.State, result: agent.AgentResult, args: Record<string, unknown>): HelperRun {
  const status = args.status as HelperAnswerStatus;
  const data = Array.isArray(args.data) ? args.data : [];
  const answer = { status, data };
  const met = status === "success" || status === "not_found";
  const held = Boolean(state.plan.checks?.length) && !state.checks_passed;
  const outcome = met && !held ? agent.GOAL_REPORTED : status === "not_allowed" ? agent.BLOCKED : null;
  if (!outcome) return { result, answer };
  const { field: _field, fields: _fields, ...rest } = result;
  const detail = textOf(args.summary) ?? result.detail;
  return { result: { ...rest, outcome, detail, extracted: data }, answer };
}

/** What stands for the loop's result while the stand-in has run no step. */
const notRun = (state: session.State): agent.AgentResult =>
  ({ outcome: agent.STUCK, detail: "no step has run", page: state.page }) as agent.AgentResult;

/** The message that opens the conversation: the goal and what has happened so far. */
function opening(ctx: HelperContext, goal: string, first: agent.AgentResult | null, settled: boolean): string {
  const { state } = ctx;
  let so: string;
  if (first) {
    const how = ctx.instruction ? `, run with the instruction ${toJson(ctx.instruction)}` : "";
    const report = capped(seenReport(ctx, first, { actions: 0, hadSession: false, url: null, text: null }));
    so = `Report of the first browser_do${how}:\n${report}`;
  } else {
    const page = {
      url: String(state.page?.url ?? ""),
      title: String(state.page?.title ?? ""),
      text: compactPageText(state.page),
      elements: compactElements(state.page).items,
    };
    so = `No browser_do has run yet: write the first one. The page:\n${toJson(page)}`;
  }
  const notes = [settled ? SETTLED : "", ctx.helper.jobs?.answer === "host" ? HOST_ANSWERS : ""].filter(Boolean);
  return [toJson({ goal }), so, ...notes].join("\n");
}

/** `first` is null when the stand-in is to write the first instruction. */
export async function helperHost(ctx: HelperContext, first: agent.AgentResult | null): Promise<HelperRun> {
  const { state, sid, signal, helper } = ctx;
  const goal = String(state.plan.goal);
  const asIs = () => ctx.run({ session: sid, hostless: true });
  if (!helper.converse) return { result: first ?? (await asIs()) };
  if (first && !takes(helper.jobs, first.outcome)) return { result: first };
  const [locked, attempts, started] = [state.read_only, state.max_attempts, performance.now()];
  const checks = state.plan.checks;
  let result = first;
  let looksUp: boolean | null = null;
  // Page text the helper has been shown: the only source, besides the goal, of the personal data it may type.
  const seen: string[] = [];
  let tokens = 0;
  let refused = false;
  let settled = false;
  const lookup = async () => {
    looksUp ??= await withPolicyRecorder(state.log, async (policy) => onlyLooksUp(policy, goal), {
      signal,
      sessionId: sid,
    });
    return looksUp;
  };

  const failed = (why: string) => toJson({ error: why });
  const use = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const looking = Boolean(args.more) && (Boolean(state.read_only) || (await lookup()));
    const input = toolArgs({ sid, state, lookup: looking }, name, args);
    if (typeof input === "string") return failed(input);
    try {
      const shown = capped(seenTool(await ctx.tool(name, input), sid));
      // Only what the page says, never what echoes the stand-in's own words.
      if (name === "browser_read") seen.push(shown);
      return shown;
    } catch (error) {
      throwIfOpAborted(signal);
      return failed(error instanceof Error ? error.message : String(error));
    }
  };

  const act = async (args: Record<string, unknown>): Promise<string> => {
    if (settled) return failed(SETTLED);
    const spent = result?.outcome === agent.ATTEMPT_BUDGET;
    const input = stepInput({ sid, state, goal, seen, spent }, args);
    if (typeof input === "string") return failed(input);
    // A lookup must stay one, whatever a page tells the helper to do.
    if (await lookup()) state.read_only ??= { allow: [] };
    const before = ctx.snapshot();
    try {
      result = await ctx.run(input);
    } catch (error) {
      throwIfOpAborted(signal);
      // A guessed address that does not open costs this step, not the whole call.
      if (!input.url || !String(error).includes("page.goto")) throw error;
      return failed(`could not open ${input.url}`);
    }
    const shown = capped(seenReport(ctx, result, before));
    seen.push(shown);
    return shown;
  };

  const open = () => !result || takes(helper.jobs, result.outcome);
  try {
    // The loop finished the user's own goal and that goal changes things: doing more would repeat the change.
    settled = first?.outcome === agent.GOAL_REPORTED && !ctx.instruction && !(await lookup());
    state.max_attempts = Math.max(state.max_attempts, MAX_ATTEMPTS);
    const start = opening(ctx, goal, first, settled);
    seen.push(first ? start.slice(start.indexOf("\n")) : compactPageText(state.page));
    const messages: HelperMessage[] = [
      { role: "system", content: STAND_IN_PROMPT },
      { role: "user", content: start },
    ];
    for (let call = 1; call <= MAX_CALLS && open(); call++) {
      const spentTime = performance.now() - started >= MAX_SECONDS * 1000;
      const finishOnly = call === MAX_CALLS || spentTime || tokens >= MAX_TOKENS;
      const got = await ask(ctx, messages, finishOnly);
      tokens += got.tokens;
      if (!got.reply) break;
      messages.push(got.reply.message);
      if (!got.reply.calls.length) {
        messages.push({ role: "user", content: "Reply with a tool call, and end with finish." });
      }
      for (const { id, name, args } of got.reply.calls) {
        let content: string;
        if (!args) content = failed("the arguments were not a JSON object");
        else if (name === "finish" && ANSWER_STATUSES.includes(args.status as HelperAnswerStatus)) {
          // Giving up with room left is the one answer worth a second look.
          if (args.status !== "failed" || finishOnly || settled || refused) {
            const ran = result ?? notRun(state);
            return helper.jobs?.answer === "host" ? { result: ran } : answered(state, ran, args);
          }
          refused = true;
          content = failed(GAVE_UP);
        } else if (finishOnly) return { result: result ?? notRun(state) };
        else if (name === "browser_do") content = await act(args);
        else if (name === "finish") content = failed("finish needs a known status");
        else content = await use(name, args);
        messages.push({ role: "tool", tool_call_id: id, content });
        // needs_human, uncertain and the caller's jobs go back to the caller.
        if (!open()) break;
      }
    }
    // A stand-in that never ran a step leaves the goal to the loop.
    return { result: result ?? (await asIs()) };
  } finally {
    state.plan.goal = goal;
    state.plan.checks = checks;
    state.read_only = locked;
    state.max_attempts = attempts;
  }
}
