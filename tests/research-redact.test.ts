import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { redactedWriter, runAcpx } from "../research/batch/acpx-run.ts";
import { leakedSecrets, maskSecrets, secretsOf } from "../research/batch/redact.ts";
import { redactLogs } from "../research/redact-logs.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const tmpPath = () => {
  const dir = mkdtempSync(join(tmpdir(), "wiz-redact-test-"));
  made.push(dir);
  return dir;
};
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

// Made-up values with no vendor prefix, so only matching by value can find them.
const KEY = "tsf_0123456789abcdefghij";
const ODD = 'pa ss"word&0123456789';
const secrets = secretsOf({ TYPESAFE_API_KEY: KEY, ODD_API_KEY: ODD, SHORT_API_KEY: "abc", HOME: "/home/x-y-z-w" });

const chunk = (text: string) =>
  JSON.stringify({ params: { update: { sessionUpdate: "agent_message_chunk", messageId: "m", content: { text } } } });

describe("research/batch/redact.ts", () => {
  it("takes only the *_API_KEY values long enough to be a key", () => {
    expect(secrets.map((secret) => secret.name).sort()).toEqual(["ODD_API_KEY", "TYPESAFE_API_KEY"]);
  });

  it("masks a value as written, in JSON, in a URL, in a form and in HTML", () => {
    const written = [
      ODD,
      JSON.stringify(ODD),
      encodeURIComponent(ODD),
      new URLSearchParams({ k: ODD }).toString(),
      "pa ss&quot;word&amp;0123456789",
    ];
    for (const text of written) {
      const masked = maskSecrets(`before ${text} after`, secrets);
      expect(masked).toContain("[secret:ODD_API_KEY]");
      expect(masked).not.toContain("0123456789");
    }
  });

  it("finds a key split over two messages", () => {
    const log = `${chunk(KEY.slice(0, 9))}\n${chunk(KEY.slice(9))}\n`;
    expect(leakedSecrets(log, secrets)).toEqual(["TYPESAFE_API_KEY"]);
    expect(leakedSecrets(`${chunk("nothing here")}\n`, secrets)).toEqual([]);
  });
});

describe("the acpx log writer with secrets", () => {
  it("writes under a temporary name until the log has been checked", async () => {
    const file = join(tmpPath(), "log");
    const writer = redactedWriter(file, undefined, secrets);
    writer.write(`{"text":"key ${KEY}"}\n`);
    expect(existsSync(file)).toBe(false);
    expect(await writer.end()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe('{"text":"key [secret:TYPESAFE_API_KEY]"}\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("keeps no file when a key is still there", async () => {
    const dir = tmpPath();
    const writer = redactedWriter(join(dir, "log"), undefined, secrets);
    writer.write(`${chunk(KEY.slice(0, 9))}\n${chunk(KEY.slice(9))}\n`);
    expect(await writer.end()).toEqual(["TYPESAFE_API_KEY"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("removes what a dead batch left, and not what a live one is writing", async () => {
    const dir = tmpPath();
    writeFileSync(join(dir, "a.partial-999999999"), KEY);
    writeFileSync(join(dir, `b.partial-${process.pid}`), "live");
    await redactedWriter(join(dir, "log"), undefined, secrets).end();
    expect(readdirSync(dir).sort()).toEqual([`b.partial-${process.pid}`, "log"]);
  });

  it("masks the keys of the run's environment and fails a run whose log had to be removed", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter() });
    const file = join(tmpPath(), "log");
    const done = runAcpx(
      [],
      { cwd: "/", env: { TYPESAFE_API_KEY: KEY }, log: file, limitMs: 60_000 },
      (() => child) as never,
    );
    child.stdout.emit("data", Buffer.from(`${chunk(KEY.slice(0, 9))}\n${chunk(KEY.slice(9))}\n`));
    child.stderr.emit("data", Buffer.from(`warn ${KEY}\n`));
    child.emit("close", 0);
    const exit = await done;
    expect(exit.error).toBe("the acpx log still held TYPESAFE_API_KEY and was removed");
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(`${file}.stderr`, "utf8")).toBe("warn [secret:TYPESAFE_API_KEY]\n");
  });
});

describe("research/redact-logs.ts", () => {
  const setup = () => {
    const dir = tmpPath();
    const log = join(dir, "run", "acpx", "t-1.ndjson");
    write(log, `{"text":"${KEY}"}\n{"last":"no newline ${KEY}"}`);
    write(join(dir, "run", "network.har"), KEY);
    write(join(dir, "run", "clean.log"), "nothing\n");
    utimesSync(log, new Date("2026-01-01"), new Date("2026-01-01"));
    return { dir, log };
  };

  it("names the files and keys, never a value, and changes nothing without apply", async () => {
    const { dir, log } = setup();
    const found = await redactLogs(dir, secrets, false);
    expect(found).toEqual([{ file: log, names: ["TYPESAFE_API_KEY"], split: false }]);
    expect(JSON.stringify(found)).not.toContain(KEY);
    expect(readFileSync(log, "utf8")).toContain(KEY);
  });

  it("rewrites the logs with apply, keeping the time and leaving the HAR", async () => {
    const { dir, log } = setup();
    await redactLogs(dir, secrets, true);
    expect(readFileSync(log, "utf8")).toBe(
      '{"text":"[secret:TYPESAFE_API_KEY]"}\n{"last":"no newline [secret:TYPESAFE_API_KEY]"}',
    );
    expect(statSync(log).mtime).toEqual(new Date("2026-01-01"));
    expect(statSync(log).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, "run", "network.har"), "utf8")).toBe(KEY);
  });
});
