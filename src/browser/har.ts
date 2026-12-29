/**
 * HAR recording on the session's own connection (Playwright). A recording lasts as long as its connection, so each one
 * is added to the file's earlier entries: the research CLI connects once per command, and a session may reconnect.
 */

import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { BrowserContext } from "playwright-core";

export interface HarDocument {
  log: {
    version: string;
    entries: {
      request: {
        method: string;
        url: string;
        headers: { name: string; value: string }[];
        postData?: { text?: string };
      };
      response: { status: number; headers: { name: string; value: string }[]; content: { text?: string } };
    }[];
  };
}

export interface HarResult {
  entries: number;
  error?: string;
}

const partOf = (path: string) => `${path}.part-${process.pid}`;

/** The path endings of files a page loads to look and behave: scripts, styles, images and fonts. */
export const STATIC_SUFFIXES = [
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

// http(s) and ws only: a branded Chrome also asks its own extensions for files.
const NETWORK_URL = /^(https?|wss?):/;
/** The same without static files. A path with `;` is kept: what it ends with is not certain. */
export const WITHOUT_STATIC_URL = new RegExp(
  `^(?!(?:https?|wss?):\\/\\/[^/?#]*\\/[^?#;]*(?:${STATIC_SUFFIXES.map((s) => `\\${s}`).join("|")})(?:[?#]|$))(?:https?|wss?):`,
);

function read(path: string): HarDocument | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as HarDocument;
  } catch {
    return null;
  }
}

/** How many requests the file holds. */
export function recordedEntries(path: string): number {
  return read(path)?.log.entries.length ?? 0;
}

export async function startHar(context: BrowserContext, path: string, skipStatic = false): Promise<void> {
  const urlFilter = skipStatic ? WITHOUT_STATIC_URL : NETWORK_URL;
  await context.tracing.startHar(partOf(path), { content: "embed", urlFilter });
}

const STOP_HAR_TIMEOUT_MS = 20_000;

/** Bounds teardown I/O so a wedged CDP/Playwright call cannot hang session close indefinitely. */
export function settleWithin(work: Promise<unknown> | undefined, ms = 10_000): Promise<void> {
  if (!work) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.catch(() => {}),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  }) as Promise<void>;
}

/** Writes what was recorded since startHar. A browser that is gone has nothing left to give. */
export async function stopHar(
  context: BrowserContext,
  path: string,
  timeoutMs = STOP_HAR_TIMEOUT_MS,
): Promise<HarResult> {
  const part = partOf(path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      context.tracing.stopHar(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`stopHar timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    const added = read(part);
    if (!added) throw new Error("No HAR was written");
    const earlier = read(path);
    if (earlier) added.log.entries = [...earlier.log.entries, ...added.log.entries];
    writeFileSync(part, JSON.stringify(added));
    chmodSync(part, 0o600); // It holds cookies and form values.
    renameSync(part, path);
    return { entries: added.log.entries.length };
  } catch (error) {
    rmSync(part, { force: true });
    return { entries: recordedEntries(path), error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
