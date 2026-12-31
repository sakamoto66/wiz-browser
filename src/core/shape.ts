/** Validators for the hand-written JSON config files (aux.json, browsers.json). */

import { readFileSync } from "node:fs";
import { SessionError } from "./errors.ts";
import { jsonErrorWithoutText, quote } from "./format.ts";

export type Check = (value: unknown, where: string) => void;

export function fail(where: string, expected: string): never {
  throw new SessionError(`${where} must be ${expected}`);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const flag: Check = (value, where) => {
  if (typeof value !== "boolean") fail(where, "true or false");
};
export const positiveInt: Check = (value, where) => {
  if (!Number.isInteger(value) || (value as number) <= 0) fail(where, "a positive integer");
};
export const table: Check = (value, where) => {
  if (!isObject(value) || Object.values(value).some((v) => typeof v !== "string")) fail(where, "an object of strings");
};
export const anything: Check = () => {};

/** An object with these keys only; a name ending in ! is required. */
export function shape(keys: Record<string, Check>): Check {
  return (value, where) => {
    if (!isObject(value)) fail(where, "an object");
    const known = new Map(Object.entries(keys).map(([key, check]) => [key.replace(/!$/, ""), { key, check }]));
    for (const name of Object.keys(value)) {
      if (!known.has(name)) throw new SessionError(`${where} has an unknown key ${quote(name)}`);
    }
    for (const [name, { key, check }] of known) {
      if (value[name] !== undefined) check(value[name], `${where}.${name}`);
      else if (key.endsWith("!")) throw new SessionError(`${where}.${name} is required`);
    }
  };
}

/** Parses a JSON file. The error never quotes the file, which may hold a secret. */
export function parseJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SessionError(`${path} is not valid JSON: ${jsonErrorWithoutText(error)}`);
  }
}
