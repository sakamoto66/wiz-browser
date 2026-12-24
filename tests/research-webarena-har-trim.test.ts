import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { finalizeHar, isStaticAssetUrl, trimHarFile, trimHarLog } from "../research/webarena/har-trim.ts";
import { createWebArenaMcpHooks } from "../research/webarena-wiz-browser.ts";
import type * as session from "../src/storage/session.ts";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "har-trim-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function entry(url: string, mimeType: string, text: string | undefined, status = 200) {
  const content: { mimeType: string; text?: string; size: number } = { mimeType, size: text?.length ?? 0 };
  if (text !== undefined) content.text = text;
  return {
    request: { method: "GET", url, headers: [{ name: "Accept", value: "text/html" }] },
    response: { status, headers: [{ name: "Set-Cookie", value: "a=b" }], redirectURL: "", content },
  };
}

describe("isStaticAssetUrl", () => {
  test("matches the suffixes webarena-verified excludes, on the path only", () => {
    expect(isStaticAssetUrl("http://localhost:7770/static/app.js")).toBe(true);
    expect(isStaticAssetUrl("http://localhost:7770/static/app.css?v=3")).toBe(true);
    expect(isStaticAssetUrl("http://localhost:7770/a/logo.PNG")).toBe(false);
    expect(isStaticAssetUrl("http://localhost:7770/search?q=file.js")).toBe(false);
    expect(isStaticAssetUrl("http://localhost:7770/search.html")).toBe(false);
  });

  test("does not treat a host name as a path", () => {
    expect(isStaticAssetUrl("http://cdn.js")).toBe(false);
    expect(isStaticAssetUrl("http://cdn.js/")).toBe(false);
  });

  test("keeps URLs whose path webarena-verified might split differently", () => {
    expect(isStaticAssetUrl("http://h/a;x=1.js")).toBe(false);
    expect(isStaticAssetUrl("http://h/a;x=1/b.js")).toBe(false);
    expect(isStaticAssetUrl("ws://h/a.js")).toBe(true);
    expect(isStaticAssetUrl("http://h/a.js ")).toBe(false);
    expect(isStaticAssetUrl("/relative/a.js")).toBe(false);
    expect(isStaticAssetUrl("")).toBe(false);
  });
});

describe("trimHarLog", () => {
  test("drops static entries and keeps evaluation entries whole except non-parsed response bodies", () => {
    const log = {
      entries: [
        entry("http://h/app.js", "application/javascript", "x".repeat(100)),
        entry("http://h/cart", "text/html", "<html>page</html>"),
        entry("http://h/api/items", "application/json", '{"ok":true}'),
        entry("http://h/img.png", "image/png", "binary"),
        entry("http://h/form", "application/x-www-form-urlencoded", undefined),
      ] as unknown[],
    };
    const stats = trimHarLog(log);
    expect(stats).toEqual({ entries: 5, kept: 3, bodiesDropped: 1 });
    const kept = log.entries as ReturnType<typeof entry>[];
    expect(kept.map((e) => e.request.url)).toEqual(["http://h/cart", "http://h/api/items", "http://h/form"]);
    expect(kept[0].response.content).not.toHaveProperty("text");
    expect(kept[0].response.content.size).toBe("<html>page</html>".length);
    expect(kept[1].response.content.text).toBe('{"ok":true}');
    expect(kept[0].response.headers).toEqual([{ name: "Set-Cookie", value: "a=b" }]);
    expect(kept[0].response.status).toBe(200);
  });

  test("keeps one entry when every entry is static, so the evaluator can still load the file", () => {
    const log = {
      entries: [entry("http://h/a.js", "text/javascript", "1"), entry("http://h/b.css", "text/css", "2")] as unknown[],
    };
    const stats = trimHarLog(log);
    expect(stats.kept).toBe(1);
    expect(log.entries).toHaveLength(1);
  });

  test("is idempotent", () => {
    const log = {
      entries: [entry("http://h/a.js", "text/javascript", "1"), entry("http://h/p", "text/html", "<p>")] as unknown[],
    };
    trimHarLog(log);
    const again = trimHarLog(log);
    expect(again).toEqual({ entries: 1, kept: 1, bodiesDropped: 0 });
  });
});

describe("trimHarFile and finalizeHar", () => {
  test("rewrites the per-run file atomically with mode 0600 and then copies it to the canonical name", () => {
    const dir = tempDir();
    const perRun = join(dir, "network-20260101T000000-000-aaaaaa.har");
    const doc = {
      log: {
        version: "1.2",
        entries: [
          entry("http://h/app.js", "text/javascript", "x".repeat(1000)),
          entry("http://h/p", "text/html", "<p>"),
        ],
      },
    };
    writeFileSync(perRun, JSON.stringify(doc), { mode: 0o644 });

    const path = finalizeHar(dir, "network.har");
    expect(path).toBe(join(dir, "network.har"));

    const canonical = JSON.parse(readFileSync(join(dir, "network.har"), "utf8")) as typeof doc;
    expect(canonical.log.version).toBe("1.2");
    expect(canonical.log.entries.map((e) => e.request.url)).toEqual(["http://h/p"]);
    expect(statSync(join(dir, "network.har")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(perRun, "utf8")).log.entries).toHaveLength(1);
    expect(statSync(perRun).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).some((name) => name.includes(".tmp-"))).toBe(false);
  });

  test("leaves a file that is not a HAR alone", () => {
    const dir = tempDir();
    const path = join(dir, "broken.har");
    writeFileSync(path, "{not json");
    expect(trimHarFile(path)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe("{not json");
    writeFileSync(path, JSON.stringify({ log: {} }));
    expect(trimHarFile(path)).toBeNull();
  });

  test("does not rewrite a file that has nothing to trim", () => {
    const dir = tempDir();
    const path = join(dir, "network.har");
    const text = JSON.stringify({ log: { entries: [entry("http://h/api", "application/json", "{}")] } });
    writeFileSync(path, text, { mode: 0o600 });
    expect(trimHarFile(path)).toEqual({ entries: 1, kept: 1, bodiesDropped: 0 });
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("finalizeHar returns null when the task has no HAR", () => {
    expect(finalizeHar(tempDir(), "network.har")).toBeNull();
  });

  test("createWebArenaMcpHooks trims the HAR when finalizing on session close", async () => {
    const dir = tempDir();
    const perRun = join(dir, "network-20260101T000000-000-aaaaaa.har");
    const doc = {
      log: {
        version: "1.2",
        entries: [
          entry("http://h/app.js", "text/javascript", "x".repeat(100)),
          entry("http://h/p", "text/html", "<p>hi</p>"),
        ],
      },
    };
    writeFileSync(perRun, JSON.stringify(doc), { mode: 0o600 });

    const hooks = createWebArenaMcpHooks();
    const fallback = await hooks.onCloseFallback?.("wa-mcp-trim", {
      meta: { webarena: { task_dir: dir, trace_file_name: "network.har" } },
    } as session.State);
    await fallback?.after?.();

    const canonical = JSON.parse(readFileSync(join(dir, "network.har"), "utf8")) as typeof doc;
    expect(canonical.log.entries.map((e) => e.request.url)).toEqual(["http://h/p"]);
    expect(canonical.log.entries[0]?.response.content).not.toHaveProperty("text");
  });
});
