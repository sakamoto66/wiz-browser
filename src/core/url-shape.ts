/**
 * The one URL cleaner (docs/design/data-protection.md section 3), in its two uses.
 * "replace" builds an address that still opens, with registered values exchanged for
 * `{name}`; "shape" returns only the kind of page. Both drop user info and hash values.
 */

/** What the URL cleaner asks of a redactor; the Redactor class satisfies it structurally. */
export interface UrlCleaner {
  whole(raw: string): string | null;
  text(raw: string): string;
  shapePath(parsed: URL): string;
  queryValue(name: string, decodedValue: string): string;
}

export const REDACTED = "<redacted>";
const PLACEHOLDER = /(\{[^{}]+}|\[secret:[^\]]+])/g;

/** Percent-decoding without the query convention: in a path or fragment, `+` is a plus. */
export function decodeStrict(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment.replace(/\+/g, " "));
  } catch {
    return segment;
  }
}

/** A whole path segment that is an email address, as opposed to a scoped name such as `@channel`. */
const EMAIL_SEGMENT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Encodes a masked value for a query string, keeping `{name}` placeholders readable for later `fillParams`. */
function encodeQueryValue(masked: string): string {
  return masked
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? part : encodeURIComponent(part.replace(/\p{Surrogate}/gu, "\uFFFD"))))
    .join("");
}

/** Writes a changed path segment, keeping `{name}` and the redaction mark readable. */
function encodePathValue(masked: string): string {
  return masked
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? part : part.split(REDACTED).map(encodeURIComponent).join(REDACTED)))
    .join("");
}

/** A placeholder `new URL` percent-encoded (an address masked before, or typed with one) back as `{name}`. */
function keepPlaceholders(segment: string): string {
  return segment.replace(/%7B((?:(?!%7[BD]).)+)%7D/gi, (encoded, name: string) => {
    const decoded = decodeStrict(name);
    return /^[\p{L}\p{N}\p{M} _*()-]+$/u.test(decoded) ? `{${decoded}}` : encoded;
  });
}

export type UrlMode = "replace" | "shape";

/**
 * The one URL cleaner. "replace" builds an address that still opens; "shape" returns only the
 * path shape with query names. Both drop user info and hash values. An address that does not
 * parse is null in both uses.
 */
export function redactUrl(raw: unknown, mode: UrlMode, cleaner: UrlCleaner): string | null {
  if (typeof raw !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (mode === "shape") return cleaner.shapePath(parsed);
  parsed.username = "";
  parsed.password = "";
  const hasAuthority = Boolean(parsed.host) || ["file:", "ws:", "wss:", "ftp:"].includes(parsed.protocol);
  if (!hasAuthority) return cleaner.text(parsed.href);
  const path = parsed.pathname
    .split("/")
    .map((segment) => {
      const decoded = decodeStrict(segment);
      // A registered value becomes its placeholder; a whole email-address segment is replaced.
      // Other segments, scoped names included, keep their written form.
      const whole = cleaner.whole(decoded);
      if (whole) return whole;
      if (EMAIL_SEGMENT.test(decoded)) return REDACTED;
      const masked = cleaner.text(decoded);
      return masked === decoded ? keepPlaceholders(segment) : encodePathValue(masked);
    })
    .join("/");
  const query = replaceQuery(raw, cleaner);
  const hash = replaceHash(parsed.hash, cleaner);
  // Only a hostname that is itself a registered value is exchanged; a value merely inside
  // a hostname ("test" in demo.test) is part of the site's own name and stays.
  const wholeHost = parsed.hostname ? cleaner.whole(parsed.hostname) : null;
  const host = wholeHost ? `${wholeHost}${parsed.port ? `:${parsed.port}` : ""}` : parsed.host;
  return `${parsed.protocol}//${host}${path}${query}${hash}`;
}

/** The fragment in the "replace" use: a value after `#` is hidden, and nothing registered survives. */
function replaceHash(hash: string, cleaner: UrlCleaner): string {
  if (!hash) return "";
  if (hash.includes("=")) return `#${encodeURIComponent(REDACTED)}`;
  const decoded = decodeStrict(hash.slice(1));
  const masked = cleaner.text(decoded);
  if (masked === decoded) return hash;
  return `#${masked
    .split(PLACEHOLDER)
    .map((part, i) => (i % 2 === 1 ? part : encodeURI(part)))
    .join("")}`;
}

/** The query of a "replace" URL rebuilt parameter by parameter, so `{name}` placeholders stay literal. */
function replaceQuery(raw: string, cleaner: UrlCleaner): string {
  const at = raw.indexOf("?");
  if (at < 0) return "";
  const hashAt = raw.indexOf("#", at);
  const source = raw.slice(at + 1, hashAt < 0 ? undefined : hashAt);
  const parts = source
    .split("&")
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      const rawName = eq < 0 ? part : part.slice(0, eq);
      const rawValue = eq < 0 ? "" : part.slice(eq + 1);
      const name = decodeSegment(rawName);
      const value = decodeSegment(rawValue);
      const masked = cleaner.queryValue(name, value);
      // Unchanged values keep their written form; changed ones are encoded around placeholders.
      return `${rawName}=${masked === value ? rawValue : encodeQueryValue(masked)}`;
    });
  return parts.length ? `?${parts.join("&")}` : "";
}
