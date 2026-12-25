/**
 * Loopback HTTP server for research fixtures. `up`/`down` control it manually; research task starts acquire a lease
 * so the last finish stops an automatically started server. An automatic server that gets no request for a while
 * also stops by itself, whatever leases remain: an interrupted run never releases its lease. The OS chooses a free port.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  HEALTH_PATH,
  type ResearchWebState,
  readState,
  removeState,
  running,
  statePath,
  withStateLock,
  writeState,
} from "./web-state.ts";

export type { ResearchWebState } from "./web-state.ts";

// Longer than a batch run's time limit. WIZ_BROWSER_RESEARCH_WEB_IDLE_MS shortens it for tests.
const IDLE_MS = 30 * 60_000;
const INDEX_ROOTS = ["tasks/fixtures", "research/sites"];
const DENIED_SEGMENTS = new Set(["node_modules", "runs", "state", "dist", "coverage"]);
const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".htm": "text/html; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export interface ResearchWebLease {
  base: string;
  pid: number;
  release(): Promise<void>;
}

function denied(relativePath: string): boolean {
  return relativePath.split(sep).some((segment) => segment.startsWith(".") || DENIED_SEGMENTS.has(segment));
}

function safeTarget(root: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const target = resolve(root, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || denied(rel)) return null;
  return target;
}

function htmlFiles(root: string, directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || DENIED_SEGMENTS.has(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...htmlFiles(root, path));
    else if (entry.isFile() && [".html", ".htm"].includes(extname(entry.name).toLowerCase())) {
      found.push(relative(root, path).split(sep).join("/"));
    }
  }
  return found.sort();
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function href(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function indexHtml(root: string, directory: string): string {
  const paths =
    directory === root
      ? INDEX_ROOTS.flatMap((base) => {
          const folder = join(root, base);
          return existsSync(folder) ? htmlFiles(folder, folder).map((path) => `${base}/${path}`) : [];
        })
      : htmlFiles(directory, directory);
  const links = paths.map((path) => `      <li><a href="/${escapeHtml(href(path))}">${escapeHtml(path)}</a></li>`);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>wiz-browser research pages</title>
  </head>
  <body>
    <h1>wiz-browser research pages</h1>
    <ul>
${links.join("\n")}
    </ul>
  </body>
</html>
`;
}

function send(
  response: import("node:http").ServerResponse,
  status: number,
  body: string | Buffer,
  type = "text/plain; charset=utf-8",
): void {
  response.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/** Starts an unmanaged server, primarily for tests and benchmarks. */
export async function startResearchServer(root = process.cwd()): Promise<{ server: Server; base: string }> {
  const resolvedRoot = resolve(root);
  const server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      send(response, 405, "Method not allowed");
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      send(response, 400, "Bad request");
      return;
    }
    if (url.pathname === HEALTH_PATH) {
      send(response, 200, JSON.stringify({ ok: true, pid: process.pid, root: resolvedRoot }), "application/json");
      return;
    }
    const target = safeTarget(resolvedRoot, url.pathname);
    if (!target) {
      send(response, 404, "Not found");
      return;
    }
    try {
      const stat = statSync(target);
      const realRoot = realpathSync(resolvedRoot);
      const realTarget = realpathSync(target);
      const rel = relative(realRoot, realTarget);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        send(response, 404, "Not found");
        return;
      }
      if (stat.isDirectory()) {
        if (!url.pathname.endsWith("/")) {
          response.writeHead(308, { location: `${url.pathname}/` });
          response.end();
          return;
        }
        send(response, 200, indexHtml(resolvedRoot, target), "text/html; charset=utf-8");
        return;
      }
      const type = CONTENT_TYPES[extname(target).toLowerCase()];
      if (!stat.isFile() || !type) {
        send(response, 404, "Not found");
        return;
      }
      const body = readFileSync(realTarget);
      response.writeHead(200, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
      response.end(request.method === "HEAD" ? undefined : body);
    } catch {
      send(response, 404, "Not found");
    }
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function spawnServer(root: string, manual: boolean): Promise<ResearchWebState> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), "serve", "--root", root, "--manual", String(manual)],
    { cwd: root, detached: true, stdio: "ignore" },
  );
  child.on("error", () => {});
  child.unref();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const state = readState(root);
    if (await running(state, root)) return state as ResearchWebState;
    if (child.exitCode !== null) break;
    await delay(25);
  }
  throw new Error("Could not start the research web server");
}

async function ensureServer(root: string, manual: boolean, lease: boolean): Promise<ResearchWebState> {
  return await withStateLock(root, async () => {
    let state = readState(root);
    if (await running(state, root)) {
      state = state as ResearchWebState;
      if (manual) state.manual = true;
      if (lease) state.leases += 1;
      writeState(root, state);
      return state;
    }
    rmSync(statePath(root), { force: true });
    state = await spawnServer(resolve(root), manual);
    if (lease) {
      state.leases = 1;
      writeState(root, state);
    }
    return state;
  });
}

