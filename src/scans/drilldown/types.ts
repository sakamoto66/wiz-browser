/** Types shared by the drilldown parts, and the thresholds of Jev's yes/no answers. */

import type { ModelCall, Page, Plan, Policy } from "../../core/types.ts";

export type RowFilter = Pick<Policy, "calls" | "scoreNoul">;

/** A Noul at or above this is yes, at or below NOUL_NO is no, and between them unsure. */
export const NOUL_YES = 0.7;
export const NOUL_NO = 0.3;

export interface RowLink {
  href: string;
  name: string;
  /** Where the link sits in its row, such as "td:2>a:1". */
  at: string;
}

export interface ListRow {
  row: string;
  /** The tags and classes around the row, to tell one list from another. */
  list: string;
  /** A link taken as a row of its own because the page has no rows: there is nothing to choose. */
  bare: boolean;
  /** The row sits in a side column of the page. */
  side?: true;
  links: RowLink[];
}

/** A row's link as Jev is shown it: no query value, and no folder of a local file. */
export interface LinkView {
  key: string;
  name: string;
  path: string;
}

export interface LinkChooser {
  calls: ModelCall[];
  /** The link that best opens the row's item, and the probability that one of the links does. */
  detailLink(row: string, links: LinkView[]): Promise<{ key: string; noul: number }>;
}

/** A field name observed on a detail page, as Jev is shown it. Its value stays here. */
export interface LabelView {
  key: string;
  label: string;
}

/** The field name that best fits one word of --fields, and the probability that one of the names does. */
export interface FieldMatch {
  key: string;
  noul: number;
}

export interface FieldJudge {
  calls: ModelCall[];
  matchFields(wanted: string[], labels: LabelView[]): Promise<Map<string, FieldMatch>>;
  selectBlocks(page: Page, plan: Plan, query: string, blocks: { key: string; text: string }[]): Promise<Set<string>>;
}

export interface Detail {
  url: string;
  title: string;
  fields: Record<string, string>;
  snippet?: string;
  /** The page's main text, read only with --fields. */
  text?: string;
}

/** What --fields found on one page. Without --fields, only fields and perhaps the start of the page. */
export interface FieldResult {
  fields: Record<string, string>;
  /** The page's field name taken for each word of --fields. */
  field_labels?: Record<string, string>;
  /** Words of --fields that no field name of the page fits. */
  missing_fields?: string[];
  /** Words for which Jev could not tell whether the field name fits. */
  uncertain_fields?: { field: string; label: string; value: string }[];
  /** With --fields, the blocks of the page about the missing and uncertain words; otherwise its start. */
  snippet?: string;
}

/** A detail page's tables, as `extract` reads them. */
export interface DetailTables {
  result: string;
  /** The page was still loading, so its tables were not read. */
  stale?: true;
  records: Record<string, string>[];
  missing_columns?: string[];
  notes?: string[];
}

export interface DrilldownItem extends FieldResult {
  tables?: DetailTables;
  row: string;
  url: string;
  title: string;
  /** Jev could not tell whether the row has a detail link, so its first link was visited. */
  link_uncertain?: true;
}

export interface DrilldownResult {
  list_url: string;
  match: string | null;
  seen: number;
  matched: number;
  visited: number;
  truncated: boolean;
  /** How far the list itself was read; detail failures are reasons here, never a lost page. */
  coverage: import("../../core/types.ts").Coverage;
  /** Detail pages that could not be opened, with why. The rest were still visited. */
  failed_details?: { url: string; reason: string }[];
  /** Matched rows left out because none of their links opens the item. */
  skipped_no_link?: number;
  /** Rows of side columns left out. */
  skipped_side?: number;
  /** A control for more of the list that remains, as the page names it, and whether it is a link. */
  next_control?: string;
  next_is_link?: true;
  pages?: number;
  items: DrilldownItem[];
}
