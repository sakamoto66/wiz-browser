/** Regressions from the review of data-protection stage 3: what was still written unmasked, or broken by masking. */
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is aux.json syntax.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { logOnce, Recorder } from "../src/core/metrics.ts";
import { Redactor } from "../src/core/redactor.ts";
import { home } from "../src/core/workspace.ts";
import { startRecording } from "../src/record.ts";
import { laterCall } from "../src/service/do-entry.ts";
import { redactorForState } from "../src/service/do-log.ts";
import { executePlaybook } from "../src/service/playbook.ts";
import { keepCandidate } from "../src/service/session-profiles.ts";
import { migrateMemory, pageShape } from "../src/storage/memory-shape.ts";
import { distillFromHistory, stripUrlSecrets } from "../src/storage/playbook/distill-history.ts";
import { distillFromLog } from "../src/storage/playbook.ts";
import { save } from "../src/storage/session.ts";
import { STATE_VERSION, type State } from "../src/storage/state.ts";
import { readEvents, tmpPath } from "./helpers.ts";

const known = (values: Record<string, string>, secrets: Record<string, string> = {}): Redactor => {
  const redactor = new Redactor();
  for (const [name, value] of Object.entries(values)) redactor.addValue(name, value);
  for (const [name, value] of Object.entries(secrets)) redactor.addSecret(name, value);
  return redactor;
};

test("a registered secret is replaced even with letters around it", () => {
  const redactor = known({}, { KEY: "s3cr3tK3y9" });
  expect(redactor.text("ref as3cr3tK3y9b end")).toBe("ref a[secret:KEY]b end");
});

test("braces in ordinary text do not switch the shape backstop off", () => {
  const redactor = new Redactor();
  expect(redactor.text('{"to":"jane@example.com","n":1}')).toBe('{"to":"<redacted>","n":1}');
  expect(redactor.text("{4111 1111 1111 1111}")).toBe("{<redacted>}");
  expect(redactor.text("[secret:TYPESAFE_API_KEY] used")).toBe("[secret:TYPESAFE_API_KEY] used");
});

test("a placeholder in a URL path stays readable for fillParams", () => {
  expect(known({ who: "jane" }).text("see https://x.test/u/jane now")).toBe("see https://x.test/u/{who} now");
  expect(stripUrlSecrets("https://x.test/u/{name}/edit?q={name}").cleanUrl).toBe(
    "https://x.test/u/{name}/edit?q={name}",
  );
});

test("a draft URL keeps only the query values that became parameters", () => {
  const redactor = known({ who: "jane" });
  const strip = (url: string) => stripUrlSecrets(url, redactor).cleanUrl;
  expect(strip("https://x.test/s?user=alice&q=jane&flag&token=abc123")).toBe("https://x.test/s?q={who}&flag=");
  expect(strip("https://x.test/s?user=alice#top")).toBe("https://x.test/s#top");
  expect(strip("https://x.test/s?q=%7Balice%7D&r={who}-alice")).toBe("https://x.test/s");
});

test("an address that does not parse loses its query and gets the shape backstop", () => {
  const redactor = new Redactor();
  expect(redactor.url("https://exa mple.com/p?token=DpToken12345")).toBe("https://exa mple.com/p");
  expect(redactor.url("jane@example.com")).toBe("<redacted>");
});

test("the shape backstop reads a percent-encoded path", () => {
  const redactor = new Redactor();
  expect(redactor.url("https://shop.test/o/4111%201111%201111%201111")).not.toContain("4111");
  expect(redactor.url("https://shop.test/u/jane%40example.com%20x")).not.toContain("jane");
  expect(redactor.url("https://shop.test/a%20b/c")).toBe("https://shop.test/a%20b/c");
});

test("a secret word after an underscore is still a secret word", () => {
  const redactor = new Redactor();
  expect(redactor.text("client_secret=abcdef123456")).toBe("client_secret=<redacted>");
  expect(redactor.text("my_api_key: abcdef123456")).toBe("my_api_key: <redacted>");
});

test("the matched text is normalized too, and a lone surrogate does not throw", () => {
  expect(known({ n: "ガク" }).text("x カ\u3099ク y")).toBe("x {n} y");
  expect(known({ n: "ガ" }).label("カ\u3099")).toBe("{n}");
  expect(() => known({ n: "ab\ud83d" }).text("x")).not.toThrow();
});

test("a path segment holding a registered value is not kept in site memory", () => {
  const redactor = known({ who: "jane" });
  expect(pageShape("https://s.test/u/mr-jane-doe", redactor)?.shape).toBe("/u/:x");
});