async function stopServer(root: string, state: ResearchWebState): Promise<void> {
  if (await running(state, root)) {
    try {
      process.kill(state.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (await running(state, root))) await delay(25);
    if (await running(state, root)) {
      try {
        process.kill(state.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  removeState(root, state.pid);
}

/** Manual, idempotent start. An already-running automatic server becomes manual. */
export async function upResearchWeb(root = process.cwd()): Promise<ResearchWebState> {
  return await ensureServer(root, true, false);
}

/** Acquires one automatic lease, starting a server when needed. */
export async function acquireResearchWeb(root = process.cwd()): Promise<ResearchWebLease> {
  const state = await ensureServer(root, false, true);
  let released = false;
  return {
    base: state.base,
    pid: state.pid,
    release: async () => {
      if (released) return;
      released = true;
      await releaseResearchWeb(root, state.pid);
    },
  };
}

/** Releases one lease; only the last lease stops a server that was not started manually. */
export async function releaseResearchWeb(root = process.cwd(), pid?: number): Promise<void> {
  await withStateLock(root, async () => {
    const state = readState(root);
    if (!state || (pid !== undefined && state.pid !== pid)) return;
    if (!(await running(state, root))) {
      removeState(root, state.pid);
      return;
    }
    state.leases = Math.max(0, state.leases - 1);
    if (!state.manual && state.leases === 0) await stopServer(root, state);
    else writeState(root, state);
  });
}

/** Manual, idempotent stop. It stops the server even when automatic leases remain. */
export async function downResearchWeb(root = process.cwd()): Promise<ResearchWebState | null> {
  return await withStateLock(root, async () => {
    const state = readState(root);
    if (!state) return null;
    await stopServer(root, state);
    return state;
  });
}

async function serve(root: string, manual: boolean): Promise<void> {
  const resolvedRoot = resolve(root);
  const { server, base } = await startResearchServer(resolvedRoot);
  const state: ResearchWebState = {
    pid: process.pid,
    port: (server.address() as AddressInfo).port,
    base,
    root: resolvedRoot,
    manual,
    leases: 0,
  };
  writeState(resolvedRoot, state);
  // Monotonic: the wall clock can step (WSL2 time sync moves it over a second), which is not idle time.
  let lastRequest = performance.now();
  server.on("request", () => {
    lastRequest = performance.now();
  });
  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    removeState(resolvedRoot, process.pid);
    const force = setTimeout(() => process.exit(0), 2_000);
    force.unref();
    server.close(() => {
      clearTimeout(force);
      process.exit(0);
    });
    server.closeIdleConnections();
  };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);

  const idleMs = Number(process.env.WIZ_BROWSER_RESEARCH_WEB_IDLE_MS) || IDLE_MS;
  const idle = () => performance.now() - lastRequest >= idleMs;
  /** Under the lock, so no start can take a lease and no `up` can make the server manual while it decides. */
  const closeIfIdle = async () => {
    if (!existsSync(resolvedRoot)) return close();
    const stop = await withStateLock(resolvedRoot, async () => {
      const current = readState(resolvedRoot);
      // A server the state no longer names is out of reach of release and down, so it may go however it was started.
      if (!idle() || (current?.pid === process.pid && current.manual)) return false;
      removeState(resolvedRoot, process.pid);
      return true;
    });
    // Outside the lock: close() can exit the process before the lock is removed.
    if (stop) close();
  };
  const watch = () => {
    setTimeout(
      async () => {
        if (idle()) await closeIfIdle().catch(() => {}); // A lock that timed out is tried again.
        if (!closing) watch();
      },
      Math.min(idleMs / 4, 60_000),
    ).unref();
  };
  watch();
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (command === "serve") {
    const rootAt = args.indexOf("--root");
    const root = rootAt >= 0 ? args[rootAt + 1] : process.cwd();
    const manual = args.includes("--manual") && args[args.indexOf("--manual") + 1] === "true";
    if (!root) throw new Error("serve needs --root");
    await serve(root, manual);
    return;
  }
  if (args.length > 0) throw new Error("usage: node research/web.ts up|down");
  if (command === "up") {
    const state = await upResearchWeb();
    process.stdout.write(`RESEARCH_WEB: ${state.base} (pid ${state.pid}, port ${state.port})\n`);
    return;
  }
  if (command === "down") {
    const state = await downResearchWeb();
    process.stdout.write(state ? `RESEARCH_WEB: stopped ${state.base}\n` : "RESEARCH_WEB: not running\n");
    return;
  }
  throw new Error("usage: node research/web.ts up|down");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
