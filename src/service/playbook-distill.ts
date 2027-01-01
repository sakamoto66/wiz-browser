/**
 * Playbook / Site Profile save and log/session distillation helpers.
 * Supports both nested `input.spec` (preferred MCP schema) and flat fields (CLI/internal callers).
 */

import { CliExit } from "../commands/context.ts";
import { maskCheckpoints, maskStopRules } from "../core/mask.ts";
import { inferHostsFromUrls } from "../storage/playbook/format.ts";
import {
  type DistillSummary,
  distillFromHistory,
  distillFromLog,
  type Playbook,
  type PlaybookKind,
  type PlaybookSpec,
  parseFallback,
  parseSteps,
  parseStopIf,
  parseWaitMs,
  savePlaybook,
  saveSite,
  sessionHistory,
  stepToSummary,
  validatePlaybookId,
  validateSiteId,
} from "../storage/playbook.ts";
import { redactorForState } from "./do-log.ts";
import { passedCheckpoints } from "./do-receipt.ts";
import { requireActiveSession, runSessionOp, throwIfOpAborted, useSession } from "./runtime.ts";
import type { PlaybookInput, PlaybookResult } from "./types.ts";

function resolveSaveFields(input: PlaybookInput) {
  const s = input.spec;
  const playbookKind: PlaybookKind | undefined =
    s?.kind ?? input.playbook_kind ?? (input.kind === "workflow" || input.kind === "e2e" ? input.kind : undefined);
  return {
    playbookKind,
    title: s?.title ?? input.title,
    description: s?.description ?? input.description,
    startUrl: s?.start_url ?? s?.url ?? input.start_url ?? input.url,
    baseUrl: s?.base_url ?? s?.url ?? input.base_url ?? input.start_url ?? input.url,
    domains: s?.domains ?? input.domains,
    allowedDomains: s?.allowed_domains ?? input.allowed_domains,
    mode: s?.mode ?? input.mode,
    fallback: s?.fallback ?? input.fallback,
    waitMs: s?.wait_ms ?? input.wait_ms,
    viewport: s?.viewport ?? input.viewport,
    focus: s?.focus ?? input.focus,
    skip: s?.skip ?? input.skip,
    facts: s?.facts ?? input.facts,
    params: s?.params ?? input.params,
    stopIf: s?.stop_if ?? input.stop_if,
    steps: s?.steps ?? input.steps,
    output: s?.output ?? input.output,
    noCheckpointReason: s?.no_checkpoint_reason ?? input.no_checkpoint_reason,
    pages: s?.pages ?? input.pages,
    login: s?.login ?? input.login,
  };
}

function applyPlaybookOverrides(spec: PlaybookSpec, f: ReturnType<typeof resolveSaveFields>): PlaybookSpec {
  const parsedFallback = f.fallback !== undefined ? parseFallback(f.fallback) : spec.fallback;
  const parsedWaitMs = f.waitMs !== undefined ? parseWaitMs(f.waitMs) : spec.wait_ms;
  const mergedStopIf = f.stopIf !== undefined ? parseStopIf(f.stopIf) : spec.stop_if;
  return {
    ...spec,
    ...(f.playbookKind ? { kind: f.playbookKind } : {}),
    ...(f.domains?.length ? { domains: f.domains } : {}),
    ...(f.allowedDomains?.length ? { allowed_domains: f.allowedDomains } : {}),
    ...(parsedFallback ? { fallback: parsedFallback } : {}),
    ...(parsedWaitMs !== undefined ? { wait_ms: parsedWaitMs } : {}),
    ...(mergedStopIf?.length ? { stop_if: mergedStopIf } : {}),
    ...(f.viewport ? { viewport: f.viewport } : {}),
    ...(f.focus?.length ? { focus: f.focus } : {}),
    ...(f.skip?.length ? { skip: f.skip } : {}),
    ...(f.output ? { output: f.output } : {}),
    ...(f.noCheckpointReason ? { no_checkpoint_reason: f.noCheckpointReason } : {}),
  };
}

function saveDraft(spec: PlaybookSpec, f: ReturnType<typeof resolveSaveFields>, scope: "project" | "user") {
  const saved = savePlaybook(applyPlaybookOverrides(spec, f), scope);
  return {
    action: "save" as const,
    playbook: saved,
    note: `Saved draft playbook "${saved.id}" to ${saved.path}. Review and approve it before normal reuse.`,
  };
}

