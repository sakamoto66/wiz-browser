/**
 * Playbook Compact Receipt, `[output]` extraction, E2E regression integration, and trial diagnostics.
 * Reuses the unified predicate evaluator (`src/service/eval-checks.ts`).
 */

import { readFileSync } from "node:fs";
import type * as agent from "../agent/index.ts";
import { resolveGotoUrl } from "../agent/playbook-step-helpers.ts";
import * as check from "../check/index.ts";
import { CliExit } from "../commands/context.ts";
import { isFile, readJsonLines } from "../core/fs.ts";
import type { Action, Checkpoint, OnFail, Page, PlanStep } from "../core/types.ts";
import { engineFor } from "../engines/index.ts";
import * as extract from "../extract/index.ts";
import { splitFinalCheckpoints } from "../storage/playbook/steps.ts";
import { fillParams, type Playbook, type PlaybookOutput } from "../storage/playbook.ts";
import type * as session from "../storage/session.ts";
import type {
  CheckItemResult,
  CheckpointInput,
  DoInput,
  DoPlaybookStats,
  DoResult,
  DoTrialDiagnostics,
} from "./types.ts";
import { validateUploadPath } from "./upload-path.ts";
import { applyRegression } from "./verify.ts";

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
export function validateChecks(checks: string[], options?: { forbidModel?: boolean }): string[] {
  return checks.map((raw) => {
    const trimmed = raw.trim();
    check.validateExpectation(trimmed, { forbidModel: options?.forbidModel });
    return trimmed;
  });
}

/** Validates checkpoints. Unless told otherwise, Jev may work on towards an unmet final one of `browser_do`. */
export function validateCheckpoints(raw: CheckpointInput[], fallback: OnFail = "continue_work"): Checkpoint[] {
  return raw.map((checkpoint, i) => {
    if (!checkpoint.expect?.length) throw new CliExit(`Checkpoint #${i + 1} requires a non-empty \`expect\`.`);
    const on_fail = checkpoint.on_fail ?? fallback;
    if (!["stop", "continue_work", "human", "warn"].includes(on_fail)) {
      throw new CliExit(`Checkpoint #${i + 1}: on_fail must be stop, continue_work, human, or warn.`);
    }
    const reason = checkpoint.reason?.trim();
    return { expect: validateChecks(checkpoint.expect), on_fail, ...(reason ? { reason } : {}) };
  });
}

/** The checkpoints whose every condition last evaluated to PASS. */
export function passedCheckpoints(
  checkpoints: Checkpoint[],
  items: { check: string; verdict: string }[] = [],
): Checkpoint[] {
  const last = new Map(items.map((item) => [item.check, item.verdict]));
  return checkpoints.filter((point) => point.expect.every((c) => last.get(c) === "PASS"));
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
      ...(s.role ? { role: fillParams(s.role, params).trim() } : {}),
      ...(s.within ? { within: fillParams(s.within, params).trim() } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(s.reason ? { reason: fillParams(s.reason, params).trim() } : {}),
      ...(s.when?.length ? { when: s.when.map((w) => fillParams(w, params)) } : {}),
      ...(s.expect?.length ? { expect: s.expect.map((c) => fillParams(c, params)) } : {}),
    };
  });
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
      // "Total: 50" is the field itself; "Total items: 3" only begins with its name.
      const exact = lines
        .filter((line) => line.toLowerCase().startsWith(key))
        .map((line) => /^\s*[:：](.*)$/.exec(line.slice(key.length)))
        .find(Boolean);
      if (exact) {
        out[wanted] = exact[1].trim();
        continue;
      }
      const lineMatch = lines.find((line) => line.toLowerCase().startsWith(`${key} `));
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
function findSkipCandidates(page: Page | null | undefined, touched: string[]): string[] {
  const regions = (page?.regions ?? []) as Array<{
    key?: string;
    name?: string;
    text_chars?: number;
    shown_chars?: number;
  }>;
  return regions
    .map((r) => ({ name: String(r.key ?? r.name ?? "").trim(), chars: Number(r.text_chars ?? r.shown_chars ?? 0) }))
    .filter(({ name, chars }) => {
      // `page` is the text outside every region.
      if (!name || name === "page" || name.toLowerCase().startsWith("main")) return false;
      // Skipping a region also skips the ones inside it.
      return chars >= 1500 && !touched.some((t) => t === name || t.startsWith(`${name}/`));
    })
    .map(({ name, chars }) => `${name} (${chars} chars)`)
    .slice(0, 5);
}