test("a value inside a stored key does not merge pages on disk", () => {
  const pages = { "/shopping-cart": { seen: 1, transitions: {} }, "/cart-summary": { seen: 1, transitions: {} } };
  const { memory, changed } = migrateMemory({ host: "s.test", pages }, "s.test", known({ item: "cart" }));
  expect(Object.keys(memory.pages)).toEqual(["/shopping-cart", "/cart-summary"]);
  expect(changed).toBe(false);
});

test("a structural key exempts a word, not everything under it", () => {
  const path = join(tmpPath(), "run.jsonl");
  const recorder = new Recorder(path, undefined, known({ who: "DpPerson9" }));
  recorder.event("step", { status: "DpPerson9", change: { label: "DpPerson9" }, by: ["jev"] });
  recorder.close();
  expect(readEvents(path)[0]).toMatchObject({ status: "DpPerson9", change: { label: "{who}" }, by: ["jev"] });
});

test("logOnce masks with the redactor it is given", () => {
  const path = join(tmpPath(), "run.jsonl");
  logOnce(path, "page_closed", { url: "https://x.test/s?q=DpPerson9" }, known({ who: "DpPerson9" }));
  expect(readFileSync(path, "utf8")).not.toContain("DpPerson9");
});

test("keys and ${VAR} values of aux.json are registered as secrets", () => {
  mkdirSync(home(), { recursive: true });
  writeFileSync(
    join(home(), "aux.json"),
    JSON.stringify({
      models: {
        a: { protocol: "openai-chat", model: "m", api_key: "${DP_AUX_KEY}", url: "https://api.test/v1" },
        b: { protocol: "openai-chat", model: "m", api_key: "DpLiteralKey123", url: "https://api.test/v1" },
      },
    }),
  );
  vi.stubEnv("DP_AUX_KEY", "DpAuxKey45678");
  const redactor = redactorForState({ plan: {} });
  expect(redactor.text("a DpAuxKey45678 b DpLiteralKey123")).not.toMatch(/DpAuxKey|DpLiteral/);
  vi.unstubAllEnvs();
});

test("a value that a later call replaced stays registered", () => {
  const state: State = {
    state_version: STATE_VERSION,
    plan: { goal: "g", values: [{ label: "city", value: "DpWrongTown" }], attempt: 1 },
  };
  laterCall(state, { values: { city: "DpRightTown" } } as never);
  const redactor = redactorForState(state);
  expect(redactor.text("was DpWrongTown, now DpRightTown")).toBe("was {city}, now {city}");
});

test("a lesson kept at close is masked", () => {
  const lesson = keepCandidate(
    { page: { url: "https://s.test/u/x" }, plan: { values: [{ label: "who", value: "DpPerson9" }] } },
    "Ask DpPerson9 to confirm",
  );
  expect(lesson).toContain("Lesson kept");
  expect(readFileSync(join(home(), "memory", "s.test.json"), "utf8")).not.toContain("DpPerson9");
});

test("a draft declares a parameter whose name has a space", () => {
  const draft = distillFromHistory({
    id: "d",
    startUrl: "https://x.test/u/DpPerson9",
    history: [{ kind: "click", action: "DpPerson9", page_changed: true }],
    redactor: known({ "Family name": "DpPerson9" }),
  });
  const [name] = Object.keys(draft.params);
  expect(Object.keys(draft.params)).toHaveLength(1);
  expect(draft.steps).toEqual([`Click "{${name}}"`]);
  expect(draft.start_url).toBe(`https://x.test/u/{${name}}`);
  expect(name).toMatch(/^[A-Za-z_][A-Za-z0-9_-]*$/);
});

test("a person's recording masks the typed value in labels and region keys", async () => {
  let receive: (source: unknown, event: unknown) => void = () => {};
  const context = {
    exposeBinding: async (_name: string, fn: typeof receive) => {
      receive = fn;
    },
    addInitScript: async () => {},
    on: () => {},
  };
  const path = join(tmpPath(), "record.jsonl");
  const recorder = new Recorder(path);
  await startRecording({ context, page: { goto: async () => {} } } as never, "https://x.test/", recorder);
  receive(null, { kind: "action", operation: "fill", label: "Guest", value: "DpPerson9" });
  receive(null, { kind: "action", operation: "click", label: "DpPerson9", region: "main/heading:For DpPerson9" });
  receive(null, { kind: "page", url: "https://x.test/", regions: [{ key: "main/heading:DpPerson9" }] });
  receive(null, { kind: "action", operation: "select", label: "Who", value: "DpPerson9" });
  recorder.close();
  expect(readFileSync(path, "utf8")).not.toContain("DpPerson9");
});

