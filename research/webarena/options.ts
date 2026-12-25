/** Reads the WebArena subcommands' options from argv: named values, boolean flags, and the arguments left over. */

import { UsageError } from "../../src/args.ts";

/** Extracts named string options and boolean flags from argv, returning them and the remaining args. */
export function takeOptions(
  argv: string[],
  valueNames: string[],
  flagNames: string[] = [],
): { values: Record<string, string | null>; flags: Record<string, boolean>; rest: string[] } {
  const values: Record<string, string | null> = Object.fromEntries(valueNames.map((n) => [n, null]));
  const flags: Record<string, boolean> = Object.fromEntries(flagNames.map((n) => [n, false]));
  const rest: string[] = [];
  const valueSet = new Set(valueNames);
  const flagSet = new Set(flagNames);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }
    const eq = token.indexOf("=");
    const name = eq < 0 ? token.slice(2) : token.slice(2, eq);
    if (flagSet.has(name)) {
      if (eq >= 0) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    if (valueSet.has(name)) {
      if (eq >= 0) {
        values[name] = token.slice(eq + 1);
      } else {
        const next = argv[++i];
        if (next === undefined) throw new UsageError(`--${name} expects a value`);
        values[name] = next;
      }
      continue;
    }
    rest.push(token);
  }
  return { values, flags, rest };
}

export function parseTaskId(raw: string | null): number {
  if (raw === null || !/^\d+$/.test(raw.trim())) throw new UsageError("--task-id must be a non-negative integer");
  return Number.parseInt(raw.trim(), 10);
}

export function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw.trim())) throw new UsageError(`${flag} must be a positive integer`);
  const value = Number.parseInt(raw.trim(), 10);
  if (value < 1) throw new UsageError(`${flag} must be a positive integer`);
  return value;
}

export function parseSitesList(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}

export function statusOption(argv: string[]): string | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--status") return argv[i + 1] ?? null;
    if (argv[i].startsWith("--status=")) return argv[i].slice("--status=".length);
  }
  return null;
}
