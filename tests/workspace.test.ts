import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import * as workspace from "../src/core/workspace.ts";
import { userPlaybooksDir } from "../src/storage/playbook.ts";
import * as session from "../src/storage/session.ts";
import { inDirectory, tmpPath } from "./helpers.ts";

test("everything of the user lives under the workspace", () => {
  const dir = tmpPath();
  vi.stubEnv("WIZ_BROWSER_HOME", dir);
  expect(userPlaybooksDir()).toBe(join(dir, "playbooks"));
  expect(session.home()).toBe(join(dir, "state"));
});

test("the project folder is the nearest .wiz-browser from the current directory up", () => {
  const project = realpathSync(tmpPath());
  execFileSync("git", ["init", "-q", project]);
  mkdirSync(join(project, ".wiz-browser"));
  mkdirSync(join(project, "a", "b"), { recursive: true });
  expect(workspace.projectRoot(join(project, "a", "b"))).toBe(join(project, ".wiz-browser"));
  const inner = join(project, "a", ".wiz-browser");
  mkdirSync(inner);
  expect(workspace.projectRoot(join(project, "a", "b"))).toBe(inner);
});

test("without a project folder, a new one goes to the current directory outside git", () => {
  const dir = realpathSync(tmpPath());
  expect(workspace.projectRoot(dir)).toBeNull();
  expect(workspace.projectWriteRoot(dir)).toBe(join(dir, ".wiz-browser"));
});

test("the user folder is never taken for a project folder", () => {
  const dir = realpathSync(tmpPath());
  vi.stubEnv("WIZ_BROWSER_HOME", join(dir, ".wiz-browser"));
  mkdirSync(join(dir, ".wiz-browser"));
  expect(workspace.projectRoot(dir)).toBeNull();
});

test("scopes are read project first", async () => {
  const project = realpathSync(tmpPath());
  mkdirSync(join(project, ".wiz-browser"));
  await inDirectory(project, () => {
    expect(workspace.roots().map((r) => r.scope)).toEqual(["project", "user"]);
    expect(workspace.scopeRoot("project")).toBe(join(project, ".wiz-browser"));
    expect(workspace.scopeRoot("user")).toBe(workspace.home());
  });
});
