/**
 * Saves a playbook from a recorded log, with the playbook overrides from the caller's input.
 */

import {
  type DistillSummary,
  distillFromLog,
  type Playbook,
  type PlaybookSpec,
  savePlaybook,
} from "../storage/playbook.ts";
import type { PlaybookInput } from "./types.ts";

export function applyPlaybookOverrides(spec: PlaybookSpec, input: PlaybookInput): PlaybookSpec {
  return {
    ...spec,
    ...(input.domains?.length ? { domains: input.domains } : {}),
    ...(input.allowed_domains?.length ? { allowed_domains: input.allowed_domains } : {}),
    ...(input.viewport ? { viewport: input.viewport } : {}),
    ...(input.focus?.length ? { focus: input.focus } : {}),
    ...(input.skip?.length ? { skip: input.skip } : {}),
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
