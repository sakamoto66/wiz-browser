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

// ISO 4217. Only these are read as currency codes, so "SSD 256" or "USB 3.0" is not an amount.
const CURRENCY_CODES =
  "AED|AFN|ALL|AMD|ANG|AOA|ARS|AUD|AWG|AZN|BAM|BBD|BDT|BGN|BHD|BIF|BMD|BND|BOB|BRL|BSD|BTN|BWP|BYN|BZD|CAD|CDF|CHF|CLP|CNY|COP|CRC|CUP|CVE|CZK|DJF|DKK|DOP|DZD|EGP|ERN|ETB|EUR|FJD|FKP|GBP|GEL|GHS|GIP|GMD|GNF|GTQ|GYD|HKD|HNL|HTG|HUF|IDR|ILS|INR|IQD|IRR|ISK|JMD|JOD|JPY|KES|KGS|KHR|KMF|KPW|KRW|KWD|KYD|KZT|LAK|LBP|LKR|LRD|LSL|LYD|MAD|MDL|MGA|MKD|MMK|MNT|MOP|MRU|MUR|MVR|MWK|MXN|MYR|MZN|NAD|NGN|NIO|NOK|NPR|NZD|OMR|PAB|PEN|PGK|PHP|PKR|PLN|PYG|QAR|RON|RSD|RUB|RWF|SAR|SBD|SCR|SDG|SEK|SGD|SHP|SLE|SOS|SRD|SSP|STN|SVC|SYP|SZL|THB|TJS|TMT|TND|TOP|TRY|TTD|TWD|TZS|UAH|UGX|USD|UYU|UZS|VES|VND|VUV|WST|XAF|XCD|XOF|XPF|YER|ZAR|ZMW|ZWL|RMB";
// The four canonicalised codes are read in lower case too.
const CODE = `${CURRENCY_CODES}|usd|eur|gbp|jpy`;
const WORD = "ドル|ユーロ|ポンド|dollars?|euros?|pounds?|yen";
// A number before a storage unit is not the amount of the word or code in front of it.
const NOT_STORAGE = String.raw`(?![\d.,]*\s*(?:GB|TB)\b)`;

// Each reading is its own pass over the text: a single combined regex would let one reading
// ("55 $" in "USD 55 $30") consume the symbol another reading needs ("$30").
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
    re: new RegExp(String.raw`(?<num>${NUM})\s*(?<curword>円|${WORD})`, "gi"),
    currencyOf: (m) => canonCurrency(m.groups?.curword ?? ""),
  },
  {
    re: new RegExp(String.raw`(?<![A-Za-z])(?<curword>${WORD})\s*(?<num>${NUM})${NOT_STORAGE}`, "gi"),
    currencyOf: (m) => canonCurrency(m.groups?.curword ?? ""),
  },
  {
    re: new RegExp(String.raw`\b(?<code>${CODE})\s*(?<num>${NUM})${NOT_STORAGE}`, "g"),
    currencyOf: (m) => canonCurrency(m.groups?.code ?? ""),
  },
  {
    re: new RegExp(String.raw`\b(?<num>${NUM})\s*(?<code>${CODE})\b`, "g"),
    currencyOf: (m) => canonCurrency(m.groups?.code ?? ""),
  },
];

/** A currency these readings cannot compare: another symbol (₹), or a dollar that is not US$ (A$). */
const FOREIGN_CURRENCY_RE =
  /(?![$€£¥])\p{Sc}|(?<![A-Za-z])(?!US\$)[A-Z]{1,3}\$|\b(?:Rs\.?|kr\.?|Rp|Ft)\s*\d|(?<![A-Za-z])zł\s*\d|\d\s*(?:zł(?![A-Za-z])|(?:kr|Ft)\b|元)/u;

const STORAGE_FIGURE_RE = new RegExp(String.raw`(?<num>${NUM})\s*(?<unit>GB|TB)\b`, "gi");

/** A storage figure written the European way (1,5 TB or 1.500 GB), which would be misread. */
const EUROPEAN_STORAGE_RE = /(?:\d,\d{1,2}|(?<![\d.,])[1-9]\d{0,2}\.\d{3})\s*(?:GB|TB)\b/i;

