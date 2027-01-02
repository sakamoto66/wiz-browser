/**
 * Press-safety stage 2 (docs/design/press-safety.md section 6): rows are judged against the
 * conditions read in collect-conditions.ts, rows whose amounts judge differently or use mixed
 * currencies block the send, and Jev confirms the read conditions before anything is sent.
 */

import type { Policy } from "../core/types.ts";
import type { ScannedRow } from "./auto-scan-rows.ts";
import {
  type CollectNotSentReason,
  canonCurrency,
  NUM,
  type NumericCondition,
  type NumericOp,
  numberValue,
  parsedConditionSpans,
  SYMBOL,
} from "./collect-conditions.ts";

const COMPARE: Record<NumericOp, (value: number, limit: number) => boolean> = {
  ">=": (v, n) => v >= n,
  "<=": (v, n) => v <= n,
  ">": (v, n) => v > n,
  "<": (v, n) => v < n,
  "=": (v, n) => v === n,
};

/** Whether a row meets every condition. A row whose judged field could not be read does not meet it. */
export function rowMatchesConditions(
  row: Pick<ScannedRow, "storageGb" | "price">,
  conditions: readonly NumericCondition[],
): boolean {
  return conditions.every((c) => {
    const value = c.field === "storageGb" ? row.storageGb : row.price;
    return value !== null && COMPARE[c.op](value, c.value);
  });
}

interface RowAmount {
  value: number;
  currency: string;
}

// Each reading is its own pass over the text: a single combined regex would let one reading
// ("55 $" in "USD 55 $30") consume the symbol another reading needs ("$30"). Currency codes are
// matched case-sensitively, before or after the amount, so ordinary words in a row ("30 items")
// are not read as one. Codes outside USD/EUR/GBP/JPY stay as themselves.
const AMOUNT_PATTERNS: { re: RegExp; currencyOf: (m: RegExpMatchArray) => string }[] = [
  {
    re: new RegExp(String.raw`(?<cur>${SYMBOL})\s*(?<num>${NUM})`, "gi"),
    currencyOf: (m) => canonCurrency(m.groups?.cur ?? ""),
  },
  {
    re: new RegExp(String.raw`(?<num>${NUM})\s*(?<cur>${SYMBOL})`, "gi"),
    currencyOf: (m) => canonCurrency(m.groups?.cur ?? ""),
  },
  {
    re: new RegExp(String.raw`(?<num>${NUM})\s*(?<curword>ドル|ユーロ|ポンド|円|dollars?|euros?|pounds?|yen)`, "gi"),
    currencyOf: (m) => canonCurrency(m.groups?.curword ?? ""),
  },
  {
    re: new RegExp(String.raw`\b(?<code>[A-Z]{3})\s*(?<num>${NUM})`, "g"),
    currencyOf: (m) => canonCurrency(m.groups?.code ?? ""),
  },
  {
    re: new RegExp(String.raw`\b(?<num>${NUM})\s*(?<code>[A-Z]{3})\b`, "g"),
    currencyOf: (m) => canonCurrency(m.groups?.code ?? ""),
  },
];

/** Every currency amount that can be read in a row's text, in order of appearance: symbol before
 *  or after the number, a currency word or code on either side. Overlapping readings are all kept
 *  (identical value-and-currency pairs once), because which reading is the price may be exactly
 *  what is undecidable. Roles (old/saving) are not told apart here: that is list-reading stage 2,
 *  which this stage deliberately does not implement. */
