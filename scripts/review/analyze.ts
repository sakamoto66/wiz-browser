/**
 * analyze step: one read-only LLM call per chunk, sequentially.
 * Chunk failures never fail the step; they are recorded as
 * failed/invalid so publish can still post the review with the rest.
 * Fork and Dependabot PRs never call the model (zero calls by construction).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { sanitizeFindings, sanitizeRisk } from "./findings.ts";
import { callLlm, DEFAULT_MODEL, type TokenUsage } from "./llm.ts";
import { type PreparePacket, type ReviewChunk, reviewWorkdir, workFile } from "./prepare.ts";
import { buildChunkPrompt, buildRepairPrompt } from "./prompts.ts";
import type { ReviewFinding } from "./state.ts";

export const ANALYZE_DEADLINE_MS = 10 * 60_000;

export type ChunkStatus = "ok" | "invalid" | "failed" | "skipped";

export interface PerspectiveCheck {
  perspective: string;
  note: string;
}

export interface FindingResolution {
  fingerprint: string;
  resolved: boolean;
  note?: string;
}

export interface ChunkResult {
  chunkId: string;
  status: ChunkStatus;
  aiRisk?: string;
  findings: ReviewFinding[];
  /** Per-finding resolution claims (verify_only chunks); absence means unresolved. */
  resolutions: FindingResolution[];
  droppedBlockers: number;
  /** Chunk files the dropped blockers are attributed to (for per-file persistence). */
  droppedFiles: string[];
  dropped: number;
  perspectivesChecked: PerspectiveCheck[];
  usage?: TokenUsage;
  error?: string;
}

export interface AnalyzeDeps {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  deadlineMs?: number;
  callTimeoutMs?: number;
}

interface ParsedReply {
  aiRisk: string;
  findingsRaw: unknown;
  perspectivesChecked: PerspectiveCheck[];
  resolutions: FindingResolution[];
}

function parseJsonReply(text: string): unknown {
  let jsonText = text.trim();
  if (jsonText.startsWith("```")) {
    jsonText = jsonText.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("response is not JSON");
    parsed = JSON.parse(match[0]);
  }
  return parsed;
}

/** What a reply that failed validation already said: the repair reply must not be able to lose it. */
function salvageReply(text: string): { findings?: unknown; resolutions: FindingResolution[] } {
  try {
    const parsed = parseJsonReply(text) as { findings?: unknown; resolutions?: unknown } | null;
    return { findings: parsed?.findings, resolutions: parseResolutions(parsed?.resolutions) };
  } catch {
    return { resolutions: [] };
  }
}

function parseResolutions(raw: unknown): FindingResolution[] {
  const resolutions: FindingResolution[] = [];
  if (!Array.isArray(raw)) return resolutions;
  for (const entry of raw) {
    if (entry && typeof entry === "object" && "fingerprint" in entry) {
      const e = entry as { fingerprint: unknown; resolved?: unknown; note?: unknown };
      if (typeof e.fingerprint === "string" && e.fingerprint) {
        resolutions.push({
          fingerprint: e.fingerprint,
          resolved: e.resolved === true,
          note: typeof e.note === "string" ? e.note.slice(0, 200) : undefined,
        });
      }
    }
  }
  return resolutions;
}

function parseReply(text: string, chunk: ReviewChunk): ParsedReply {
  const parsed = parseJsonReply(text);
  if (!parsed || typeof parsed !== "object") throw new Error("response is not a JSON object");
  const obj = parsed as {
    ai_risk?: unknown;
    findings?: unknown;
    perspectivesChecked?: unknown;
    resolutions?: unknown;
  };
  if (!Array.isArray(obj.findings)) throw new Error("findings is not an array");

  const checked: PerspectiveCheck[] = [];
  if (Array.isArray(obj.perspectivesChecked)) {
    for (const entry of obj.perspectivesChecked) {
      if (typeof entry === "string") checked.push({ perspective: entry, note: "" });
      else if (entry && typeof entry === "object" && "perspective" in entry) {
        const e = entry as { perspective: unknown; note?: unknown };
        checked.push({
          perspective: String(e.perspective),
          note: typeof e.note === "string" ? e.note.slice(0, 200) : "",
        });
      }
    }
  }
  const checkedNames = new Set(checked.map((c) => c.perspective));
  const missing = chunk.perspectives.filter((p) => !checkedNames.has(p));
  if (missing.length > 0) {
    throw new Error(`perspectivesChecked missing: ${missing.join(", ")}`);
  }
  return {
    aiRisk: sanitizeRisk(obj.ai_risk),
    findingsRaw: obj.findings,
    perspectivesChecked: checked,
    resolutions: parseResolutions(obj.resolutions),
  };
}

