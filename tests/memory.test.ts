import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { executePlaybook } from "../src/service/playbook.ts";
import { memoryEnabled, memoryUseEnabled, pageShape, plainLabel, SiteMemory } from "../src/storage/memory.ts";
import { call, tmpPath } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

test("a page's shape takes out ids and query values, and keeps the host", () => {
  expect(pageShape("https://Shop.example.com/items/123/reviews?sort=new&page=2#top")).toEqual({
    host: "shop.example.com",
    shape: "/items/:n/reviews?page&sort",
  });
  expect(pageShape("https://a.test/u/3f2a9c1b-0000-4000-8000-123456789abc")?.shape).toBe("/u/:x");
  expect(pageShape("https://a.test/")?.shape).toBe("/");
  expect(pageShape("not a url")).toBeNull();
  expect(pageShape("about:blank")).toBeNull();
});

test("only plain control labels are kept: no address, no long number, nothing long", () => {
  expect(plainLabel("  Add   to cart ")).toBe("Add to cart");
  expect(plainLabel("mika@example.com")).toBeNull();
  expect(plainLabel("Order 1234567")).toBeNull();
  expect(plainLabel("x".repeat(61))).toBeNull();
  expect(plainLabel("https://a.test")).toBeNull();
  expect(plainLabel("")).toBeNull();
});

test("a run's steps are counted per page shape and operation, and where the page went", () => {
  const dir = join(tmpPath(), "memory");
  const memory = new SiteMemory(dir);
  const step = (to: string, changed: boolean, label = "Add to cart", kind = "click") =>
    memory.record({ from: "https://s.test/items/7", to, kind, label, changed });
  expect(step("https://s.test/cart", true)).toBe(true);
  expect(step("https://s.test/items/7", false)).toBe(true);
  expect(step("https://s.test/cart", true)).toBe(true);
  // Typing is never kept, nor a label that is not plain.
  expect(step("https://s.test/items/7", true, "Name", "fill")).toBe(false);
  expect(step("https://s.test/items/7", true, "me@example.com")).toBe(false);
  const saved = JSON.parse(readFileSync(join(dir, "s.test.json"), "utf8"));
  expect(saved.pages["/items/:n"].seen).toBe(3);
  expect(saved.pages["/items/:n"].transitions["click|Add to cart"]).toEqual({
    kind: "click",
    label: "Add to cart",
    tried: 3,
    changed: 2,
    to: { "/cart": 2 },
  });
  expect(readFileSync(join(dir, "s.test.json"), "utf8")).not.toContain('example.com"');
});

test("a page the site has too many of is not added past the limit", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  for (let i = 0; i < 200; i++)
    memory.record({
      // Distinct plain segments, so each page keeps its own place in the new shape.
      from: `https://s.test/p${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`,
      to: "https://s.test/",
      kind: "click",
      label: "Go",
      changed: true,
    });
  expect(
    memory.record({
      from: "https://s.test/extra",
      to: "https://s.test/",
      kind: "click",
      label: "Go",
      changed: true,
    }),
  ).toBe(false);
});

/** The controls of a site that are recorded as having worked, as the listing shows them. */
const workedLabels = (memory: SiteMemory, host: string): string[] =>
  memory.describe(host).flatMap((line) => / "(.*)": .*, worked [1-9]/.exec(line)?.[1] ?? []);

test("only operations of runs that finished as done are counted as worked", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  const from = "https://s.test/home";
  memory.record({ from, to: "https://s.test/tools", kind: "click", label: "Tools", changed: true });
  memory.record({ from, to: "https://s.test/more", kind: "click", label: "More", changed: true });
  expect(workedLabels(memory, "s.test")).toEqual([]);
  memory.confirm([
    { kind: "click", action: "More", url: from },
    { kind: "click", action: "More", url: from },
    { kind: "fill", action: "Name", url: from },
  ]);
  expect(workedLabels(memory, "s.test")).toEqual(["More"]);
  expect(memory.describe("s.test").join("\n")).toContain('CLICK "More": tried 1, page changed 1, worked 1');
});

