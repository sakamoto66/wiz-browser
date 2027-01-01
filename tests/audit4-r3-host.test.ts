/** Regressions found in round 3 of the fourth audit by following the documented workflows, without a browser. */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { executePlaybook } from "../src/service/index.ts";
import { applyRegression } from "../src/service/verify.ts";
import { distillFromHistory } from "../src/storage/playbook/distill.ts";
import { withLoggedEvents } from "../src/storage/playbook/distill-run.ts";
import { loadPlaybook } from "../src/storage/playbook.ts";
import { inDirectory, tmpPath } from "./helpers.ts";

const URL_ = "http://127.0.0.1:3000/tabs";
const steps = [
  { what: "Press One", action: "click" as const, target: "One" },
  { what: "One is shown", action: "checkpoint" as const, expect: ["text:One"] },
];

test("a run after the approval is compared with the trial", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  await inDirectory(tmpPath(), async () => {
    const judge = (verdict: "PASS" | "FAIL") => {
      const pb = loadPlaybook("s/one");
      if (!pb) throw new Error("no playbook");
      return applyRegression(pb, [{ check: "text:One", verdict, evidence: "", deterministic: true }]);
    };
    const save = (what: string) =>
      executePlaybook({ action: "save", id: "s/one", spec: { url: URL_, steps: [{ ...steps[0], what }, steps[1]] } });
    await save("Press One");
    expect(judge("PASS")).toBe("NO REGRESSION");
    await executePlaybook({ action: "approve", id: "s/one" });
    expect(judge("FAIL")).toBe("REGRESSION");
    // A draft edited after its trial is still a changed playbook once it is approved.
    await save("Press the first one");
    await executePlaybook({ action: "approve", id: "s/one" });
    expect(judge("PASS")).toBe("NOT CONFIRMED");
  });
});

test("a lesson kept before the project had its folder can still be approved and rejected", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  const dir = tmpPath();
  await inDirectory(dir, async () => {
    for (const lesson of ["The tabs need a press", "The tabs load slowly"])
      await executePlaybook({ action: "memory", url: URL_, lesson });
    // Not a Git repository, so saving a playbook makes the folder.
    expect(existsSync(join(dir, ".wiz-browser"))).toBe(false);
    await executePlaybook({ action: "save", id: "s/one", spec: { url: URL_, steps } });
    const approved = await executePlaybook({ action: "approve", url: URL_, lesson: "The tabs need a press" });
    expect(approved.site).toMatchObject({ facts: ["The tabs need a press"] });
    await executePlaybook({ action: "memory", clear: true, url: URL_, lesson: "The tabs load slowly" });
    await expect(executePlaybook({ action: "approve", url: URL_, lesson: "The tabs load slowly" })).rejects.toThrow(
      "No candidate lesson",
    );
  });
});

test("a local lesson of a Git project stays with that project", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", tmpPath());
  const [one, two] = [tmpPath(), tmpPath()];
  for (const dir of [one, two]) execFileSync("git", ["init", "-q"], { cwd: dir });
  await inDirectory(one, () => executePlaybook({ action: "memory", url: URL_, lesson: "The tabs need a press" }));
  await inDirectory(two, () =>
    expect(executePlaybook({ action: "approve", url: URL_, lesson: "The tabs need a press" })).rejects.toThrow(
      "No candidate lesson",
    ),
  );
});

test("a press that only downloaded a file is a step of the draft, and one that did nothing is not", () => {
  const press = (action: string, extra = {}) => ({ attempt: 1, kind: "click", action, page_changed: false, ...extra });
  const spec = distillFromHistory({
    id: "s/dl",
    startUrl: URL_,
    history: [press("Nothing"), press("Get CSV", { downloads: [{ name: "a.csv", bytes: 1 }] })],
  });
  expect(spec.steps).toEqual(['Click "Get CSV"']);
});

test("opened pages and held step checkpoints go after the action they followed, within the attempts that acted", () => {
  const history = [
    { step: 1, attempt: 1, kind: "click", action: "One" },
    { step: 3, attempt: 1, kind: "click", action: "Two" },
  ];
  const start = { type: "run_start", url: URL_ };
  const events = [
    start,
    { type: "host_input", attempt: 1 },
    { type: "step", step: 1, attempt: 1 },
    { type: "checkpoint", attempt: 1, verdict: "FAIL", expect: ["text:Two"] },
    { type: "checkpoint", attempt: 1, verdict: "PASS", expect: ["text:One"] },
    { type: "host_input", attempt: 1, url: "http://127.0.0.1:3000/b" },
    { type: "host_input", attempt: 1, url: "http://127.0.0.1:3000/c?id=%3Credacted%3E" },
    { type: "step", step: 3, attempt: 1 },
    { type: "host_input", attempt: 2, url: URL_ },
  ];
  const merged = withLoggedEvents(history, events);
  expect(merged.history.map((h) => h.action ?? h.expect ?? h.url)).toEqual([
    "One",
    ["text:One"],
    "http://127.0.0.1:3000/b",
    "Two",
  ]);
  expect(merged.lost).toEqual(["http://127.0.0.1:3000/c"]);
  // WIZ_BROWSER_LOG puts several runs in one file, which cannot be told apart.
  expect(withLoggedEvents(history, [start, ...events]).history).toBe(history);
});
