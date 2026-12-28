/** Per-run HAR files for WebArena tasks: unique names while recording, canonical name for the external evaluator. */

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

function stemAndExt(traceName: string): { stem: string; ext: string } {
  const ext = extname(traceName);
  return { stem: ext ? traceName.slice(0, -ext.length) : traceName, ext };
}

function uniqueStamp(date = new Date()): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
    `-${pad(date.getUTCMilliseconds(), 3)}`
  );
}

/** A fresh HAR path in the task folder, unique to this run so a late flush can never overwrite another run's file. */
export function uniqueHarPath(taskDir: string, traceName: string): string {
  const { stem, ext } = stemAndExt(traceName);
  return join(taskDir, `${stem}-${uniqueStamp()}-${randomBytes(3).toString("hex")}${ext}`);
}

/** Extracts a lexicographically comparable start timestamp key (YYYYMMDDHHMMSSmmm) from a per-run filename. */
function startStampKey(name: string, stem: string): string {
  const tail = name.slice(stem.length + 1);
  const match = /^(\d{8})[T-](\d{6})(?:-(\d{3})(?=-|\.|$))?/.exec(tail);
  return match ? `${match[1]}${match[2]}${match[3] ?? "000"}` : "";
}

/** The newest HAR file in the task folder (per-run files win over the canonical fallback), or null. */
export function newestHarFile(taskDir: string, traceName: string): string | null {
  const { stem, ext } = stemAndExt(traceName);
  let names: string[];
  try {
    names = readdirSync(taskDir);
  } catch {
    return null;
  }
  let best: { path: string; startKey: string; mtimeMs: number } | null = null;
  for (const name of names) {
    if (name === traceName || !name.startsWith(`${stem}-`) || !name.endsWith(ext)) continue;
    if (/\.tmp-\d+(?:-[0-9a-f]+)?$/.test(name)) continue;
    const startKey = startStampKey(name, stem);
    if (!startKey) continue;
    const path = join(taskDir, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const mtimeMs = stat.mtimeMs;
    if (
      !best ||
      startKey > best.startKey ||
      (startKey === best.startKey &&
        (mtimeMs > best.mtimeMs || (mtimeMs === best.mtimeMs && name > basename(best.path))))
    ) {
      best = { path, startKey, mtimeMs };
    }
  }
  if (best) return best.path;
  const canonical = join(taskDir, traceName);
  return statSync(canonical, { throwIfNoEntry: false })?.isFile() ? canonical : null;
}

const RUN_SESSIONS_FILE = ".har-sessions.json";

interface HarRunManifest {
  run_id: string;
  files: string[];
}

interface HarDocument {
  log?: {
    entries?: unknown[];
    pages?: unknown[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Records a per-run HAR file as part of `runId` inside `taskDir`, so multiple sessions opened within the
 * same task execution can be merged into the canonical HAR without merging HARs from older runs.
 */
export function recordRunHarFile(taskDir: string, runId: string, harPath: string): void {
  const manifestPath = join(taskDir, RUN_SESSIONS_FILE);
  const name = basename(harPath);
  let manifest: HarRunManifest = { run_id: runId, files: [] };
  try {
    const existing = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<HarRunManifest>;
    if (existing.run_id === runId && Array.isArray(existing.files)) {
      manifest = { run_id: runId, files: existing.files.filter((f): f is string => typeof f === "string") };
    }
  } catch {
    // Missing or corrupt manifest: start fresh for this run.
  }
  if (!manifest.files.includes(name)) manifest.files.push(name);
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const temp = `${manifestPath}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    writeFileSync(temp, `${JSON.stringify(manifest)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temp, manifestPath);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Returns the ordered HAR file paths belonging to the active run when the newest per-run HAR belongs to a
 * recorded multi-session run; otherwise returns `[newest]` (or `[]` if none exist).
 */
export function activeRunHarFiles(taskDir: string, traceName: string): string[] {
  const newest = newestHarFile(taskDir, traceName);
  if (!newest) return [];
  const newestName = basename(newest);
  if (newestName === traceName) return [newest];
  try {
    const manifest = JSON.parse(readFileSync(join(taskDir, RUN_SESSIONS_FILE), "utf8")) as Partial<HarRunManifest>;
    if (Array.isArray(manifest.files) && manifest.files.includes(newestName)) {
      const paths = manifest.files
        .filter((name): name is string => typeof name === "string" && name !== traceName && !name.includes("/"))
        .map((name) => join(taskDir, name))
        .filter((p) => statSync(p, { throwIfNoEntry: false })?.isFile());
      if (paths.length >= 2) return paths;
    }
  } catch {
    // No manifest: single-HAR fallback.
  }
  return [newest];
}

function mergeHarJson(paths: string[]): string | null {
  let base: HarDocument | null = null;
  const entries: unknown[] = [];
  const pages: unknown[] = [];
  const seenPageIds = new Set<string>();
  for (const path of paths) {
    let doc: HarDocument;
    try {
      doc = JSON.parse(readFileSync(path, "utf8")) as HarDocument;
    } catch {
      continue;
    }
    if (!doc.log || !Array.isArray(doc.log.entries)) continue;
    if (!base) base = doc;
    entries.push(...doc.log.entries);
    if (Array.isArray(doc.log.pages)) {
      for (const page of doc.log.pages) {
        const id = typeof (page as { id?: unknown })?.id === "string" ? (page as { id: string }).id : null;
        if (id && seenPageIds.has(id)) continue;
        if (id) seenPageIds.add(id);
        pages.push(page);
      }
    }
  }
  if (!base?.log) return null;
  const merged: HarDocument = {
    ...base,
    log: {
      ...base.log,
      ...(pages.length ? { pages } : {}),
      entries,
    },
  };
  return JSON.stringify(merged);
}

/**
 * Returns the HAR path to display in reports: the canonical merged HAR when the active run spans
 * multiple sessions and the canonical file exists; otherwise the newest per-run HAR.
 */
export function displayHarFile(taskDir: string, traceName: string): string | null {
  const sources = activeRunHarFiles(taskDir, traceName);
  if (sources.length >= 2) {
    const canonical = join(taskDir, traceName);
    if (statSync(canonical, { throwIfNoEntry: false })?.isFile()) return canonical;
  }
  return newestHarFile(taskDir, traceName);
}

/**
 * Copies the newest per-run HAR (or merges all HARs recorded for the same active multi-session run) atomically
 * (mode 0600) onto the canonical trace name the external evaluator expects.
 */
export function materializeHar(taskDir: string, traceName: string): string | null {
  const sources = activeRunHarFiles(taskDir, traceName);
  if (sources.length === 0) return null;
  const canonical = join(taskDir, traceName);
  if (sources.length === 1 && sources[0] === canonical) {
    chmodSync(canonical, 0o600);
    return canonical;
  }
  const payload = sources.length >= 2 ? mergeHarJson(sources) : null;
  const data = payload ?? readFileSync(sources[sources.length - 1]);
  mkdirSync(taskDir, { recursive: true, mode: 0o700 });
  const temp = `${canonical}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
    renameSync(temp, canonical);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return canonical;
}
