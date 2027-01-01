/**
 * How each `browser_do` argument is treated on a call that continues an open session.
 *
 * `apply` arguments take effect on the open session, `call` arguments only for that call, and
 * `custom` arguments have their own handling. A `same_only` argument may repeat the value the
 * session was started with, but a different value is refused before the browser is touched:
 * silently ignoring it would run the old setup and still report `done` for the new request.
 */

import { resolve } from "node:path";
import { labelKey } from "../agent/value-guard.ts";
import { CliExit } from "../commands/context.ts";
import { validatePlaybookId } from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import { STATE_VERSION } from "../storage/state.ts";
import type { DoInput, SessionMode } from "./types.ts";

export type LaterPolicy = "apply" | "same_only" | "call" | "custom";

/** Every `browser_do` argument (`Record<keyof DoInput, …>`, so a new argument cannot slip in undecided). */
export const LATER_CALL: Record<keyof DoInput, LaterPolicy> = {
  goal: "custom",
  url: "custom",
  checkpoints: "apply",
  stop_if: "apply",
  phases: "apply",
  wait_ms: "apply",
  resume_stop: "custom",
  values: "custom",
  files: "apply",
  playbook: "same_only",
  params: "same_only",
  allow_draft: "call",
  mode: "same_only",
  allow_domains: "apply",
  allow_controls: "apply",
  focus: "apply",
  skip: "apply",
  read: "apply",
  max_actions: "apply",
  download_dir: "same_only",
  har: "same_only",
  screenshots: "apply",
  session: "custom",
  profile: "same_only",
  auth: "same_only",
  headed: "same_only",
  browser: "same_only",
  aux: "call",
  aux_vision: "call",
  note: "apply",
  lesson: "call",
  restart: "custom",
  human_done: "custom",
  close: "call",
};

/** The effective `same_only` values of the first call, kept on the session state for later comparisons. */
export interface FirstCallArgs {
  playbook: string | null;
  params: Record<string, string>;
  mode: SessionMode;
  browser: string;
  headed: boolean;
  profile: string | null;
  auth: string | null;
  har: string | boolean;
  download_dir: string | null;
}

const normalizeHar = (har: string): string | false => har.trim() || false;

/** Records the first call's effective values: what the caller named, or what the session resolved to. */
export function firstCallArgs(
  input: DoInput,
  effective: { browser: string; mode: SessionMode; playbook: string | null; har: string | boolean },
): FirstCallArgs {
  return {
    playbook: effective.playbook,
    params: { ...(input.params ?? {}) },
    mode: effective.mode,
    browser: input.browser ?? effective.browser,
    headed: Boolean(input.headed),
    profile: input.profile || null,
    auth: input.auth || null,
    har: typeof effective.har === "string" ? normalizeHar(effective.har) : effective.har,
    download_dir: input.download_dir ? resolve(input.download_dir) : null,
  };
}

/** The baseline to compare against: the stored first-call values, or equivalents derived from the state. */
function baselineOf(state: session.State): FirstCallArgs {
  const stored = state.first_call_args as Partial<FirstCallArgs> | undefined;
  const derivedParams = Object.fromEntries(
    ((state.plan?.values ?? []) as { label: string; value: string }[]).map((v) => [v.label, String(v.value)]),
  );
  return {
    playbook: stored?.playbook ?? state.playbook ?? null,
    params: stored?.params ?? derivedParams,
    mode: stored?.mode ?? (state.read_only ? "read_only" : "normal"),
    browser: stored?.browser ?? state.engine ?? "",
    headed: stored?.headed ?? Boolean(state.headed),
    profile: stored?.profile ?? state.saved_profile ?? null,
    auth: stored?.auth ?? null,
    har: stored?.har ?? Boolean(state.har),
    download_dir: stored?.download_dir ?? state.download_dir ?? null,
  };
}

const shown = (value: unknown): string => JSON.stringify(value) ?? String(value);

/** Null and "" count as omitted too, as on the first call: the research CLI passes null for options not given. */
const isGiven = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

function refuseChange(key: string, current: unknown, passed: unknown): never {
  throw new CliExit(
    `Cannot change \`${key}\` from ${shown(current)} to ${shown(passed)} on an existing session. ` +
      `Close this session and start a new session with ${key}: ${shown(passed)}.`,
  );
}

const sameRecord = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => String(a[key]) === String(b[key]));
};

/** Names whose value differs between the two records. Values themselves are never put in the message. */
const differingNames = (current: Record<string, string>, passed: Record<string, string>): string[] =>
  [...new Set([...Object.keys(current), ...Object.keys(passed)])].filter(
    (name) => !(name in current && name in passed) || String(current[name]) !== String(passed[name]),
  );

const FIELD_ACTIONS = new Set(["fill", "select", "upload"]);

/**
 * Labels of fields the previous call stopped on, as recorded by `needs_value` (see `noteStoppedFields`).
 * Nothing else counts: merely sitting on a fill step does not prove the last call stopped on that field.
 */
