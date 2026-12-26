/** Append-only run logs and token cost. Every line is written at once so a crashed run keeps its data. */

import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { toJson } from "./format.ts";
import type { ModelCall, RunLogEntry } from "./types.ts";

export type { RunLogEntry };

interface Totals {
  calls: number;
  input_tokens: number;
  output_tokens: number;
}

/** Token totals per provider. */
export function summarize(calls: ModelCall[]): { providers: Record<string, Totals> } {
  const providers: Record<string, Totals> = {};
  for (const call of calls) {
    providers[call.provider] ??= { calls: 0, input_tokens: 0, output_tokens: 0 };
    const total = providers[call.provider];
    total.calls += 1;
    total.input_tokens += call.input_tokens || 0;
    total.output_tokens += call.output_tokens || 0;
  }
  return { providers };
}

export function gitState(): { branch: string | null; commit: string | null; dirty: boolean } {
  const git = (...args: string[]): string | null => {
    try {
      return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    } catch {
      return null;
    }
  };
  const rawBranch = git("rev-parse", "--abbrev-ref", "HEAD");
  const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : null;
  return { branch, commit: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")) };
}

export type ScreenshotAfter = "start" | "action" | "restart";

export class Recorder {
  readonly path: string;
  readonly calls: ModelCall[] = [];
  private fd: number | null;
  private readonly canWrite?: () => boolean;

  constructor(path: string, canWrite?: () => boolean) {
    // Logs hold page text: a new folder and log are the person's alone.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.path = path;
    this.fd = openSync(path, "a", 0o600);
    this.canWrite = canWrite;
  }

  event(type: string, fields: Record<string, unknown> = {}): void {
    if (this.fd === null) throw new Error(`Recorder for ${this.path} is closed`);
    if (this.canWrite && !this.canWrite()) return;
    writeSync(this.fd, `${toJson({ type, ...fields })}\n`);
  }

  metric(entry: RunLogEntry): void {
    const { type, ...fields } = entry;
    this.event(type, fields);
  }

  /**
   * Saves a PNG beside the log as <log>-screenshots/step-NNNN-attempt-N.png and logs what it follows: the
   * start page (display step 0), an action (that attempt-local step), or a restart (display step 0).
   */
  screenshot(
    step: number,
    attempt: number,
    after: ScreenshotAfter,
    png: Buffer,
    url: unknown,
    displayStep = step,
  ): void {
    if (this.canWrite && !this.canWrite()) return;
    const name = basename(this.path, ".jsonl");
    const file = join(`${name}-screenshots`, `step-${String(displayStep).padStart(4, "0")}-attempt-${attempt}.png`);
    mkdirSync(join(dirname(this.path), `${name}-screenshots`), { recursive: true, mode: 0o700 });
    writeFileSync(join(dirname(this.path), file), png, { mode: 0o600 });
    this.event("screenshot", { step, display_step: displayStep, attempt, after, file, url: safeUrl(url) });
  }

  call(call: ModelCall): void {
    if (this.canWrite && !this.canWrite()) return;
    this.calls.push(call);
    this.event("call", { ...call });
  }

  /** Writes the calls a Jev client has gathered, then empties its list. */
  flushCalls(source: { calls: ModelCall[] }): void {
    for (const call of source.calls) this.call(call);
    source.calls.length = 0;
  }

  close(): void {
    if (this.fd !== null) closeSync(this.fd);
    this.fd = null;
  }
}

/** Opens a log, writes one event, and closes it. */
export function logOnce(path: string, type: string, fields: Record<string, unknown> = {}): void {
  const recorder = new Recorder(path);
  try {
    recorder.event(type, fields);
  } finally {
    recorder.close();
  }
}

/** A URL for the run log: query values and a hash that holds values are hidden, as in a recorded demonstration. */
export function safeUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    for (const key of [...parsed.searchParams.keys()]) parsed.searchParams.set(key, "<redacted>");
    if (parsed.hash.includes("=")) parsed.hash = "<redacted>";
    return parsed.href;
  } catch {
    return null;
  }
}

/** Text for a log line with every URL in it passed through safeUrl. */
export function maskUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/g, (url) => safeUrl(url) ?? "<url>");
}

const OUTLINE_FIELDS = [
  "key",
  "position",
  "text_chars",
  "shown_chars",
  "actions",
  "shown_actions",
  "offscreen_actions",
  "view",
];

/** An observed page for the run log: where it was and its region outline. No page text. */
// biome-ignore lint/suspicious/noExplicitAny: pages come from the page script as untyped JSON.
export function pageEvent(page: Record<string, any>, attempt: number): Record<string, unknown> {
  const regions = Array.isArray(page.regions) ? page.regions : [];
  return {
    attempt,
    url: safeUrl(page.url),
    regions: regions.map((region: Record<string, unknown>) => {
      const kept: Record<string, unknown> = {};
      for (const key of OUTLINE_FIELDS) if (key in region) kept[key] = region[key];
      return kept;
    }),
    omitted_regions: page.omitted_regions ?? 0,
    ...(page.read ? { read: page.read.chars } : {}),
    ...(page.frames_log ? { frames: page.frames_log } : {}),
  };
}
