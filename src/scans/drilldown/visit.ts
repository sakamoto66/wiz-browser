/** Visiting chosen detail links: one failure is recorded and skipped, three in a row stop. */

import type { Driver } from "../../browser/driver.ts";
import { CliExit } from "../../commands/context.ts";
import type { Page } from "../../core/types.ts";
import * as extract from "../../extract/index.ts";
import { detailExtractExpression } from "./detail-extract.ts";
import type { fieldPicker } from "./field-picker.ts";
import type { Detail, DetailTables, DrilldownItem } from "./types.ts";

export type TableOptions = Pick<extract.Options, "within" | "columns" | "index" | "rows">;

/** A matched row's link to visit. */
export interface Visit {
  row: string;
  href: string;
  uncertain: boolean;
}

/** The tables of the page the browser is on. */
async function detailTables(browser: Driver, options: TableOptions): Promise<DetailTables> {
  const raw = (await browser.evaluate(extract.expression("table", options.within))) as extract.Raw;
  const built = extract.build("table", raw, { ...options, expectCount: null });
  return {
    result: built.result,
    ...(built.reason === "stale" ? { stale: true as const } : {}),
    records: built.records.map((record) => record.values),
    ...(built.missingColumns.length ? { missing_columns: built.missingColumns } : {}),
    ...(built.notes.length ? { notes: built.notes } : {}),
  };
}

/** Errors that stop everything: the run was aborted, or the browser is gone. Anything else is one detail's failure. */
export function isFatalVisitError(error: unknown): boolean {
  if (error instanceof CliExit) return true;
  const message = error instanceof Error ? error.message : String(error);
  // A network error (net::ERR_ABORTED on a download, ERR_CONNECTION_CLOSED) is that one page's failure.
  if (/net::ERR_/.test(message)) return false;
  return /abort|disconnect|target closed|browser.*closed|connection.*closed/i.test(message);
}

const failureReason = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200) || "unknown error";

/** Whether a URL's query names an operation (add-to-cart, delete, ...): such a move is never retried. */
function hasOperationQuery(href: string): boolean {
  try {
    const url = new URL(href);
    const text = `${[...url.searchParams.keys()].join(" ")} ${[...url.searchParams.values()].join(" ")}`;
    return /\b(add|delete|remove|update|edit|create|checkout|buy|purchase|submit|save|upload|destroy)\b|add-to-cart/i.test(
      text,
    );
  } catch {
    return false;
  }
}

/**
 * Visits each chosen link, reads its fields, and returns to the list page. One detail that cannot be
 * opened is recorded and skipped, not fatal; three failures in a row stop the visits with what was read.
 * A verified detail link is tried once more when the move to it failed (so is the return to the list); a
 * page that was reached is not requested again, nor is an uncertain link or one whose query names an operation.
 */
export async function visitDetails(
  browser: Driver,
  toVisit: Visit[],
  listUrl: string,
  listPage: Page,
  pickFields: ReturnType<typeof fieldPicker> | null,
  tables: TableOptions | null,
): Promise<{ items: DrilldownItem[]; failed: { url: string; reason: string }[] }> {
  const items: DrilldownItem[] = [];
  const failed: { url: string; reason: string }[] = [];
  if (toVisit.length > 0 && !browser.goto) {
    throw new Error("This browser engine does not support URL navigation for drilldown");
  }
  const navigate = browser.goto?.bind(browser);
  let reached = false;
  const readOne = async (candidate: Visit): Promise<DrilldownItem> => {
    reached = false;
    await navigate?.(candidate.href);
    reached = true;
    const extracted = (await browser.evaluate(detailExtractExpression(Boolean(pickFields)))) as Detail;
    const detail: Detail = { ...extracted, fields: extracted?.fields ?? {} };
    const read = tables ? await detailTables(browser, tables) : null;
    return {
      row: candidate.row,
      url: detail.url ?? candidate.href,
      title: detail.title ?? "",
      ...(pickFields
        ? await pickFields(detail, listPage)
        : { fields: detail.fields, ...(detail.snippet && !read?.records.length ? { snippet: detail.snippet } : {}) }),
      ...(read ? { tables: read } : {}),
      ...(candidate.uncertain ? { link_uncertain: true as const } : {}),
    };
  };
  try {
    let consecutiveFailures = 0;
    for (const candidate of toVisit) {
      try {
        items.push(await readOne(candidate));
        consecutiveFailures = 0;
      } catch (error) {
        if (isFatalVisitError(error)) throw error;
        const mayRetry = !reached && !candidate.uncertain && !hasOperationQuery(candidate.href);
        if (mayRetry) {
          try {
            items.push(await readOne(candidate));
            consecutiveFailures = 0;
            continue;
          } catch (retryError) {
            if (isFatalVisitError(retryError)) throw retryError;
            failed.push({ url: candidate.href, reason: failureReason(retryError) });
          }
        } else {
          failed.push({ url: candidate.href, reason: failureReason(error) });
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= 3) break;
      }
    }
  } finally {
    if (toVisit.length > 0 && listUrl) {
      try {
        await navigate?.(listUrl);
      } catch {
        await navigate?.(listUrl).catch(() => {});
      }
    }
  }
  return { items, failed };
}