function correctiveLabels(state: session.State): Set<string> {
  const labels = new Set<string>();
  for (const label of state.plan?.awaiting_value_fields ?? []) labels.add(labelKey(String(label)));
  return labels;
}

const paramName = (params: Record<string, string>, label: string): string | undefined =>
  Object.keys(params).find((name) => labelKey(name) === labelKey(label));

/**
 * Refuses, before anything is applied, a later call that disagrees with the session it continues:
 * state from another format version, a changed `same_only` argument, or — on a playbook session,
 * whose steps were built from the first call's `params` — a changed `goal` or a `values` entry
 * that rewrites a params field other than the one the last call stopped on.
 */
export function assertLaterCallArgs(state: session.State, input: DoInput): void {
  if (state.state_version !== STATE_VERSION) {
    throw new CliExit(
      `This session was opened by an older wiz-browser version (state version ${shown(state.state_version ?? null)}, ` +
        `current ${STATE_VERSION}). Close it with \`browser_session(action: "close")\` and start a new session.`,
    );
  }
  const base = baselineOf(state);
  if (input.playbook && validatePlaybookId(input.playbook) !== base.playbook) {
    refuseChange("playbook", base.playbook, input.playbook);
  }
  if (input.params && !sameRecord(input.params, base.params)) {
    throw new CliExit(
      `Cannot change \`params\` on an existing session (fields: ${differingNames(base.params, input.params).join(", ")}). ` +
        "The steps were built from the first call's params, so new values would run the old steps under a new claim. " +
        "Close this session and start a new session with the new params.",
    );
  }
  if (isGiven(input.mode) && input.mode !== base.mode) refuseChange("mode", base.mode, input.mode);
  // The name the first call used, or the engine it resolved to.
  if (isGiven(input.browser) && input.browser !== base.browser && input.browser !== state.engine) {
    refuseChange("browser", base.browser, input.browser);
  }
  if (isGiven(input.headed) && Boolean(input.headed) !== base.headed) {
    refuseChange("headed", base.headed, Boolean(input.headed));
  }
  if (isGiven(input.profile) && (input.profile || null) !== base.profile) {
    refuseChange("profile", base.profile, input.profile || null);
  }
  if (isGiven(input.auth) && (input.auth || null) !== base.auth) {
    refuseChange("auth", base.auth, input.auth || null);
  }
  if (isGiven(input.har)) {
    const passed = typeof input.har === "string" ? normalizeHar(input.har) : input.har;
    if (passed !== base.har) refuseChange("har", base.har, passed);
  }
  if (isGiven(input.download_dir)) {
    const passed = input.download_dir ? resolve(input.download_dir) : null;
    if (passed !== base.download_dir) refuseChange("download_dir", base.download_dir, passed);
  }

  if (!state.playbook && !base.playbook) return;
  if (input.goal && input.goal.trim() !== state.plan?.goal) {
    throw new CliExit(
      "Cannot change `goal` on a playbook session: its steps and checks were built for the original goal. " +
        "Pass additional instructions with `note`, or close this session and start a new session.",
    );
  }
  if (!input.values) return;
  const corrective = correctiveLabels(state);
  for (const [label, value] of Object.entries(input.values)) {
    const name = paramName(base.params, label);
    if (!name || String(value) === String(base.params[name]) || corrective.has(labelKey(label))) continue;
    throw new CliExit(
      `Cannot change \`values\` for the params field "${label}" on a playbook session: the steps were built from ` +
        "the first call's params. Pass additional instructions with `note`, or close this session and start a new " +
        "session with the new params.",
    );
  }
}

/**
 * Applies the one permitted playbook correction: a `values` entry for a field the previous call stopped on
 * replaces that field's step values and any other spelling of it in the plan's values (and the recorded
 * params baseline when it names one), so the run continues with the corrected value only.
 */
export function applyCorrectedValues(state: session.State, input: DoInput): void {
  if (!input.values) return;
  const base = baselineOf(state);
  if (!state.playbook && !base.playbook) return;
  const corrective = correctiveLabels(state);
  if (!state.first_call_args?.params) state.first_call_args = { ...base, params: { ...base.params } };
  const stored = state.first_call_args as FirstCallArgs;
  for (const [label, value] of Object.entries(input.values)) {
    const name = paramName(base.params, label);
    if (!corrective.has(labelKey(label)) || (name && String(value) === String(base.params[name]))) continue;
    const wanted = new Set([labelKey(label), labelKey(name ?? label)]);
    for (const step of state.plan?.steps ?? []) {
      if (step.target && FIELD_ACTIONS.has(step.action ?? "") && wanted.has(labelKey(step.target))) {
        step.value = String(value);
      }
    }
    // The incoming entry is merged in next; an older spelling left behind would still be accepted as wanted.
    if (state.plan?.values) {
      state.plan.values = state.plan.values.filter((v: { label: string }) => !wanted.has(labelKey(v.label)));
    }
    if (name) stored.params[name] = String(value);
    if (state.plan?.awaiting_value_fields) {
      state.plan.awaiting_value_fields = state.plan.awaiting_value_fields.filter(
        (field: string) => !wanted.has(labelKey(field)),
      );
    }
  }
}
