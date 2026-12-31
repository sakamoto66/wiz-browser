import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

describe("research commands in a checkout whose path needs URL escapes", () => {
  test("the commands still run", () => {
    const root = mkdtempSync(join(tmpdir(), "wiz browser 研究 "));
    try {
      for (const part of ["research", "src", "tasks", "assets", "package.json"]) {
        cpSync(part, join(root, part), { recursive: true });
      }
      symlinkSync(resolve("node_modules"), join(root, "node_modules"));
      const run = (script: string, ...args: string[]) =>
        execFileSync(process.execPath, [join(root, "research", script), ...args], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, WIZ_BROWSER_HOME: join(root, "home") },
          timeout: 30_000,
        });
      expect(run("wiz-browser.ts", "tasks")).toContain("hotel_filter");
      expect(run("progress.ts", "--help")).toContain("usage:");
      expect(run("webarena.ts", "--help")).toContain("usage:");
      expect(run("webarena-wiz-browser.ts", "--help")).toContain("usage:");
      expect(() => run("smoke.ts", "--no-such-option")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
