/**
 * The one reading of numbers and dates (page-facts design §1).
 * A text that can be read in two ways returns both readings, decimal/month-first first; callers
 * decide what an undecidable reading means for them. Full-width digits and signs count as their
 * plain forms: the mapping is one character to one character, so positions in the mapped text
 * are positions in the original.
 */

const FULLWIDTH: Record<string, string> = {
  "．": ".",
  "／": "/",
  "＋": "+",
  "－": "-",
  "，": ",",
  "％": "%",
  "＄": "$",
  "￥": "¥",
  "￡": "£",
  "　": " ",
  // No-break spaces group digits in some locales.
  "\u00a0": " ",
  "\u202f": " ",
  "−": "-",
  "–": "-",
  "—": "-",
};

/** Full-width digits and signs as their plain forms (also used for digit sequences in `blur-verify.ts`). */
export function halfWidth(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) out += String.fromCharCode(code - 0xfee0);
    else out += FULLWIDTH[ch] ?? ch;
  }
  return out;
}

const GROUPED_CORE = String.raw`\d{1,3}(?:[., ]\d{3})+(?:[.,]\d+)?`;
const PLAIN_CORE = String.raw`\d+(?:[.,]\d+)?`;
// A grouped match must not end before a digit: 3.14159 is a decimal, not grouped 3.141 plus a stray 59.
const NUMBER_CORE = `(?:${GROUPED_CORE}(?!\\d)|${PLAIN_CORE})`;
const NUMBER_CORE_RE = new RegExp(`^${NUMBER_CORE}`);
const CURRENCY = "[¥$€£]";
const CURRENCY_CHARS = "¥$€£";

/** Values of a bare numeric core (no sign, currency, or unit), or null when it is not one number. */
function coreValues(given: string): number[] | null {
  if (!given) return null;
  let core = given;
  if (core.includes(" ")) {
    // A space only groups digits: "1 234" is one number, "2 3" is not (the scan finds two).
    if (!/^\d{1,3}(?: \d{3})+(?:[.,]\d+)?$/.test(core)) return null;
    core = core.replaceAll(" ", "");
  }
  const hasDot = core.includes(".");
  const hasComma = core.includes(",");
  if (hasDot && hasComma) {
    // The last separator is the decimal one: 1,234.56 and 1.234,56 are the same number.
    const at = Math.max(core.lastIndexOf("."), core.lastIndexOf(","));
    const groupSep = core[at] === "." ? "," : ".";
    const intPart = core.slice(0, at);
    const fracPart = core.slice(at + 1);
    if (!/^\d+$/.test(fracPart)) return null;
    const groups = intPart.split(groupSep);
    if (groups.length < 2 || !/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some((g) => !/^\d{3}$/.test(g))) {
      return null;
    }
    const value = Number(`${groups.join("")}.${fracPart}`);
    return Number.isFinite(value) ? [value] : null;
  }
  if (hasComma) {
    const parts = core.split(",");
    if (parts.some((p) => !/^\d+$/.test(p))) return null;
    if (parts.length > 2) {
      // Repeated commas only group, Indian grouping included: 1,00,000 is 100000.
      const grouped =
        /^\d{1,3}$/.test(parts[0]) &&
        parts[parts.length - 1].length === 3 &&
        parts.slice(1, -1).every((p) => p.length >= 2 && p.length <= 3);
      return grouped ? [Number(parts.join(""))] : null;
    }
    // One comma before a group of three is grouping (1,234); any other is a decimal comma (12,50).
    if (parts[1].length === 3 && parts[0].length <= 3 && !parts[0].startsWith("0")) {
      return [Number(parts.join(""))];
    }
    return [Number(`${parts[0]}.${parts[1]}`)];
  }
  if (hasDot) {
    const parts = core.split(".");
    if (parts.some((p) => !/^\d+$/.test(p))) return null;
    if (parts.length > 2) {
      const grouped = /^\d{1,3}$/.test(parts[0]) && parts.slice(1).every((p) => p.length === 3);
      return grouped ? [Number(parts.join(""))] : null;
    }
    // 1.299 can be a decimal or a grouped 1299: both readings, decimal first.
    if (parts[1].length === 3 && parts[0].length <= 3 && !parts[0].startsWith("0")) {
      return [Number(core), Number(`${parts[0]}${parts[1]}`)];
    }
    return [Number(core)];
  }
  return /^\d+$/.test(core) ? [Number(core)] : null;
}

export interface NumberReading {
  values: number[];
  unit?: string;
}

