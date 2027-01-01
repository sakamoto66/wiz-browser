/**
 * The one place known values and secrets are matched and replaced before anything is written
 * (docs/design/data-protection.md section 2). The URL cleaner that uses it is in url-shape.ts
 * (section 3): "replace" keeps the address openable with registered values exchanged for
 * `{name}`, "shape" keeps only the kind of page for a site-memory key.
 */

import { decodeStrict, REDACTED, redactUrl } from "./url-shape.ts";

const MIN_MASKED_CHARS = 2;
/** A secret this long is replaced wherever it appears; a shorter one could be part of any ordinary word. */
const MIN_UNBOUNDED_SECRET_CHARS = 8;
/** Placeholders the shape backstop leaves alone, besides the ones registered here. */
const WRITTEN_PLACEHOLDER = String.raw`\{[A-Za-z_][A-Za-z0-9_-]*\}|\[secret:[A-Za-z0-9_-]+\]`;

/** Words that make a query parameter name secret-named: `access_token` and `apiKey` are, `monkey` is not. */
const SECRET_PARAM_WORDS = new Set([
  "token",
  "key",
  "apikey",
  "sig",
  "signature",
  "secret",
  "password",
  "passwd",
  "pwd",
  "pw",
  "pass",
  "auth",
  "session",
  "code",
  "credential",
  "credentials",
]);

function isSecretParamName(rawName: string): boolean {
  let name = rawName;
  try {
    name = decodeURIComponent(rawName.replace(/\+/g, " "));
  } catch {
    // An undecodable name is matched as written.
  }
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((word) => SECRET_PARAM_WORDS.has(word));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Same boundary rule as `masker` in mask.ts: not inside a longer word or number. */
function bounded(form: string): string {
  const kind = (char: string) => (/[A-Za-z]/.test(char) ? "[A-Za-z]" : /[0-9]/.test(char) ? "[0-9]" : null);
  const chars = [...form];
  const [before, after] = [kind(chars[0] ?? ""), kind(chars[chars.length - 1] ?? "")];
  return `${before ? `(?<!${before})` : ""}${escapeRegExp(form)}${after ? `(?!${after})` : ""}`;
}

function htmlEscaped(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function fullwidth(value: string): string {
  return [...value]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (char === " ") return "　";
      return code >= 0x21 && code <= 0x7e ? String.fromCodePoint(code + 0xfee0) : char;
    })
    .join("");
}

/** Every written form of a registered value that matching has to recognize. */
function formsOf(value: string): string[] {
  // encodeURIComponent throws on a lone surrogate, which a JSON argument can carry.
  const encodable = value.replace(/\p{Surrogate}/gu, "\uFFFD");
  const forms = new Set<string>([
    value,
    value.normalize("NFKC"),
    encodeURIComponent(encodable),
    encodeURIComponent(encodable).replaceAll("%20", "+"),
    value.replaceAll(" ", "+"),
    JSON.stringify(value).slice(1, -1),
    htmlEscaped(value),
    fullwidth(value),
    value.toLowerCase(),
  ]);
  forms.delete("");
  return [...forms];
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function shapeMaskPart(text: string): string {
  return text
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, REDACTED)
    .replace(/\b(?:\d[ -]?){12,}\d\b/g, (match) => {
      const digits = match.replace(/\D/g, "");
      return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? REDACTED : match;
    })
    .replace(/\bBearer\s+\S+/g, `Bearer ${REDACTED}`)
    .replace(
      /(?<![A-Za-z0-9])(api[_-]?key|apikey|secret|token|password|passwd|pwd|authorization)\b(\s*[:=]\s*)\S{8,}/gi,
      (_match, name: string, sep: string) => `${name}${sep}${REDACTED}`,
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|xox[bpars]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g,
      REDACTED,
    )
    .replace(/(?<!\d)\+\d[\d\s-]{7,}\d(?!\d)/g, REDACTED)
    .replace(/(?<!\d)0\d{1,4}-\d{1,4}-\d{4}(?!\d)/g, REDACTED);
}

/** One registered value as it appears in text: which written forms, and what each becomes. */
interface Entry {
  form: string;
  pattern: string;
  replacement: string;
}

export class Redactor {
  /** Exact registered value to its replacement; the first name given for a value wins. */
  private readonly values = new Map<string, string>();
  private readonly secrets = new Map<string, string>();
  private pattern: RegExp | null = null;
  private replacements = new Map<string, string>();
  private kept: RegExp | null = null;

  addValue(name: string, value: string): void {
    if (!value || this.values.has(value) || this.secrets.has(value)) return;
    // A field without a label still holds a value to mask.
    this.values.set(value, `{${name || "value"}}`);
    this.pattern = null;
  }

  addSecret(name: string, value: string): void {
    if (!name || !value || this.secrets.has(value)) return;
    this.secrets.set(value, `[secret:${name}]`);
    this.pattern = null;
  }

  /** Whether anything is registered. */
  get size(): number {
    return this.values.size + this.secrets.size;
  }

  /** The names values are registered under. */
  valueNames(): Set<string> {
    return new Set([...this.values.values()].map((replacement) => replacement.slice(1, -1)));
  }

