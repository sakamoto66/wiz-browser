import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { executePlaybook } from "../src/service/playbook.ts";
import { reviewRun } from "../src/service/review.ts";
import { SiteMemory } from "../src/storage/memory.ts";
import { savePlaybook } from "../src/storage/playbook.ts";
import { runsDir } from "../src/storage/runs.ts";
import { tmpPath } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

const URL_ = "https://shop.example.com/";
const click = (action: string) => ({ kind: "click", action, page_changed: true });
const state = (history: unknown[]) => ({ start_url: URL_, history, log: "/none" }) as never;

function project(): void {
  const cwd = tmpPath();
  mkdirSync(join(cwd, ".wiz-browser"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
}

test("a success asks to keep the procedure; nothing is written", () => {
  project();
  const review = reviewRun(state([click("Order")]), "done");
  expect(review).toMatchObject({ outcome: "success", tried: ['Click "Order"'] });
  expect(review?.next).toContain("commits");
});

test("a failure is compared with an approved playbook, else with an earlier successful run", () => {
  project();
  const dir = join(runsDir(), "20261219T000000");
  mkdirSync(dir, { recursive: true });
  const events = [
    { type: "run_start", url: URL_ },
    { type: "step", kind: "click", action: "Agree", page_changed: true },
    { type: "run_end", status: "done", verified: null },
  ];
  writeFileSync(join(dir, "adhoc.jsonl"), events.map((e) => JSON.stringify(e)).join("\n"));
  expect(reviewRun(state([click("Order")]), "blocked")?.worked_before?.steps).toEqual(['Click "Agree"']);

  savePlaybook({
    id: "shop/order",
    title: "Order",
    status: "approved",
    domains: ["shop.example.com"],
    allowed_domains: [],
    start_url: URL_,
    mode: "normal",
    facts: [],
    params: {},
    steps: ['Click "Terms"', 'Click "Order"'],
  });
  expect(reviewRun(state([click("Order")]), "blocked")?.worked_before?.steps).toHaveLength(2);
});

test("WIZ_BROWSER_REVIEW=0 and a run with no operation ask nothing", () => {
  project();
  expect(reviewRun(state([]), "done")).toBeNull();
  vi.stubEnv("WIZ_BROWSER_REVIEW", "0");
  expect(reviewRun(state([click("Order")]), "done")).toBeNull();
  vi.unstubAllEnvs();
});

test("a lesson drawn after the close can still be kept as a candidate", async () => {
  project();
  await executePlaybook({ action: "memory", url: URL_, lesson: "Agree to the terms first" });
  expect(new SiteMemory().candidates(URL_)).toEqual(["Agree to the terms first"]);
});
