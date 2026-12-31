/**
 * A drilldown result as a file a host can search instead of taking it into its context: tab-separated, one line per
 * table row, each with the list row and the URL of its item, so a single matching line answers for the item.
 */

import type { DrilldownItem } from "./types.ts";

const ITEM_COLUMNS = ["url", "row", "title"];

const cell = (value: string) => value.replace(/\s+/g, " ").trim();

export interface TableFile {
  columns: string[];
  /** The header and then the data lines. */
  lines: string[];
  /** Items with no table rows: they still have one line, with the table columns empty. */
  withoutRows: number;
  /** Items whose tables could not be read whole. */
  partial: number;
}

/** What an item says about its own reading, besides its values: a column only when some item has it. */
const REMARKS: [string, (item: DrilldownItem) => string][] = [
  ["missing_fields", (item) => item.missing_fields?.join(", ") ?? ""],
  [
    "uncertain_fields",
    (item) => item.uncertain_fields?.map((u) => `${u.field}: ${u.label} = ${u.value}`).join("; ") ?? "",
  ],
  ["link_uncertain", (item) => (item.link_uncertain ? "yes" : "")],
  ["snippet", (item) => item.snippet ?? ""],
];

/**
 * `withFields` adds the values of each item's fields. Without it they are left out when tables were read, because a
 * page's field pairs then mostly repeat its table cells.
 */
export function tableFile(items: DrilldownItem[], withFields: boolean): TableFile {
  const rowsOf = (item: DrilldownItem) => item.tables?.records ?? [];
  const tables = items.some((item) => rowsOf(item).length);
  // A page without table rows has only its fields to give.
  const fieldsOf = (item: DrilldownItem) => (withFields || !rowsOf(item).length ? item.fields : {});
  const fieldNames = [...new Set(items.flatMap((item) => Object.keys(fieldsOf(item))))];
  const tableNames = [...new Set(items.flatMap((item) => rowsOf(item).flatMap(Object.keys)))];
  const remarks = REMARKS.filter(([, value]) => items.some(value));
  const columns = [...ITEM_COLUMNS, ...fieldNames, ...tableNames, ...remarks.map(([name]) => name)];
  const lines = [columns.map(cell).join("\t")];
  let withoutRows = 0;
  for (const item of items) {
    const fields = fieldsOf(item);
    const own = [item.url, item.row, item.title, ...fieldNames.map((name) => fields[name] ?? "")];
    const records = rowsOf(item);
    if (tables && !records.length && !item.tables?.stale) withoutRows += 1;
    for (const record of records.length ? records : [{} as Record<string, string>]) {
      const values = [
        ...own,
        ...tableNames.map((name) => record[name] ?? ""),
        ...remarks.map(([, value]) => value(item)),
      ];
      lines.push(values.map(cell).join("\t"));
    }
  }
  const partial = items.filter(
    (item) => item.tables?.stale || (rowsOf(item).length && item.tables?.result !== "COMPLETE"),
  ).length;
  return { columns, lines, withoutRows, partial };
}

const PREVIEW_CHARS = 2000;

/** The first data lines that fit in the reply. At least one is shown, cut when it alone is too long. */
export function preview(lines: string[]): { shown: string[]; whole: boolean } {
  const data = lines.slice(1);
  const shown: string[] = [];
  let size = 0;
  for (const line of data) {
    size += line.length;
    if (size > PREVIEW_CHARS) break;
    shown.push(line);
  }
  if (!shown.length && data.length) return { shown: [`${data[0].slice(0, PREVIEW_CHARS)}…`], whole: false };
  return { shown, whole: shown.length === data.length };
}