/** Every reading of a whole number text ("3個", "$1,200", "22 °C"). Empty when it is not one number. */
export function readNumber(text: string): NumberReading {
  let rest = halfWidth(text).trim();
  if (!rest) return { values: [] };
  let sign = 1;
  // A currency sign and a sign may stand on either side of each other: -$5 and $-5.
  for (let i = 0; i < 2; i++) {
    if (CURRENCY_CHARS.includes(rest[0] ?? "")) rest = rest.slice(1).trimStart();
    else if (rest.startsWith("+") || rest.startsWith("-")) {
      if (rest.startsWith("-")) sign = -1;
      rest = rest.slice(1).trimStart();
    } else break;
  }
  const core = NUMBER_CORE_RE.exec(rest)?.[0];
  if (!core) return { values: [] };
  const unit = rest.slice(core.length).trim();
  // A digit or separator after the core means the text holds more than this number (a date, "2 3").
  if (unit && /^[\d.,:/\-+]/.test(unit)) return { values: [] };
  if (unit && (/\d/.test(unit) || /\s/.test(unit) || unit.length > 10)) return { values: [] };
  const values = coreValues(core);
  if (!values) return { values: [] };
  return { values: values.map((v) => sign * v), ...(unit ? { unit } : {}) };
}

/** Every number in a sentence, with its raw text and position. Dates are not skipped; see `datesIn`. */
export function numbersIn(text: string): { raw: string; values: number[]; at: number }[] {
  const mapped = halfWidth(text);
  const tokenRe = new RegExp(
    String.raw`(?<![\d.,])(?<prefix>(?:${CURRENCY}\s*)?(?:[+\-]?\s*)?(?:${CURRENCY}\s*)?)(?<core>${NUMBER_CORE})`,
    "g",
  );
  const out: { raw: string; values: number[]; at: number }[] = [];
  for (const match of mapped.matchAll(tokenRe)) {
    const core = match.groups?.core ?? "";
    const values = coreValues(core);
    if (!values) continue;
    // In a sentence "2 500" is one grouped number or two neighbouring ones: both readings, grouped first.
    if (core.includes(" ")) values.push(...(coreValues(core.slice(0, core.indexOf(" "))) ?? []));
    const sign = (match.groups?.prefix ?? "").includes("-") ? -1 : 1;
    const lead = match[0].length - match[0].trimStart().length;
    out.push({
      raw: text.slice(match.index + lead, match.index + match[0].length),
      values: values.map((v) => sign * v),
      at: match.index + lead,
    });
  }
  return out;
}

/**
 * Normalizes full-width digits/signs, currency symbols, commas, and common units to a finite number.
 * This is the check (`number:`) reading, kept exactly as it was: where a text has two readings
 * here, it keeps the previous one (1.299 is 1.299), and forms it could not read stay unreadable.
 */