  /** Whether a registered value or secret appears anywhere in the text. */
  contains(text: string): boolean {
    return this.registered(text) !== text;
  }

  /** The replacement for a whole string equal to a registered value in any written form, else null. */
  whole(raw: string): string | null {
    for (const [value, replacement] of this.secrets) {
      if (formsOf(value).includes(raw)) return replacement;
    }
    for (const [value, replacement] of this.values) {
      if (formsOf(value).includes(raw)) return replacement;
    }
    return null;
  }

  /** Like `whole`, but compares case-insensitively: old site-memory keys were lowercased. */
  wholeInsensitive(raw: string): string | null {
    const lowered = raw.toLowerCase();
    for (const [value, replacement] of this.secrets) {
      if (value.toLowerCase() === lowered) return replacement;
    }
    for (const [value, replacement] of this.values) {
      if (value.toLowerCase() === lowered) return replacement;
    }
    return null;
  }

  private compile(): { pattern: RegExp | null; replacements: Map<string, string> } {
    if (this.pattern) return { pattern: this.pattern, replacements: this.replacements };
    const entries: Entry[] = [];
    const seen = new Set<string>();
    const add = (value: string, replacement: string, secret = false) => {
      for (const form of formsOf(value)) {
        if ([...form].length < MIN_MASKED_CHARS || seen.has(form)) continue;
        seen.add(form);
        const anywhere = secret && [...form].length >= MIN_UNBOUNDED_SECRET_CHARS;
        entries.push({ form, replacement, pattern: anywhere ? escapeRegExp(form) : bounded(form) });
      }
    };
    // Secrets first (design section 2, step 1), then values longest first in one pass.
    for (const [value, replacement] of this.secrets) add(value, replacement, true);
    for (const [value, replacement] of this.values) add(value, replacement);
    entries.sort((a, b) => [...b.form].length - [...a.form].length);
    this.replacements = new Map(entries.map((entry) => [entry.form, entry.replacement]));
    this.pattern = entries.length ? new RegExp(entries.map((entry) => entry.pattern).join("|"), "g") : null;
    const own = [...new Set(entries.map((entry) => escapeRegExp(entry.replacement)))];
    this.kept = new RegExp(`(${[...own, WRITTEN_PLACEHOLDER].join("|")})`, "g");
    return { pattern: this.pattern, replacements: this.replacements };
  }

  /** Registered secrets and values only, in every written form. */
  private registered(text: string): string {
    const { pattern, replacements } = this.compile();
    if (!pattern) return text;
    return text.replace(pattern, (form) => replacements.get(form) ?? form);
  }

  /** Shape-based backstop for what no registered value matched (design section 2, step 3). */
  private shaped(text: string): string {
    this.compile();
    return text
      .split(this.kept ?? new RegExp(`(${WRITTEN_PLACEHOLDER})`, "g"))
      .map((part, i) => (i % 2 === 1 ? part : shapeMaskPart(part)))
      .join("");
  }

  private matched(text: string): string {
    return this.shaped(this.registered(text));
  }

  text(raw: string): string {
    // Matching reads the NFKC form too; the text is rewritten in it only when that finds something.
    const normalized = raw.normalize("NFKC");
    const source = normalized !== raw && this.matched(normalized) !== normalized ? normalized : raw;
    const masked = this.matched(source);
    return masked.replace(/https?:\/\/[^\s"'<>]+/g, (url) => this.url(url));
  }

  /** A short string such as a label: a whole match is replaced even for a one-character value. */
  label(raw: string): string {
    return this.whole(raw) ?? this.whole(raw.normalize("NFKC")) ?? this.text(raw);
  }

  /** The "replace" URL use: registered values and secrets become `{name}` / `[secret:name]`. */
  url(raw: string): string {
    // An address that does not parse keeps no query or fragment.
    return redactUrl(raw, "replace", this) ?? this.matched(raw.split(/[?#]/)[0]);
  }

  /** The "shape" URL use for one path segment (design section 3's table), given its decoded text. */
  segment(segment: string): string {
    const whole = this.whole(segment);
    if (whole) return whole;
    if (this.contains(segment)) return ":x";
    if (/^[a-z-]+$/.test(segment) && [...segment].length <= 30) return segment;
    if (/^v\d+$/.test(segment)) return segment;
    if (/^\d+$/.test(segment)) return ":n";
    return ":x";
  }

  /** Path of the "shape" URL use: `/seg/seg?names`, query values dropped. */
  shapePath(parsed: URL): string {
    const segments = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => this.segment(decodeStrict(segment)));
    const keys = [...new Set([...parsed.searchParams.keys()])].sort();
    return `/${segments.join("/")}${keys.length ? `?${keys.join("&")}` : ""}`;
  }

  /**
   * A query value in the "replace" use: secret-named parameters are hidden, and in the rest only registered
   * values and secrets are exchanged, so the address still opens (design section 3).
   */
  queryValue(name: string, decodedValue: string): string {
    if (isSecretParamName(name)) return REDACTED;
    return this.registered(decodedValue);
  }
}
