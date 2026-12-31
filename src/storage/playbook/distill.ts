/** Distills a JSONL log (record/run) or session history into a secret-redacted draft Playbook. */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PlaybookError } from "../../core/errors.ts";
import type { HistoryEntry } from "../../core/types.ts";
import type { DistillSummary, LogEvent } from "./distill-common.ts";
import { distillFromHistory } from "./distill-history.ts";
import { distillRecordEvents } from "./distill-record.ts";
import { distillRunEvents, withLoggedEvents } from "./distill-run.ts";
import { type PlaybookMode, type PlaybookSpec, validatePlaybookId } from "./format.ts";

export { type DistillSummary, distillFromHistory };

function parseLogEvents(logPath: string): LogEvent[] {
  const abs = resolve(logPath);
  if (!existsSync(abs)) throw new PlaybookError(`Log file not found: ${logPath}`);
  const lines = readFileSync(abs, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const events: LogEvent[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as LogEvent);
    } catch {
      // Skip malformed partial lines
    }
  }
  if (!events.length) throw new PlaybookError(`Log file contains no valid events: ${logPath}`);
  return events;
}

/** Distills a recording log (`playbook record`) or execution run log (`runs/*.jsonl`) into a draft Playbook. */
export function distillFromLog(options: {
  id: string;
  title?: string;
  logPath: string;
  facts?: string[];
  mode?: PlaybookMode;
}): { spec: PlaybookSpec; summary: DistillSummary } {
  const id = validatePlaybookId(options.id);
  const events = parseLogEvents(options.logPath);
  const isRecord = events.some((e) => e.type === "record_start" || e.type === "action" || e.type === "unsupported");
  return isRecord ? distillRecordEvents(id, events, options) : distillRunEvents(id, events, options);
}

/** An open session's history completed from its log; the history alone when the log cannot be read. */
export function sessionHistory(history: HistoryEntry[], logPath: unknown): ReturnType<typeof withLoggedEvents> {
  let events: LogEvent[];
  try {
    events = parseLogEvents(String(logPath));
  } catch {
    return { history, lost: [] };
  }
  return withLoggedEvents(history, events);
}
