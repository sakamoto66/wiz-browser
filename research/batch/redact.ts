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
  return Object.entries(env).flatMap(([name, raw]) => {
    // A key read from a file may end in a line break, which the host does not print back.
    const value = raw?.trim();
    if (!name.endsWith("_API_KEY") || !value || value.length < MIN_LENGTH) return [];
    const forms = [
      value,
      value.normalize("NFKC"),
      JSON.stringify(value).slice(1, -1),
      encodeURIComponent(value),
      new URLSearchParams({ k: value }).toString().slice(2),
      html(value),
    ];
    return [{ name, forms: [...new Set(forms)] }];
  });
}

export function maskSecrets(text: string, secrets: readonly Secret[]): string {
  // Longest first over all keys, so that no form is broken up by a shorter one inside it, of the same key or another.
  const every = secrets.flatMap(({ name, forms }) => forms.map((form) => ({ name, form })));
  let masked = text;
  for (const { name, form } of every.sort((a, b) => b.form.length - a.form.length)) {
    masked = masked.split(form).join(`[secret:${name}]`);
  }
  return masked;
}

/** True when a key is written whole in the text. */
const holds = ({ forms }: Secret, text: string) => forms.some((form) => text.includes(form));

/** The names of the keys written whole in the text. */
export const leakedSecrets = (text: string, secrets: readonly Secret[]): string[] =>
  secrets.filter((secret) => holds(secret, text)).map(({ name }) => name);

/** Every string of a message, with the path it is under. */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === "string") yield [path, value];
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) yield* strings(inner, `${path}.${key}`);
  }
}

/**
 * Looks for keys cut between the messages of a log, given its lines one at a time as the host wrote them. A message or
 * a tool's output arrives in pieces, so the strings at the same place of one kind of update (of one tool call) are
 * joined, keeping only as much as a key could reach back over. Each key is looked for with only its own whole
 * occurrences masked, so that another key that is a part of it does not hide it.
 */
export function cutChecker(secrets: readonly Secret[]): { add(line: string): void; names(): string[] } {
  const found = new Set<string>();
  const tails = new Map<string, string>();
  const keep = secrets.map(({ forms }) => Math.max(...forms.map((form) => form.length)) - 1);
  return {
    add(line) {
      if (!secrets.length) return;
      let params: { update?: { sessionUpdate?: unknown; toolCallId?: unknown } } | undefined;
      let method: unknown;
      try {
        ({ params, method } = JSON.parse(line) ?? {});
      } catch {
        return;
      }
      const kind = `${params?.update?.sessionUpdate ?? method} ${params?.update?.toolCallId ?? ""}`;
      for (const [path, text] of strings(params, "")) {
        secrets.forEach((secret, i) => {
          const at = `${i} ${kind} ${path}`;
          const joined = (tails.get(at) ?? "") + maskSecrets(text, [secret]);
          if (holds(secret, joined)) found.add(secret.name);
          tails.set(at, joined.slice(-keep[i]));
        });
      }
    },
    names: () => [...found],
  };
}
