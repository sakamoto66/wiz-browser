/** TOML serialization for Playbooks (`<site>/<task>.toml`) and Site Profiles (`<site>/_site.toml`). */

import type { PlaybookSpec, SiteSpec } from "./format.ts";
import { type PlaybookOutput, type PlaybookStep, parseSteps, type StopRule, stepToSummary } from "./steps.ts";

/** A JSON string is a TOML string, but for half of a surrogate pair and the DEL character. */
function tomlString(value: string): string {
  return JSON.stringify(value.replace(/[\ud800-\udfff]/gu, "\ufffd")).replaceAll("\u007f", "\\u007f");
}

function pushTomlArray(lines: string[], key: string, values: string[], leadingBlank = false): void {
  if (!values.length) return;
  if (leadingBlank) lines.push("");
  lines.push(`${key} = [`);
  for (const v of values) lines.push(`  ${tomlString(v)},`);
  lines.push("]");
}

/** True when a step carries structured fields beyond plain prose / `[person]`. */
function isStructuredStep(step: PlaybookStep): boolean {
  return Boolean(
    step.id ||
      step.action ||
      step.target ||
      step.role ||
      step.within ||
      step.value !== undefined ||
      step.expect?.length ||
      step.when?.length ||
      step.on_inconclusive ||
      step.then_goto ||
      step.else_goto ||
      step.next ||
      step.reason ||
      step.wait_ms !== undefined,
  );
}

/** Serializes `[[stop_if]]` tables into TOML lines. */
function serializeStopIf(lines: string[], stopIf?: StopRule[]): void {
  if (!stopIf?.length) return;
  for (const rule of stopIf) {
    lines.push("", "[[stop_if]]");
    if (rule.id) lines.push(`id = ${tomlString(rule.id)}`);
    lines.push(`when = [${rule.when.map(tomlString).join(", ")}]`);
    if (rule.reason) lines.push(`reason = ${tomlString(rule.reason)}`);
    if (rule.on_inconclusive) lines.push(`on_inconclusive = ${tomlString(rule.on_inconclusive)}`);
  }
}

/** Serializes steps as `[[steps]]` when any step is structured, else compact `steps = [...]`. */
export function serializeSteps(lines: string[], steps: PlaybookStep[]): void {
  if (!steps.length) return;
  if (!steps.some(isStructuredStep)) {
    lines.push("", "steps = [");
    for (const s of steps) lines.push(`  ${tomlString(stepToSummary(s))},`);
    lines.push("]");
    return;
  }
  for (const s of steps) {
    lines.push("", "[[steps]]");
    if (s.id) lines.push(`id = ${tomlString(s.id)}`);
    lines.push(`what = ${tomlString(s.what)}`);
    if (s.actor === "human") lines.push(`actor = "human"`);
    if (s.when?.length) lines.push(`when = [${s.when.map(tomlString).join(", ")}]`);
    if (s.on_inconclusive) lines.push(`on_inconclusive = ${tomlString(s.on_inconclusive)}`);
    if (s.action) lines.push(`action = ${tomlString(s.action)}`);
    if (s.target) lines.push(`target = ${tomlString(s.target)}`);
    if (s.role) lines.push(`role = ${tomlString(s.role)}`);
    if (s.within) lines.push(`within = ${tomlString(s.within)}`);
    if (s.value !== undefined) lines.push(`value = ${tomlString(s.value)}`);
    if (s.then_goto) lines.push(`then_goto = ${tomlString(s.then_goto)}`);
    if (s.else_goto) lines.push(`else_goto = ${tomlString(s.else_goto)}`);
    if (s.next) lines.push(`next = ${tomlString(s.next)}`);
    if (s.reason) lines.push(`reason = ${tomlString(s.reason)}`);
    if (s.wait_ms !== undefined) lines.push(`wait_ms = ${s.wait_ms}`);
    if (s.on_fail) lines.push(`on_fail = ${tomlString(s.on_fail)}`);
    if (s.expect?.length) lines.push(`expect = [${s.expect.map(tomlString).join(", ")}]`);
  }
}

/** Serializes optional `[output]` section into TOML lines. */
function serializeOutput(lines: string[], output?: PlaybookOutput): void {
  if (!output || (!output.fields?.length && output.table === undefined)) return;
  lines.push("", "[output]");
  if (output.fields?.length) lines.push(`fields = [${output.fields.map(tomlString).join(", ")}]`);
  if (output.table !== undefined) lines.push(`table = ${output.table ? "true" : "false"}`);
}

