/** In-place plan and state updates a `browser_do` call makes on a session that is already open. */

import { clearWarning } from "../agent/checkpoint-warnings.ts";
import { labelKey } from "../agent/value-guard.ts";
import { CliExit } from "../commands/context.ts";
import type { Plan } from "../core/types.ts";
import { engineFor } from "../engines/index.ts";
import { memoryEnabled, memoryUseEnabled, SiteMemory } from "../storage/memory.ts";
import { parseStopIf, parseWaitMs, type StopRule } from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import { NO_FILES, validateChecks } from "./do-receipt.ts";
import {
  applyConditionUpdates,
  compilePhases,
  dropVerdicts,
  dropVerdictsOf,
  mergeValues,
  valuesFromRecord,
} from "./do-spec.ts";
import { validateUploadPath } from "./runtime.ts";
import type { DoInput, SessionMode } from "./types.ts";
import { buildView } from "./view.ts";

const HUMAN_DONE_MSG = "The user completed the manual step in the browser. Continue from the current page.";

/** Keeps the lesson a call carries in site memory, under the kind of page the session is on. */
export function recordHostLesson(state: session.State, input: DoInput): void {
  if (input.lesson && memoryEnabled() && state.page?.url) {
    new SiteMemory(undefined, memoryUseEnabled(), redactorForState(state)).recordLesson(state.page.url, input.lesson);
  }
}

function assertSameMode(state: session.State, input: DoInput): void {
  const currentMode: SessionMode = state.read_only ? "read_only" : "normal";
  if (input.mode && input.mode !== currentMode) {
    throw new CliExit(
      `Cannot change session mode from "${currentMode}" to "${input.mode}" on an existing session. Close this session and start a new session with mode: "${input.mode}".`,
    );
  }
}

/** The final conditions are judged again when the run next completes. */
function forgetFinalVerdicts(state: session.State): void {
  const plan: Plan = state.plan;
  state.checks_passed = false;
  dropVerdictsOf(
    state,
    (plan.checkpoints ?? []).flatMap((c) => c.expect),
  );
}

/**
 * A call that answers the field the last call stopped on, in other words for the goal, is not a new
 * list: the collect scan (kept under its goal) moves with it, so it does not scan and stop again.
 */
function keepCollectScan(plan: Plan, input: DoInput, goal: string): void {
  const asked = new Set((plan.awaiting_value_fields ?? []).map(labelKey));
  const answered = Object.keys(input.values ?? {}).some((label) => asked.has(labelKey(label)));
  const key = `collect\n${plan.goal}`;
  if (answered && plan.scanned?.includes(key)) plan.scanned = [...plan.scanned, `collect\n${goal}`];
}

/** A value kept from before a new goal or URL answered the earlier page: note it until it is given again. */
function noteStaleValues(plan: Plan, input: DoInput, changed: boolean): void {
  const kept = changed ? (plan.values ?? []).map((v) => v.label) : (plan.stale_values ?? []);
  const given = new Set(Object.keys(input.values ?? {}).map(labelKey));
  const stale = kept.filter((label) => !given.has(labelKey(label)));
  plan.stale_values = stale.length ? stale : undefined;
}

/** New values, files, goal and URL. A changed goal or URL makes earlier passed checks stale. */
function updateInputs(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  if (input.values) plan.values = mergeValues(plan.values ?? [], valuesFromRecord(input.values));
  if (input.files) {
    if (!engineFor(state.engine, state.browser ?? null).capabilities.files) throw new CliExit(NO_FILES);
    const incoming = valuesFromRecord(input.files).map((f) => ({ label: f.label, value: validateUploadPath(f.value) }));
    plan.files = mergeValues(plan.files ?? [], incoming);
  }
  const newGoal = !!input.goal && input.goal.trim() !== plan.goal;
  const newUrl = !!input.url && input.url !== state.page?.url;
  noteStaleValues(plan, input, newGoal || newUrl);
  if (newGoal && input.goal) {
    keepCollectScan(plan, input, input.goal.trim());
    plan.goal = input.goal.trim();
    forgetFinalVerdicts(state);
  }
  if (newUrl) {
    forgetFinalVerdicts(state);
    delete plan.scanned;
  }
}

function resetStepProgress(plan: Plan): void {
  plan.step_cursor = 0;
  plan.awaiting_human_cursor = undefined;
  plan.human_step_done_cursor = undefined;
  plan.awaiting_stop_cursor = undefined;
}

