/**
 * Looks for the current API keys in the stored run logs.
 *
 *   node research/redact-logs.ts [--apply] [DIR]
 *
 * Prints the names of the files and of the keys, never a value. With `--apply` each value becomes `[secret:NAME]`.
 * Only logs are read (`.ndjson`, `.stderr`, `.log` and unfinished `.partial-PID`): HAR files and scores stay as they
 * are. The keys are those of the environment, so run it before a leaked key is replaced.
 */

import { createReadStream } from "node:fs";
import { open, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { alive } from "../src/engines/process.ts";
import { cutChecker, leakedSecrets, maskSecrets, type Secret, secretsOf } from "./batch/redact.ts";

const LOG_FILE = /\.(ndjson|stderr|log)$|\.partial-\d+$/;

export interface Found {
  file: string;
  names: string[];
  /** True when a key is cut between two messages, which rewriting lines cannot remove. */
  split: boolean;
  /** True when a running batch is still writing the file, which is then left as it is. */
  live?: true;
}

/** Each line with its line break, as the file has it. */
async function* lines(file: string): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  for await (const chunk of createReadStream(file)) {
    const parts = (rest + decoder.write(chunk as Buffer)).split(/(?<=\n)/);
    rest = parts.at(-1)?.endsWith("\n") ? "" : (parts.pop() ?? "");
    yield* parts;
  }
  rest += decoder.end();
  if (rest) yield rest;
}

/** The keys written whole in a line, and those cut between the messages of an acpx log. */
async function keysIn(file: string, secrets: readonly Secret[], messages: boolean) {
  const names = new Set<string>();
  const cut = cutChecker(messages ? secrets : []);
  for await (const line of lines(file)) {
    for (const name of leakedSecrets(line, secrets)) names.add(name);
    cut.add(line);
  }
  return { names, across: cut.names() };
}

async function rewrite(file: string, secrets: readonly Secret[]): Promise<void> {
  const before = await stat(file);
  const next = `${file}.redacting`;
  await rm(next, { force: true });
  const out = await open(next, "wx", 0o600);
  try {
    for await (const line of lines(file)) await out.write(maskSecrets(line, secrets));
  } finally {
    await out.close();
  }
  await rename(next, file);
  await utimes(file, before.atime, before.mtime);
}

export async function redactLogs(dir: string, secrets: readonly Secret[], apply: boolean): Promise<Found[]> {
  const found: Found[] = [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !LOG_FILE.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    // Only an acpx log has messages in pieces, and rewriting lines cannot remove a key cut between them.
    const { names, across } = await keysIn(file, secrets, /\.ndjson(\.partial-\d+)?$/.test(entry.name));
    if (!names.size && !across.length) continue;
    const pid = /\.partial-(\d+)$/.exec(entry.name)?.[1];
    const live = pid !== undefined && alive(Number(pid));
    // Replacing a file that is being written would lose what is written after.
    if (apply && names.size && !live) await rewrite(file, secrets);
    found.push({
      file,
      names: [...new Set([...names, ...across])].sort(),
      split: across.length > 0,
      ...(live ? { live } : {}),
    });
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const dir = args.find((arg) => !arg.startsWith("--")) ?? "runs";
  const secrets = secretsOf(process.env);
  if (!secrets.length) throw new Error("no *_API_KEY in the environment, so there is nothing to look for");
  console.log(`looking for ${secrets.map((secret) => secret.name).join(", ")} in ${dir}`);
  const found = await redactLogs(dir, secrets, apply);
  for (const { file, names, split, live } of found) {
    const notes = [
      ...(split ? ["cut between messages: remove the file by hand"] : []),
      ...(live ? ["still being written: left as it is"] : []),
    ];
    console.log(`${file}: ${names.join(", ")}${notes.length ? ` (${notes.join("; ")})` : ""}`);
  }
  console.log(`${found.length} file(s)${apply ? ", rewritten where a line held a key" : ""}`);
}