function amountsInText(text: string): RowAmount[] {
  const t = text.normalize("NFKC");
  const found: { start: number; amount: RowAmount }[] = [];
  for (const { re, currencyOf } of AMOUNT_PATTERNS) {
    for (const m of t.matchAll(re)) {
      found.push({
        start: m.index ?? 0,
        amount: { value: numberValue(m.groups?.num ?? ""), currency: currencyOf(m) },
      });
    }
  }
  found.sort((a, b) => a.start - b.start);
  const seen = new Set<string>();
  return found
    .map((f) => f.amount)
    .filter((a) => {
      const key = `${a.currency}:${a.value}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export interface CollectBlock {
  notSent: Extract<CollectNotSentReason, "amount_ambiguous" | "mixed_currencies" | "unreadable_rows">;
  detail: string;
}

/**
 * Whether the pool may be judged and sent at all (section 6.3): every row must carry the fields the
 * conditions judge, all amounts must share one currency (the goal's included), and no row may carry
 * amounts that judge differently ("$5 $40" against "less than $40" is undecidable, so nothing sends).
 */
export function collectSendBlock(
  pool: readonly ScannedRow[],
  conditions: readonly NumericCondition[],
): CollectBlock | null {
  const judgedFields = new Set(conditions.map((c) => c.field));
  for (const row of pool) {
    if (judgedFields.has("storageGb") && row.storageGb === null) {
      return { notSent: "unreadable_rows", detail: `row "${row.name}" has no storage amount to judge` };
    }
    if (judgedFields.has("price") && row.price === null) {
      return { notSent: "unreadable_rows", detail: `row "${row.name}" has no readable price to judge` };
    }
  }
  const currencies = new Set<string>(
    conditions.flatMap((c) => (c.field === "price" && c.currency ? [c.currency] : [])),
  );
  const amountsByRow = pool.map((row) => amountsInText(row.text));
  // A three-letter code that is not one of the canonicalised currencies cannot be compared at all.
  for (let i = 0; i < pool.length; i++) {
    for (const a of amountsByRow[i]) {
      if (/^[A-Z]{3}$/.test(a.currency)) {
        return {
          notSent: "mixed_currencies",
          detail: `row "${pool[i].name}" uses an amount in the unrecognised currency code ${a.currency}, so its price cannot be compared`,
        };
      }
      currencies.add(a.currency);
    }
  }
  if (currencies.size > 1) {
    return {
      notSent: "mixed_currencies",
      detail: `amounts use more than one currency (${[...currencies].join(", ")}), so their prices cannot be compared`,
    };
  }
  const priceConditions = conditions.filter((c) => c.field === "price");
  if (priceConditions.length) {
    for (let i = 0; i < pool.length; i++) {
      const values = [...new Set(amountsByRow[i].map((a) => a.value))];
      if (values.length < 2) continue;
      const judgements = values.map((v) => priceConditions.every((c) => COMPARE[c.op](v, c.value)));
      if (!judgements.every((j) => j === judgements[0])) {
        return {
          notSent: "amount_ambiguous",
          detail: `row "${pool[i].name}" has amounts ${values.join(" and ")} that judge differently against the price condition, so which price it carries is undecidable`,
        };
      }
    }
  }
  return null;
}

const LEFTOVER_MONEY_RE = new RegExp(
  `${SYMBOL}\\s*${NUM}|${NUM}\\s*${SYMBOL}|${NUM}\\s*(?:ドル|ユーロ|ポンド|円|dollars?|euros?|pounds?|yen)`,
  "gi",
);
const LEFTOVER_CODE_RE = new RegExp(`\\b[A-Z]{3}\\s*${NUM}|${NUM}\\s*[A-Z]{3}\\b`, "g");
const LEFTOVER_STORAGE_RE = new RegExp(`${NUM}\\s*(?:GB|TB)\\b`, "gi");

/**
 * Whether the goal mentions a currency amount or a storage figure that no parsed condition used.
 * Such a figure may be a condition code did not read (a range, a saving, a negated equality), so
 * the caller must not send on the conditions alone; this is stricter than design section 6.
 */
export function hasUnparsedAmount(goal: string): boolean {
  const text = goal.normalize("NFKC");
  const found = parsedConditionSpans(goal);
  const overlaps = (start: number, end: number) => found.some((f) => start < f.end && f.start < end);
  for (const re of [LEFTOVER_MONEY_RE, LEFTOVER_CODE_RE, LEFTOVER_STORAGE_RE]) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      if (!overlaps(start, start + m[0].length)) return true;
    }
  }
  return false;
}

const OP_WORDS: Record<NumericOp, string> = {
  ">=": "is at least",
  "<=": "is at most",
  ">": "is more than",
  "<": "is less than",
  "=": "is exactly",
};

/** One condition as a sentence fragment, for the Jev confirmation question (section 6.2). */
function formatNumericCondition(condition: NumericCondition): string {
  return condition.field === "storageGb"
    ? `storage ${OP_WORDS[condition.op]} ${condition.value} GB`
    : `price ${OP_WORDS[condition.op]} ${condition.currency ?? ""}${condition.value}`;
}

/** Jev must judge the rendered conditions correct and complete at least this often (section 6.2). */
const COLLECT_OK_MIN = 0.7;

const COLLECT_OK_INSTRUCTIONS =
  "The statements in `conditions` are the item conditions read by code from `goal`. " +
  "Are those statements together correct and complete: every condition `goal` puts on an item is " +
  "stated there, in the right direction and amount, and nothing else is stated? " +
  "Score high only if the list in `conditions` is all of the goal's item conditions and each one is right.";

/** Asks Jev whether the code-read conditions are all of them and correct (section 6.2).
 *  No policy that can be asked means not confirmed, and the caller must not send. */
export async function confirmNumericConditions(
  policy: Pick<Policy, "scoreNoul"> | null | undefined,
  goal: string,
  conditions: readonly NumericCondition[],
): Promise<boolean> {
  if (!policy?.scoreNoul) return false;
  const got = await policy.scoreNoul(
    { goal, conditions: conditions.map(formatNumericCondition) },
    [{ key: "collect_ok", instructions: COLLECT_OK_INSTRUCTIONS }],
    "collect_check",
  );
  return (got.get("collect_ok") ?? 0) >= COLLECT_OK_MIN;
}
