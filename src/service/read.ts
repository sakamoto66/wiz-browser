/**
 * `browser_read`: compact page reading, element search (`find`), deterministic extraction,
 * list-to-detail drilldown, and Jev Vision Q&A (zero image tokens to host LLM).
 */

import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Driver } from "../browser/driver.ts";
import { CliExit, EXTRACT_PARTIAL, OK } from "../commands/context.ts";
import { writeFileAtomic } from "../core/fs.ts";
import * as extract from "../extract/index.ts";
import type { Collector } from "../scans/collect.ts";
import {
  DEFAULT_MAX_ITEMS,
  type DrilldownResult,
  drilldownScan,
  type FieldJudge,
  HARD_MAX_ITEMS,
  type LinkChooser,
} from "../scans/drilldown.ts";
import { loadMore } from "../scans/more.ts";
import * as session from "../storage/session.ts";
import {
  attachDriver,
  compactElements,
  compactPageText,
  requireActiveSession,
  runSessionOp,
  saveActiveSession,
  throwIfOpAborted,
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
  return [
    ...(res.next_control
      ? [
          `only this page of the list was read: it has a "${res.next_control}" control. For the other pages, call again with more: "${res.next_control}"`,
        ]
      : []),
    ...(res.truncated ? ["truncated at max_items"] : []),
    ...(res.skipped_side ? [`${res.skipped_side} row(s) in side columns were left out`] : []),
  ];
}

async function readDrilldown({ state, sid, driver, input, signal, base }: ReadContext): Promise<ReadResult> {
  if (input.kind && input.kind !== "table") throw new CliExit('mode="drilldown" takes only `kind: "table"`.');
  return await withPolicyRecorder(
    state.log,
    async (policy, recorder) => {
      const more = input.more
        ? loadMore(
            driver,
            policy as unknown as Parameters<typeof loadMore>[1],
            state.plan,
            input.more,
            recorder,
            state.plan.attempt ?? 1,
          )
        : null;
      const maxItems = Math.min(HARD_MAX_ITEMS, Math.max(1, input.max_items ?? DEFAULT_MAX_ITEMS));
      const res = await drilldownScan(
        driver,
        policy as unknown as Collector,
        state.plan,
        {
          match: input.match ?? null,
          linkText: input.link_text ?? null,
          linkChooser: policy as unknown as LinkChooser,
          fields: input.fields ?? null,
          fieldJudge: policy as unknown as FieldJudge,
          tables:
            input.kind === "table"
              ? {
                  within: input.within ?? null,
                  columns: input.columns?.length ? input.columns : null,
                  index: input.table ?? null,
                  rows: input.rows ?? "raw",
                }
              : null,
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
        drilldown: {
          matched: res.matched,
          visited: res.visited,
          // Before the items: a long reply is cut, and the host has to know what was left out.
          notes: drilldownNotes(res),
          items: res.items,
        },
        exit_code: OK,
      };
    },
    { signal, sessionId: sid },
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
    { signal, sessionId: sid },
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
  const state = requireActiveSession(input.session);
  const sid = session.id();
  const mode = input.mode ?? "summary";
  const handler = READ_HANDLERS[mode];
  if (!handler) throw new CliExit(`Unknown read mode: ${mode}`);
  const view = input.read_kinds?.length ? { ...(state.view ?? {}), read: input.read_kinds } : state.view;
  return await runSessionOp(sid, async ({ signal }) => {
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
