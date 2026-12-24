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

/**
 * Copies the newest per-run HAR atomically (mode 0600) onto the canonical trace name the external evaluator expects.
 * The newest wins even when an older session closes late: that is the run the task was last driven by.
 */
export function materializeHar(taskDir: string, traceName: string): string | null {
  const source = newestHarFile(taskDir, traceName);
  if (!source) return null;
  const canonical = join(taskDir, traceName);
  if (source !== canonical) {
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    const temp = `${canonical}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
    try {
      writeFileSync(temp, readFileSync(source), { flag: "wx", mode: 0o600 });
      renameSync(temp, canonical);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  } else {
    chmodSync(canonical, 0o600);
  }
  return canonical;
}