export function parseNormalizedNumber(raw: string): number | null {
  const half = raw
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uFF0E/g, ".")
    .replace(/\uFF0C/g, ",")
    .replace(/[\uFF0B]/g, "+")
    .replace(/[\uFF0D\u2212\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
  if (!half) return null;
  const written = half
    .replace(/^[¥￥$€£+\s]+/g, (m) => (m.includes("+") ? "+" : ""))
    .replace(/\s*(?:円|件|%|％|個|点|名|人|回|枚|本|台|pt|pts|px|ms|s|usd|jpy|eur)$/i, "");
  // Commas and spaces only group digits: 12,50 and "2 3" are not one number. 1,00,000 is the Indian grouping.
  if (!/^[+-]?\s*(?:\d+|\d{1,3}(?:,\d{2,3})*,\d{3}|\d{1,3}(?: \d{3})+)(?:\.\d+)?$/.test(written)) return null;
  const num = Number(written.replace(/[,\s]/g, ""));
  return Number.isFinite(num) ? num : null;
}

export type DateOrder = "ymd" | "dmy" | "mdy";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function monthIndex(word: string): number | null {
  const idx = MONTHS.indexOf(word.toLowerCase().slice(0, 3));
  return idx >= 0 ? idx + 1 : null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIsoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1900 || year > 2100) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

/** Both readings of an a/b/year date, month-first first, each only when it is a real date. */
function ambiguousIso(a: number, b: number, year: number): string[] {
  const mdy = toIsoDate(year, a, b);
  const dmy = toIsoDate(year, b, a);
  return [...new Set([mdy, dmy].filter((iso): iso is string => iso !== null))];
}

/**
 * Every reading of a whole date text as ISO dates. `order` settles only the a/b/year form;
 * year-first, Japanese, and month-name forms are unambiguous and read as one date either way.
 */
export function readDate(text: string, order?: DateOrder): string[] {
  const trimmed = halfWidth(text).trim();
  if (!trimmed) return [];

  const ymd = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(trimmed);
  if (ymd) {
    const iso = toIsoDate(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
    return iso ? [iso] : [];
  }
  const jp = /^(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日$/.exec(trimmed);
  if (jp) {
    const iso = toIsoDate(Number(jp[1]), Number(jp[2]), Number(jp[3]));
    return iso ? [iso] : [];
  }
  const slash = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})$/.exec(trimmed);
  if (slash) {
    const a = Number(slash[1]);
    const b = Number(slash[3]);
    const year = slash[4].length === 2 ? 2000 + Number(slash[4]) : Number(slash[4]);
    if (order === "mdy") {
      const iso = toIsoDate(year, a, b);
      return iso ? [iso] : [];
    }
    if (order === "dmy") {
      const iso = toIsoDate(year, b, a);
      return iso ? [iso] : [];
    }
    if (order === "ymd") return [];
    return ambiguousIso(a, b, year);
  }
  const monthFirst = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}|\d{2})$/i.exec(trimmed);
  if (monthFirst) {
    const month = monthIndex(monthFirst[1]);
    const year = monthFirst[3].length === 2 ? 2000 + Number(monthFirst[3]) : Number(monthFirst[3]);
    const iso = month ? toIsoDate(year, month, Number(monthFirst[2])) : null;
    return iso ? [iso] : [];
  }
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4}|\d{2})$/i.exec(trimmed);
  if (dayFirst) {
    const month = monthIndex(dayFirst[2]);
    const year = dayFirst[3].length === 2 ? 2000 + Number(dayFirst[3]) : Number(dayFirst[3]);
    const iso = month ? toIsoDate(year, month, Number(dayFirst[1])) : null;
    return iso ? [iso] : [];
  }
  return [];
}

/** Every date in a sentence, with its raw text, ISO readings, and position. */
export function datesIn(text: string): { raw: string; iso: string[]; at: number }[] {
  const mapped = halfWidth(text);
  interface Found {
    at: number;
    length: number;
    raw: string;
    iso: string[];
  }
  const found: Found[] = [];
  const add = (at: number, rawMapped: string, iso: string[]) => {
    if (!iso.length) return;
    found.push({ at, length: rawMapped.length, raw: text.slice(at, at + rawMapped.length), iso });
  };
  for (const m of mapped.matchAll(/(?<!\d)(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)/g)) {
    const iso = toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) add(m.index, m[0], [iso]);
  }
  for (const m of mapped.matchAll(/(?<!\d)(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日/g)) {
    const iso = toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) add(m.index, m[0], [iso]);
  }
  // A month name needs a four-digit year here: in "June 15, 18:00" the 18 is not a year.
  for (const m of mapped.matchAll(/\b([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi)) {
    const month = monthIndex(m[1]);
    if (!month) continue;
    const iso = toIsoDate(Number(m[3]), month, Number(m[2]));
    if (iso) add(m.index, m[0], [iso]);
  }
  for (const m of mapped.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})\b/gi)) {
    const month = monthIndex(m[2]);
    if (!month) continue;
    const iso = toIsoDate(Number(m[3]), month, Number(m[1]));
    if (iso) add(m.index, m[0], [iso]);
  }
  // The match may not be part of a longer chain joined by its own separator (an IP address, a
  // version); a range such as 13/06/2027-15/06/2027 joins two dates with another one. A two-digit year
  // is read only with slashes: dotted and dashed triples are usually versions or part numbers.
  for (const m of mapped.matchAll(/(?<!\d)(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?!\d|\2\d)/g)) {
    const chained = mapped[m.index - 1] === m[2] && /\d/.test(mapped[m.index - 2] ?? "");
    if (chained || (m[4].length === 2 && m[2] !== "/")) continue;
    const year = m[4].length === 2 ? 2000 + Number(m[4]) : Number(m[4]);
    add(m.index, m[0], ambiguousIso(Number(m[1]), Number(m[3]), year));
  }
  // Overlapping patterns (a month name inside a longer match) keep the earliest, then longest.
  found.sort((x, y) => x.at - y.at || y.length - x.length);
  const out: Found[] = [];
  let coveredUntil = -1;
  for (const item of found) {
    if (item.at < coveredUntil) continue;
    out.push(item);
    coveredUntil = item.at + item.length;
  }
  return out.map(({ raw, iso, at }) => ({ raw, iso, at }));
}
