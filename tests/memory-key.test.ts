import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { isLocalHostname } from "../src/core/hosts.ts";
import { SiteMemory } from "../src/storage/memory.ts";
import { pageKey } from "../src/storage/memory-key.ts";
import { approveSite, saveSite } from "../src/storage/playbook.ts";
import { tmpPath } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function project(name: string): string {
  const cwd = join(tmpPath(), name);
  mkdirSync(join(cwd, ".wiz-browser"), { recursive: true });
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  return cwd;
}

test("local hostnames are loopback, private ranges and link-local; public hosts are not", () => {
  for (const name of [
    "localhost",
    "localhost.",
    "app.localhost",
    "app.localhost.",
    "0.0.0.0",
    "127.0.0.1",
    "[::1]",
    "[::]",
    "[::ffff:7f00:1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:0:0]",
    "[::ffff:a00:1]",
    "[::ffff:c0a8:1]",
    "[fe80::1]",
    "[fc00::1]",
    "[fd12::1]",
    "10.1.2.3",
    "192.168.0.5",
    "172.20.0.1",
    "169.254.1.1",
  ]) {
    expect(isLocalHostname(name), name).toBe(true);
  }
  for (const name of ["example.com", "example.com.", "172.32.0.1", "8.8.8.8", "192.169.0.1", "[::ffff:808:808]"])
    expect(isLocalHostname(name), name).toBe(false);
});

test("a public host keeps the host as its key", () => {
  project("a");
  expect(pageKey("https://shop.example.com/items/3")).toEqual({ host: "shop.example.com", shape: "/items/:n" });
});

test("a local address is remembered in the project it was opened from, kept out of git", () => {
  vi.stubEnv("WIZ_BROWSER_HOME", join(tmpPath(), "home"));
  const alpha = project("alpha");
  expect(pageKey("http://localhost:3000/cart")).toEqual({ host: "project/localhost:3000", shape: "/cart" });
  expect(new SiteMemory().recordLesson("http://localhost:3000/cart", "Alpha lesson")).toBe(true);
  expect(existsSync(join(alpha, ".wiz-browser", "memory", "localhost_3000.json"))).toBe(true);
  expect(readFileSync(join(alpha, ".wiz-browser", "memory", ".gitignore"), "utf8")).toBe("*\n");
  expect(new SiteMemory().hosts().map((h) => h.host)).toEqual(["project/localhost:3000"]);

  project("beta");
  expect(new SiteMemory().candidates("http://localhost:3000/cart")).toEqual([]);
  expect(new SiteMemory().hosts()).toEqual([]);
});

test("a local address outside any project keeps the host, in the user's folder", () => {
  const home = join(tmpPath(), "home");
  vi.stubEnv("WIZ_BROWSER_HOME", home);
  vi.spyOn(process, "cwd").mockReturnValue(tmpPath());
  expect(pageKey("http://localhost:3000/")?.host).toBe("localhost:3000");
  new SiteMemory().recordLesson("http://localhost:3000/", "Lesson");
  expect(existsSync(join(home, "memory", "localhost_3000.json"))).toBe(true);
  expect(existsSync(join(home, "memory", ".gitignore"))).toBe(false);
});

test("file pages are split by directory within a project", () => {
  project("alpha");
  const x = pageKey("file:///tmp/one/a.html")?.host;
  const y = pageKey("file:///tmp/two/a.html")?.host;
  const z = pageKey("file:///tmp/one/b.html")?.host;
  expect(x).toMatch(/^project\/local-[0-9a-f]{8}$/);
  expect(x).not.toBe(y);
  expect(x).toBe(z);
});

test("WIZ_BROWSER_MEMORY_SITE keys local addresses by site, whatever the port", () => {
  project("alpha");
  vi.stubEnv("WIZ_BROWSER_MEMORY_SITE", "Research Fixtures");
  expect(pageKey("http://127.0.0.1:44703/t.html")?.host).toBe("sites/research_fixtures");
  expect(pageKey("http://127.0.0.1:50000/t.html")?.host).toBe("sites/research_fixtures");
  expect(pageKey("https://shop.example.com/")?.host).toBe("shop.example.com");
});

test("an approved site profile keys its local address by the site id", () => {
  const cwd = project("alpha");
  saveSite(
    {
      site: "shop",
      title: "Shop",
      description: "d",
      status: "draft",
      base_url: "http://localhost:3000/",
      domains: ["localhost:3000"],
      pages: [],
      facts: [],
    },
    "project",
    cwd,
  );
  expect(pageKey("http://localhost:3000/cart")?.host).toBe("project/localhost:3000");
  approveSite("shop", cwd);
  expect(pageKey("http://localhost:3000/cart")?.host).toBe("project/sites/shop");
  expect(pageKey("http://localhost:3001/cart")?.host).toBe("project/localhost:3001");
});

test("memory for a local address lands in a subfolder, is listed, described and forgotten", () => {
  project("alpha");
  const memory = new SiteMemory(join(tmpPath(), "memory"));
  memory.record({
    from: "http://localhost:3000/",
    to: "http://localhost:3000/cart",
    kind: "click",
    label: "Cart",
    changed: true,
  });
  const [entry] = memory.hosts();
  expect(entry?.host).toBe("project/localhost:3000");
  expect(entry?.operations).toBe(1);
  expect(memory.describe(entry?.host ?? "").join("\n")).toContain('CLICK "Cart"');
  expect(memory.forget(null)).toBe(1);
  expect(memory.hosts()).toEqual([]);
});
