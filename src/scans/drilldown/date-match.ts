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

/** Extracts an explicit single calendar date from a drilldown criterion, if present. */
function parseCriterionDate(criterion: string): ParsedDate | null {
  const iso = /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/.exec(criterion);
  if (iso) {
    const parsed = validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    if (parsed) return parsed;
  }
  const mdyWords = /\b([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i.exec(criterion);
  if (mdyWords) {
    const month = monthFromName(mdyWords[1]);
    if (month) {
      const parsed = validDate(Number(mdyWords[3]), month, Number(mdyWords[2]));
      if (parsed) return parsed;
    }
  }
  const dmyWords = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})\b/i.exec(criterion);
  if (dmyWords) {
    const month = monthFromName(dmyWords[2]);
    if (month) {
      const parsed = validDate(Number(dmyWords[3]), month, Number(dmyWords[1]));
      if (parsed) return parsed;
    }
  }
  const slash = /\b(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})\b/.exec(criterion);
  if (slash) {
    const year = slash[3].length === 2 ? 2000 + Number(slash[3]) : Number(slash[3]);
    const a = Number(slash[1]);
    const b = Number(slash[2]);
    const parsed = a > 12 ? validDate(year, b, a) : validDate(year, a, b);
    if (parsed) return parsed;
  }
  return null;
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

/** Returns rows matching an explicit calendar date in `criterion` (empty if `criterion` has no single date). */
export function fallbackDateMatchedRows<T extends { row: string }>(criterion: string, rows: T[]): T[] {
  const date = parseCriterionDate(criterion);
  if (!date) return [];
  return rows.filter((r) => rowMatchesDate(r.row, date));
}
