/** Site memory schema types, env toggles, directory migration, and URL/label/lesson sanitizers. */

import { join } from "node:path";
import { Redactor } from "../core/redactor.ts";
import type { NormalizedBox } from "../core/types.ts";
import { home } from "../core/workspace.ts";

const MAX_LABEL = 60;
const MAX_LESSON = 140;

interface Transition {
  kind: string;
  label: string;
  tried: number;
  changed: number;
  /** How many runs that finished as done had this operation among their steps. */
  ok?: number;
  /** The day (YYYY-MM-DD) a run last counted this operation as worked. */
  ok_at?: string;
  /** How many times in a row the operation left the page unchanged; a change clears it. */
  miss?: number;
  /** Where the page went when it changed: shape of the new address, with how many times. */
  to: Record<string, number>;
}

export interface VisualLandmark {
  intent: string;
  box: NormalizedBox;
  hits: number;
}

export interface PageMemory {
  seen: number;
  transitions: Record<string, Transition>;
  /** Non-PII operational lessons learned from replans/failures on this page shape (e.g. date formats, quirks). */
  lessons?: string[];
  /** Visual bounding box hints recorded when Jev Vision fallback succeeded on this page shape. */
  landmarks?: VisualLandmark[];
}

export interface HostMemory {
  host: string;
  pages: Record<string, PageMemory>;
}

/** Whether site memory is recorded and offered. */
export function memoryEnabled(): boolean {
  return process.env.WIZ_BROWSER_MEMORY !== "0";
}

/** Whether recorded site memory is offered to Jev. */
export function memoryUseEnabled(): boolean {
  return process.env.WIZ_BROWSER_MEMORY_USE !== "0";
}

/** Default folder: $WIZ_BROWSER_HOME/memory. */
export function defaultMemoryDir(): string {
  return join(home(), "memory");
}

/**
 * The kind of page an address is, in the "shape" use of the URL shape (data-protection
 * section 3): plain lowercase words and versions stay, registered values become `{name}`,
 * numbers become `:n`, everything else `:x`; query values are dropped.
 */
export function pageShape(url: unknown, redactor?: Redactor): { host: string; shape: string } | null {
  if (typeof url !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(https?|file):$/.test(parsed.protocol)) return null;
  const shape = (redactor ?? EMPTY_REDACTOR).shapePath(parsed);
  const host = parsed.protocol === "file:" ? "local" : parsed.host.toLowerCase();
  return { host, shape };
}

const EMPTY_REDACTOR = new Redactor();

/**
 * A key written by the old shape rules, taken to the new shape (data-protection section 3):
 * old keys were lowercased, so segments are compared without regard to case. `:n` stays,
 * `:id` becomes `:x`, and shapes that land on the same new key are for the caller to merge.
 */
function migrateShape(shape: string, redactor?: Redactor): string {
  const [path, ...queryParts] = shape.split("?");
  const cleaner = redactor ?? EMPTY_REDACTOR;
  const segments = path
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      if (segment === ":n") return ":n";
      if (segment === ":id") return ":x";
      // A new-shape key already carries its placeholder; it passes through unchanged.
      if (/^\{[^{}]+\}$/.test(segment) || /^\[secret:[^\]]+\]$/.test(segment)) return segment;
      const whole = cleaner.wholeInsensitive(segment);
      if (whole) return whole;
      const lowered = segment.toLowerCase();
      if (cleaner.contains(segment) || cleaner.contains(lowered)) return ":x";
      if (/^[a-z-]+$/.test(lowered) && lowered.length <= 30) return lowered;
      if (/^v\d+$/.test(lowered)) return lowered;
      if (/^\d+$/.test(segment)) return ":n";
      return ":x";
    });
  const query = queryParts.join("?");
  return `/${segments.join("/")}${query ? `?${query}` : ""}`;
}

/** Sums one migrated page into another that landed on the same new key. */
function mergePage(target: PageMemory, source: PageMemory): void {
  target.seen += source.seen ?? 0;
  for (const [key, transition] of Object.entries(source.transitions ?? {})) {
    const current = target.transitions[key];
    if (!current) {
      target.transitions[key] = transition;
      continue;
    }
    current.tried += transition.tried;
    current.changed += transition.changed;
    if (transition.ok) current.ok = (current.ok ?? 0) + transition.ok;
    if (transition.ok_at && (!current.ok_at || transition.ok_at > current.ok_at)) current.ok_at = transition.ok_at;
    if (transition.miss !== undefined) current.miss = Math.max(current.miss ?? 0, transition.miss);
    for (const [shape, count] of Object.entries(transition.to ?? {})) {
      current.to[shape] = (current.to[shape] ?? 0) + count;
    }
  }
  if (target.lessons || source.lessons)
    target.lessons = [...new Set([...(target.lessons ?? []), ...(source.lessons ?? [])])];
  if (target.landmarks || source.landmarks) {
    target.landmarks = target.landmarks ?? [];
    for (const landmark of source.landmarks ?? []) {
      const existing = target.landmarks.find((one) => one.intent.toLowerCase() === landmark.intent.toLowerCase());
      if (existing) {
        existing.box = landmark.box;
        existing.hits += landmark.hits;
      } else {
        target.landmarks.push(landmark);
      }
    }
  }
}

/** A whole memory file in old keys, taken to new keys; pages that land together are merged. */
export function migrateMemory(
  raw: HostMemory,
  host: string,
  redactor?: Redactor,
): { memory: HostMemory; changed: boolean } {
  const pages: Record<string, PageMemory> = {};
  let changed = false;
  for (const [shape, page] of Object.entries(raw.pages ?? {})) {
    const next = migrateShape(shape, redactor);
    if (next !== shape) changed = true;
    const transitions: PageMemory["transitions"] = {};
    for (const [key, transition] of Object.entries(page.transitions ?? {})) {
      const to: Record<string, number> = {};
      for (const [target, count] of Object.entries(transition.to ?? {})) {
        const moved = migrateShape(target, redactor);
        if (moved !== target) changed = true;
        to[moved] = (to[moved] ?? 0) + count;
      }
      transitions[key] = { ...transition, to };
    }
    const migrated: PageMemory = { ...page, transitions };
    if (pages[next]) {
      mergePage(pages[next], migrated);
      changed = true;
    } else {
      pages[next] = migrated;
    }
  }
  return { memory: { host: typeof raw.host === "string" ? raw.host : host, pages }, changed };
}

function sanitizeShortText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > maxLen) return null;
  if (/@|https?:|\d{5,}/.test(clean)) return null;
  return clean;
}

/** A control label that is safe to keep: short, plain, with no address, no long number, nothing like a name field. */
export function plainLabel(label: unknown): string | null {
  return sanitizeShortText(label, MAX_LABEL);
}

/** A short non-PII lesson safe to store in site memory. */
export function safeLesson(text: unknown): string | null {
  return sanitizeShortText(text, MAX_LESSON);
}
