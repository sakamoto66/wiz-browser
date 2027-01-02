/**
 * Press-safety stage 2 (docs/design/press-safety.md section 6): the numeric conditions in a
 * collect goal are read by code here and judged against rows in collect-judge.ts. This module
 * holds only that much: it does not classify price roles or candidates (list-reading stage 2).
 */

export type NumericOp = ">=" | "<=" | ">" | "<" | "=";

export interface NumericCondition {
  field: "storageGb" | "price";
  op: NumericOp;
  value: number;
  /** Canonical currency symbol for price conditions ("$", "€", "£", "¥"). */
  currency?: string;
}

export type CollectNotSentReason =
  | "no_conditions"
  | "conditions_unconfirmed"
  | "amount_ambiguous"
  | "mixed_currencies"
  | "unreadable_rows"
  | "leftover_numbers"
  | "unread_wording"
  | "no_matches"
  | "row_not_found"
  | "no_form"
  | "press_failed";

export const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
const UNIT = "GB|TB";
export const SYMBOL = "[$€£¥]";
const EN_WORD_OP = String.raw`at\s+least|no\s+less\s+than|minimum\s+of|at\s+most|no\s+more\s+than|up\s+to|maximum\s+of|less\s+than|more\s+than|greater\s+than|cheaper\s+than|less\s+expensive\s+than|more\s+expensive\s+than|exactly|equal\s+to|under|below|over|above`;
const SYM_OP = ">=|<=|>|<|=";
const JA_AFTER_OP =
  "以上|以下|未満|より多い|より多く|より少ない|より少なく|を超える|を超え|に等しい|等しい|より安い|より安く|より高い|より高く|より大きい|より小さい|より上|より下|超";

function enOp(word: string): NumericOp {
  const w = word.trim().toLowerCase().replace(/\s+/g, " ");
  if (w === ">=" || w === "or more" || w.startsWith("at least") || w.startsWith("no less") || w.startsWith("minimum"))
    return ">=";
  if (
    w === "<=" ||
    w === "or less" ||
    w.startsWith("at most") ||
    w.startsWith("no more") ||
    w.startsWith("up to") ||
    w.startsWith("maximum")
  )
    return "<=";
  if (w === "<" || w.startsWith("less") || w.startsWith("cheaper") || w === "under" || w === "below") return "<";
  if (w === ">" || w.startsWith("more") || w.startsWith("greater") || w === "over" || w === "above") return ">";
  return "=";
}

function jaOp(word: string): NumericOp {
  if (word.includes("以上")) return ">=";
  if (word.includes("以下")) return "<=";
  if (
    word.includes("未満") ||
    word.includes("より安い") ||
    word.includes("より安く") ||
    word.includes("より小さい") ||
    word.includes("より下") ||
    word.includes("より少な")
  )
    return "<";
  if (word.includes("等しい")) return "=";
  return ">";
}

export function canonCurrency(token: string): string {
  const t = token.trim();
  if ([...SYMBOL.slice(1, -1)].includes(t)) return t;
  switch (t.toLowerCase()) {
    case "usd":
    case "dollar":
    case "dollars":
    case "ドル":
      return "$";
    case "eur":
    case "euro":
    case "euros":
    case "ユーロ":
      return "€";
    case "gbp":
    case "pound":
    case "pounds":
    case "ポンド":
      return "£";
    case "jpy":
    case "yen":
    case "円":
      return "¥";
    default:
      // An unrecognised three-letter code stays as itself, so the caller can refuse it by name.
      return /^[A-Z]{3}$/.test(t) ? t : "¥";
  }
}

export const numberValue = (written: string): number => Number(written.replace(/,/g, ""));
const gbValue = (written: string, unit: string): number =>
  numberValue(written) * (unit.toUpperCase() === "TB" ? 1024 : 1);

interface Found extends NumericCondition {
  start: number;
  end: number;
}

interface Pattern {
  re: RegExp;
  make: (m: RegExpMatchArray) => NumericCondition;
}

/** Patterns run specific-first; a match that overlaps an accepted one is skipped, so a bare
 *  "200 GB" never double-reads the number inside "200 GB or more". */
