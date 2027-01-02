/**
 * `browser_read`: compact page reading, element search (`find`), deterministic extraction,
 * list-to-detail drilldown, and Jev Vision Q&A (zero image tokens to host LLM).
 */

import { mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Attempt } from "../agent/attempt.ts";
import { PressGate, PressLedger } from "../agent/press-gate.ts";
import { scanPressGate } from "../agent/press-scan.ts";
import type { Driver } from "../browser/driver.ts";
import { CliExit, EXTRACT_PARTIAL, OK } from "../commands/context.ts";
import { writeFileAtomic } from "../core/fs.ts";
import * as extract from "../extract/index.ts";
import { coverageNotes } from "../scans/coverage.ts";
import { drilldownJudges } from "../scans/drilldown/judges.ts";
import { drilldownLoadMore } from "../scans/drilldown/more.ts";
import { preview, tableFile } from "../scans/drilldown/table-file.ts";
import { DEFAULT_MAX_ITEMS, type DrilldownResult, drilldownScan, HARD_MAX_ITEMS } from "../scans/drilldown.ts";
import { resultDir, sweepResultDirs } from "../storage/result-files.ts";
import * as session from "../storage/session.ts";
import { redactorForState } from "./do-log.ts";
import {
  attachDriver,
  compactElements,
  compactPageText,
  requireActiveSession,
  runSessionOp,
  saveActiveSession,
  savePressLedger,
  savePressUpgrade,
  throwIfOpAborted,
  useSession,
  withPolicyRecorder,
} from "./runtime.ts";
import type { ReadInput, ReadMode, ReadResult } from "./types.ts";

interface ReadContext {
  state: session.State;
  sid: string;
  driver: Driver;
  input: ReadInput;
  signal: AbortSignal;
  base: Pick<ReadResult, "session" | "url" | "title" | "mode">;
}

/** Without this, a host takes the summary for the whole page and scrolls to reach the rest. */
const PARTIAL_TEXT =
  '`text` leaves out parts of this page. `mode="extract"` (kind table, text, fields, list or link) reads the whole page without scrolling.';

function readSummary({ state, base }: ReadContext): ReadResult {
  const partial = (state.page?.regions ?? []).some(
    (r: { shown_chars?: number; text_chars?: number }) => Number(r.shown_chars) < Number(r.text_chars),
  );
  const regions = Array.isArray(state.page?.regions)
    ? state.page.regions.map((r: { key?: string; actions?: number }) => `${r.key ?? "?"}(${r.actions ?? 0})`)
    : undefined;
  return {
    ...base,
    text: compactPageText(state.page),
    ...(regions?.length ? { regions } : {}),
    ...(partial ? { hint: PARTIAL_TEXT } : {}),
    exit_code: OK,
  };
}

function readElements({ state, input, base }: ReadContext): ReadResult {
  const { items, total } = compactElements(state.page, { all: input.all, query: input.query });
  return { ...base, elements: items, total_elements: total, exit_code: OK };
}

