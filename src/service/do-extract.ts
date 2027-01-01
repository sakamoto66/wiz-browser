/**
 * Automatic page/table extraction and drilldown TSV saving for `browser_do` (replacing `browser_read`).
 * Writes truncated page text and/or tables to `session.result_dir`, and optionally runs `aux_extract`.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { extractWithAuxLlm, isAuxEnabled } from "../agent/aux-client.ts";
import { ATTEMPT_BUDGET, GOAL_REPORTED, NEEDS_VALUE, STUCK } from "../agent/outcomes.ts";
import type { Driver } from "../browser/driver.ts";
import { writeFileAtomic } from "../core/fs.ts";
import type { Recorder } from "../core/metrics.ts";
import type { Page } from "../core/types.ts";
import * as extract from "../extract/index.ts";
import { coverageNotes } from "../scans/coverage.ts";
import { preview, tableFile } from "../scans/drilldown/table-file.ts";
import type { DrilldownResult } from "../scans/drilldown/types.ts";
import { resultDir, sweepResultDirs } from "../storage/result-files.ts";
import * as session from "../storage/session.ts";
import { saveActiveSession } from "./runtime.ts";
import type { DoDrilldownResult, DoPageExtractResult } from "./types.ts";

const PAGE_TRUNCATE_THRESHOLD = 4000;
/** The outcomes after which the page is saved in full. */
export const EXTRACT_OUTCOMES = new Set<string>([GOAL_REPORTED, NEEDS_VALUE, STUCK, ATTEMPT_BUDGET]);
const PREVIEW_CHARS = 1200;
const FULL_TEXT_EXPR = String.raw`(() => (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").trim())()`;

/** Enabled by default; set `WIZ_BROWSER_PAGE_EXTRACT=0` to disable automatic page/table extraction. */
export function isAutoPageExtractEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.WIZ_BROWSER_PAGE_EXTRACT ?? "").trim().toLowerCase();
  return flag !== "0" && flag !== "false";
}

/** What the observation holds and the text does not: a page's own text has no shadow roots or frames in it. */
function textLeftOut(page: Page, fullText: string): string[] {
  const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
  const known = squash(fullText);
  const regions = Object.values((page.region_texts ?? {}) as Record<string, string>).flatMap((text) =>
    text.split("\n"),
  );
  const frames = String(page.text ?? "")
    .split(/(?:^|\n)(?=\[frame \d+\] )/)
    .filter((block) => /^\[frame \d+\] /.test(block));
  return [...regions, ...frames].filter((part) => !known.includes(squash(part)));
}

function ensureResultDir(sid: string, state: session.State): string {
  if (!state.result_dir) sweepResultDirs(session.active().map(([, open]) => open));
  const dir = resultDir(state);
  saveActiveSession(sid, state);
  return dir;
}

/** Saves an AgentResult's drilldown items as a TSV in `session.result_dir` and returns the compact summary. */
export function saveDoDrilldown(
  sid: string,
  state: session.State,
  res: DrilldownResult,
  withFields = false,
): DoDrilldownResult {
  const dir = ensureResultDir(sid, state);
  const path = join(dir, `drilldown-${readdirSync(dir).length + 1}.tsv`);
  const file = tableFile(res.items, withFields);
  writeFileAtomic(path, `${file.lines.join("\n")}\n`, { mode: 0o600 });
  const { shown, whole } = preview(file.lines);
  const count = file.lines.length - 1;
  const control = res.next_control;
  const notes = [
    ...(control ? [`only part of the list was read: it has a "${control}" control`] : []),
    ...coverageNotes(res.coverage),
    ...(res.skipped_side ? [`${res.skipped_side} row(s) in side columns were left out`] : []),
    whole
      ? `all ${count} row(s) are in preview`
      : `preview holds ${shown.length} of ${count} rows: search the file for the rest instead of reading all of it`,
    ...(file.withoutRows ? [`${file.withoutRows} page(s) had no table rows`] : []),
    ...(file.partial ? [`${file.partial} page(s) were not read whole`] : []),
  ];
  return {
    matched: res.matched,
    visited: res.visited,
    notes,
    file: path,
    columns: file.columns,
    lines: count,
    preview: shown,
  };
}

