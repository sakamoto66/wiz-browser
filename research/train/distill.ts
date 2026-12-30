/** Phase 1 Playbook distillation, portable URL normalization, isolated saving, and manifest merging. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { type DistillSummary, distillFromLog } from "../../src/storage/playbook/distill.ts";
import {
  type PlaybookSpec,
  type PlaybookStep,
  parsePlaybookFile,
  stepToSummary,
  validatePlaybookId,
  validatePlaybookRules,
} from "../../src/storage/playbook/format.ts";
import { serializePlaybook } from "../../src/storage/playbook/serialize.ts";
import { normalizeLocalRelativePath } from "../batch/playbook-urls.ts";
import type { Job, Json, Session } from "../batch/types.ts";
import { loadConfig, type WebArenaConfig } from "../webarena/config.ts";
import { SITES } from "../webarena/sites.ts";

export type TrainOutcome = "first_ok" | "oracle_ok" | "failed";

export interface ManifestEntry {
  path: string;
  sha256: string;
  outcome: Exclude<TrainOutcome, "failed">;
  facts_count: number;
}

export interface TrainManifest {
  commit: string;
  agent: string;
  model: string | null;
  facts_enabled: boolean;
  counts: { first_ok: number; oracle_ok: number; failed: number };
  playbooks: Record<string, ManifestEntry>;
}

/** Deterministic Playbook ID: `<site>/<task>` for tasks/, `<site>/webarena_<id>` for WebArena. */
export function playbookIdFor(job: Job, sites: string[] = []): string {
  if (job.kind === "webarena") {
    const id = String((job.data as { id?: number }).id ?? job.task.replace(/^webarena_/, ""));
    const rawSite = (sites[0] ?? "webarena").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    return validatePlaybookId(`${rawSite}/webarena_${id}`);
  }
  if (!sites[0]) throw new Error(`${job.task} has no SITE, so its playbook has no id`);
  return validatePlaybookId(`${sites[0]}/${job.task}`);
}

/** Selects the last verified session log for multi-session runs, falling back to `row.log` or known log paths. */
export function selectSuccessLog(row: Json, sessions?: Session[] | null, fallbackLogs: string[] = []): string | null {
  if (Array.isArray(sessions) && sessions.length > 0) {
    const passed = sessions.filter((one) => one.run_end && one.verified === true && one.log);
    if (passed.length > 0) return passed[passed.length - 1].log;
  }
  if (typeof row?.log === "string" && row.log) return row.log;
  return fallbackLogs.find((path) => existsSync(path)) ?? null;
}

/** Selects the best available log for any attempt (including failed attempts without `run_end`). */
export function selectAttemptLog(row: Json, sessions?: Session[] | null, fallbackLogs: string[] = []): string | null {
  const fromRow = selectSuccessLog(row, sessions);
  if (fromRow) return fromRow;
  if (Array.isArray(sessions) && sessions.length > 0) {
    const withLog = sessions.filter((one) => Boolean(one.log));
    if (withLog.length > 0) return withLog[withLog.length - 1].log;
  }
  return fallbackLogs.find((path) => existsSync(path)) ?? null;
}

function loopbackVariants(base: string): string[] {
  const out = [base];
  try {
    const parsed = new URL(base);
    if (parsed.hostname === "localhost") {
      parsed.hostname = "127.0.0.1";
      out.push(parsed.toString().replace(/\/+$/, ""));
    } else if (parsed.hostname === "127.0.0.1") {
      parsed.hostname = "localhost";
      out.push(parsed.toString().replace(/\/+$/, ""));
    }
  } catch {
    // Ignore non-URL strings.
  }
  return out;
}

