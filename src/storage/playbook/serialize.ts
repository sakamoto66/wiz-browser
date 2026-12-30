/** TOML serialization for Playbooks (`<site>/<task>.toml`) and Site Profiles (`<site>/_site.toml`). */

import type { PlaybookSpec, SiteSpec } from "./format.ts";
import { isStructuredStep, parseSteps, serializeOutput, serializeSteps, serializeStopIf } from "./steps.ts";

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function pushTomlArray(lines: string[], key: string, values: string[], leadingBlank = false): void {
  if (!values.length) return;
  if (leadingBlank) lines.push("");
  lines.push(`${key} = [`);
  for (const v of values) lines.push(`  ${tomlString(v)},`);
  lines.push("]");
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
    if (page.purpose) lines.push(`purpose = ${tomlStr(page.purpose)}`);
  }
  return `${lines.join("\n")}\n`;
}

/** A key that is not a bare TOML key is quoted. */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function tomlStr(value: string): string {
  return tomlString(value);
}
