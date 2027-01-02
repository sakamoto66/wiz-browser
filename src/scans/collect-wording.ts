/**
 * The wording a collect goal may carry that collect-conditions.ts does not read into a condition
 * (press-safety section 6): with any of it, nothing is sent on the read conditions.
 */

import { parsedConditionSpans } from "./collect-conditions.ts";

// Wording that changes which items qualify and that the patterns above do not read. Each is matched
// against the goal with the read conditions blanked out, unless it must see the unit before it.
const UNREAD_OUTSIDE: readonly RegExp[] = [
  // A superlative asks for some of the matching items, not all of them.
  /\b(?:cheapest|cheaper|least(?!\s+once)|most(?!\s+once)|lowest|highest|largest|biggest|smallest|best|priciest|dearest|greatest|fewest|maximal)\b|最安|最も|最大|最小|一番/i,
  // An exclusion worded without a negation.
  /\b(?:apart|aside)\s+from\b|\b(?:skip|ignor|omit|avoid)\w*|\b(?:besides|minus|exclusion|except(?:ing)?)\b|\bexclud\w*|\bleav(?:e|es|ing)\s+out\b|\b(?:instead\s+of|rather\s+than)\b[^.,;]*§/i,
  // Comparisons code does not read: "exceeding", "at or above", "or equal to", "100GB強".
  /\bbeyond\b[^.,;]{0,20}§|\b(?:exceed\w*|in\s+excess\s+of|at\s+or\s+(?:above|below|over|under)|than\s+or|or\s+equal|neither|nor)\b|\bat\s+or\s+§|(?:§|\d|GB|TB|円|ドル|ユーロ|ポンド)\s*[強弱位]/i,
  // Amounts written as words.
  /\b(?:hundred|thousand|gigabytes?|terabytes?)\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty)[\s-]+(?:GB|TB|dollars?|euros?|pounds?|yen)\b|[百千万]\s*(?:GB|TB|円|ドル|ユーロ|ポンド)/i,
  // A comparison that belongs to no read condition ("200 GB of storage or more").
  /\b(?:or|and)\s+(?:more|less|fewer|larger|bigger|higher|greater|smaller|above|over|up|below|under|better)\b|(?:\d|GB|TB|ドル|円|ユーロ|ポンド|§)\s*(?:以上|以下|以内|未満|超)/i,
];
const UNREAD_ANYWHERE: readonly RegExp[] = [
  /\b(?:about|around|approximately|approx\.?|roughly|nearly|close\s+to|from)\s+\d|(?:約|およそ|~|〜)\s*\d/i,
  /(?:GB|TB)\s*(?:\+|or\s+so\b|plus\b|まで|から|程度|くらい|ぐらい|前後|ほど|[強弱位]|より(?![多少大小高安上下]))/i,
  // "1.500" and "1,5" are European number writing, which NUM would read as 1.5 and 5.
  /\d\.\d{3}(?!\d)|\d,\d{1,2}(?![\d,])/,
];
/** Conditions code can only join with "and". */
const OR_BETWEEN_RE = /\b(?:or|either)\b|または|もしくは|あるいは|か、/i;
/** A GB figure that is not storage. */
const NOT_STORAGE_RE = /\b(?:RAM|memory|bandwidth|transfer)\b|メモリ|転送|帯域/i;

/** Whether `goal` has wording that the read conditions do not carry, so nothing may be sent on them. */
export function hasUnreadWording(goal: string): boolean {
  const text = goal.normalize("NFKC");
  const found = parsedConditionSpans(text);
  let outside = "";
  let from = 0;
  for (const f of found) {
    outside += `${text.slice(from, f.start)}§ `; // § marks where a condition was
    from = f.end;
  }
  outside += text.slice(from);
  if (UNREAD_OUTSIDE.some((re) => re.test(outside)) || UNREAD_ANYWHERE.some((re) => re.test(text))) return true;
  if (found.some((f, i) => i > 0 && OR_BETWEEN_RE.test(text.slice(found[i - 1].end, f.start)))) return true;
  return found.some((f) => f.field === "storageGb") && NOT_STORAGE_RE.test(text);
}