/** Deterministically extracts full page text and/or tables to `session.result_dir`, plus optional `aux_extract`. */
export async function buildDeterministicPageExtract(
  sid: string,
  state: session.State,
  driver: Driver,
  page: Page,
  aux?: {
    goal: string;
    recorder: Recorder;
    signal?: AbortSignal;
    fetchFn?: typeof fetch;
    aux?: string;
    auxVision?: string;
  },
): Promise<{ page_extract?: DoPageExtractResult; extracted?: string }> {
  const rawText = typeof page?.text === "string" ? page.text.trim() : "";
  const partialRegions = (page?.regions ?? []).some(
    (r: { shown_chars?: number; text_chars?: number }) => Number(r.shown_chars) < Number(r.text_chars),
  );
  const truncated = rawText.length > PAGE_TRUNCATE_THRESHOLD || partialRegions;

  let tableFormatted = "";
  let tableRows = 0;
  try {
    const rawTable = (await driver.evaluate(extract.expression("table", null))) as extract.Raw;
    const built = extract.build("table", rawTable, {
      within: null,
      columns: null,
      index: null,
      rows: "raw",
      expectCount: null,
    });
    if (built.count > 0) {
      tableRows = built.count;
      tableFormatted = extract.format(built, "markdown");
    }
  } catch {
    // Ignore evaluation errors on pages without accessible tables.
  }

  if (!truncated && !tableFormatted) return {};

  let fullText = rawText;
  if (truncated) {
    try {
      const bodyText = await driver.evaluate(FULL_TEXT_EXPR);
      if (typeof bodyText === "string" && bodyText.trim().length > fullText.length) {
        fullText = bodyText.trim();
      } else {
        const rawFull = (await driver.evaluate(extract.expression("text", null))) as extract.Raw;
        const builtText = extract.build("text", rawFull, {
          within: null,
          columns: null,
          index: null,
          rows: "raw",
          expectCount: null,
        });
        const extracted = extract.format(builtText, "markdown").trim();
        if (extracted.length > fullText.length) fullText = extracted;
      }
    } catch {
      // Keep rawText.
    }
    fullText = [fullText, ...textLeftOut(page, fullText)].join("\n");
  }

  const dir = ensureResultDir(sid, state);
  const idx = readdirSync(dir).length + 1;
  const notes: string[] = [];
  let file: string | undefined;
  let tables_file: string | undefined;

  if (truncated && fullText) {
    file = join(dir, `page-text-${idx}.txt`);
    writeFileAtomic(file, `${fullText}\n`, { mode: 0o600 });
    notes.push(`full page text (${fullText.length} chars) saved to file`);
  }
  if (tableFormatted) {
    tables_file = join(dir, `page-tables-${idx}.md`);
    writeFileAtomic(tables_file, `${tableFormatted}\n`, { mode: 0o600 });
    notes.push(`${tableRows} table row(s) saved to tables_file`);
  }
  const sourcePreview = tableFormatted || fullText;
  const snippet =
    sourcePreview.length > PREVIEW_CHARS ? `${sourcePreview.slice(0, PREVIEW_CHARS)}\n...(truncated)` : sourcePreview;

  const page_extract: DoPageExtractResult = {
    ...(file ? { file } : {}),
    ...(tables_file ? { tables_file } : {}),
    ...(tableRows ? { table_rows: tableRows } : {}),
    preview: snippet,
    notes,
  };

  let extracted: string | undefined;
  if (aux && isAuxEnabled(aux)) {
    const joined = [tableFormatted ? `[TABLES]\n${tableFormatted}` : "", fullText ? `[PAGE TEXT]\n${fullText}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const MAX_AUX_CHARS = 45_000;
    const combined =
      joined.length <= MAX_AUX_CHARS
        ? joined
        : `${joined.slice(0, 22_500)}\n\n...(middle omitted)...\n\n${joined.slice(-22_500)}`;
    const out = await extractWithAuxLlm(aux.goal, combined, aux.recorder, {
      aux: aux.aux,
      auxVision: aux.auxVision,
      signal: aux.signal,
      fetchFn: aux.fetchFn,
    });
    if (out) extracted = `[page_extract]\n\n${out}`;
  }
  return { page_extract, ...(extracted ? { extracted } : {}) };
}
