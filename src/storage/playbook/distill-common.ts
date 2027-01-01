/** What the recording and run distillers share. */

import type { PlaybookMode, PlaybookSpec } from "./format.ts";

export interface DistillSummary {
  source: "record" | "run";
  events_count: number;
  actions_count: number;
  unsupported_count: number;
  redacted_count: number;
  regions_used: string[];
  pages_visited: string[];
  run_status?: string;
  verified?: boolean | null;
  /** Buttons pressed only because the host allowed them in a read-only run. A read-only playbook refuses them. */
  allowed_controls_pressed?: string[];
  /** The start URL had query values the log hid (secret-named), which are not saved. */
  start_query_lost?: boolean;
  /** Pages opened during the run by a URL whose hidden query values they need: no `goto` step. */
  opened_query_lost?: string[];
  warnings: string[];
}

export function pushUnique(list: string[], value: unknown, skipIf?: (s: string) => boolean): void {
  if (typeof value !== "string") return;
  const clean = value.trim();
  if (!clean || skipIf?.(clean) || list.includes(clean)) return;
  list.push(clean);
}

// biome-ignore lint/suspicious/noExplicitAny: log lines are untyped JSON events.
export type LogEvent = Record<string, any>;

export interface DistillOptions {
  title?: string;
  facts?: string[];
  mode?: PlaybookMode;
}

export interface Distilled {
  spec: PlaybookSpec;
  summary: DistillSummary;
}