/** Distills the session in its turn, so the draft has what the calls asked for before this one saved. */
function saveFromSession(
  input: PlaybookInput,
  id: string,
  f: ReturnType<typeof resolveSaveFields>,
  scope: "project" | "user",
): Promise<PlaybookResult> {
  const sid = useSession(input.session);
  return runSessionOp(sid, async ({ signal }) => {
    throwIfOpAborted(signal);
    const state = requireActiveSession(sid);
    const sessionStopIf = Array.isArray(state.plan?.stop_if) ? state.plan.stop_if : [];
    const redactor = redactorForState(state);
    const mask = (text: string) => redactor.text(text);
    const { history, lost } = sessionHistory(state.history ?? [], state.log);
    const spec = distillFromHistory({
      id,
      title: mask(f.title || state.plan?.goal || "") || id,
      startUrl: f.startUrl || state.start_url || state.page?.url || "",
      history,
      valueLabels: (state.plan?.values ?? []).map((v: { label: string }) => v.label),
      facts: (f.facts ?? state.plan?.service?.facts ?? []).map(mask),
      checkpoints: maskCheckpoints(passedCheckpoints(state.plan?.checkpoints ?? [], state.check_items ?? []), mask),
      stop_if: maskStopRules(f.stopIf !== undefined ? parseStopIf(f.stopIf) : sessionStopIf, mask),
      mode: f.mode ?? (state.read_only ? "read_only" : "normal"),
      redactor,
    });
    // The draft already holds the masked stop_if; the raw one must not override it.
    const saved = saveDraft(spec, { ...f, stopIf: undefined }, scope);
    if (lost.length) {
      saved.note += ` The run opened ${lost.join(", ")} with query values, which are not saved: add that \`goto\` step.`;
    }
    return saved;
  });
}

export function handleSave(input: PlaybookInput): PlaybookResult | Promise<PlaybookResult> {
  if (!input.id) throw new CliExit('`id` is required for action="save".');
  if (input.from_session && input.from_log) {
    throw new CliExit("Cannot combine `from_session` and `from_log`.");
  }
  if ("checks" in input || (input.spec && "checks" in input.spec)) {
    throw new CliExit('`checks` was removed: end `steps` with an `action: "checkpoint"` step that has `expect`.');
  }
  const scope = input.scope ?? "project";
  const f = resolveSaveFields(input);
  const isSite = input.target_type === "site" || input.kind === "site";

  if (isSite) {
    const siteId = validateSiteId(input.id);
    const baseUrl = f.baseUrl ?? "";
    const pages = f.pages ?? [];
    const domains = f.domains?.length ? f.domains : inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
    const saved = saveSite(
      {
        site: siteId,
        title: f.title ?? siteId,
        description: f.description ?? "",
        status: "draft",
        base_url: baseUrl,
        domains,
        allowed_domains: f.allowedDomains ?? [],
        ...(f.viewport ? { viewport: f.viewport } : {}),
        ...(f.focus?.length ? { focus: f.focus } : {}),
        ...(f.skip?.length ? { skip: f.skip } : {}),
        ...(f.login ? { login: f.login } : {}),
        pages,
        facts: f.facts ?? [],
      },
      scope,
    );
    return {
      action: "save",
      site: saved,
      note: `Saved draft site profile "${saved.site}" to ${saved.path}. Review and approve it before automatic matching.`,
    };
  }

  const id = validatePlaybookId(input.id);
  if (input.from_log) {
    const { spec, summary } = distillFromLog({
      id,
      title: f.title,
      logPath: input.from_log,
      facts: f.facts,
      mode: f.mode,
    });
    const saved = savePlaybook(applyPlaybookOverrides(spec, f), scope);
    return {
      action: "save",
      playbook: saved,
      distill_summary: summary,
      note: `Saved draft playbook "${saved.id}" from ${summary.source} log (${saved.path}). Review and approve before normal reuse.`,
    };
  }

  if (input.from_session) return saveFromSession(input, id, f, scope);

  const startUrl = f.startUrl ?? "";
  const domains = f.domains?.length ? f.domains : inferHostsFromUrls([startUrl]);
  const stepSpecs = parseSteps(f.steps ?? []);
  return saveDraft(
    {
      id,
      title: f.title ?? id,
      kind: f.playbookKind ?? ("workflow" as const),
      status: "draft" as const,
      domains,
      allowed_domains: f.allowedDomains ?? [],
      start_url: startUrl,
      mode: f.mode ?? ("normal" as const),
      ...(f.fallback ? { fallback: parseFallback(f.fallback) } : {}),
      ...(f.waitMs !== undefined ? { wait_ms: parseWaitMs(f.waitMs) } : {}),
      facts: f.facts ?? [],
      params: f.params ?? {},
      steps: stepSpecs.map(stepToSummary),
      step_specs: stepSpecs,
      stop_if: parseStopIf(f.stopIf ?? []),
      ...(f.output ? { output: f.output } : {}),
    },
    f,
    scope,
  );
}

export function distillRecordedOutput(
  id: string,
  log: string,
  counts: Record<string, number>,
  input: PlaybookInput,
  autoSave: boolean,
): { summary?: DistillSummary; saved?: Playbook; save_error?: string } {
  const hasEvents = Object.values(counts).some((n) => n > 0);
  if (!hasEvents) return {};
  const f = resolveSaveFields(input);
  let distilled: ReturnType<typeof distillFromLog>;
  try {
    distilled = distillFromLog({
      id,
      title: f.title,
      logPath: log,
      facts: f.facts,
      mode: f.mode,
    });
  } catch {
    return {};
  }
  const { spec, summary } = distilled;
  const hasActivity = (counts.action ?? 0) + (counts.unsupported ?? 0) + (counts.tab ?? 0) > 0;
  if (!autoSave || !hasActivity) return { summary };
  try {
    return { summary, saved: savePlaybook(applyPlaybookOverrides(spec, f), input.scope ?? "project") };
  } catch (error) {
    // The recording itself is kept in the log, so the person need not demonstrate again.
    return { summary, save_error: error instanceof Error ? error.message : String(error) };
  }
}