test("a step that led nowhere is not marked as the way that worked", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  const homeUrl = "https://s.test/home";
  const more = "https://s.test/more";
  const tools = "https://s.test/tools";
  memory.record({ from: homeUrl, to: more, kind: "click", label: "More", changed: true });
  memory.record({ from: more, to: tools, kind: "click", label: "Tools", changed: true });
  memory.record({ from: tools, to: tools, kind: "click", label: "Nothing", changed: false });
  memory.record({ from: tools, to: "https://s.test/billing", kind: "click", label: "Billing", changed: true });
  memory.confirm([
    { kind: "click", action: "More", url: homeUrl, page_changed: true },
    { kind: "answer", url: more },
    { kind: "click", action: "Tools", url: more, page_changed: true },
    { kind: "click", action: "Nothing", url: tools, page_changed: false },
    { kind: "click", action: "Billing", url: tools, page_changed: true },
  ]);
  expect(workedLabels(memory, "s.test").sort()).toEqual(["Billing", "Tools"]);
});

test("what is remembered can be listed, read and forgotten", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  expect(memory.hosts()).toEqual([]);
  memory.record({ from: "https://a.test/x", to: "https://a.test/y", kind: "click", label: "Go", changed: true });
  memory.record({ from: "https://b.test/x", to: "https://b.test/x", kind: "click", label: "Stay", changed: false });
  expect(memory.hosts()).toEqual([
    { host: "a.test", pages: 1, operations: 1, worked: 0 },
    { host: "b.test", pages: 1, operations: 1, worked: 0 },
  ]);
  expect(memory.describe("a.test")).toEqual([
    "/x (seen 1)",
    '  CLICK "Go": tried 1, page changed 1, worked 0, goes to /y',
  ]);
  expect(memory.forget("a.test")).toBe(1);
  expect(memory.forget("a.test")).toBe(0);
  expect(memory.forget(null)).toBe(1);
  expect(memory.hosts()).toEqual([]);
});

test("playbook memory lists, shows and clears remembered sites (legacy memory/knowledge commands removed)", async () => {
  expect(JSON.parse((await call(executePlaybook, { action: "memory" })).out).memory).toBeUndefined();
  new SiteMemory().record({
    from: "https://a.test/x",
    to: "https://a.test/y",
    kind: "click",
    label: "Go",
    changed: true,
  });
  const listed = JSON.parse((await call(executePlaybook, { action: "memory" })).out);
  expect(listed.memory.hosts).toEqual([{ host: "a.test", pages: 1, operations: 1, worked: 0 }]);
  const shown = JSON.parse((await call(executePlaybook, { action: "memory", host: "a.test" })).out);
  expect(shown.memory.lines.join("\n")).toContain('CLICK "Go": tried 1');
  const cleared = JSON.parse((await call(executePlaybook, { action: "memory", host: "a.test", clear: true })).out);
  expect(cleared.memory.removed).toBe(1);
});

test("SiteMemory v2 stores non-PII lessons and visual landmarks per page shape", () => {
  const memory = new SiteMemory();
  expect(memory.recordLesson("https://a.test/form/123", "Check-in date takes YYYY/MM/DD")).toBe(true);
  expect(memory.recordLesson("https://a.test/form/123", "email me at user@example.com")).toBe(false);
  expect(memory.candidates("https://a.test/form/999")).toEqual(["Check-in date takes YYYY/MM/DD"]);

  expect(
    memory.recordLandmark("https://a.test/seats/5", "Green seat B4", { top: 0.2, bottom: 0.3, left: 0.4, right: 0.5 }),
  ).toBe(true);
  expect(
    memory.recordLandmark("https://a.test/seats/9", "green seat b4", {
      top: 0.21,
      bottom: 0.31,
      left: 0.4,
      right: 0.5,
    }),
  ).toBe(true);
  const landmarks = memory.landmarks("https://a.test/seats/1");
  expect(landmarks).toHaveLength(1);
  expect(landmarks[0].hits).toBe(2);
  expect(memory.describe("a.test").join("\n")).toContain(
    "CANDIDATE LESSON (not used until approved): Check-in date takes YYYY/MM/DD",
  );
  expect(memory.describe("a.test").join("\n")).toContain('VISUAL "Green seat B4": hits 2');
});

