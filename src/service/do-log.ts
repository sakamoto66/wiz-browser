/**
 * What the run log keeps of a `browser_do` call: the instructions the host agent sent and how the call ended.
 * Typed values are not logged, so where a text repeats one it is replaced by `{label}`.
 */

import { loadAuxConfig } from "../agent/aux-config.ts";
import type { AgentResult } from "../agent/index.ts";
import { type Mask, masked, masker } from "../core/mask.ts";
import { maskUrls, type Recorder, safeUrl } from "../core/metrics.ts";
import { Redactor } from "../core/redactor.ts";
import type { Value } from "../core/types.ts";
import { type BrowserDef, expand, loadBrowsers } from "../engines/config.ts";
import type { State } from "../storage/state.ts";
import type { DoInput } from "./types.ts";

export function maskFor(input: DoInput, planValues: Value[]): Mask {
  const given = (record?: Record<string, string>) =>
    Object.entries(record ?? {}).map(([label, value]) => ({ label, value: String(value) }));
  return masker([...given(input.params), ...given(input.values), ...planValues]);
}

function redactorForValues(values: Value[]): Redactor {
  const redactor = new Redactor();
  for (const { label, value } of values) redactor.addValue(label, String(value));
  return redactor;
}

const VAR_REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * The environment values a browser definition expands, registered by variable name, never
 * stored. Every string in the definition is walked — env, command and args, url, headers, a
 * remote session's create and delete requests and body, remote_tmp_dir — and only a `${VAR}`
 * reference registers anything: the variable's own expanded value, not the string around it
 * and not a literal value written in the definition.
 */
function addVariableSecrets(redactor: Redactor, definition: unknown): void {
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(VAR_REFERENCE)) {
        let expanded: string;
        try {
          expanded = expand(match[0], process.env);
        } catch {
          continue;
        }
        if (expanded) redactor.addSecret(match[1], expanded);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
    } else if (value !== null && typeof value === "object") {
      for (const entry of Object.values(value)) visit(entry);
    }
  };
  visit(definition);
}

function addBrowserSecrets(redactor: Redactor, engine: string): void {
  let def: BrowserDef | undefined;
  try {
    def = loadBrowsers().entries.get(engine)?.def;
  } catch {
    return;
  }
  if (def) addVariableSecrets(redactor, def);
}

/** The `${VAR}` values in the key and headers of every aux.json model, and a key written there as it is. */
function addAuxSecrets(redactor: Redactor): void {
  let entries: ReturnType<typeof loadAuxConfig>["entries"];
  try {
    entries = loadAuxConfig().entries;
  } catch {
    return;
  }
  for (const [name, { def }] of entries) {
    // Only what authenticates: a url or a model name, default or not, is ordinary text in a log.
    addVariableSecrets(redactor, [def.api_key, def.headers]);
    if (def.api_key && !def.api_key.includes("${")) redactor.addSecret(`aux_${name}_api_key`, def.api_key.trim());
  }
}

/** Called before a call replaces values or params, so that the old ones stay registered for the session. */
export function retireValues(state: State, values: Value[] = [], params: Record<string, unknown> = {}): void {
  const retired: Value[] = [...(state.retired_values ?? [])];
  const known = new Set(retired.map((entry) => String(entry.value)));
  const given = Object.entries(params).map(([label, value]) => ({ label, value: String(value) }));
  for (const entry of [...values, ...given]) {
    if (!known.has(String(entry.value))) retired.push(entry);
    known.add(String(entry.value));
  }
  if (retired.length) state.retired_values = retired;
}

/**
 * The session's one redactor (data-protection section 2): the parameters it was given first,
 * then its values and files (replaced ones included), then the secrets its browser and aux.json expand. The values already live in
 * the session state; a continued call without `params` rebuilds the same redactor from there.
 */
export function redactorForState(state: State): Redactor {
  const redactor = new Redactor();
  const params = (state.first_call_args?.params ?? {}) as Record<string, unknown>;
  for (const [name, value] of Object.entries(params)) redactor.addValue(name, String(value));
  for (const { label, value } of (state.plan?.values ?? []) as Value[]) redactor.addValue(label, String(value));
  for (const { label, value } of (state.plan?.files ?? []) as Value[]) redactor.addValue(label, String(value));
  for (const { label, value } of (state.retired_values ?? []) as Value[]) redactor.addValue(label, String(value));
  addAuxSecrets(redactor);
  if (typeof state.engine === "string") addBrowserSecrets(redactor, state.engine);
  const jevKey = process.env.TYPESAFE_API_KEY;
  if (jevKey) redactor.addSecret("TYPESAFE_API_KEY", jevKey);
  return redactor;
}

/** `openedUrl` is the page this call opened before the loop ran; distilling turns it into a `goto` step. */
export function recordHostInput(
  recorder: Recorder,
  attempt: number,
  input: DoInput,
  planValues: Value[],
  openedUrl: string | null = null,
): void {
  const mask = maskFor(input, planValues);
  const labels = (record?: Record<string, string>) => (record ? Object.keys(record) : undefined);
  const given = (record?: Record<string, string>) =>
    Object.entries(record ?? {}).map(([label, value]) => ({ label, value: String(value) }));
  const redactor = redactorForValues([...given(input.params), ...given(input.values), ...planValues]);
  recorder.event("host_input", {
    attempt,
    url: safeUrl(openedUrl, redactor) ?? undefined,
    playbook: input.playbook,
    value_labels: labels(input.values),
    param_names: labels(input.params),
    file_labels: labels(input.files),
    checkpoints: input.checkpoints?.map((c) => ({
      expect: masked(c.expect, mask),
      on_fail: c.on_fail,
      reason: masked(c.reason, mask),
    })),
    allow_controls: input.allow_controls?.length ? masked(input.allow_controls, mask) : undefined,
    note: masked(input.note, mask),
    human_done: input.human_done,
    restart: input.restart,
  });
}

export function recordHostReply(
  recorder: Recorder,
  attempt: number,
  input: DoInput,
  planValues: Value[],
  result: AgentResult,
): void {
  recorder.event("host_reply", {
    attempt,
    outcome: result.outcome,
    detail: masked(result.detail, maskFor(input, planValues)),
    actions: result.actions,
  });
}

/** A navigation error repeats the whole address it was given. */
export function recordFailure(
  recorder: Recorder,
  input: DoInput,
  planValues: Value[],
  message: string,
  extra: Record<string, unknown>,
): void {
  recorder.event("error", { message: maskFor(input, planValues)(maskUrls(message)), ...extra });
}
