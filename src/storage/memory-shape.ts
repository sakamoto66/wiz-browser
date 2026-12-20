/** Site memory schema types, env toggles, directory migration, and URL/label/lesson sanitizers. */

import { join } from "node:path";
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

/** The kind of page an address is: numbers and ids in the path become :n and :id, query values are dropped. */
export function pageShape(url: unknown): { host: string; shape: string } | null {
  if (typeof url !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!/^(https?|file):$/.test(parsed.protocol)) return null;
  const segments = parsed.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      if (/^\d+$/.test(segment)) return ":n";
      if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(segment) || /^[0-9a-f]{12,}$/i.test(segment)) return ":id";
      if (segment.length > 40 || (/\d/.test(segment) && /[a-z]/i.test(segment) && segment.length > 16)) return ":x";
      return segment.toLowerCase();
    });
  const keys = [...new Set([...parsed.searchParams.keys()])].sort();
  const host = parsed.protocol === "file:" ? "local" : parsed.host.toLowerCase();
  return { host, shape: `/${segments.join("/")}${keys.length ? `?${keys.join("&")}` : ""}` };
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
