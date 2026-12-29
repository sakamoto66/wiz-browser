/**
 * Playbook v2.4 Compact Receipt, `[output]` extraction, E2E regression integration, and trial diagnostics.
 */

import type * as agent from "../agent/index.ts";
import { resolveGotoUrl } from "../agent/playbook-step-helpers.ts";
import type { Driver } from "../browser/driver.ts";
import * as check from "../check/index.ts";
import { CliExit } from "../commands/context.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Action, Page, PlanStep, Policy } from "../core/types.ts";
import { engineFor } from "../engines/index.ts";
import * as extract from "../extract/index.ts";
import { fillParams, type Playbook, type PlaybookOutput } from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import type { CheckItemResult, DoInput, DoPlaybookStats, DoResult, DoTrialDiagnostics } from "./types.ts";
import { validateUploadPath } from "./upload-path.ts";
import { applyRegression } from "./verify.ts";

const VISUAL_PREFIX = "visual:";
export const NO_FILES = "`files` needs a browser on this machine: a remote browser cannot read your files";

/** Validates that the chosen browser engine supports files, download_dir, and allow_domains. */
export function assertEngineCapabilities(
  input: DoInput,
  engine: string,
  effectiveAllowed: string[],
  steps?: PlanStep[],
): void {
  const engineDef = engineFor(engine);
  const hasUploadStep = Boolean(steps?.some((s) => s.action === "upload"));
  if (((input.files && Object.keys(input.files).length > 0) || hasUploadStep) && !engineDef.capabilities.files) {
    throw new CliExit(NO_FILES);
  }
  if (input.download_dir && !engineDef.capabilities.downloads) {
    throw new CliExit("`download_dir` needs a browser on this machine, or `remote_tmp_dir` in the remote definition");
  }
  if (effectiveAllowed.length > 0 && !engineDef.capabilities.allowedDomains) {
    throw new CliExit(`Browser ${engineDef.label} does not support allowed_domains enforcement.`);
  }
}
const norm = (s: unknown): string =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Validates inline / Playbook check strings at session entry. */
export function validateChecks(checks: string[]): string[] {
  return checks.map((raw) => {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase().startsWith(VISUAL_PREFIX)) {
      if (!trimmed.slice(VISUAL_PREFIX.length).trim()) throw new CliExit(`Empty visual check: "${raw}"`);
      return trimmed;
    }
    check.parseExpectation(trimmed);
    return trimmed;
  });
}