// A written amount, to tell "€30 weekly" from a product named "Weekly Digest".
const PRICED = String.raw`(?:[$€£¥]\s*[\d.,]+|[\d.,]+\s*(?:[$€£¥]|USD|EUR|GBP|JPY|dollars?|euros?|pounds?|yen|円|ドル|ユーロ))`;
// Any month or year word is a billing period, except a support or warranty term ("1 year of
// support"). Japanese 年 and 月 are read wherever they stand (年払い, 月払い), so 3年保証 holds too.
const NOT_A_TERM = String.raw`(?!\s+(?:of\s+)?(?:free\s+)?(?:support|warranty|guarantee|updates?)\b)`;
const PER_MONTH_RE = new RegExp(
  String.raw`\bmonth(?:ly|s)?\b${NOT_A_TERM}|\/\s*mo\b|\bper[\s-]+mo\b|[$€£¥]\s*[\d.,]+\s*mo\b|月`,
  "i",
);
const PER_YEAR_RE = new RegExp(
  String.raw`\b(?:years?|yrs?)\b${NOT_A_TERM}|\bfor\s+(?:\d+|a|one)\s+(?:years?|yrs?)\b|\b(?:yearly|annual|annually|annum)\b|\bp\.a\.|\bper[\s-]+yr\b|\/\s*yr\b|年|${PRICED}\s*for\s+12\s+months\b`,
  "i",
);
/** Periods that are neither, which no monthly or yearly limit can be compared with. */
const OTHER_PERIOD_RE = new RegExp(
  [
    String.raw`${PRICED}\s*(?:(?:a|each|every)\s+(?:week|day|quarter)\b|weekly\b|daily\b|quarterly\b)`,
    String.raw`\bper\s+(?:week|day|quarter)\b|\/\s*(?:wk|week|day|quarter)\b`,
    String.raw`\b(?:weekly|daily|quarterly)\s*(?:[$€£¥]|\d|(?:price|plan|fee|billing|pricing|rate)\b)|\bbilled\s+(?:weekly|daily|quarterly|every\s+(?:week|day|quarter))\b`,
    String.raw`(?:\bper|\bevery|\/)\s*\d+\s*months?\b|${PRICED}\s*for\s+(?:[2-9]|\d{2,})\s+months\b`,
    String.raw`週額|週あたり|\/\s*週|日額|四半期|\d+\s*[かヶ]月(?:ごと|あたり)`,
  ].join("|"),
  "i",
);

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
  goal = "",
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
  const foreign = pool.find((row) => FOREIGN_CURRENCY_RE.test(row.text.normalize("NFKC")));
  if (foreign) {
    return {
      notSent: "mixed_currencies",
      detail: `row "${foreign.name}" uses a currency whose amounts cannot be compared`,
    };
  }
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
  const storageConditions = conditions.filter((c) => c.field === "storageGb");
  for (const row of pool) {
    if (storageConditions.length && EUROPEAN_STORAGE_RE.test(row.text.normalize("NFKC"))) {
      const detail = `row "${row.name}" has a storage figure that cannot be read for certain`;
      return { notSent: "unreadable_rows", detail };
    }
    const figures = [...row.text.normalize("NFKC").matchAll(STORAGE_FIGURE_RE)].map(
      (m) => numberValue(m.groups?.num ?? "") * (m.groups?.unit.toUpperCase() === "TB" ? 1024 : 1),
    );
    const judgements = figures.map((v) => storageConditions.every((c) => COMPARE[c.op](v, c.value)));
    if (!judgements.every((j) => j === judgements[0])) {
      return {
        notSent: "amount_ambiguous",
        detail: `row "${row.name}" has storage figures that judge differently against the storage condition, so which one it means is undecidable`,
      };
    }
  }
  const priceConditions = conditions.filter((c) => c.field === "price");
  if (priceConditions.length) {
    const asked = goal.normalize("NFKC");
    const perYear = PER_YEAR_RE.test(asked);
    const perMonth = PER_MONTH_RE.test(asked);
    const otherPeriod = pool.find((row) => {
      const year = PER_YEAR_RE.test(row.text);
      const month = PER_MONTH_RE.test(row.text);
      if ((perMonth || perYear) && OTHER_PERIOD_RE.test(row.text)) return true;
      return (perYear && !perMonth && month && !year) || (perMonth && !perYear && year && !month);
    });
    if (otherPeriod) {
      return {
        notSent: "amount_ambiguous",
        detail: `row "${otherPeriod.name}" prices a different period than the goal asks, so its price cannot be compared`,
      };
    }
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

/**
 * Whether the goal has a number that no parsed condition used. Such a figure may be a condition code
 * did not read (a range, a unitless bound, a saving, a negated equality), so the caller must not
 * send on the conditions alone; this is stricter than design section 6.
 */
export function hasUnparsedAmount(goal: string): boolean {
  const text = goal.normalize("NFKC");
  const found = parsedConditionSpans(goal);
  return [...text.matchAll(/\d+/g)].some(
    (m) => !found.some((f) => (m.index ?? 0) >= f.start && (m.index ?? 0) < f.end),
  );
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