/**
 * Serializes a Playbook into clean, human-editable, Git-diffable TOML.
 * Top-level keys (`fallback`, `wait_ms`, etc.) are always emitted BEFORE tables
 * (`[params]`, `[[stop_if]]`, `[[steps]]`, `[output]`).
 */
export function serializePlaybook(spec: PlaybookSpec): string {
  const lines: string[] = [
    `id = ${tomlString(spec.id)}`,
    `title = ${tomlString(spec.title)}`,
    ...(spec.kind && spec.kind !== "workflow" ? [`kind = ${tomlString(spec.kind)}`] : []),
    `status = ${tomlString(spec.status)}`,
  ];
  if (spec.domains.length) lines.push(`domains = [${spec.domains.map(tomlString).join(", ")}]`);
  if (spec.allowed_domains?.length) {
    lines.push(`allowed_domains = [${spec.allowed_domains.map(tomlString).join(", ")}]`);
  }
  if (spec.start_url) lines.push(`start_url = ${tomlString(spec.start_url)}`);
  if (spec.mode !== "normal") lines.push(`mode = ${tomlString(spec.mode)}`);
  if (spec.fallback) lines.push(`fallback = ${tomlString(spec.fallback)}`);
  if (spec.wait_ms !== undefined) lines.push(`wait_ms = ${spec.wait_ms}`);
  if (spec.no_checkpoint_reason) lines.push(`no_checkpoint_reason = ${tomlString(spec.no_checkpoint_reason)}`);
  if (spec.viewport) lines.push(`viewport = ${tomlString(spec.viewport)}`);
  if (spec.focus?.length) lines.push(`focus = [${spec.focus.map(tomlString).join(", ")}]`);
  if (spec.skip?.length) lines.push(`skip = [${spec.skip.map(tomlString).join(", ")}]`);
  pushTomlArray(lines, "facts", spec.facts);
  const stepSpecs = spec.step_specs?.length ? spec.step_specs : parseSteps(spec.steps);
  const structuredSteps = stepSpecs.some(isStructuredStep);
  if (!structuredSteps) serializeSteps(lines, stepSpecs);
  const paramKeys = Object.keys(spec.params);
  if (paramKeys.length) {
    lines.push("", "[params]");
    for (const k of paramKeys) lines.push(`${tomlKey(k)} = ${tomlString(spec.params[k])}`);
  }
  serializeStopIf(lines, spec.stop_if);
  if (structuredSteps) serializeSteps(lines, stepSpecs);
  serializeOutput(lines, spec.output);
  return `${lines.join("\n")}\n`;
}

/** Serializes a SiteProfile into clean, human-editable, Git-diffable TOML (top-level keys before tables). */
export function serializeSite(spec: SiteSpec): string {
  const lines: string[] = [`site = ${tomlString(spec.site)}`, `title = ${tomlString(spec.title)}`];
  if (spec.description) lines.push(`description = ${tomlString(spec.description)}`);
  lines.push(`status = ${tomlString(spec.status)}`);
  if (spec.base_url) lines.push(`base_url = ${tomlString(spec.base_url)}`);
  if (spec.domains.length) lines.push(`domains = [${spec.domains.map(tomlString).join(", ")}]`);
  if (spec.allowed_domains?.length) {
    lines.push(`allowed_domains = [${spec.allowed_domains.map(tomlString).join(", ")}]`);
  }
  if (spec.viewport) lines.push(`viewport = ${tomlString(spec.viewport)}`);
  if (spec.focus?.length) lines.push(`focus = [${spec.focus.map(tomlString).join(", ")}]`);
  if (spec.skip?.length) lines.push(`skip = [${spec.skip.map(tomlString).join(", ")}]`);
  pushTomlArray(lines, "facts", spec.facts, true);
  if (spec.login) {
    lines.push("", "[login]", `required = ${spec.login.required ? "true" : "false"}`);
    if (spec.login.url) lines.push(`url = ${tomlString(spec.login.url)}`);
  }
  for (const page of spec.pages) {
    lines.push("", "[[pages]]", `url = ${tomlString(page.url)}`);
    if (page.purpose) lines.push(`purpose = ${tomlString(page.purpose)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** A key that is not a bare TOML key is quoted. */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}
