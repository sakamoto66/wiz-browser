/** JSON formatter for extracted data. */

import type { Extraction } from "../types.ts";

export function formatJson(extraction: Extraction): string {
  return JSON.stringify(
    { ...extraction, records: extraction.records.map((record) => ({ source: record.source, ...record.values })) },
    null,
    2,
  );
}
