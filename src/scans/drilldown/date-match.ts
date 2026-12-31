/** Deterministic calendar-date matching fallback for drilldown_match when criteria specify an exact date. */

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

interface ParsedDate {
  year: number;
  month: number;
  day: number;
}

function monthFromName(word: string): number | null {
  const lower = word.toLowerCase().slice(0, 3);
  const idx = MONTHS.findIndex((m) => m.startsWith(lower));
  return idx >= 0 ? idx + 1 : null;
}

function validDate(year: number, month: number, day: number): ParsedDate | null {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { year, month, day };
}

/** Words that make a criterion a range wherever they stand. */
const RANGE_RE = /\bbetween\b|以降|以後|以前/i;
/** These make the date after them the end of a range. Elsewhere they say something else, as in "the total before tax". */
const RANGE_BEFORE_RE =
  /(?:\b(?:before|after|since|until|till|through|thru|earlier|later|older|newer)\b(?:\s+[\w']+){0,5}|[<>]=?)[\s:("']*$/i;
/**
 * The same for the date before them: 一覧から and 最後まで are no range. Between the two may stand a weekday in
 * brackets and words for "the date of", as in 2026-12-15(火)から and の日付より後.
 */
const RANGE_AFTER_RE =
  /^[\s,)"'」』]*(?:[(（][^()（）]{1,4}[)）]\s*)?(?:の?(?:日付?|付け?|分))?(?:(?:(?:and|or)\s+)?(?:before|after|until|till|through|thru|earlier|later|older|newer|onwards?)\b|より|から|まで|[<>])/i;

/** The one calendar date a drilldown criterion names, in any number of formats. Null for none, several or a range. */
function parseCriterionDate(criterion: string): ParsedDate | null {
  if (RANGE_RE.test(criterion)) return null;
  const dates = new Map<string, ParsedDate>();
  let range = false;
  const add = (m: RegExpExecArray, year: number, month: number, day: number): void => {
    const date = validDate(year, month, day);
    if (!date) return;
    dates.set(`${year}-${month}-${day}`, date);
    range ||= RANGE_BEFORE_RE.test(criterion.slice(0, m.index));
    range ||= RANGE_AFTER_RE.test(criterion.slice(m.index + m[0].length));
  };
  for (const m of criterion.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/g)) {
    add(m, Number(m[1]), Number(m[2]), Number(m[3]));
  }
  for (const m of criterion.matchAll(/\b([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/g)) {
    const month = monthFromName(m[1]);
    if (month) add(m, Number(m[3]), month, Number(m[2]));
  }
  for (const m of criterion.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})\b/g)) {
    const month = monthFromName(m[2]);
    if (month) add(m, Number(m[3]), month, Number(m[1]));
  }
  for (const m of criterion.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b/g)) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a > 12) add(m, year, b, a);
    else add(m, year, a, b);
  }
  return !range && dates.size === 1 ? [...dates.values()][0] : null;
}

/** True when `rowText` contains the exact calendar date `d` in any standard numeric or named-month format. */
function rowMatchesDate(rowText: string, d: ParsedDate): boolean {
  const y4 = String(d.year);
  const y2 = String(d.year % 100).padStart(2, "0");
  const m = String(d.month);
  const m2 = m.padStart(2, "0");
  const day = String(d.day);
  const day2 = day.padStart(2, "0");
  const fullMonth = MONTHS[d.month - 1];
  const abbrMonth = fullMonth.slice(0, 3);
  const mPat = m === m2 ? m : `0?${m}`;
  const dPat = day === day2 ? day : `0?${day}`;
  const patterns = [
    new RegExp(`(?<!\\d)${y4}[-/.]${mPat}[-/.]${dPat}(?!\\d)`),
    new RegExp(`(?<!\\d)${mPat}[-/.]${dPat}[-/.](?:${y4}|${y2})(?!\\d)`),
    new RegExp(`(?<!\\d)${dPat}[-/.]${mPat}[-/.](?:${y4}|${y2})(?!\\d)`),
    new RegExp(`\\b(?:${fullMonth}|${abbrMonth})\\.?\\s+${dPat}(?:st|nd|rd|th)?,?\\s+(?:${y4}|${y2})\\b`, "i"),
    new RegExp(`\\b${dPat}(?:st|nd|rd|th)?\\s+(?:${fullMonth}|${abbrMonth})\\.?,?\\s+(?:${y4}|${y2})\\b`, "i"),
  ];
  return patterns.some((re) => re.test(rowText));
}

/** Returns rows matching an explicit calendar date in `criterion` (empty if `criterion` has no single date, or a range). */
export function fallbackDateMatchedRows<T extends { row: string }>(criterion: string, rows: T[]): T[] {
  const date = parseCriterionDate(criterion);
  if (!date) return [];
  return rows.filter((r) => rowMatchesDate(r.row, date));
}