function normalizeWebArenaStartUrl(
  rawStartUrl: string,
  config: WebArenaConfig | null,
  configPath?: string | null,
): { startUrl: string; domains: string[] } {
  const trimmed = rawStartUrl.trim();
  if (!trimmed) return { startUrl: "", domains: [] };
  const cfg = config ?? loadConfig(configPath ?? null).config;
  const pairs: { base: string; placeholder: string }[] = [];
  const addPair = (rawBase: string, placeholder: string) => {
    const clean = rawBase.replace(/\/+$/, "");
    if (!clean) return;
    for (const variant of loopbackVariants(clean)) {
      pairs.push({ base: variant, placeholder });
    }
  };
  for (const site of SITES) {
    const env = cfg.environments[site.id];
    for (const u of env?.urls ?? []) addPair(u, site.placeholder);
    addPair(site.defaultUrl, site.placeholder);
  }
  pairs.sort((a, b) => b.base.length - a.base.length);
  for (const { base, placeholder } of pairs) {
    if (
      trimmed === base ||
      trimmed.startsWith(`${base}/`) ||
      trimmed.startsWith(`${base}?`) ||
      trimmed.startsWith(`${base}#`)
    ) {
      return { startUrl: `${placeholder}${trimmed.slice(base.length)}`, domains: [] };
    }
  }
  return { startUrl: trimmed, domains: [] };
}