function patterns(): Pattern[] {
  const enBefore = `(?:${EN_WORD_OP}|${SYM_OP})`;
  return [
    // Storage, English operator before the amount: "at least 100 GB", ">= 100 GB".
    {
      re: new RegExp(String.raw`(?<![A-Za-z])(?<op>${enBefore})\s+(?<num>${NUM})\s*(?<unit>${UNIT})\b`, "gi"),
      make: (m) => ({
        field: "storageGb",
        op: enOp(m.groups?.op ?? ""),
        value: gbValue(m.groups?.num ?? "", m.groups?.unit ?? ""),
      }),
    },
    // Storage, English operator after: "100 GB or more".
    {
      re: new RegExp(String.raw`(?<num>${NUM})\s*(?<unit>${UNIT})\s+(?<op>or\s+more|or\s+less)\b`, "gi"),
      make: (m) => ({
        field: "storageGb",
        op: enOp(m.groups?.op ?? ""),
        value: gbValue(m.groups?.num ?? "", m.groups?.unit ?? ""),
      }),
    },
    // Storage, Japanese operator after the unit: "100GB以上", "200GBを超える".
    {
      re: new RegExp(String.raw`(?<num>${NUM})\s*(?<unit>${UNIT})\s*(?<op>${JA_AFTER_OP})`, "gi"),
      make: (m) => ({
        field: "storageGb",
        op: jaOp(m.groups?.op ?? ""),
        value: gbValue(m.groups?.num ?? "", m.groups?.unit ?? ""),
      }),
    },
    // Storage, Japanese exactly-before: "ちょうど200GB".
    {
      re: new RegExp(String.raw`ちょうど\s*(?<num>${NUM})\s*(?<unit>${UNIT})\b`, "gi"),
      make: (m) => ({ field: "storageGb", op: "=", value: gbValue(m.groups?.num ?? "", m.groups?.unit ?? "") }),
    },
    // Price, English operator before a symbol amount: "less than €40", "< $40".
    {
      re: new RegExp(String.raw`(?<![A-Za-z])(?<op>${enBefore})\s*(?<cur>${SYMBOL})\s*(?<num>${NUM})`, "gi"),
      make: (m) => ({
        field: "price",
        op: enOp(m.groups?.op ?? ""),
        value: numberValue(m.groups?.num ?? ""),
        currency: canonCurrency(m.groups?.cur ?? ""),
      }),
    },
    // Price, English operator before a word/code amount: "under 40 dollars", "at most EUR 40".
    {
      re: new RegExp(
        String.raw`(?<![A-Za-z])(?<op>${enBefore})\s+(?:(?<curpre>USD|EUR|GBP|JPY)\s*(?<numpre>${NUM})|(?<num>${NUM})\s*(?<curpost>dollars?|euros?|pounds?|yen|USD|EUR|GBP|JPY)\b)`,
        "gi",
      ),
      make: (m) => ({
        field: "price",
        op: enOp(m.groups?.op ?? ""),
        value: numberValue(m.groups?.numpre ?? m.groups?.num ?? ""),
        currency: canonCurrency(m.groups?.curpre ?? m.groups?.curpost ?? ""),
      }),
    },
    // Price, English operator after a symbol amount: "€40 or less".
    {
      re: new RegExp(String.raw`(?<cur>${SYMBOL})\s*(?<num>${NUM})\s+(?<op>or\s+more|or\s+less)\b`, "gi"),
      make: (m) => ({
        field: "price",
        op: enOp(m.groups?.op ?? ""),
        value: numberValue(m.groups?.num ?? ""),
        currency: canonCurrency(m.groups?.cur ?? ""),
      }),
    },
    // Price, Japanese operator after a symbol amount: "€40未満", "40ドル超".
    {
      re: new RegExp(String.raw`(?<cur>${SYMBOL})\s*(?<num>${NUM})\s*(?<op>${JA_AFTER_OP})`, "gi"),
      make: (m) => ({
        field: "price",
        op: jaOp(m.groups?.op ?? ""),
        value: numberValue(m.groups?.num ?? ""),
        currency: canonCurrency(m.groups?.cur ?? ""),
      }),
    },
    // Price, Japanese operator after a word amount: "40ドル未満", "30ユーロ以下".
    {
      re: new RegExp(String.raw`(?<num>${NUM})\s*(?<curword>ドル|ユーロ|ポンド|円)\s*(?<op>${JA_AFTER_OP})`, "gi"),
      make: (m) => ({
        field: "price",
        op: jaOp(m.groups?.op ?? ""),
        value: numberValue(m.groups?.num ?? ""),
        currency: canonCurrency(m.groups?.curword ?? ""),
      }),
    },
    // Price, Japanese exactly-before: "ちょうど€40", "ちょうど40ドル".
    {
      re: new RegExp(
        String.raw`ちょうど\s*(?:(?<cur>${SYMBOL})\s*(?<num>${NUM})|(?<num2>${NUM})\s*(?<curword>ドル|ユーロ|ポンド|円))`,
        "gi",
      ),
      make: (m) => ({
        field: "price",
        op: "=",
        value: numberValue(m.groups?.num ?? m.groups?.num2 ?? ""),
        currency: canonCurrency(m.groups?.cur ?? m.groups?.curword ?? ""),
      }),
    },
    // Storage, bare amount: "200 GB of storage", "200GBのプラン" (equality; Jev confirms it is right).
    {
      re: new RegExp(String.raw`(?<num>${NUM})\s*(?<unit>${UNIT})\b`, "gi"),
      make: (m) => ({ field: "storageGb", op: "=", value: gbValue(m.groups?.num ?? "", m.groups?.unit ?? "") }),
    },
  ];
}

const CLAUSE_DELIM_RE = /[.!?;。！？\n,]/;
const NEGATION_RE =
  /\b(not|never|no|cannot|exclude|excludes|excluded|excluding|except|without)\b|n't|other\s+than|ではな|じゃな|以外|(?<!削)除/i;