/** Expands `{param}` placeholders across structured Playbook steps and validates upload/goto targets. */
export function expandPlaybookSteps(pb: Playbook, params: Record<string, string>): PlanStep[] | undefined {
  if (!pb.step_specs.length) return undefined;
  return pb.step_specs.map((s) => {
    const rawValue = s.value !== undefined ? fillParams(s.value, params) : undefined;
    const value =
      s.action === "upload" && rawValue !== undefined
        ? validateUploadPath(rawValue)
        : s.action === "goto" && rawValue !== undefined
          ? resolveGotoUrl(rawValue, pb.baseDir)
          : rawValue;
    return {
      ...s,
      what: fillParams(s.what, params).trim(),
      ...(s.target ? { target: fillParams(s.target, params).trim() } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(s.checks?.length ? { checks: s.checks.map((c) => fillParams(c, params)) } : {}),
    };
  });
}

/** Evaluates inline DOM + `visual:` checks before accepting `GOAL_REPORTED`. */
export async function evaluateInlineChecks(
  page: Page,
  checks: string[],
  driver: Driver,
  policy: Policy,
  recorder: Recorder,
): Promise<{ ok: boolean; failed: string[]; items: CheckItemResult[] }> {
  const domChecks: string[] = [];
  const visualChecks: string[] = [];
  const failed: string[] = [];
  const items: CheckItemResult[] = [];
  for (const raw of checks) {
    if (raw.toLowerCase().startsWith(VISUAL_PREFIX)) {
      const claim = raw.slice(VISUAL_PREFIX.length).trim();
      if (claim) visualChecks.push(claim);
      else {
        failed.push(raw);
        items.push({ check: raw, verdict: "FAIL", evidence: "empty visual check" });
      }
    } else {
      domChecks.push(raw);
    }
  }
  for (const raw of domChecks) {
    try {
      const outcome = check.evaluate(page, check.parseExpectation(raw));
      items.push({ check: raw, verdict: outcome.verdict, evidence: outcome.evidence || outcome.reason || "" });
      if (outcome.verdict !== "PASS") {
        failed.push(`${raw} (${outcome.verdict}: ${outcome.evidence || outcome.reason || "failed"})`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      items.push({ check: raw, verdict: "FAIL", evidence: msg });
      failed.push(`${raw} (${msg})`);
    }
  }
  if (visualChecks.length > 0) {
    if (!driver.screenshotJpeg || !policy.verifyVisualClaims) {
      for (const claim of visualChecks) {
        failed.push(`${VISUAL_PREFIX}${claim} (visual verification unsupported)`);
        items.push({
          check: `${VISUAL_PREFIX}${claim}`,
          verdict: "INCONCLUSIVE",
          evidence: "visual verification unsupported",
        });
      }
    } else {
      const jpeg = await driver.screenshotJpeg(70);
      const verdicts = await policy.verifyVisualClaims(jpeg, visualChecks);
      recorder.flushCalls(policy);
      for (const claim of visualChecks) {
        const v = verdicts.get(claim);
        const verdict = v?.verdict === "MET" ? "PASS" : v?.verdict === "NOT_MET" ? "FAIL" : "INCONCLUSIVE";
        items.push({
          check: `${VISUAL_PREFIX}${claim}`,
          verdict,
          evidence: v ? `Jev vision noul=${v.confidence.toFixed(2)}` : "no visual response",
        });
        if (verdict !== "PASS") failed.push(`${VISUAL_PREFIX}${claim} (${v?.verdict ?? "UNKNOWN"})`);
      }
    }
  }
  return { ok: failed.length === 0, failed, items };
}

/** Extracts only the fields/table requested by a Playbook's `[output]` section. */
function extractPlaybookOutput(
  page: Page | null | undefined,
  output?: PlaybookOutput,
): Record<string, unknown> | undefined {
  if (!page || !output) return undefined;
  const out: Record<string, unknown> = {};
  if (output.fields?.length) {
    const actions = (page.actions ?? []) as Action[];
    const lines = String(page.text ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const wanted of output.fields) {
      const key = norm(wanted);
      const fieldEl = actions.find((a) => norm(a.label) === key && "value" in a && a.value !== undefined);
      if (fieldEl) {
        out[wanted] = fieldEl.value;
        continue;
      }
      const lineMatch = lines.find((line) => {
        const lower = line.toLowerCase();
        return lower.startsWith(`${key}:`) || lower.startsWith(`${key}：`) || lower.startsWith(`${key} `);
      });
      if (lineMatch) {
        const sep = lineMatch.indexOf(":") >= 0 ? lineMatch.indexOf(":") : lineMatch.indexOf("：");
        out[wanted] = sep >= 0 ? lineMatch.slice(sep + 1).trim() : lineMatch.slice(wanted.length).trim();
      } else {
        out[wanted] = null;
      }
    }
  }
  if (output.table && typeof page.text === "string") {
    try {
      const built = extract.build("text", { text: page.text } as unknown as extract.Raw, {
        within: null,
        columns: null,
        index: null,
        rows: "raw",
        expectCount: null,
      });
      if (built.count > 0) out.table = extract.format(built, "markdown");
    } catch {
      // Best-effort table preview.
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Suggests large regions (>1500 chars) on the current page that were never touched during the run. */
function findSkipCandidates(
  page: Page | null | undefined,
  history: Array<{ region?: string; action?: string }>,
): string[] {
  const regions = (page?.regions ?? []) as Array<{ name?: string; text_chars?: number; shown_chars?: number }>;
  const touched = new Set(history.map((h) => String(h.region ?? "").toLowerCase()).filter(Boolean));
  return regions
    .filter((r) => {
      const name = String(r.name ?? "").trim();
      if (!name || name.toLowerCase().startsWith("main")) return false;
      const chars = Number(r.text_chars ?? r.shown_chars ?? 0);
      return chars >= 1500 && !touched.has(name.toLowerCase());
    })
    .map((r) => `${r.name} (${Number(r.text_chars ?? r.shown_chars ?? 0)} chars)`)
    .slice(0, 5);
}

/** Builds structured trial diagnostics for `allow_draft: true` interactive tuning. */
function buildTrialDiagnostics(state: session.State, agentResult: agent.AgentResult): DoTrialDiagnostics {
  return {
    steps: agentResult.step_traces ?? [],
    jev_calls: agentResult.decisions,
    skip_candidates: findSkipCandidates(state.page, state.history ?? []),
  };
}

/** Computes Playbook execution stats and applies Compact Receipt + E2E regression tracking to `DoResult`. */
export function applyPlaybookReceipt(params: {
  result: DoResult;
  state: session.State;
  agentResult: agent.AgentResult;
  playbook: Playbook | null;
  checkItems?: CheckItemResult[];
  allowDraft?: boolean;
}): void {
  const { result, state, agentResult, playbook, checkItems, allowDraft } = params;
  if (!playbook) return;

  const traces = agentResult.step_traces ?? [];
  const stats: DoPlaybookStats = {
    steps_total: playbook.step_specs.length,
    fast_path_steps: traces.filter((t) => t.mode === "fast_path").length,
    jev_fallback_steps: traces.filter((t) => t.mode === "jev_fallback").length,
    human_steps: traces.filter((t) => t.mode === "human").length,
    jev_calls: agentResult.decisions,
    elapsed_ms: agentResult.elapsed_ms,
  };
  result.kind = playbook.kind;
  result.stats = stats;

  if (checkItems?.length) {
    result.checks = checkItems;
    result.verified = checkItems.every((i) => i.verdict === "PASS");
    if (playbook.kind === "e2e" || playbook.checks.length > 0) {
      result.regression = applyRegression(playbook, checkItems);
    }
  }

  if (allowDraft) {
    result.trial_diagnostics = buildTrialDiagnostics(state, agentResult);
  }

  const checksOk = !checkItems?.length || checkItems.every((i) => i.verdict === "PASS");
  if (result.status === "done" && checksOk) {
    const extractedOutput = extractPlaybookOutput(state.page, playbook.output);
    if (extractedOutput) result.output = extractedOutput;
    // Compact Receipt: omit bulky full-page text on clean Playbook completion.
    delete result.text;
    delete result.elements;
  }
}