/** The regions this session's steps acted in. Only the run log keeps them. */
function touchedRegions(log: unknown): string[] {
  if (typeof log !== "string" || !isFile(log)) return [];
  return readJsonLines(readFileSync(log, "utf8")).flatMap((event) =>
    event.type === "step" && typeof event.region === "string" ? [event.region] : [],
  );
}

/** Builds structured trial diagnostics for `allow_draft: true` interactive tuning. */
function buildTrialDiagnostics(state: session.State, agentResult: agent.AgentResult): DoTrialDiagnostics {
  return {
    steps: agentResult.step_traces ?? [],
    jev_calls: agentResult.decisions,
    skip_candidates: findSkipCandidates(state.page, touchedRegions(state.log)),
  };
}

/** Computes 3-value `verified` flag from check item verdicts. */
export function computeVerified(items: CheckItemResult[]): boolean | null {
  if (items.some((i) => i.verdict === "FAIL")) return false;
  if (items.some((i) => i.verdict === "INCONCLUSIVE")) return null;
  return true;
}

/**
 * True when a checkpoint step after the last action was judged. `when`, a jump, or a finish outside the steps can
 * pass it by.
 */
export function judgedFinalStep(steps: { action?: string }[], checkItems?: CheckItemResult[]): boolean {
  const first = splitFinalCheckpoints(steps).steps.length;
  return Boolean(checkItems?.some((i) => i.step_index !== undefined && i.step_index >= first));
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
    steps_total: splitFinalCheckpoints(playbook.step_specs).steps.length,
    fast_path_steps: traces.filter((t) => t.mode === "fast_path").length,
    jev_fallback_steps: traces.filter((t) => t.mode === "jev_fallback").length,
    human_steps: traces.filter((t) => t.mode === "human").length,
    checkpoint_steps: traces.filter((t) => t.mode === "checkpoint").length,
    branch_steps: traces.filter((t) => t.mode === "branch").length,
    skipped_steps: traces.filter((t) => t.mode === "skipped").length,
    jev_calls: agentResult.decisions,
    elapsed_ms: agentResult.elapsed_ms,
  };
  result.kind = playbook.kind;
  result.stats = stats;

  if (checkItems?.length) {
    result.checks = checkItems;
    result.verified = computeVerified(checkItems);
    if (playbook.kind === "e2e" || splitFinalCheckpoints(playbook.step_specs).finals.length > 0) {
      result.regression = applyRegression(playbook, checkItems);
    }
  }

  if (allowDraft) {
    result.trial_diagnostics = buildTrialDiagnostics(state, agentResult);
  }

  const checksOk = !checkItems?.length || checkItems.every((i) => i.verdict === "PASS");
  if (result.status === "done" && checksOk) {
    if (!state.plan?.checkpoints?.length && !judgedFinalStep(playbook.step_specs, checkItems)) {
      const why = playbook.no_checkpoint_reason ? `: ${playbook.no_checkpoint_reason}` : "";
      result.unconfirmed = `Completion was not checked (no final checkpoint)${why}`;
    }
    const extractedOutput = extractPlaybookOutput(state.page, playbook.output);
    if (extractedOutput) result.output = extractedOutput;
    // Compact Receipt: omit bulky full-page text on clean Playbook completion. When nothing checked the completion,
    // the page stays: the host has to judge it.
    if (!result.unconfirmed) {
      delete result.text;
      delete result.elements;
    }
  }
}