// After a condition, Japanese puts the negation at the end of the phrase ("以下でない", "は除く").
// "少ない" is a comparison, not a negation.
const JA_LATE_NEGATION_RE =
  /(?<!少)ない|無[いく]|(?<![税料])(?:含[まめ]ず|抜き)|抜(?:く|す|して|いて)|[外省](?:く|す|して|いて|き)|ません|なく[、て]|ではなく|じゃなく|でなく|不要|対象外/;
/** "Change nothing else" is about the other things, not a negation of the condition before it. */
const JA_LEAVE_OTHERS_RE =
  /(?:(?:それ|これ)以外|(?:ほか|他)の(?:もの|項目))(?:は|を)?(?:何も)?(?:変更|変え|触ら|触れ|操作)(?:しない|ない)(?:でください)?/g;
/** The fixed bounds, which are not a negation of the condition before them. */
const EN_NEGATED_BOUND_RE = /\b(?:no|not)\s+(?:more|less)\s+than\b/gi;
/** Where another part of an English sentence starts, ending what a later negation can reach. */
const EN_NEXT_PART_RE = /\b(?:but|and)\b/i;

/** The fixed comparison idioms, read as written: "no/not more than" is an upper bound and
 *  "no/not less than" a lower one. A negation anywhere else near a condition is never flipped
 *  into its opposite, because phrasings ("don't cost more than") put the real operator far
 *  from the negated word. */
function idiomOp(text: string, start: number, end: number): NumericOp | null {
  const span = text.slice(start, end);
  if (/^(?:no|not)\s+more\s+than\b/i.test(span)) return "<=";
  if (/^(?:no|not)\s+less\s+than\b/i.test(span)) return ">=";
  if (/^more\s+than\b/i.test(span) && /(?:^|\s)not\s*$/i.test(text.slice(0, start))) return "<=";
  if (/^less\s+than\b/i.test(span) && /(?:^|\s)not\s*$/i.test(text.slice(0, start))) return ">=";
  return null;
}

/** The sentence/clause around a match: from the previous sentence or clause delimiter to the next. */
function clauseBounds(text: string, start: number, end: number): [number, number] {
  let s = start;
  while (s > 0 && !CLAUSE_DELIM_RE.test(text[s - 1])) s--;
  let e = end;
  while (e < text.length && !CLAUSE_DELIM_RE.test(text[e])) e++;
  return [s, e];
}

function parseFound(text: string): Found[] {
  const found: Found[] = [];
  // Spans of dropped (negated) matches are kept as blocked, so a later, weaker pattern cannot
  // re-read the same amount as a plain equality ("100GB超ではない" must not become "=100 GB").
  const blocked: { start: number; end: number }[] = [];
  const overlaps = (start: number, end: number) =>
    found.some((f) => start < f.end && f.start < end) || blocked.some((f) => start < f.end && f.start < end);
  for (const { re, make } of patterns()) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      if (overlaps(start, end)) continue;
      const cond = make(m);
      const idiom = idiomOp(text, start, end);
      if (idiom) cond.op = idiom;
      // A negation or exclusion scoping this condition drops it outright: its amount then
      // stays unparsed and blocks the send as a leftover, instead of being read in the wrong
      // direction. Scoping is checked backward over the clause before the match ("exclude
      // plans under $40", "don't cost more than $40") and over the rest of the clause after it,
      // up to "and"/"but" ("100GB超ではない", "200 GB plans are excluded"); a negation in another
      // sentence is cut off by the clause bounds, and one governing a later condition does not
      // drop an earlier clean one. The "not"/"no" of a fixed bound is no negation.
      const [cs, ce] = clauseBounds(text, start, end);
      const ahead = text.slice(cs, start).replace(EN_NEGATED_BOUND_RE, " ");
      const before = idiom ? ahead.replace(/\b(?:not|no)\s*$/i, "") : ahead;
      const after = text.slice(end, ce).replace(JA_LEAVE_OTHERS_RE, " ");
      const reach = after.split(EN_NEXT_PART_RE)[0].replace(EN_NEGATED_BOUND_RE, " ");
      const negated = NEGATION_RE.test(before) || NEGATION_RE.test(reach) || JA_LATE_NEGATION_RE.test(after);
      if (negated) {
        blocked.push({ start, end });
        continue;
      }
      found.push({ ...cond, start, end });
    }
  }
  found.sort((a, b) => a.start - b.start);
  return found;
}

/** Reads the numeric conditions (storage and price) stated in `goal`, in the order they appear. */
export function parseNumericConditions(goal: string): NumericCondition[] {
  const text = goal.normalize("NFKC");
  const found = parseFound(text);
  const out: NumericCondition[] = [];
  for (const f of found) {
    const cond: NumericCondition = {
      field: f.field,
      op: f.op,
      value: f.value,
      ...(f.currency ? { currency: f.currency } : {}),
    };
    const dup = out.some(
      (c) => c.field === cond.field && c.op === cond.op && c.value === cond.value && c.currency === cond.currency,
    );
    if (!dup) out.push(cond);
  }
  return out;
}

/** Spans of the conditions code read from `goal`, for the leftover-amount check in collect-judge. */
export function parsedConditionSpans(goal: string): (NumericCondition & { start: number; end: number })[] {
  return parseFound(goal.normalize("NFKC"));
}