async function readExtract({ driver, input, base }: ReadContext): Promise<ReadResult> {
  const kind = input.kind ?? "table";
  const raw = (await driver.evaluate(extract.expression(kind, input.within ?? null))) as extract.Raw;
  const built = extract.build(kind, raw, {
    within: input.within ?? null,
    columns: input.columns?.length ? input.columns : null,
    index: input.table ?? null,
    rows: input.rows ?? "raw",
    expectCount: input.expect_count ?? null,
  });
  const format = input.format ?? "json";
  const formatted = extract.format(built, format);
  let outPath: string | undefined;
  if (input.out) {
    outPath = resolve(input.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileAtomic(outPath, `${formatted}\n`);
  }
  return {
    ...base,
    extraction: {
      result: built.result,
      count: built.count,
      columns: built.columns,
      missing_columns: built.missingColumns,
      notes: built.notes,
      ...(format === "json"
        ? { records: built.records.map((r) => ({ _source: r.source, ...r.values })) }
        : { formatted }),
      ...(outPath ? { out: outPath } : {}),
    },
    exit_code: built.result === "COMPLETE" ? OK : EXTRACT_PARTIAL,
  };
}

/** What this reply does not cover. */
function drilldownNotes(res: DrilldownResult): string[] {
  const control = res.next_control;
  return [
    ...(control
      ? [
          `only part of the list was read: it has a "${control}" control. ` +
            (res.next_is_link ? "Raise max_items (up to 100) to read further" : `Call again with more: "${control}"`),
        ]
      : []),
    ...(res.match && !res.matched
      ? [
          `no row matched: match is judged on each list row's own text, not on its detail page. To search the detail pages, leave match out and search the file`,
        ]
      : []),
    ...coverageNotes(res.coverage),
    ...(res.skipped_side ? [`${res.skipped_side} row(s) in side columns were left out`] : []),
  ];
}

/** The file name the host gave, or the next free default one. */
function resultName(dir: string, out: string | undefined): string {
  if (out === undefined) return `drilldown-${readdirSync(dir).length + 1}.tsv`;
  const name = basename(out);
  if (!name || name === "." || name === "..")
    throw new CliExit('`out` for mode="drilldown" is a file name, such as `rows.tsv`.');
  return name;
}

/**
 * The rows as a file, and only its shape and first lines in the reply, so a long result does not fill the host's
 * context.
 */
function savedDrilldown(path: string, res: DrilldownResult, withFields: boolean) {
  const file = tableFile(res.items, withFields);
  writeFileAtomic(path, `${file.lines.join("\n")}\n`, { mode: 0o600 });
  const { shown, whole } = preview(file.lines);
  const count = file.lines.length - 1;
  return {
    matched: res.matched,
    visited: res.visited,
    notes: [
      ...drilldownNotes(res),
      whole
        ? `all ${count} row(s) are in preview`
        : `preview holds ${shown.length} of ${count} rows: search the file for the rest instead of reading all of it`,
      ...(file.withoutRows ? [`${file.withoutRows} page(s) had no table rows`] : []),
      ...(file.partial ? [`${file.partial} page(s) were not read whole`] : []),
    ],
    file: path,
    columns: file.columns,
    lines: count,
    preview: shown,
  };
}

async function readDrilldown({ state, sid, driver, input, signal, base }: ReadContext): Promise<ReadResult> {
  if (!state.result_dir) sweepResultDirs(session.active().map(([, open]) => open));
  const dir = resultDir(state);
  saveActiveSession(sid, state);
  const path = join(dir, resultName(dir, input.out));
  return await withPolicyRecorder(
    state.log,
    async (policy, recorder) => {
      let more = null;
      if (input.more) {
        // The load-more press goes through the same gate as every other press (section 5).
        const ledger = new PressLedger(state.plan);
        ledger.beginCall();
        const gate = new PressGate({
          ledger,
          save: () => savePressLedger(sid, state),
          saveUpgrade: (seq) => savePressUpgrade(sid, seq),
          watchSent: (cb) => driver.watchSent?.(cb),
        });
        driver.requirePressGate?.();
        const runLike = {
          policy,
          plan: state.plan,
          recorder,
          browser: driver,
          number: state.plan.attempt ?? 1,
          throwIfAborted: () => throwIfOpAborted(signal),
          flushCalls: () => recorder.flushCalls(policy),
        } as unknown as Attempt;
        more = drilldownLoadMore(
          driver,
          policy,
          state.plan,
          input.more,
          recorder,
          state.plan.attempt ?? 1,
          null,
          scanPressGate(runLike, gate),
        );
      }
      const { linkChooser, fieldJudge } = drilldownJudges(policy);
      const maxItems = Math.min(HARD_MAX_ITEMS, Math.max(1, input.max_items ?? DEFAULT_MAX_ITEMS));
      const res = await drilldownScan(
        driver,
        policy,
        state.plan,
        {
          match: input.match ?? null,
          linkText: input.link_text ?? null,
          linkChooser,
          fields: input.fields ?? null,
          fieldJudge,
          // Always read: the rows go to a file, so they cost the host nothing unless it looks.
          tables: {
            within: input.within ?? null,
            columns: input.columns?.length ? input.columns : null,
            index: input.table ?? null,
            rows: input.rows ?? "raw",
          },
          maxItems,
          allowedDomains: state.allowed_domains ?? null,
          loadMore: more,
          attempt: state.plan.attempt ?? 1,
        },
        recorder,
      );
      throwIfOpAborted(signal);
      return {
        ...base,
        drilldown: savedDrilldown(path, res, Boolean(input.fields?.length)),
        exit_code: OK,
      };
    },
    { signal, sessionId: sid, redactor: redactorForState(state) },
  );
}

async function readVisual({ state, sid, driver, input, signal, base }: ReadContext): Promise<ReadResult> {
  if (!input.question?.trim()) throw new CliExit('`question` is required for mode="visual".');
  if (!driver.screenshotJpeg) {
    throw new CliExit("Current browser engine does not support JPEG screenshots for visual queries.");
  }
  const screenshotJpeg = driver.screenshotJpeg.bind(driver);
  const question = input.question.trim();
  return await withPolicyRecorder(
    state.log,
    async (policy, recorder) => {
      if (!policy.askVisual) throw new CliExit("Active policy does not support visual queries.");
      const jpeg = await screenshotJpeg(70);
      throwIfOpAborted(signal);
      const ans = await policy.askVisual(jpeg, question, input.choices);
      throwIfOpAborted(signal);
      recorder.flushCalls(policy);
      const answer = ans.choice !== undefined ? ans.choice : (ans.noul ?? 0) >= 0.5;
      return {
        ...base,
        visual: { answer, confidence: ans.confidence, ...(ans.noul !== undefined ? { noul: ans.noul } : {}) },
        exit_code: OK,
      };
    },
    { signal, sessionId: sid, redactor: redactorForState(state) },
  );
}

const READ_HANDLERS: Record<ReadMode, (ctx: ReadContext) => ReadResult | Promise<ReadResult>> = {
  summary: readSummary,
  elements: readElements,
  extract: readExtract,
  drilldown: readDrilldown,
  visual: readVisual,
};

export async function executeRead(input: ReadInput): Promise<ReadResult> {
  const sid = useSession(input.session);
  const mode = input.mode ?? "summary";
  const handler = READ_HANDLERS[mode];
  if (!handler) throw new CliExit(`Unknown read mode: ${mode}`);
  return await runSessionOp(sid, async ({ signal }) => {
    const state = requireActiveSession(sid);
    const view = input.read_kinds?.length ? { ...(state.view ?? {}), read: input.read_kinds } : state.view;
    const { driver, release } = await attachDriver(state, null, view, sid);
    try {
      throwIfOpAborted(signal);
      state.page = await driver.observe();
      throwIfOpAborted(signal);
      saveActiveSession(sid, state);
      const base = { session: sid, url: String(state.page?.url ?? ""), title: String(state.page?.title ?? ""), mode };
      return await handler({ state, sid, driver, input, signal, base });
    } finally {
      await release();
    }
  });
}
