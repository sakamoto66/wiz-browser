/** Training manifest: append-only `manifest.jsonl` lines (one per Playbook) with legacy `manifest.json` migration. */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ManifestEntry {
  path: string;
  sha256: string;
  outcome: "first_ok" | "oracle_ok";
  facts_count: number;
}

/** One Playbook's training provenance, stored as a single `manifest.jsonl` line. */
interface ManifestLine extends ManifestEntry {
  id: string;
  commit: string;
  agent: string;
  model: string | null;
  facts_enabled: boolean;
}

/** Latest-per-id view derived from `manifest.jsonl` lines (failed runs write no line, so they are not counted here). */
export interface TrainManifest {
  counts: { first_ok: number; oracle_ok: number };
  playbooks: Record<string, ManifestEntry>;
}

function isManifestLine(value: unknown): value is ManifestLine {
  if (typeof value !== "object" || value === null) return false;
  const line = value as ManifestLine;
  return (
    typeof line.id === "string" &&
    typeof line.path === "string" &&
    typeof line.sha256 === "string" &&
    (line.outcome === "first_ok" || line.outcome === "oracle_ok") &&
    typeof line.facts_count === "number"
  );
}

function sameManifestLine(a: ManifestLine, b: ManifestLine): boolean {
  return (
    a.id === b.id &&
    a.path === b.path &&
    a.sha256 === b.sha256 &&
    a.outcome === b.outcome &&
    a.facts_count === b.facts_count &&
    a.commit === b.commit &&
    a.agent === b.agent &&
    a.model === b.model &&
    a.facts_enabled === b.facts_enabled
  );
}

/** Reads every `manifest.jsonl` line in order, preceded by any legacy `manifest.json` entries (pre-JSONL format). */
function readManifestLines(playbooksOut: string): ManifestLine[] {
  const lines: ManifestLine[] = [];
  const legacyFile = join(playbooksOut, "manifest.json");
  if (existsSync(legacyFile)) {
    try {
      const parsed = JSON.parse(readFileSync(legacyFile, "utf8")) as {
        commit?: string;
        agent?: string;
        model?: string | null;
        facts_enabled?: boolean;
        playbooks?: Record<string, ManifestEntry>;
      };
      if (parsed.playbooks && typeof parsed.playbooks === "object") {
        for (const id of Object.keys(parsed.playbooks).sort()) {
          lines.push({
            id,
            ...parsed.playbooks[id],
            commit: parsed.commit ?? "",
            agent: parsed.agent ?? "",
            model: parsed.model ?? null,
            facts_enabled: parsed.facts_enabled ?? false,
          });
        }
      }
    } catch {
      // Ignore a corrupted legacy manifest; the JSONL lines below are still authoritative.
    }
  }
  const file = join(playbooksOut, "manifest.jsonl");
  if (existsSync(file)) {
    for (const raw of readFileSync(file, "utf8").split("\n")) {
      if (!raw.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isManifestLine(parsed)) lines.push(parsed);
      } catch {
        // Skip a corrupted line rather than discarding the whole manifest.
      }
    }
  }
  return lines;
}

/**
 * Appends new training outcomes to `playbooksOut/manifest.jsonl` (one line per Playbook) and returns the
 * latest-per-id view. Append-only writes, together with `merge=union` in `.gitattributes`, keep training
 * runs from parallel branches mergeable; a retrained Playbook appends a newer line that supersedes earlier ones.
 */
export function mergeManifest(
  playbooksOut: string,
  update: {
    commit: string;
    agent: string;
    model: string | null;
    factsEnabled: boolean;
    entries: Record<string, ManifestEntry>;
  },
): TrainManifest {
  const existing = readManifestLines(playbooksOut);
  const fresh: ManifestLine[] = [];
  for (const id of Object.keys(update.entries).sort()) {
    const line: ManifestLine = {
      id,
      ...update.entries[id],
      commit: update.commit,
      agent: update.agent,
      model: update.model,
      facts_enabled: update.factsEnabled,
    };
    if (!existing.some((one) => sameManifestLine(one, line))) fresh.push(line);
  }
  const file = join(playbooksOut, "manifest.jsonl");
  // Materialize legacy `manifest.json` entries into the JSONL on first write so no entry is lost.
  const toWrite = !existsSync(file) && existing.length > 0 ? [...existing, ...fresh] : fresh;
  if (toWrite.length > 0) {
    mkdirSync(playbooksOut, { recursive: true });
    let prefix = "";
    if (existsSync(file)) {
      const content = readFileSync(file, "utf8");
      if (content && !content.endsWith("\n")) prefix = "\n";
    }
    appendFileSync(file, `${prefix}${toWrite.map((line) => JSON.stringify(line)).join("\n")}\n`);
  }
  const byId = new Map<string, ManifestEntry>();
  for (const line of [...existing, ...fresh]) {
    byId.set(line.id, {
      path: line.path,
      sha256: line.sha256,
      outcome: line.outcome,
      facts_count: line.facts_count,
    });
  }
  const playbooks: Record<string, ManifestEntry> = {};
  let firstOk = 0;
  let oracleOk = 0;
  for (const id of [...byId.keys()].sort()) {
    const entry = byId.get(id) as ManifestEntry;
    playbooks[id] = entry;
    if (entry.outcome === "first_ok") firstOk += 1;
    else oracleOk += 1;
  }
  return { counts: { first_ok: firstOk, oracle_ok: oracleOk }, playbooks };
}
