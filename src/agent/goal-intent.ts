/**
 * What a goal asks the agent to do on its own. Jev reads the goal to start a list scan or to go on past a sign-in
 * wall, since a host words the same request in many ways. The word rules left here only hold the agent back, or
 * end a run that has its answer.
 */

import type { ActionCandidate, Policy } from "../core/types.ts";

export const DO_NOT_SUBMIT_RE =
  /\b(do not submit|don't submit|without submitting|draft only|keep ready for review)\b|送信しない|下書き/i;

const WRITES_REVIEW_RE = /\b(write|add|post|leave|submit|rate)\b|\bfor review\b/i;
const ASKED = 0.7;
const NARROWED = 0.5;
const SCAN_QUESTIONS = [
  {
    key: "cheapest",
    instructions:
      "Does `goal` ask to choose, pick or buy whichever item in a list is the cheapest, by pressing something for that item? Only asking what the lowest price is does not count, and neither does being told not to choose.",
  },
  {
    key: "narrowed",
    instructions:
      "Does `goal` limit which items qualify by a property other than price, such as a size, capacity, feature, rating or brand?",
  },
  {
    key: "every",
    instructions: "Does `goal` ask to find all the items of a list that meet a condition, and not just one item?",
  },
  { key: "send", instructions: "Does `goal` ask to submit or send an answer through a form on the page?" },
];
const SEPARATE_JOBS = [
  {
    key: "unrelated",
    instructions:
      "Does `goal` ask for two or more unrelated errands, where the later one does not depend on the earlier one?",
  },
];

const LOOKUP_QUESTION = [
  {
    key: "lookup",
    instructions:
      "Does `goal` ask only to find, show or report something, without adding, changing, submitting, ordering or deleting anything?",
  },
];

/** A goal that changes nothing: the helper LLM then runs its steps read-only. */
export async function onlyLooksUp(policy: Pick<Policy, "scoreNoul">, goal: string): Promise<boolean> {
  const got = await policy.scoreNoul?.({ goal }, LOOKUP_QUESTION, "goal_lookup");
  return (got?.get("lookup") ?? 0) >= ASKED;
}

export type ScanMode = "lowest_price" | "collect";

/** The list scan the goal asks for, or null to leave the page to Jev. The scan presses a button or sends a form. */
export async function scanMode(policy: Pick<Policy, "scoreNoul">, goal: string): Promise<ScanMode | null> {
  if (DO_NOT_SUBMIT_RE.test(goal)) return null;
  const got = await policy.scoreNoul?.({ goal }, SCAN_QUESTIONS, "goal_scan");
  const p = (key: string) => got?.get(key) ?? 0;
  // The price scan takes the cheapest of the whole list, so another condition on the item rules it out.
  if (p("cheapest") >= ASKED) return p("narrowed") < NARROWED ? "lowest_price" : null;
  return p("every") >= ASKED && p("send") >= ASKED ? "collect" : null;
}

/** `scanMode` once per run, asked only on a page that has a list to scan. */
export async function askedScan(
  policy: Pick<Policy, "scoreNoul">,
  goal: string,
  known: { scanMode?: ScanMode | null },
  listed: () => Promise<boolean>,
): Promise<ScanMode | null> {
  if (known.scanMode === null || !(await listed())) return null;
  known.scanMode ??= await scanMode(policy, goal);
  return known.scanMode;
}

/** True when the rest of the goal can be done although one part needs a sign-in. Asked once per run. */
export async function asksSeparateJobs(
  policy: Pick<Policy, "scoreNoul">,
  goal: string,
  known: { separateJobs?: boolean },
): Promise<boolean> {
  if (known.separateJobs === undefined) {
    const got = await policy.scoreNoul?.({ goal }, SEPARATE_JOBS, "goal_jobs");
    known.separateJobs = (got?.get("unrelated") ?? 0) >= ASKED;
  }
  return known.separateJobs;
}

/** A completion that passed over a sign-in wall says so, so the host does not report that part as done. */
export function withSkipped(detail: string | null, blocked: ReadonlySet<string>): string | null {
  if (!blocked.size) return detail;
  return `${detail ?? "done"}; NOT done, sign-in required at ${[...blocked].join(", ")}`;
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

/** The numbers from 2 to 10 the goal writes, in digits or words: the only press counts worth asking about. */
export function countsIn(goal: string): number[] {
  const text = goal.normalize("NFKC").toLowerCase();
  const written = (text.match(/\d+/g) ?? []).map(Number);
  const spelled = NUMBER_WORDS.flatMap((word, i) => (new RegExp(`\\b${word}\\b`).test(text) ? [i + 2] : []));
  const twice = /\btwice\b/.test(text) ? [2] : [];
  return [...new Set([...written, ...spelled, ...twice])].filter((n) => n >= 2 && n <= 10);
}

const pressQuestion = (n: number) => ({
  key: `times_${n}`,
  instructions: `\`control\` is a button on the page. Does \`goal\` ask for this button to be pressed ${n} times, either by saying so or because each press adds one of ${n} things the goal asks for?`,
});

/** How often the goal asks for this control to be pressed, or 0. Jev reads the goal, so a paraphrase counts too. */
export async function askedPresses(policy: Pick<Policy, "scoreNoul">, label: string, goal: string): Promise<number> {
  const counts = countsIn(goal);
  if (!counts.length) return 0;
  const got = await policy.scoreNoul?.({ goal, control: label }, counts.map(pressQuestion), "press_count");
  const scored = counts.map((n) => ({ n, p: got?.get(`times_${n}`) ?? 0 })).sort((a, b) => b.p - a.p);
  return scored[0].p >= ASKED ? scored[0].n : 0;
}

interface PressMemory {
  readonly pressCounts: Map<string, number>;
  readonly presses: ReadonlyMap<string, number>;
}

/** Asks the count of each click already made once: only pressing one of those again is in question. */
export async function notePressCounts(
  policy: Pick<Policy, "scoreNoul">,
  goal: string,
  candidates: readonly ActionCandidate[],
  known: PressMemory,
): Promise<void> {
  for (const { raw, sig } of candidates) {
    const label = String(raw.label ?? "");
    if (raw.kind !== "click" || !known.presses.has(sig) || known.pressCounts.has(label)) continue;
    known.pressCounts.set(label, await askedPresses(policy, label, goal));
  }
}
