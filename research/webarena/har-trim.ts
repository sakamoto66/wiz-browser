/**
 * Trims a WebArena run's HAR to what webarena-verified reads when it scores the run, so the file stays small.
 *
 * The evaluator (webarena-verified 1.2.3) reads a HAR in two places only, and this module keeps both exact:
 * - `NetworkTrace.evaluation_events` drops entries whose URL path ends with a static-asset suffix, so those entries
 *   are never matched. They are removed here (the first entry stays if none would remain, because the evaluator
 *   rejects a HAR with no entries).
 * - `NetworkEvent.response_content` parses the response body only for JSON, form-encoded, or multipart MIME types
 *   (`parse_har_content`). Other bodies are dropped here.
 * Request and response headers, statuses, redirects, and request bodies are kept unchanged.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { materializeHar, newestHarFile } from "./har.ts";

/** The suffixes webarena-verified's `NetworkEvent.is_evaluation_event` excludes. */
const STATIC_SUFFIXES = [
  ".css",
  ".js",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".ico",
  ".webp",
];

/** The MIME types whose response bodies `parse_har_content` reads (matched the same way, case-sensitively). */
const PARSED_BODY_MIMES = ["application/x-www-form-urlencoded", "application/json", "multipart/form-data"];

/** scheme://authority + path, with the path as the part before any `?` or `#`. */
const ABSOLUTE_URL = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/;

export interface TrimStats {
  entries: number;
  kept: number;
  bodiesDropped: number;
}

interface HarEntry {
  request?: { url?: unknown };
  response?: { content?: { mimeType?: unknown; text?: unknown } };
}

/**
 * True only when webarena-verified would certainly see this URL's path as a static asset. Any URL whose path it might
 * split differently (whitespace or control characters, `;` in the last segment) is kept, since keeping an entry the
 * evaluator ignores changes nothing.
 */
export function isStaticAssetUrl(url: string): boolean {
  if (url !== url.trim() || /[\t\r\n]/.test(url)) return false;
  const match = ABSOLUTE_URL.exec(url);
  if (!match) return false;
  const path = match[1];
  if (path.lastIndexOf(";") > path.lastIndexOf("/")) return false;
  return STATIC_SUFFIXES.some((suffix) => path.endsWith(suffix));
}

function entryUrl(entry: HarEntry): string {
  const url = entry.request?.url;
  return typeof url === "string" ? url : "";
}

/** Trims a parsed HAR log in place, following the rules in the module comment. */
export function trimHarLog(log: { entries: unknown[] }): TrimStats {
  const original = log.entries as HarEntry[];
  let kept = original.filter((entry) => !isStaticAssetUrl(entryUrl(entry)));
  if (kept.length === 0 && original.length > 0) kept = [original[0]];
  let bodiesDropped = 0;
  for (const entry of kept) {
    const content = entry.response?.content;
    if (!content || typeof content.text !== "string") continue;
    const mime = typeof content.mimeType === "string" ? content.mimeType : "";
    if (PARSED_BODY_MIMES.some((parsed) => mime.includes(parsed))) continue;
    delete content.text;
    bodiesDropped++;
  }
  log.entries = kept;
  return { entries: original.length, kept: kept.length, bodiesDropped };
}

/**
 * Rewrites a HAR file in place (atomically, mode 0600) with the trimmed log. Returns null, leaving the file alone, when
 * the file is not a HAR; returns the stats without writing when nothing would change.
 */
export function trimHarFile(path: string): TrimStats | null {
  let doc: { log?: { entries?: unknown } };
  try {
    doc = JSON.parse(readFileSync(path, "utf8")) as typeof doc;
  } catch {
    return null;
  }
  if (!doc.log || !Array.isArray(doc.log.entries)) return null;
  const log = doc.log as { entries: unknown[] };
  const stats = trimHarLog(log);
  if (stats.kept === stats.entries && stats.bodiesDropped === 0) return stats;
  const temp = `${path}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    writeFileSync(temp, JSON.stringify(doc), { flag: "wx", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return stats;
}

/**
 * Trims the run's newest per-run HAR, then copies it onto the canonical trace name (what `materializeHar` does).
 * Trimming is idempotent, so calling this again on a finished run changes nothing.
 */
export function finalizeHar(taskDir: string, traceName: string, onlyFileName?: string): string | null {
  const source = newestHarFile(taskDir, traceName, onlyFileName);
  if (source) trimHarFile(source);
  return materializeHar(taskDir, traceName, onlyFileName);
}
