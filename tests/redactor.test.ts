/** Stage 3 of docs/design/data-protection.md: the Redactor, the two URL uses, Recorder and draft wiring. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { maskUrls, Recorder, safeUrl } from "../src/core/metrics.ts";
import { Redactor } from "../src/core/redactor.ts";
import { pageShape } from "../src/storage/memory-shape.ts";
import { distillFromHistory } from "../src/storage/playbook/distill-history.ts";
import { readEvents, tmpPath } from "./helpers.ts";

test("registered values are replaced in their written forms, longest first", () => {
  const redactor = new Redactor();
  redactor.addValue("name", "山田 太郎");
  redactor.addValue("who", "DpParam9x");
  redactor.addValue("short", "太郎");
  expect(redactor.text("guest 山田 太郎 done")).toBe("guest {name} done");
  expect(redactor.text(`guest ${encodeURIComponent("山田 太郎")} done`)).toBe("guest {name} done");
  expect(redactor.text("guest 山田+太郎 done")).toBe("guest {name} done");
  expect(redactor.text("guest dpparam9x done")).toBe("guest {who} done");
  expect(redactor.text(JSON.stringify({ v: "山田 太郎" }))).toBe('{"v":"{name}"}');
});

test("a value written as HTML or JSON escapes is replaced", () => {
  const redactor = new Redactor();
  redactor.addValue("q", 'a"b<c>');
  expect(redactor.text("x a&quot;b&lt;c&gt; y")).toBe("x {q} y");
  expect(redactor.text(JSON.stringify('a"b<c>'))).toBe('"{q}"');
});

test("a value is not replaced inside a longer word or number", () => {
  const redactor = new Redactor();
  redactor.addValue("box", "on");
  redactor.addValue("size", "16");
  expect(redactor.text("done in 2016: 16GB, on")).toBe("done in 2016: {size}GB, {box}");
});

test("secrets win over a value with the same text, and short values match only as a whole label", () => {
  const redactor = new Redactor();
  redactor.addValue("word", "DpSecret99");
  redactor.addSecret("api_key", "DpSecret99");
  redactor.addValue("n", "7");
  expect(redactor.text("the DpSecret99 here")).toBe("the [secret:api_key] here");
  expect(redactor.text("7 or 17")).toBe("7 or 17");
  expect(redactor.label("7")).toBe("{n}");
  expect(redactor.label("DpSecret99")).toBe("[secret:api_key]");
});

test("label replaces a whole matching value and masks inside longer text", () => {
  const redactor = new Redactor();
  redactor.addValue("who", "DpParam9x");
  expect(redactor.label("DpParam9x")).toBe("{who}");
  expect(redactor.label("Press DpParam9x now")).toBe("Press {who} now");
  expect(redactor.label("Press")).toBe("Press");
});

test("shapes that look secret are replaced even when nothing is registered", () => {
  const redactor = new Redactor();
  expect(redactor.text("mail a.b@example.com please")).toBe("mail <redacted> please");
  expect(redactor.text("card 4111 1111 1111 1111 end")).toBe("card <redacted> end");
  expect(redactor.text("card 4111 1111 1111 1112 end")).toBe("card 4111 1111 1111 1112 end");
  expect(redactor.text("Authorization: Bearer abcdefgh12345678")).toBe("Authorization: Bearer <redacted>");
  expect(redactor.text("api_key=abcdefgh12345678")).toBe("api_key=<redacted>");
  expect(redactor.text("key sk-abcdefgh12345678 end")).toBe("key <redacted> end");
  expect(redactor.text("call +81 90-1234-5678")).toBe("call <redacted>");
});

test("the replace URL use keeps ordinary text and replaces registered and token-named values", () => {
  const redactor = new Redactor();
  redactor.addValue("who", "DpParam9x");
  expect(
    redactor.url("https://user:pw@app.test/u/DpParam9x/p/x?view=full&token=abc123&who=DpParam9x#access_token=zz"),
  ).toBe("https://app.test/u/{who}/p/x?view=full&token=%3Credacted%3E&who={who}#%3Credacted%3E");
  expect(safeUrl("https://a.test/p?view=full&password=hunter2")).toBe(
    "https://a.test/p?view=full&password=%3Credacted%3E",
  );
  expect(maskUrls("go https://a.test/p?token=abc&view=full end")).toBe(
    "go https://a.test/p?token=%3Credacted%3E&view=full end",
  );
});

test("the shape URL use keeps plain words and versions, and takes out the rest of the path", () => {
  expect(
    pageShape(
      "https://a.test/users/jane-doe/orders/42/v2/DpUrlPath8u/3f2a9c1b-0000-4000-8000-123456789abc?sort=new&page=2",
    )?.shape,
  ).toBe("/users/jane-doe/orders/:n/v2/:x/:x?page&sort");
  expect(pageShape("https://a.test/UPPER")?.shape).toBe("/:x");
  const redactor = new Redactor();
  redactor.addValue("who", "DpParam9x");
  expect(pageShape("https://a.test/u/DpParam9x", redactor)?.shape).toBe("/u/{who}");
});

test("the recorder passes everything it writes through its redactor", () => {
  const log = join(tmpPath(), "run.jsonl");
  const redactor = new Redactor();
  redactor.addValue("who", "DpParam9x");
  const recorder = new Recorder(log, undefined, redactor);
  recorder.event("step", {
    action: "DpParam9x",
    url: "https://a.test/u/DpParam9x?token=abc",
    nested: { note: "mail a@b.example" },
  });
  recorder.close();
  const [event] = readEvents(log);
  expect(event.action).toBe("{who}");
  expect(event.url).toBe("https://a.test/u/{who}?token=%3Credacted%3E");
  expect(event.nested.note).toBe("mail <redacted>");
  expect(readFileSync(log, "utf8")).not.toContain("DpParam9x");
});

test("the recorder keeps the words the code itself defines, and masks page and input text around them", () => {
  const log = join(tmpPath(), "vocab.jsonl");
  const redactor = new Redactor();
  redactor.addValue("state", "done");
  redactor.addValue("verb", "run");
  redactor.addValue("fine", "ok");
  redactor.addValue("press", "click");
  const recorder = new Recorder(log, undefined, redactor);
  recorder.event("run_end", {
    status: "done",
    outcome: "ok",
    kind: "click",
    operation: "CLICK",
    detail: "done run ok click",
    action: "done",
    evidence: { status: "done" },
  });
  recorder.close();
  const [event] = readEvents(log);
  expect(event.type).toBe("run_end");
  expect(event.status).toBe("done");
  expect(event.outcome).toBe("ok");
  expect(event.kind).toBe("click");
  expect(event.operation).toBe("CLICK");
  expect(event.evidence.status).toBe("done");
  expect(event.detail).toBe("{state} {verb} {fine} {press}");
  expect(event.action).toBe("{state}");
});

test("the replace URL use replaces only an email-address segment in the path", () => {
  const redactor = new Redactor();
  expect(redactor.url("https://youtube.com/@channel/videos")).toBe("https://youtube.com/@channel/videos");
  expect(safeUrl("https://unpkg.com/@types/node@24")).toBe("https://unpkg.com/@types/node@24");
  expect(redactor.url("https://a.test/u/jane%40example.com/x")).toBe("https://a.test/u/<redacted>/x");
});

test("nothing registered survives in the fragment, the host, or a non-authority address", () => {
  const redactor = new Redactor();
  redactor.addValue("who", "DpParam9x");
  redactor.addSecret("token", "Zx9-secret");
  expect(redactor.url("https://example.com/p#Zx9-secret")).toBe("https://example.com/p#[secret:token]");
  expect(redactor.url("https://a.test/p#DpParam9x")).toBe("https://a.test/p#{who}");
  expect(redactor.url("https://a.test/p#section-1")).toBe("https://a.test/p#section-1");
  expect(redactor.url("https://a.test/p#access_token=Zx9-secret")).not.toContain("Zx9-secret");
  expect(redactor.url("https://DpParam9x/p")).toBe("https://{who}/p");
  expect(redactor.url("https://demo.test/p")).toBe("https://demo.test/p");
  expect(redactor.url("mailto:DpParam9x@example.com")).toBe("mailto:{who}@example.com");
  expect(pageShape("https://a.test/p#token=Zx9-secret")?.shape).toBe("/p");
});

test("a draft replaces a clicked value with its parameter and a URL value with its parameter", () => {
  const redactor = new Redactor();
  redactor.addValue("Guest name", "DpValue9y");
  redactor.addValue("who", "DpParam9x");
  const spec = distillFromHistory({
    id: "dp/demo",
    startUrl: "https://a.test/u/DpParam9x/dash?view=full",
    history: [
      { attempt: 1, kind: "fill", action: "Guest name" },
      { attempt: 1, kind: "click", action: "DpValue9y" },
      { attempt: 1, kind: "goto", url: "https://a.test/u/DpParam9x/next" },
    ],
    valueLabels: ["Guest name"],
    redactor,
  });
  expect(spec.start_url).toBe("https://a.test/u/{who}/dash?view=full");
  expect(spec.params).toMatchObject({ who: expect.any(String), guest_name: expect.any(String) });
  const click = spec.step_specs?.find((step) => step.action === "click");
  expect(click?.target).toBe("{guest_name}");
  expect(spec.steps).toContain('Click "{guest_name}"');
  const text = JSON.stringify(spec);
  expect(text).not.toContain("DpParam9x");
  expect(text).not.toContain("DpValue9y");
});