/** Takes the `old` stop rules out of the plan, with what they left in the results, and adds the new ones. */
function replaceStopRules(state: session.State, old: StopRule[], added: StopRule[]): void {
  const plan: Plan = state.plan;
  const gone = new Set(old.map((rule) => JSON.stringify(rule)));
  dropVerdictsOf(
    state,
    old.flatMap((rule) => rule.when),
  );
  const rules = [...(plan.stop_if ?? []).filter((rule) => !gone.has(JSON.stringify(rule))), ...added];
  plan.stop_if = rules.length ? rules : undefined;
}

/** Checks, stop rules, waits and phases. */
function updateConditions(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  applyConditionUpdates(state, input);
  if (input.stop_if !== undefined) {
    const rules = parseStopIf(input.stop_if);
    for (const r of rules) validateChecks(r.when, { forbidModel: true });
    replaceStopRules(state, plan.stop_if ?? [], rules);
  }
  if (input.wait_ms !== undefined) {
    plan.wait_ms = parseWaitMs(input.wait_ms);
  }
  if (input.phases?.length) {
    if (state.playbook) throw new CliExit("Cannot combine `phases` with a playbook session.");
    const compiled = compilePhases(input.phases);
    plan.steps = compiled.steps;
    resetStepProgress(plan);
    // The earlier phases are gone, with their stop rules, verdicts and unmet `warn` checkpoints.
    replaceStopRules(state, input.stop_if === undefined ? (state.phase_stop_if ?? []) : [], compiled.stopIf);
    state.phase_stop_if = compiled.stopIf;
    dropVerdicts(state, (item) => item.step_index !== undefined);
    for (const key of Object.keys(plan.checkpoint_warnings ?? {})) if (key.startsWith("step:")) clearWarning(plan, key);
  }
}

/** Read-only controls and domains only ever grow. */
function widenPermissions(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  if (input.allow_controls?.length && state.read_only) {
    state.read_only.allow = [...new Set([...state.read_only.allow, ...input.allow_controls])];
    if (plan.scanned?.length) plan.scanned = plan.scanned.filter((k) => !k.startsWith("read_list\n"));
  }
  if (input.allow_domains?.length) {
    const def = engineFor(state.engine, state.browser ?? null);
    if (!def.capabilities.allowedDomains)
      throw new CliExit(`Browser ${def.label} does not support allowed_domains enforcement.`);
    state.allowed_domains = [...new Set([...(state.allowed_domains ?? []), ...input.allow_domains])];
  }
}

function addNote(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  if (!input.note) return;
  plan.instructions = [...(plan.instructions ?? []), input.note];
  if (!input.restart && (!input.url || input.url === state.page?.url) && state.page?.url) {
    plan.whole_urls = [...new Set([...(plan.whole_urls ?? []), String(state.page.url)])];
  }
}

function restartAttempt(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  state.checks_passed = false;
  const nextAttempt = (plan.attempt ?? 1) + 1;
  if (nextAttempt > state.max_attempts)
    throw new CliExit(`Attempt limit (${state.max_attempts}) reached. Close session as blocked.`);
  plan.attempt = nextAttempt;
  delete plan.checkpoint_warnings;
  const preserved = plan.scanned?.filter((k) => /^(reviews|orders|drilldown)\n/.test(k));
  if (preserved?.length) plan.scanned = preserved;
  else delete plan.scanned;
  if (input.note) plan.notes = [...(plan.notes ?? []), input.note];
  if (plan.steps?.length) resetStepProgress(plan);
  plan.attempt_started_ts = Date.now();
  plan.step_started_ts = undefined;
  state.step_traces = [];
  state.check_items = [];
  state.decisions = 0;
}

/** Continues past a stop rule or a manual step. */
function resume(state: session.State, input: DoInput): void {
  const plan: Plan = state.plan;
  if (input.resume_stop && plan.awaiting_stop_cursor !== undefined) {
    plan.step_cursor = plan.awaiting_stop_cursor + 1;
    plan.awaiting_stop_cursor = undefined;
  }
  if (input.human_done) {
    if (plan.awaiting_human_cursor !== undefined) {
      plan.human_step_done_cursor = plan.awaiting_human_cursor;
      plan.awaiting_human_cursor = undefined;
    }
    plan.instructions = [...(plan.instructions ?? []), HUMAN_DONE_MSG];
  }
}

export function applySessionUpdates(state: session.State, input: DoInput): void {
  assertSameMode(state, input);
  updateInputs(state, input);
  updateConditions(state, input);
  widenPermissions(state, input);
  addNote(state, input);
  recordHostLesson(state, input);
  if (input.restart) restartAttempt(state, input);
  resume(state, input);
  if (input.screenshots !== undefined) state.screenshots = input.screenshots;
  if (input.max_actions !== undefined && input.max_actions !== null) state.max_actions = input.max_actions;
  const newView = buildView(input);
  if (newView) state.view = newView;
}
