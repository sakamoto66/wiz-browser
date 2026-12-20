/**
 * `browser_playbook(action: "runs")`: what the latest runs of a playbook or a site cost, and where the host had to step
 * in, read from the run logs. It is what an improvement of a playbook starts from.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runsDir } from "../storage/runs.ts";
import type { RunSummary } from "./types-ops.ts";

const RUNS_SHOWN = 5;
/** Rows of one kind per run. The counts beside them are never cut. */
const ROWS_SHOWN = 30;
const TEXT_SHOWN = 200;

// biome-ignore lint/suspicious/noExplicitAny: a log line is read as it is, older formats included.
type Event = Record<string, any>;

const short = (value: unknown): string => String(value ?? "").slice(0, TEXT_SHOWN);

function parsed(url: unknown): URL | null {
  try {
    return new URL(String(url));
  } catch {
    return null;
  }
}

function read(log: string): Event[] {
  let text: string;
  try {
    text = readFileSync(log, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return event && typeof event === "object" ? [event as Event] : [];
    } catch {
      return []; // An empty line, or one that was cut short.
    }
  });
}

function summarize(log: string, events: Event[]): RunSummary {
  const of = (type: string) => events.filter((event) => event.type === type);
  const steps = of("step");
  const hostSteps = steps.filter((event) => event.decided_by === "host");
  const calls = of("call");
  const inputs = of("host_input");
  const stops = of("host_reply").filter((event) => !["GOAL_REPORTED", "NEEDS_PLAN"].includes(event.outcome));
  const replans = inputs.filter((event) => event.checklist_edits || event.note);
  const playbook = of("run_start")[0]?.playbook ?? inputs.find((event) => event.playbook)?.playbook;
  return {
    log,
    ...(playbook ? { playbook } : {}),
    status: of("run_end").at(-1)?.status ?? "open",
    browser_do: inputs.length,
    browser_act: hostSteps.length,
    jev_steps: steps.length - hostSteps.length,
    jev_calls: calls.length,
    jev_input_tokens: calls.reduce((sum, event) => sum + (Number(event.input_tokens) || 0), 0),
    acts: hostSteps.slice(0, ROWS_SHOWN).map((event) => ({
      operation: short(event.operation),
      target: short(typeof event.action === "string" ? event.action : JSON.stringify(event.action ?? null)),
      ...(event.value ? { value: short(event.value) } : {}),
      path: parsed(event.url)?.pathname ?? "",
      ...(typeof event.page_changed === "boolean" ? { page_changed: event.page_changed } : {}),
    })),
    stops: stops.slice(0, ROWS_SHOWN).map((event) => ({ outcome: short(event.outcome), detail: short(event.detail) })),
    replans: replans.slice(0, ROWS_SHOWN).map((event) => ({
      ...(event.checklist_edits ? { checklist_edits: short(JSON.stringify(event.checklist_edits)) } : {}),
      ...(event.note ? { note: short(event.note) } : {}),
    })),
  };
}

/**
 * The latest runs that used the playbook `key`, or that were on the host `key` (or a subdomain of it), oldest first.
 * A run made before the playbook existed has no playbook id in its log, so only the host finds it.
 */
export function runSummaries(key: string, root = runsDir()): RunSummary[] {
  let names: string[];
  try {
    names = readdirSync(root, { recursive: true }) as string[];
  } catch {
    return [];
  }
  const matches = (event: Event) => {
    if (event.playbook === key) return true;
    const host = parsed(event.url)?.hostname ?? "";
    return host === key || host.endsWith(`.${key}`);
  };
  const found: RunSummary[] = [];
  // A run folder is named by its start time, so the names sort by age.
  for (const name of names
    .filter((n) => n.endsWith(".jsonl"))
    .sort()
    .reverse()) {
    const log = join(root, name);
    const events = read(log);
    if (!events.some(matches)) continue;
    found.unshift(summarize(log, events));
    if (found.length === RUNS_SHOWN) break;
  }
  return found;
}