/** Diff headers sometimes leak in ("a/src/..." or "./src/..."); only those earn a remap. */
function normalizeFindingFile(file: string): string {
  return file.replace(/^\.\//, "").replace(/^a\//, "");
}

interface FinalizedChunk {
  status: "ok" | "invalid";
  findings: ReviewFinding[];
  droppedBlockers: number;
  dropped: number;
  droppedFiles: string[];
  outOfChunkBlockers: number;
}

/**
 * A chunk is `invalid` (never coverage) when a P0/P1 was dropped during
 * sanitisation or points at a file outside the chunk: silently keeping it
 * `ok` would let a later re-run auto-merge with the blocker forgotten.
 */
function finalizeFindings(chunk: ReviewChunk, raw: unknown): FinalizedChunk {
  const { findings, droppedBlockers, droppedBlockerFiles, dropped } = sanitizeFindings(raw);
  const chunkFiles = new Set(chunk.files);
  let extraDropped = dropped;
  let outOfChunkBlockers = 0;
  const remapped: ReviewFinding[] = [];
  for (const finding of findings) {
    const normalized = normalizeFindingFile(finding.file);
    if (chunkFiles.has(normalized)) {
      remapped.push(normalized === finding.file ? finding : { ...finding, file: normalized });
    } else if (finding.severity === "P0" || finding.severity === "P1") {
      outOfChunkBlockers += 1;
      remapped.push(finding);
    } else {
      extraDropped += 1;
    }
  }
  // Attribute dropped blockers to files: the named file when it is in the
  // chunk, otherwise every chunk file (fail-safe ambiguity).
  const droppedFiles: string[] = [];
  for (const file of droppedBlockerFiles) {
    const normalized = normalizeFindingFile(file);
    if (chunkFiles.has(normalized)) droppedFiles.push(normalized);
    else droppedFiles.push(...chunk.files);
  }
  if (outOfChunkBlockers > 0) droppedFiles.push(...chunk.files);
  const invalid = droppedBlockers > 0 || outOfChunkBlockers > 0;
  return {
    status: invalid ? "invalid" : "ok",
    findings: remapped,
    droppedBlockers: droppedBlockers + outOfChunkBlockers,
    dropped: extraDropped,
    droppedFiles,
    outOfChunkBlockers,
  };
}

async function analyzeChunk(
  chunk: ReviewChunk,
  deps: Required<Pick<AnalyzeDeps, "apiKey" | "model">> & AnalyzeDeps,
): Promise<ChunkResult> {
  const { system, user } = buildChunkPrompt(chunk);
  const call = (u: string) =>
    callLlm({
      apiKey: deps.apiKey,
      model: deps.model,
      system,
      user: u,
      fetchImpl: deps.fetchImpl,
      timeoutMs: deps.callTimeoutMs,
    });

  let reply: Awaited<ReturnType<typeof call>>;
  try {
    reply = await call(user);
  } catch (error) {
    return failed(chunk, error);
  }

  try {
    const parsed = parseReply(reply.text, chunk);
    const finalized = finalizeFindings(chunk, parsed.findingsRaw);
    return {
      chunkId: chunk.id,
      status: finalized.status,
      aiRisk: parsed.aiRisk,
      findings: finalized.findings,
      resolutions: parsed.resolutions,
      droppedBlockers: finalized.droppedBlockers,
      droppedFiles: finalized.droppedFiles,
      dropped: finalized.dropped,
      perspectivesChecked: parsed.perspectivesChecked,
      usage: reply.usage,
      ...(finalized.outOfChunkBlockers > 0
        ? { error: `P0/P1 finding outside chunk files: ${finalized.outOfChunkBlockers}` }
        : {}),
    };
  } catch (firstError) {
    // One repair call with the validation error and the raw reply attached.
    const message = firstError instanceof Error ? firstError.message : String(firstError);
    try {
      const repaired = await call(
        `${user}\n\n--- 修復依頼 ---\n${buildRepairPrompt(reply.text, message, chunk.perspectives)}`,
      );
      const parsed = parseReply(repaired.text, chunk);
      const finalized = finalizeFindings(chunk, parsed.findingsRaw);
      const salvaged = salvageReply(reply.text);
      const first = finalizeFindings(chunk, salvaged.findings);
      // A readable blocker of the first reply survives unless the repair reports the same one in the same
      // file (same text, or same line when reworded). A path outside the chunk may be corrected. An unreadable one (missing fields) stays counted as
      // dropped: a repaired finding cannot be matched to it, so none can stand in for it.
      const isBlocker = (f: ReviewFinding) => f.severity !== "P2";
      const missing = first.findings.filter(
        (f) =>
          isBlocker(f) &&
          !finalized.findings.some(
            (g) =>
              isBlocker(g) &&
              (g.file === f.file
                ? g.summary === f.summary || (f.line !== undefined && g.line === f.line)
                : !chunk.files.includes(f.file) && g.summary === f.summary),
          ),
      );
      // Out-of-chunk blockers are already among the readable ones.
      const unreadable = first.droppedBlockers - first.outOfChunkBlockers;
      const lost = missing.length > 0 || unreadable > 0;
      return {
        chunkId: chunk.id,
        status: lost && first.status === "invalid" ? "invalid" : finalized.status,
        aiRisk: parsed.aiRisk,
        findings: [...finalized.findings, ...missing],
        resolutions: [...parsed.resolutions, ...salvaged.resolutions.filter((r) => !r.resolved)],
        droppedBlockers: lost ? Math.max(finalized.droppedBlockers, first.droppedBlockers) : finalized.droppedBlockers,
        droppedFiles: lost ? [...finalized.droppedFiles, ...first.droppedFiles] : finalized.droppedFiles,
        dropped: finalized.dropped,
        perspectivesChecked: parsed.perspectivesChecked,
        usage: addUsage(reply.usage, repaired.usage),
        ...(finalized.outOfChunkBlockers > 0
          ? { error: `P0/P1 finding outside chunk files: ${finalized.outOfChunkBlockers}` }
          : {}),
      };
    } catch {
      const first = finalizeFindings(chunk, salvageReply(reply.text).findings);
      return {
        chunkId: chunk.id,
        status: "invalid",
        findings: first.findings,
        resolutions: [],
        droppedBlockers: first.droppedBlockers,
        droppedFiles: first.droppedFiles,
        dropped: first.dropped,
        perspectivesChecked: [],
        usage: reply.usage,
        error: message,
      };
    }
  }
}

function addUsage(a?: TokenUsage, b?: TokenUsage): TokenUsage | undefined {
  if (!a && !b) return undefined;
  return {
    promptTokens: (a?.promptTokens ?? 0) + (b?.promptTokens ?? 0),
    completionTokens: (a?.completionTokens ?? 0) + (b?.completionTokens ?? 0),
    totalTokens: (a?.totalTokens ?? 0) + (b?.totalTokens ?? 0),
  };
}

function failed(chunk: ReviewChunk, error: unknown): ChunkResult {
  return {
    chunkId: chunk.id,
    status: "failed",
    findings: [],
    resolutions: [],
    droppedBlockers: 0,
    droppedFiles: [],
    dropped: 0,
    perspectivesChecked: [],
    error: error instanceof Error ? error.message.slice(0, 300) : String(error),
  };
}

export async function analyzePacket(packet: PreparePacket, deps: AnalyzeDeps = {}): Promise<ChunkResult[]> {
  if (!packet.aiEnabled) return [];
  const apiKey = deps.apiKey ?? process.env.OPENROUTER_API_KEY ?? "";
  if (!apiKey) {
    return packet.chunks.map((c) => ({
      ...failed(c, new Error("OPENROUTER_API_KEY is not set")),
      status: "failed" as const,
    }));
  }
  const model = deps.model ?? process.env.OPENROUTER_MODEL ?? DEFAULT_MODEL;
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.deadlineMs ?? Number(process.env.ANALYZE_DEADLINE_MS ?? ANALYZE_DEADLINE_MS));

  const results: ChunkResult[] = [];
  for (const chunk of packet.chunks) {
    if (now() > deadline) {
      results.push(failed(chunk, new Error("analyze deadline exceeded")));
      continue;
    }
    results.push(await analyzeChunk(chunk, { ...deps, apiKey, model }));
  }
  return results;
}

function readPacket(): PreparePacket | null {
  const path = workFile("prepare.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PreparePacket;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const packet = readPacket();
  const results = packet ? await analyzePacket(packet) : [];
  mkdirSync(reviewWorkdir(), { recursive: true });
  writeFileSync(workFile("results.json"), JSON.stringify({ results }, null, 2));
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  process.stdout.write(`analyze: ${JSON.stringify(counts)}\n`);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error: unknown) => {
    process.stderr.write(`analyze failed to run: ${error instanceof Error ? error.message : String(error)}\n`);
    // Exit 0 by design: publish (if: always()) still posts the review.
  });
}
