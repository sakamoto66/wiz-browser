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
import { cutChecker, maskSecrets, secretsOf } from "../research/batch/redact.ts";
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

  it("masks a key that holds another key, in whichever order they come", () => {
    const both = secretsOf({ A_API_KEY: KEY, B_API_KEY: `${KEY}-longer-part` });
    expect(maskSecrets(`x ${KEY}-longer-part y ${KEY}`, both)).toBe("x [secret:B_API_KEY] y [secret:A_API_KEY]");
  });

  it("masks a key that the environment holds with a line end", () => {
    const padded = secretsOf({ CR_API_KEY: `${KEY}\r`, BLANK_API_KEY: "          " });
    expect(padded.map((secret) => secret.name)).toEqual(["CR_API_KEY"]);
    expect(maskSecrets(`x ${KEY} y`, padded)).toBe("x [secret:CR_API_KEY] y");
  });

  it("finds a key split over two messages", () => {
    const log = `${chunk(KEY.slice(0, 9))}\n${chunk(KEY.slice(9))}\n`;
    const found = (text: string) => {
      const checker = cutChecker(secrets);
      for (const line of text.split("\n")) checker.add(line);
      return checker.names();
    };
    expect(found(log)).toEqual(["TYPESAFE_API_KEY"]);
    expect(found(`${chunk("nothing here")}\n`)).toEqual([]);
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

  it("keeps no file when the shape masking hid one part of a split key", async () => {
    const dir = tmpPath();
    const long = "sk-proj-0123456789abcdefghijklmnopqrstuvwxyz";
    const writer = redactedWriter(join(dir, "log"), undefined, secretsOf({ LONG_API_KEY: long }));
    writer.write(`${chunk(long.slice(0, 30))}\n${chunk(long.slice(30))}\n`);
    expect(await writer.end()).toEqual(["LONG_API_KEY"]);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("finds a split key although another key is a part of it", async () => {
    const dir = tmpPath();
    const both = secretsOf({ A_API_KEY: KEY, B_API_KEY: KEY.slice(0, 9) });
    const cut = `${chunk(KEY.slice(0, 12))}\n${chunk(KEY.slice(12))}\n`;
    const writer = redactedWriter(join(dir, "log"), undefined, both);
    writer.write(cut);
    expect(await writer.end()).toContain("A_API_KEY");
    expect(readdirSync(dir)).toEqual([]);
    write(join(dir, "old.ndjson"), cut);
    expect(await redactLogs(dir, both, false)).toEqual([
      { file: join(dir, "old.ndjson"), names: ["A_API_KEY", "B_API_KEY"], split: true },
    ]);
  });

  it("rejects, and does not throw outside, when the log cannot be written", async () => {
    const writer = redactedWriter(join(tmpPath(), "no-such-folder", "log"), undefined, secrets);
    await new Promise((wait) => setTimeout(wait, 50));
    writer.write("line\n");
    await expect(writer.end()).rejects.toThrow("ENOENT");
  });

  it("finds a key cut between two updates of a tool call's output", async () => {
    const delta = (id: string, data: string) =>
      JSON.stringify({
        method: "session/update",
        params: {
          update: { sessionUpdate: "tool_call_update", toolCallId: id, _meta: { terminal_output_delta: { data } } },
        },
      });
    // Another call's output comes between the two.
    const log = `${delta("a", `out ${KEY.slice(0, 9)}`)}\n${delta("b", "other")}\n${delta("a", KEY.slice(9))}\n`;
    const dir = tmpPath();
    const writer = redactedWriter(join(dir, "log"), undefined, secrets);
    writer.write(log);
    expect(await writer.end()).toEqual(["TYPESAFE_API_KEY"]);
    expect(readdirSync(dir)).toEqual([]);
    write(join(dir, "old.ndjson"), log);
    expect(await redactLogs(dir, secrets, false)).toEqual([
      { file: join(dir, "old.ndjson"), names: ["TYPESAFE_API_KEY"], split: true },
    ]);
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
    expect(exit.logError).toBe("the acpx log still held TYPESAFE_API_KEY and was removed");
    // The run did start, so this is not why it ended.
    expect(exit.error).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(`${file}.stderr`, "utf8")).toBe("warn [secret:TYPESAFE_API_KEY]\n");
  });
});

describe("the answer and the failures of a run", () => {
  const fake = () =>
    Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const start = (file: string) => {
    const child = fake();
    const done = runAcpx(
      [],
      { cwd: "/", env: { TYPESAFE_API_KEY: KEY }, log: file, limitMs: 60_000 },
      (() => child) as never,
    );
    return { child, done };
  };

  it("masks a key in the answer it hands back, and leaves an address", async () => {
    const { child, done } = start(join(tmpPath(), "log"));
    child.stdout.emit("data", Buffer.from(`${chunk(`key ${KEY} for a@example.com`)}\n`));
    child.emit("close", 0);
    expect((await done).said).toBe("key [secret:TYPESAFE_API_KEY] for a@example.com");
  });

  it("answers with an error and keeps no unchecked log when the log cannot be finished", async () => {
    const dir = tmpPath();
    const { child, done } = start(join(dir, "log"));
    // A folder under the log's own name: the rename at the end fails.
    mkdirSync(join(dir, "log"));
    child.stdout.emit("data", Buffer.from(`${chunk("hello")}\n`));
    child.emit("close", 0);
    expect((await done).logError).toContain("could not finish the acpx log");
    expect(readdirSync(dir).sort()).toEqual(["log", "log.stderr"]);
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

  it("reports a key cut between messages in an unfinished log, and next to a whole one", async () => {
    const dir = tmpPath();
    const cut = `${chunk(KEY.slice(0, 9))}\n${chunk(KEY.slice(9))}\n`;
    write(join(dir, "a.ndjson.partial-999999999"), cut);
    write(join(dir, "b.ndjson"), `{"text":"${KEY}"}\n${cut}`);
    const expected = ["a.ndjson.partial-999999999", "b.ndjson"].map((name) => ({
      file: join(dir, name),
      names: ["TYPESAFE_API_KEY"],
      split: true,
    }));
    expect(await redactLogs(dir, secrets, false)).toEqual(expected);
    expect(await redactLogs(dir, secrets, true)).toEqual(expected);
  });

  it("does not rewrite a log that a live batch is writing", async () => {
    const dir = tmpPath();
    const file = join(dir, `a.ndjson.partial-${process.pid}`);
    writeFileSync(file, KEY);
    expect(await redactLogs(dir, secrets, true)).toEqual([
      { file, names: ["TYPESAFE_API_KEY"], split: false, live: true },
    ]);
    expect(readFileSync(file, "utf8")).toBe(KEY);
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
