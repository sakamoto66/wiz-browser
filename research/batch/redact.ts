/**
 * Keeps the API keys of a run out of its stored output. The batch knows the values it hands to a run, so they are
 * matched as values: a key of any vendor is found, without guessing its shape.
 */

/** A key to mask, with every way it may be written. */
export interface Secret {
  name: string;
  forms: string[];
}

// A shorter value is a placeholder, not a key, and masking it would eat ordinary text.
const MIN_LENGTH = 8;

const html = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The `*_API_KEY` values of an environment. */
export function secretsOf(env: NodeJS.ProcessEnv): Secret[] {
  return Object.entries(env).flatMap(([name, value]) => {
    if (!name.endsWith("_API_KEY") || !value || value.length < MIN_LENGTH) return [];
    const forms = [
      value,
      value.normalize("NFKC"),
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      new URLSearchParams({ k: value }).toString().slice(2),
      html(value),
    ];
    // Longest first, so that no form is broken up by a shorter one inside it.
    return [{ name, forms: [...new Set(forms)].sort((a, b) => b.length - a.length) }];
  });
}

export function maskSecrets(text: string, secrets: readonly Secret[]): string {
  let masked = text;
  for (const { name, forms } of secrets) {
    for (const form of forms) masked = masked.split(form).join(`[secret:${name}]`);
  }
  return masked;
}

/** The text of the protocol's chunks, joined by kind: a message arrives in pieces, and a key may be cut between two. */
function joinedChunks(log: string): string[] {
  const joined = new Map<string, string>();
  for (const line of log.split("\n")) {
    if (!line.includes("_chunk")) continue;
    try {
      const update = JSON.parse(line)?.params?.update;
      const kind = update?.sessionUpdate;
      const text = update?.content?.text;
      if (typeof kind === "string" && typeof text === "string") joined.set(kind, (joined.get(kind) ?? "") + text);
    } catch {
      // Not a protocol message.
    }
  }
  return [...joined.values()];
}

/** The names of the keys still in a log, in a line or across its messages. */
export function leakedSecrets(log: string, secrets: readonly Secret[]): string[] {
  const texts = [log, ...joinedChunks(log)];
  return secrets
    .filter(({ forms }) => forms.some((form) => texts.some((text) => text.includes(form))))
    .map(({ name }) => name);
}
