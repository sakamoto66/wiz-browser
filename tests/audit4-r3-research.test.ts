/** Regression tests of the fourth audit, round 3: the research page server, the engine comparison, and codex runs. */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { codex } from "../research/batch/agents/codex/index.ts";
import type { Deps } from "../research/batch/types.ts";
import { startResearchServer } from "../research/web.ts";
import { tmpPath } from "./helpers.ts";

test("the page list of a folder links to pages that open, as the list of the root does", async () => {
  const root = tmpPath();
  mkdirSync(join(root, "tasks", "fixtures", "menu v"), { recursive: true });
  writeFileSync(join(root, "tasks", "fixtures", "one.html"), "<p>one</p>");
  writeFileSync(join(root, "tasks", "fixtures", "menu v", "two.html"), "<p>two</p>");
  const { server, base } = await startResearchServer(root);
  try {
    for (const [folder, pages] of [
      ["/", 2],
      ["/tasks/", 2],
      ["/tasks/fixtures/", 2],
      ["/tasks/fixtures/menu%20v/", 1],
      ["/tasks/fixtures", 2],
    ] as const) {
      const list = await fetch(base + folder);
      const links = [...(await list.text()).matchAll(/href="([^"]+)"/g)].map((match) => new URL(match[1], list.url));
      expect(links, folder).toHaveLength(pages);
      for (const link of links) expect((await fetch(link)).status, `${folder} -> ${link.pathname}`).toBe(200);
    }
  } finally {
    server.close();
  }
});

test("the engine comparison leaves out a Lightpanda that is not installed instead of stopping", () => {
  const out = execFileSync(process.execPath, [resolve("research/engines.ts"), "--engines", "lightpanda"], {
    encoding: "utf8",
    env: { ...process.env, PATH: "/nonexistent" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(out).toContain('"results": []');
});

test("codex's MCP server gets the keys that aux.json may name, by name and never by value", async () => {
  const deps = {
    env: { OPENROUTER_API_KEY: "secret-value", GITHUB_TOKEN: "token", TYPESAFE_API_KEY: "jev" },
  } as unknown as Deps;
  const mcp = { name: "wiz-browser", command: "node", args: ["x.ts", "mcp"] };
  const env = (await codex.hostEnv?.("/run", false, deps, mcp)) ?? {};
  const names = JSON.parse(env.CODEX_CONFIG).mcp_servers["wiz-browser"].env_vars as string[];
  expect(names).toContain("OPENROUTER_API_KEY");
  expect(names).not.toContain("GITHUB_TOKEN");
  expect(names.filter((name) => name === "TYPESAFE_API_KEY")).toHaveLength(1);
  expect(JSON.stringify(env)).not.toContain("secret-value");
});