test("the WIZ_BROWSER_MEMORY env vars switch memory off", () => {
  expect(memoryEnabled()).toBe(true);
  expect(memoryUseEnabled()).toBe(true);
  vi.stubEnv("WIZ_BROWSER_MEMORY", "0");
  expect(memoryEnabled()).toBe(false);
  vi.unstubAllEnvs();
  vi.stubEnv("WIZ_BROWSER_MEMORY_USE", "0");
  expect(memoryUseEnabled()).toBe(false);
});

test("a control inside a list item is not recorded: its label is the page's content", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  const step = { from: "https://s.test/results", to: "https://s.test/hotel", kind: "click", changed: true };
  expect(memory.record({ ...step, label: "Hotel Aurora", inItem: true })).toBe(false);
  expect(memory.record({ ...step, label: "Next page", inItem: false })).toBe(true);
  expect(memory.hosts()).toEqual([{ host: "s.test", pages: 1, operations: 1, worked: 0 }]);
});

test("an operation that keeps leaving the page unchanged is forgotten", () => {
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  const url = "https://s.test/items";
  const click = (changed: boolean) =>
    memory.record({ from: url, to: changed ? "https://s.test/cart" : url, kind: "click", label: "Add", changed });
  click(true);
  for (let i = 0; i < 4; i += 1) click(false);
  expect(memory.describe("s.test").join("\n")).toContain('CLICK "Add"');
  click(false);
  expect(memory.describe("s.test").join("\n")).not.toContain('CLICK "Add"');
});

test("a page key in the new shape, placeholder and all, passes through migration unchanged", async () => {
  const { Redactor } = await import("../src/core/redactor.ts");
  const dir = join(tmpPath(), "memory");
  const redactor = new Redactor();
  redactor.addValue("user", "JaneDoe");
  const memory = new SiteMemory(dir, true, redactor);
  expect(memory.recordLesson("https://s.test/users/JaneDoe", "Alpha lesson")).toBe(true);
  const file = join(dir, "s.test.json");
  const written = readFileSync(file, "utf8");
  expect(written).toContain("/users/{user}");
  expect(written).not.toContain("JaneDoe");
  // A fresh reader with the same redactor finds the page again, and loading does not rewrite the file.
  const again = new SiteMemory(dir, true, redactor);
  expect(again.candidates("https://s.test/users/JaneDoe")).toEqual(["Alpha lesson"]);
  expect(Object.keys(again.load("s.test").pages)).toEqual(["/users/{user}"]);
  expect(readFileSync(file, "utf8")).toBe(written);
});

test("site memory keys in the old shape are rewritten in the new shape on load, merging collisions", () => {
  const dir = join(tmpPath(), "memory");
  mkdirSync(dir, { recursive: true });
  const open = (tried: number, changed: number, to: Record<string, number>) => ({
    kind: "click",
    label: "Open",
    tried,
    changed,
    to,
  });
  writeFileSync(
    join(dir, "a.test.json"),
    JSON.stringify({
      host: "a.test",
      pages: {
        "/u/:id": { seen: 2, transitions: { "click|Open": open(2, 1, { "/home": 1 }) }, lessons: ["Old lesson"] },
        "/u/dpurlpath8u": {
          seen: 3,
          transitions: { "click|Open": open(3, 1, {}) },
          lessons: ["Old lesson", "Other lesson"],
        },
        "/users/jane.doe@example.com/orders": { seen: 1, transitions: {} },
        "/items/:n/reviews?page&sort": { seen: 5, transitions: {} },
      },
    }),
  );
  const loaded = new SiteMemory(dir).load("a.test");
  expect(Object.keys(loaded.pages).sort()).toEqual(["/items/:n/reviews?page&sort", "/u/:x", "/users/:x/orders"]);
  expect(loaded.pages["/u/:x"].seen).toBe(5);
  expect(loaded.pages["/u/:x"].transitions["click|Open"]).toEqual(open(5, 2, { "/home": 1 }));
  expect(loaded.pages["/u/:x"].lessons).toEqual(["Old lesson", "Other lesson"]);
  const onDisk = readFileSync(join(dir, "a.test.json"), "utf8");
  expect(onDisk).not.toContain("dpurlpath8u");
  expect(onDisk).not.toContain(":id");
  expect(onDisk).not.toContain("jane.doe");
});
