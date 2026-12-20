import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { executePlaybook } from "../src/service/playbook.ts";
import { runSummaries } from "../src/service/run-summary.ts";
import { tmpPath } from "./helpers.ts";

function writeRun(root: string, stamp: string, events: object[], extra = ""): void {
  mkdirSync(join(root, stamp), { recursive: true });
  writeFileSync(join(root, stamp, "run.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n${extra}`);
}

const page = { type: "page", url: "https://shop.example.com/list?q=1" };

test("a run is summarized with the places the host stepped in", () => {
  const root = tmpPath();
  writeRun(
    root,
    "20260101T000000",
    [
      { type: "run_start", url: "https://shop.example.com/" },
      { type: "host_input", playbook: "shop/search" },
      { type: "host_reply", outcome: "NEEDS_PLAN", detail: "plan" },
      { type: "host_input", note: "scroll on" },
      { type: "call", input_tokens: 10 },
      { type: "call", input_tokens: 5 },
      { type: "step", operation: "CLICK", url: page.url },
      { type: "step", decided_by: "host", operation: "TYPE_TEXT", action: "Price", value: "max", url: page.url },
      { type: "host_reply", outcome: "STUCK", detail: "x".repeat(500) },
      { type: "run_end", status: "done" },
    ],
    '{"cut',
  );

  const [run] = runSummaries("shop/search", root);
  expect(run).toMatchObject({
    playbook: "shop/search",
    status: "done",
    browser_do: 2,
    browser_act: 1,
    jev_steps: 1,
    jev_calls: 2,
    jev_input_tokens: 15,
    acts: [{ operation: "TYPE_TEXT", target: "Price", value: "max", path: "/list" }],
    replans: [{ note: "scroll on" }],
  });
  expect(run.stops).toEqual([{ outcome: "STUCK", detail: "x".repeat(200) }]);
});

test("a host also finds its subdomains, and only the latest five runs are shown, oldest first", () => {
  const root = tmpPath();
  for (let day = 1; day <= 6; day++) writeRun(root, `2026010${day}T000000`, [page]);
  writeRun(root, "20260107T000000", [{ type: "page", url: "https://example.org/" }]);

  const runs = runSummaries("example.com", root);
  expect(runs.map((run) => run.log.split("/").at(-2))).toEqual([2, 3, 4, 5, 6].map((day) => `2026010${day}T000000`));
  expect(runSummaries("ample.com", root)).toEqual([]);
  expect(runSummaries("example.com", join(root, "missing"))).toEqual([]);
});

test("runs needs a playbook id or a host, and says when nothing matches", async () => {
  await expect(executePlaybook({ action: "runs" })).rejects.toThrow("needs `id`");
  const result = await executePlaybook({ action: "runs", host: "nothing.invalid" });
  expect(result.runs).toEqual([]);
  expect(result.note).toContain("nothing.invalid");
});
