import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { executePlaybook } from "../src/service/playbook.ts";
import { savePlaybook } from "../src/storage/playbook.ts";

const home = mkdtempSync(join(tmpdir(), "wiz-list-facts-"));

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

test("list shows the facts of approved playbooks only", async () => {
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  const base = {
    domains: ["a.example"],
    allowed_domains: [],
    start_url: "https://a.example/",
    mode: "normal" as const,
    facts: ["Weights are in grams."],
    params: {},
    checks: [],
    stop_if: [],
    step_specs: [],
  };
  savePlaybook({ ...base, id: "a/approved", title: "A", status: "approved", steps: ["x"] }, "user");
  savePlaybook({ ...base, id: "a/draft", title: "D", status: "draft", steps: ["x"] }, "user");
  const out = (await executePlaybook({ action: "list" })) as { playbooks: { id: string; facts?: string[] }[] };
  const facts = Object.fromEntries(out.playbooks.map((p) => [p.id, p.facts]));
  expect(facts["a/approved"]).toEqual(["Weights are in grams."]);
  expect(facts["a/draft"]).toBeUndefined();
});
