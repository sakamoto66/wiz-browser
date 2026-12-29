/**
 * Playbook / Site Profile save and log/session distillation helpers.
 */

import { CliExit } from "../commands/context.ts";
import { inferHostsFromUrls } from "../storage/playbook/format.ts";
import {
  type DistillSummary,
  distillFromHistory,
  distillFromLog,
  type Playbook,
  type PlaybookSpec,
  parseSteps,
  savePlaybook,
  saveSite,
  stepToSummary,
  validatePlaybookId,
  validateSiteId,
} from "../storage/playbook.ts";
import { requireActiveSession } from "./runtime.ts";
import type { PlaybookInput, PlaybookResult } from "./types.ts";

function applyPlaybookOverrides(spec: PlaybookSpec, input: PlaybookInput): PlaybookSpec {
  return {
    ...spec,
    ...(input.playbook_kind ? { kind: input.playbook_kind } : {}),
    ...(input.domains?.length ? { domains: input.domains } : {}),
    ...(input.allowed_domains?.length ? { allowed_domains: input.allowed_domains } : {}),
    ...(input.viewport ? { viewport: input.viewport } : {}),
    ...(input.focus?.length ? { focus: input.focus } : {}),
    ...(input.skip?.length ? { skip: input.skip } : {}),
    ...(input.output ? { output: input.output } : {}),
  };
}

export function handleSave(input: PlaybookInput): PlaybookResult {
  if (!input.id) throw new CliExit('`id` is required for action="save".');
  if (input.from_session && input.from_log) {
    throw new CliExit("Cannot combine `from_session` and `from_log`.");
  }
  const scope = input.scope ?? "project";

  if (input.kind === "site") {
    const siteId = validateSiteId(input.id);
    const baseUrl = input.base_url ?? input.start_url ?? input.url ?? "";
    const pages = input.pages ?? [];
    const domains = input.domains?.length ? input.domains : inferHostsFromUrls([baseUrl, ...pages.map((p) => p.url)]);
    const saved = saveSite(
      {
        site: siteId,
        title: input.title ?? siteId,
        description: input.description ?? "",
        status: "draft",
        base_url: baseUrl,
        domains,
        allowed_domains: input.allowed_domains ?? [],
        ...(input.viewport ? { viewport: input.viewport } : {}),
        ...(input.focus?.length ? { focus: input.focus } : {}),
        ...(input.skip?.length ? { skip: input.skip } : {}),
        ...(input.login ? { login: input.login } : {}),
        pages,
        facts: input.facts ?? [],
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
      title: input.title,
      logPath: input.from_log,
      facts: input.facts,
      checks: input.checks,
      mode: input.mode,
    });
    const saved = savePlaybook(applyPlaybookOverrides(spec, input), scope);
    return {
      action: "save",
      playbook: saved,
      distill_summary: summary,
      note: `Saved draft playbook "${saved.id}" from ${summary.source} log (${saved.path}). Review and approve before normal reuse.`,
    };
  }

  const spec: PlaybookSpec = input.from_session
    ? (() => {
        const state = requireActiveSession(input.session);
        return distillFromHistory({
          id,
          title: input.title || state.plan?.goal || id,
          startUrl: input.start_url || state.start_url || state.page?.url || "",
          history: state.history ?? [],
          valueLabels: (state.plan?.values ?? []).map((v: { label: string }) => v.label),
          facts: input.facts ?? state.plan?.service?.facts ?? [],
          checks: input.checks ?? [],
          mode: input.mode ?? (state.read_only ? "read_only" : "normal"),
        });
      })()
    : (() => {
        const startUrl = input.start_url ?? input.url ?? "";
        const domains = input.domains?.length ? input.domains : inferHostsFromUrls([startUrl]);
        const stepSpecs = parseSteps(input.steps ?? []);
        return {
          id,
          title: input.title ?? id,
          kind: input.playbook_kind ?? ("workflow" as const),
          status: "draft" as const,
          domains,
          allowed_domains: input.allowed_domains ?? [],
          start_url: startUrl,
          mode: input.mode ?? ("normal" as const),
          facts: input.facts ?? [],
          params: input.params ?? {},
          steps: stepSpecs.map(stepToSummary),
          step_specs: stepSpecs,
          checks: input.checks ?? [],
          ...(input.output ? { output: input.output } : {}),
        };
      })();

  const saved = savePlaybook(applyPlaybookOverrides(spec, input), scope);
  return {
    action: "save",
    playbook: saved,
    note: `Saved draft playbook "${saved.id}" to ${saved.path}. Review and approve it before normal reuse.`,
  };
}

export function distillRecordedOutput(
  id: string,
  log: string,
  counts: Record<string, number>,
  input: PlaybookInput,
  autoSave: boolean,
): { summary?: DistillSummary; saved?: Playbook } {
  const hasEvents = Object.values(counts).some((n) => n > 0);
  if (!hasEvents) return {};
  try {
    const { spec, summary } = distillFromLog({
      id,
      title: input.title,
      logPath: log,
      facts: input.facts,
      checks: input.checks,
      mode: input.mode,
    });
    const hasActivity = (counts.action ?? 0) + (counts.unsupported ?? 0) + (counts.tab ?? 0) > 0;
    const saved =
      autoSave && hasActivity ? savePlaybook(applyPlaybookOverrides(spec, input), input.scope ?? "project") : undefined;
    return { summary, saved };
  } catch {
    return {};
  }
}
