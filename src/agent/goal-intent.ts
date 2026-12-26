/** What the goal text allows the deterministic (0-Jev) steps to do on their own. */

export const DO_NOT_SUBMIT_RE =
  /\b(do not submit|don't submit|without submitting|draft only|keep ready for review)\b|送信しない|下書き/i;

const LOWEST_PRICE_RE = /\b(lowest|cheapest)\b.*\b(price|plan|monthly)\b|\b(price|plan)\b.*\b(lowest|cheapest)\b/i;
const COLLECT_LIST_RE =
  /\b(list|collect|matching|find\s+all)\b.*\b(\d+\s*(?:GB|TB)|[€$£]\s*\d+)\b|\b(\d+\s*(?:GB|TB))\b.*\b(less than|under|below|at most|up to)\b/i;
// The lowest-price scan presses the item's button and the collect scan sends a form, so the goal has to ask for it.
const ASKS_CHOICE_RE = /(?<!\b(?:not|never|don't)\s)\b(choose|select|pick)\b[^.!?]*\b(lowest|cheapest)\b/i;
const ASKS_SEND_RE = /\b(submit|send)\b/i;
const WRITES_REVIEW_RE = /\b(write|add|post|leave|submit|rate)\b|\bfor review\b/i;

export type ScanMode = "lowest_price" | "collect";

/** The list scan the goal asks for, or null to leave the page to Jev. */
export function scanMode(goal: string): ScanMode | null {
  if (DO_NOT_SUBMIT_RE.test(goal)) return null;
  if (LOWEST_PRICE_RE.test(goal)) return ASKS_CHOICE_RE.test(goal) ? "lowest_price" : null;
  return COLLECT_LIST_RE.test(goal) && ASKS_SEND_RE.test(goal) ? "collect" : null;
}

/** A goal about reading the reviews, which reading them all completes. Writing one is Jev's work. */
export function readsReviews(goal: string): boolean {
  return /\breview/i.test(goal) && !WRITES_REVIEW_RE.test(goal);
}

const ACTS_RE =
  /\b(press|click|choose|select|pick|submit|send|add|fill|type|enter|set|save|delete|remove|place|book|buy|download|upload|turn|pin|make|write|post|create|change|update|cancel)\b/i;

/** A goal that only asks for information, so that already having the answer completes it. */
export function asksForAnswerOnly(goal: string): boolean {
  return !ACTS_RE.test(goal);
}

const LOOKS_UP_RE =
  /^\s*(get|find|look up|what|which|how|where|when|who|show|list|check|tell me)\b|(教えて|調べて|確認して)(ください)?[。.\s]*$/i;
const MESSAGE_FIELD_RE = /\b(message|comment|enquiry|inquiry)\b|on your mind|お問い合わせ内容|ご質問|本文|メッセージ/i;

/** A question that has led to a write-to-us form: answering it never takes composing or sending a message. */
export function messagesToLookUp(goal: string, actions: readonly { kind?: string; label?: unknown }[]): boolean {
  if (!LOOKS_UP_RE.test(goal) || !asksForAnswerOnly(goal)) return false;
  return actions.some((a) => a.kind === "fill" && MESSAGE_FIELD_RE.test(String(a.label ?? "")));
}

// Presses that put something into the user's account or cart, each with the words by which a goal asks for it.
const CHANGES: readonly (readonly [RegExp, RegExp])[] = [
  [/\b(wish ?list|favou?rites?)\b|お気に入り/i, /wish ?list|favou?rite|お気に入り/i],
  [/\badd to compare\b|比較に追加/i, /compar|比較/i],
  [/\badd to (cart|basket|bag)\b|カートに/i, /cart|basket|\bbag\b|buy|order|purchase|checkout|カート|購入|注文/i],
  [/\b(buy now|place order)\b|注文を確定|購入する/i, /buy|order|purchase|checkout|book|reserve|注文|購入/i],
  [/^\s*(un)?subscribe\b|購読する/i, /subscri|newsletter|購読/i],
];

/** A press that would change the user's account or cart although the goal does not ask for that. */
export function unrequestedChange(label: string, goal: string): boolean {
  return CHANGES.some(([press, asked]) => press.test(label) && !asked.test(goal));
}

// A numbered item the goal names, such as "Sage Cushion 420": the last two capitalized words and the number.
const NUMBERED_ITEM_RE = /\b([A-Z][a-z]+ [A-Z][a-z]+) (\d+)\b/g;

/** A press on the same item under another number than the one the goal names. */
export function otherItem(label: string, goal: string): boolean {
  const items = [...goal.matchAll(NUMBERED_ITEM_RE)];
  if (items.some(([item]) => new RegExp(`${item}\\b`).test(label))) return false;
  return items.some(([, name]) => new RegExp(`\\b${name} \\d+\\b`).test(label));
}

const NUMBER_WORDS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const COUNT = `(\\d{1,2}|${NUMBER_WORDS.join("|")})`;
const ADD_COUNT_RE = new RegExp(`\\b(?:add|press|click|tap)\\s+${COUNT}\\s+(?:more\\s+)?([a-z]{3,})`, "gi");
const TIMES_RE = new RegExp(`\\b${COUNT}\\s+times\\b|(\\d{1,2})\\s*回`, "i");

const countOf = (text: string): number => Number(text) || NUMBER_WORDS.indexOf(text.toLowerCase()) + 2;

/** How often the goal asks for this control to be pressed ("add 3 guests" for "Add guest"), or 0 when it does not. */
export function askedPresses(label: string, goal: string): number {
  const words = label.toLowerCase();
  for (const [, count, noun] of goal.matchAll(ADD_COUNT_RE)) {
    if (new RegExp(`\\b${noun.toLowerCase().replace(/s$/, "")}s?\\b`).test(words)) return countOf(count);
  }
  const times = TIMES_RE.exec(goal);
  return times && words && goal.toLowerCase().includes(words) ? countOf(times[1] ?? times[2]) : 0;
}