test("a recording's masked option or label names the declared parameter", () => {
  const log = join(tmpPath(), "record.jsonl");
  const events = [
    { type: "record_start", url: "https://x.test/" },
    { type: "action", operation: "fill", label: "City", value: "{City}" },
    { type: "action", operation: "select", label: "Country", value: "{City}" },
    { type: "action", operation: "click", role: "button", label: "{City}" },
  ];
  writeFileSync(log, events.map((event) => JSON.stringify(event)).join("\n"));
  const { spec } = distillFromLog({ id: "d", logPath: log });
  expect(Object.keys(spec.params)).toEqual(["city"]);
  expect(spec.steps).toEqual(['Fill "City" with {city}', 'Select "Country → {city}"', 'Click "{city}"']);
});

test("an aux.json url or model default is not registered as a secret", () => {
  mkdirSync(home(), { recursive: true });
  const model = {
    protocol: "openai-chat",
    model: "${DP_MODEL:-claude-haiku-9}",
    url: "${DP_BASE:-https://api.test/v1}",
  };
  writeFileSync(join(home(), "aux.json"), JSON.stringify({ models: { a: model } }));
  const text = "POST https://api.test/v1/chat model claude-haiku-9";
  expect(redactorForState({ plan: {} }).text(text)).toBe(text);
});

function project(): void {
  const cwd = tmpPath();
  mkdirSync(join(cwd, ".wiz-browser"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
}

test("a host's title and stop_if are masked in a draft saved from the session", async () => {
  project();
  save(
    { state_version: STATE_VERSION, history: [], plan: { goal: "g", values: [{ label: "who", value: "DpPerson9" }] } },
    "dp",
  );
  const reply = await executePlaybook({
    action: "save",
    from_session: true,
    session: "dp",
    id: "dp/draft",
    title: "Order for DpPerson9",
    stop_if: [{ when: ["text:DpPerson9"], reason: "DpPerson9 appears" }],
  });
  const path = (reply as { playbook: { path: string } }).playbook.path;
  expect(readFileSync(path, "utf8")).not.toContain("DpPerson9");
});

test("a lone surrogate beside a registered value in a query does not throw", () => {
  const url = "https://x.test/?q=\ud800DpPerson9";
  expect(known({ who: "DpPerson9" }).url(url)).not.toContain("DpPerson9");
});

test("a value whose name is empty is still registered", () => {
  expect(known({ "": "DpPerson9" }).text("typed DpPerson9")).toBe("typed {value}");
});

const distilled = (events: Record<string, unknown>[]) => {
  const log = join(tmpPath(), "record.jsonl");
  const all = [{ type: "record_start", url: "https://x.test/" }, ...events];
  writeFileSync(log, all.map((event) => JSON.stringify(event)).join("\n"));
  return distillFromLog({ id: "d", logPath: log }).spec;
};

test("a fill keeps its own param when another field has a similar name", () => {
  const spec = distilled([
    { type: "action", operation: "fill", label: "Name", value: "{Name}" },
    { type: "action", operation: "fill", label: "name", value: "{name}" },
    { type: "action", operation: "click", role: "button", label: "{Name}" },
  ]);
  expect(spec.steps).toEqual(['Fill "Name" with {name}', 'Fill "name" with {name_2}', 'Click "{name}"']);
});

test("a masked button name that has the word with before it is renamed too", () => {
  const spec = distilled([
    { type: "action", operation: "fill", label: "Name", value: "{Name}" },
    { type: "action", operation: "click", role: "button", label: "Continue with {Name}" },
  ]);
  expect(spec.steps).toEqual(['Fill "Name" with {name}', 'Click "Continue with {name}"']);
});

test("the value of a field without a label names that field's param", () => {
  const spec = distilled([
    { type: "action", operation: "fill", label: "", value: "<redacted>" },
    { type: "action", operation: "click", role: "option", label: "{value}" },
  ]);
  expect(spec.steps).toEqual(["[person] Enter secret value", 'Click "{value}"']);
  expect(Object.keys(spec.params)).toEqual(["value"]);
});

test("a field name holding an earlier typed value does not carry it into the value placeholder", async () => {
  let receive: (source: unknown, event: unknown) => void = () => {};
  const context = {
    exposeBinding: async (_name: string, fn: typeof receive) => {
      receive = fn;
    },
    addInitScript: async () => {},
    on: () => {},
  };
  const path = join(tmpPath(), "record.jsonl");
  const recorder = new Recorder(path);
  await startRecording({ context, page: { goto: async () => {} } } as never, "https://x.test/", recorder);
  receive(null, { kind: "action", operation: "fill", label: "Code", value: "DpPerson9" });
  receive(null, { kind: "action", operation: "fill", label: "DpPerson9 again", value: "DpOther99" });
  recorder.close();
  expect(readFileSync(path, "utf8")).not.toContain("DpPerson9");
});
