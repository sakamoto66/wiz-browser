/** Phase 1 Playbook distillation, portable URL normalization, isolated saving, and manifest merging. */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../../src/core/fs.ts";
import { type DistillSummary, distillFromLog } from "../../src/storage/playbook/distill.ts";
import {
  type PlaybookSpec,
  type PlaybookStep,
  stepToSummary,
  validatePlaybookId,
  validatePlaybookRules,
} from "../../src/storage/playbook/format.ts";
import { serializePlaybook } from "../../src/storage/playbook/serialize.ts";
import { normalizeLocalRelativePath } from "../batch/playbooks.ts";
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

/** Deterministic Playbook ID: `research/<task>` for tasks/, `<site>/webarena_<id>` for WebArena. */
export function playbookIdFor(job: Job, sites: string[] = []): string {
  if (job.kind === "webarena") {
    const id = String((job.data as { id?: number }).id ?? job.task.replace(/^webarena_/, ""));
    const rawSite = (sites[0] ?? "webarena").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    return validatePlaybookId(`${rawSite}/webarena_${id}`);
  }
  return validatePlaybookId(`research/${job.task}`);
}

/** Selects the last verified session log for multi-session runs, falling back to `row.log`. */
export function selectSuccessLog(row: Json, sessions?: Session[] | null): string | null {
  if (Array.isArray(sessions) && sessions.length > 0) {
    const passed = sessions.filter((one) => one.run_end && one.verified === true && one.log);
    if (passed.length > 0) return passed[passed.length - 1].log;
  }
  return typeof row?.log === "string" && row.log ? row.log : null;
}

/** Selects the best available log for any attempt (including failed attempts without `run_end`). */
export function selectAttemptLog(row: Json, sessions?: Session[] | null): string | null {
  const fromRow = selectSuccessLog(row, sessions);
  if (fromRow) return fromRow;
  if (Array.isArray(sessions) && sessions.length > 0) {
    const withLog = sessions.filter((one) => Boolean(one.log));
    if (withLog.length > 0) return withLog[withLog.length - 1].log;
  }
  return null;
}

function normalizeWebArenaStartUrl(
  rawStartUrl: string,
  config: WebArenaConfig | null,
): { startUrl: string; domains: string[] } {
  const trimmed = rawStartUrl.trim();
  if (!trimmed) return { startUrl: "", domains: [] };
  const cfg = config ?? loadConfig(null).config;
  const pairs: { base: string; placeholder: string }[] = [];
  for (const site of SITES) {
    const env = cfg.environments[site.id];
    for (const u of env?.urls ?? []) {
      const clean = u.replace(/\/+$/, "");
      if (clean) pairs.push({ base: clean, placeholder: site.placeholder });
    }
    pairs.push({ base: site.defaultUrl.replace(/\/+$/, ""), placeholder: site.placeholder });
  }
  pairs.sort((a, b) => b.base.length - a.base.length);
  for (const { base, placeholder } of pairs) {
    if (trimmed === base || trimmed.startsWith(`${base}/`) || trimmed.startsWith(`${base}?`)) {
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
  options: { webarenaConfig?: WebArenaConfig | null; root?: string } = {},
): { startUrl: string; domains: string[] } {
  if (kind === "research") {
    const rel = normalizeLocalRelativePath(rawStartUrl, options.root ?? process.cwd());
    if (rel) return { startUrl: rel, domains: [] };
    return { startUrl: rawStartUrl, domains: existingDomains };
  }
  if (kind === "webarena") {
    return normalizeWebArenaStartUrl(rawStartUrl, options.webarenaConfig ?? null);
  }
  return { startUrl: rawStartUrl, domains: existingDomains };
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Drops `assert` steps and per-step `checks` so trained Playbooks carry only reusable browser operations. */
function stripTrainedStepChecks(stepSpecs: PlaybookStep[]): PlaybookStep[] {
  const cleaned: PlaybookStep[] = [];
  for (const step of stepSpecs) {
    if (step.action === "assert") continue;
    const { checks: _checks, ...rest } = step;
    cleaned.push(rest);
  }
  return cleaned;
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

/** Distills a verified run log into an approved portable Playbook and writes it under `playbooksOut`. */
export function distillAndSavePlaybook(options: {
  job: Job;
  sites?: string[];
  logPath: string | null;
  playbooksOut: string;
  facts?: string[];
  webarenaConfig?: WebArenaConfig | null;
  root?: string;
}): DistillSaveResult {
  const id = playbookIdFor(options.job, options.sites);
  if (!options.logPath || !existsSync(options.logPath)) {
    return { saved: false, id, skippedReason: "no_log" };
  }
  let distilled: { spec: PlaybookSpec; summary: DistillSummary };
  try {
    distilled = distillFromLog({ id, logPath: options.logPath, facts: options.facts ?? [] });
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
    root: options.root,
  });
  const spec: PlaybookSpec = {
    ...distilled.spec,
    status: "approved",
    start_url: normalized.startUrl,
    domains: normalized.domains,
    facts: options.facts ?? [],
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
  const relPath = `${id}.toml`;
  const fullPath = join(options.playbooksOut, relPath);
  const toml = serializePlaybook(spec);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileAtomic(fullPath, toml);
  return {
    saved: true,
    id,
    relPath,
    fullPath,
    sha256: sha256Hex(toml),
    summary: distilled.summary,
    spec,
  };
}

/** Merges new training outcomes into `playbooksOut/manifest.json` without erasing untouched or failed entries. */
export function mergeManifest(
  playbooksOut: string,
  update: {
    commit: string;
    agent: string;
    model: string | null;
    factsEnabled: boolean;
    counts: { first_ok: number; oracle_ok: number; failed: number };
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
  const manifest: TrainManifest = {
    commit: update.commit,
    agent: update.agent,
    model: update.model,
    facts_enabled: update.factsEnabled,
    counts: update.counts,
    playbooks: mergedEntries,
  };
  mkdirSync(playbooksOut, { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}