/** Normalizes `start_url` and `domains` so trained Playbooks remain portable across ports and users. */
export function normalizeTrainedStartUrl(
  kind: string,
  rawStartUrl: string,
  existingDomains: string[],
  options: { webarenaConfig?: WebArenaConfig | null; webarenaConfigPath?: string | null; root?: string } = {},
): { startUrl: string; domains: string[] } {
  if (kind === "research") {
    const rel = normalizeLocalRelativePath(rawStartUrl, options.root ?? process.cwd());
    if (rel) return { startUrl: rel, domains: [] };
    return { startUrl: rawStartUrl, domains: existingDomains };
  }
  if (kind === "webarena") {
    return normalizeWebArenaStartUrl(rawStartUrl, options.webarenaConfig ?? null, options.webarenaConfigPath);
  }
  return { startUrl: rawStartUrl, domains: existingDomains };
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

const AUTO_CHECK_ID = /^check_\d+$/;

/** Drops `assert` steps, per-step `checks`, and orphaned `check_N` ids so trained Playbooks hold reusable actions. */
function stripTrainedStepChecks(stepSpecs: PlaybookStep[]): PlaybookStep[] {
  const cleaned: PlaybookStep[] = [];
  for (const step of stepSpecs) {
    if (step.action === "assert") continue;
    const { checks: _checks, id, ...rest } = step;
    cleaned.push(id && !AUTO_CHECK_ID.test(id) ? { id, ...rest } : rest);
  }
  return cleaned;
}

/** Produces a PII/placeholder-free Playbook title, falling back to the playbook `id`. */
function safePlaybookTitle(id: string, rawTitle: string | undefined): string {
  const clean = String(rawTitle ?? "")
    .replace(/\s+/g, " ")
    .replace(/[{}]/g, "")
    .trim();
  if (!clean || clean.length > 120 || /@|https?:|\d{5,}/.test(clean)) return id;
  return clean;
}

/** Extracts step summaries from a log without failing when the log is absent or empty. */
export function peekDistilledSteps(id: string, logPath: string | null): string[] {
  if (!logPath || !existsSync(logPath)) return [];
  try {
    const spec = distillFromLog({ id, logPath }).spec;
    return stripTrainedStepChecks(spec.step_specs ?? []).map(stepToSummary);
  } catch {
    return [];
  }
}

export type DistillSaveResult =
  | {
      saved: true;
      id: string;
      relPath: string;
      fullPath: string;
      sha256: string;
      toml: string;
      /** The facts in the Playbook: only those a person had already put there. */
      facts: string[];
      summary: DistillSummary;
      spec: PlaybookSpec;
    }
  | {
      saved: false;
      id: string;
      skippedReason: "no_steps" | "no_log" | "distill_error";
      error?: string;
      summary?: DistillSummary;
    };

export interface DistillPlaybookOptions {
  job: Job;
  sites?: string[];
  logPath: string | null;
  playbooksOut: string;
  /** The task's own goal. The title comes from it: the host's goal in the log can state what it was told. */
  goal?: string;
  webarenaConfig?: WebArenaConfig | null;
  webarenaConfigPath?: string | null;
  root?: string;
}

/**
 * Distills a verified run log into an approved portable Playbook spec and TOML without writing to disk. Training never
 * adds facts: a run passing `verify()` says nothing about a sentence written about it, so a person approves each one.
 * The facts already in the Playbook at `playbooksOut` (approved that way) are kept.
 */
export function distillPlaybook(options: DistillPlaybookOptions): DistillSaveResult {
  const id = playbookIdFor(options.job, options.sites);
  if (!options.logPath || !existsSync(options.logPath)) {
    return { saved: false, id, skippedReason: "no_log" };
  }
  let distilled: { spec: PlaybookSpec; summary: DistillSummary };
  try {
    distilled = distillFromLog({ id, logPath: options.logPath });
  } catch (error) {
    return {
      saved: false,
      id,
      skippedReason: "distill_error",
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const cleanSteps = stripTrainedStepChecks(distilled.spec.step_specs ?? []);
  if (distilled.summary.actions_count === 0 || cleanSteps.length === 0) {
    return { saved: false, id, skippedReason: "no_steps", summary: distilled.summary };
  }
  const normalized = normalizeTrainedStartUrl(options.job.kind, distilled.spec.start_url, distilled.spec.domains, {
    webarenaConfig: options.webarenaConfig,
    webarenaConfigPath: options.webarenaConfigPath,
    root: options.root,
  });
  const relPath = `${id}.toml`;
  const fullPath = join(options.playbooksOut, relPath);
  const facts = existsSync(fullPath)
    ? (parsePlaybookFile(fullPath, options.playbooksOut, "user", options.playbooksOut)?.facts ?? [])
    : [];
  const spec: PlaybookSpec = {
    ...distilled.spec,
    title: safePlaybookTitle(id, options.goal),
    status: "approved",
    start_url: normalized.startUrl,
    domains: normalized.domains,
    facts,
    step_specs: cleanSteps,
    steps: cleanSteps.map(stepToSummary),
    checks: [],
    stop_if: [],
  };
  try {
    validatePlaybookRules({
      checks: spec.checks,
      stop_if: spec.stop_if,
      steps: spec.step_specs,
      wait_ms: spec.wait_ms,
      fallback: spec.fallback,
    });
  } catch (error) {
    return {
      saved: false,
      id,
      skippedReason: "distill_error",
      error: error instanceof Error ? error.message : String(error),
      summary: distilled.summary,
    };
  }
  const toml = serializePlaybook(spec);
  return {
    saved: true,
    id,
    relPath,
    fullPath,
    sha256: sha256Hex(toml),
    toml,
    facts,
    summary: distilled.summary,
    spec,
  };
}

/** Distills a verified run log into an approved portable Playbook and writes it atomically under `playbooksOut`. */
export function distillAndSavePlaybook(options: DistillPlaybookOptions): DistillSaveResult {
  const result = distillPlaybook(options);
  if (result.saved) {
    mkdirSync(dirname(result.fullPath), { recursive: true });
    writeFileAtomic(result.fullPath, result.toml);
  }
  return result;
}

/** Merges new training outcomes into `playbooksOut/manifest.json` while keeping `counts` consistent with `playbooks`. */
export function mergeManifest(
  playbooksOut: string,
  update: {
    commit: string;
    agent: string;
    model: string | null;
    factsEnabled: boolean;
    failedCount: number;
    entries: Record<string, ManifestEntry>;
  },
): TrainManifest {
  const file = join(playbooksOut, "manifest.json");
  let existingPlaybooks: Record<string, ManifestEntry> = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<TrainManifest>;
      if (parsed.playbooks && typeof parsed.playbooks === "object") {
        existingPlaybooks = { ...parsed.playbooks };
      }
    } catch {
      // Overwrite corrupted manifest with the fresh merged structure.
    }
  }
  const mergedEntries: Record<string, ManifestEntry> = {};
  const merged = { ...existingPlaybooks, ...update.entries };
  for (const key of Object.keys(merged).sort()) {
    mergedEntries[key] = merged[key];
  }
  let firstOk = 0;
  let oracleOk = 0;
  for (const entry of Object.values(mergedEntries)) {
    if (entry.outcome === "first_ok") firstOk += 1;
    else if (entry.outcome === "oracle_ok") oracleOk += 1;
  }
  const manifest: TrainManifest = {
    commit: update.commit,
    agent: update.agent,
    model: update.model,
    facts_enabled: update.factsEnabled,
    counts: { first_ok: firstOk, oracle_ok: oracleOk, failed: update.failedCount },
    playbooks: mergedEntries,
  };
  mkdirSync(playbooksOut, { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
