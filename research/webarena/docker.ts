/**
 * WebArena's Docker side: the shopping_admin bookmark reset and starting or restarting a site's container.
 * Every call goes through an injectable `exec`, so tests do not run Docker or uvx.
 */

import { execFileSync } from "node:child_process";
import type { IO } from "../../src/cli.ts";
import type { WebArenaConfig } from "./config.ts";
import { normalizeSiteKey, SITES_BY_ID, WebArenaError } from "./sites.ts";

const DEFAULT_SHOPPING_ADMIN_CONTAINER = "webarena_verified_shopping_admin";
const CONTAINER_PREFIX = "webarena_verified_";
const RESET_BOOKMARKS_SQL = "DELETE FROM ui_bookmark WHERE identifier = 'current'; SELECT ROW_COUNT();";

type ExecDocker = (file: string, args: string[]) => string;

const defaultExecDocker: ExecDocker = (file, args) =>
  execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * Clears Magento Admin's saved `ui_bookmark` (`identifier = 'current'`) rows so leftover grid filters,
 * visible columns, or sort state from an earlier arm or task cannot leak into the next WebArena run.
 */
export function resetShoppingAdminBookmarks(options?: {
  container?: string | null;
  allowMissing?: boolean;
  exec?: ExecDocker;
  onWarning?: (message: string) => void;
}): { container: string; deleted: number } | null {
  const container =
    options?.container || process.env.WEBARENA_SHOPPING_ADMIN_CONTAINER || DEFAULT_SHOPPING_ADMIN_CONTAINER;
  const exec = options?.exec ?? defaultExecDocker;
  try {
    const out = exec("docker", [
      "exec",
      container,
      "mysql",
      "-N",
      "-B",
      "-u",
      "magentouser",
      "-pMyPassword",
      "magentodb",
      "-e",
      RESET_BOOKMARKS_SQL,
    ]);
    const lastLine = out
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    const parsed = lastLine ? Number.parseInt(lastLine, 10) : 0;
    return { container, deleted: Number.isFinite(parsed) && parsed >= 0 ? parsed : 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const detail = `Failed to reset Magento ui_bookmark in container ${container}: ${message}`;
    if (options?.allowMissing) {
      options.onWarning?.(detail);
      return null;
    }
    throw new WebArenaError(detail);
  }
}

/**
 * Resets Magento Admin's `ui_bookmark` rows automatically before starting a `shopping_admin` task,
 * emitting `WARNING:` on failure without aborting the run.
 */
export function maybeResetShoppingAdminBookmarks(
  sites: string[],
  io: IO,
  resetFn: typeof resetShoppingAdminBookmarks = resetShoppingAdminBookmarks,
): { container: string; deleted: number } | null {
  if (!sites.some((s) => normalizeSiteKey(s) === "shopping_admin")) return null;
  const result = resetFn({
    allowMissing: true,
    onWarning: (msg) => {
      io.err(`WARNING: ${msg}\n`);
    },
  });
  if (result && result.deleted > 0) {
    io.out(`RESET_BOOKMARKS container=${result.container} deleted=${result.deleted}\n`);
  }
  return result;
}

const ENV_CTRL_PORT_BINDINGS = new Set(["8877/tcp", "8874/tcp"]);
const HTTP_PORT_BINDINGS = ["80/tcp", "8080/tcp"] as const;

function extractHostPort(bindings: unknown): number | undefined {
  if (!Array.isArray(bindings)) return undefined;
  for (const entry of bindings) {
    if (!entry || typeof entry !== "object") continue;
    const raw = (entry as { HostPort?: unknown }).HostPort;
    if (typeof raw !== "string" && typeof raw !== "number") continue;
    const rawStr = String(raw).trim();
    if (!/^\d+$/.test(rawStr)) continue;
    const parsed = Number.parseInt(rawStr, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseContainerPorts(raw: string): { port?: number; envCtrlPort?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const entries = parsed as Record<string, unknown>;
  let envCtrlPort: number | undefined;
  for (const key of ENV_CTRL_PORT_BINDINGS) {
    envCtrlPort = extractHostPort(entries[key]);
    if (envCtrlPort !== undefined) break;
  }
  let port: number | undefined;
  for (const key of HTTP_PORT_BINDINGS) {
    port = extractHostPort(entries[key]);
    if (port !== undefined) break;
  }
  if (port === undefined) {
    for (const [key, bindings] of Object.entries(entries)) {
      if (ENV_CTRL_PORT_BINDINGS.has(key) || !key.endsWith("/tcp")) continue;
      const hostPort = extractHostPort(bindings);
      if (hostPort !== undefined) {
        port = hostPort;
        break;
      }
    }
  }
  return {
    ...(port !== undefined ? { port } : {}),
    ...(envCtrlPort !== undefined ? { envCtrlPort } : {}),
  };
}

function portFromConfig(config: WebArenaConfig | undefined, site: string): number | undefined {
  const env = config?.environments[site];
  if (!env?.urls.length) return undefined;
  const idx = env.active_url_idx ?? 0;
  const rawUrl = env.urls[idx] ?? env.urls[0];
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (!/^\d+$/.test(parsed.port)) return undefined;
    const port = Number.parseInt(parsed.port, 10);
    return Number.isSafeInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** The host ports a site's container already binds, falling back to the configured URL port when there is no container. */
function sitePorts(
  site: string,
  container: string,
  exec: ExecDocker,
  config?: WebArenaConfig,
): { port?: number; envCtrlPort?: number } {
  let ports: { port?: number; envCtrlPort?: number } = {};
  try {
    const inspectOut = exec("docker", ["inspect", "--format", "{{json .HostConfig.PortBindings}}", container]);
    ports = parseContainerPorts(inspectOut);
  } catch {
    // Container may not exist yet; fall back to configured URL port if available.
  }
  if (ports.port === undefined) {
    const fallbackPort = portFromConfig(config, site);
    if (fallbackPort !== undefined) ports = { ...ports, port: fallbackPort };
  }
  return ports;
}

function parseDataDirMount(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const mount = entry as { Destination?: unknown; Source?: unknown };
    if (mount.Destination === "/data" && typeof mount.Source === "string" && mount.Source.trim()) {
      return mount.Source.trim();
    }
  }
  return undefined;
}

/** Resolves `--data-dir` for `wikipedia` from explicit arg, existing container mount, env, or config.extra. */
export function configuredWikipediaDataDir(
  config?: WebArenaConfig,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = env.WEBARENA_WIKIPEDIA_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  const fromExtra = config?.environments.wikipedia?.extra?.data_dir;
  if (typeof fromExtra === "string" && fromExtra.trim()) return fromExtra.trim();
  return undefined;
}

function resolveSiteDataDir(
  site: string,
  container: string,
  exec: ExecDocker,
  options?: { config?: WebArenaConfig; dataDir?: string | null; env?: NodeJS.ProcessEnv },
): string | undefined {
  if (site !== "wikipedia") return undefined;
  const explicit = options?.dataDir?.trim();
  if (explicit) return explicit;
  try {
    const mountOut = exec("docker", ["inspect", "--format", "{{json .Mounts}}", container]);
    const existing = parseDataDirMount(mountOut);
    if (existing) return existing;
  } catch {
    // Container may not exist yet.
  }
  const configured = configuredWikipediaDataDir(options?.config, options?.env);
  if (configured) return configured;
  throw new WebArenaError(
    'WebArena site "wikipedia" requires --data-dir (set WEBARENA_WIKIPEDIA_DATA_DIR, environments.wikipedia.extra.data_dir, or pass --data-dir PATH)',
  );
}

/** Runs `env start` for one site, keeping the ports its container already binds when there is one. */
function startSiteExec(
  site: string,
  exec: ExecDocker,
  ports: { port?: number; envCtrlPort?: number },
  dataDir?: string,
): void {
  const startArgs = ["webarena-verified", "env", "start", "--site", site];
  if (ports.port !== undefined) startArgs.push("--port", String(ports.port));
  if (ports.envCtrlPort !== undefined) startArgs.push("--env-ctrl-port", String(ports.envCtrlPort));
  if (dataDir) startArgs.push("--data-dir", dataDir);
  try {
    exec("uvx", startArgs);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebArenaError(`Failed to start WebArena site "${site}": ${message}`);
  }
}

function siteResult(site: string, container: string, ports: { port?: number; envCtrlPort?: number }, dataDir?: string) {
  return {
    site,
    container,
    ...(ports.port !== undefined ? { port: ports.port } : {}),
    ...(ports.envCtrlPort !== undefined ? { envCtrlPort: ports.envCtrlPort } : {}),
    ...(dataDir ? { dataDir } : {}),
  };
}

/**
 * Recreates the Docker container for a WebArena site via `uvx webarena-verified env stop` + `env start`,
 * preserving existing host port bindings (and `/data` mount for `wikipedia`) when the container currently exists.
 */
export function resetSiteContainer(
  site: string,
  options?: { exec?: ExecDocker; config?: WebArenaConfig; dataDir?: string | null; env?: NodeJS.ProcessEnv },
): { site: string; container: string; port?: number; envCtrlPort?: number; dataDir?: string } {
  const normalizedSite = normalizeSiteKey(site);
  if (!SITES_BY_ID.has(normalizedSite)) {
    throw new WebArenaError(`Unknown WebArena site "${site}"`);
  }
  const container = `webarena_verified_${normalizedSite}`;
  const exec = options?.exec ?? defaultExecDocker;
  const ports = sitePorts(normalizedSite, container, exec, options?.config);
  const dataDir = resolveSiteDataDir(normalizedSite, container, exec, options);

  try {
    exec("uvx", ["webarena-verified", "env", "stop", "--site", normalizedSite]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebArenaError(`Failed to stop WebArena site "${normalizedSite}": ${message}`);
  }
  startSiteExec(normalizedSite, exec, ports, dataDir);
  return siteResult(normalizedSite, container, ports, dataDir);
}

/** Starts a WebArena site's container via `env start` (no stop): the start half of a reset, for a site that is down. */
export function startSiteContainer(
  site: string,
  options?: { exec?: ExecDocker; config?: WebArenaConfig; dataDir?: string | null; env?: NodeJS.ProcessEnv },
): { site: string; container: string; port?: number; envCtrlPort?: number; dataDir?: string } {
  const normalizedSite = normalizeSiteKey(site);
  if (!SITES_BY_ID.has(normalizedSite)) {
    throw new WebArenaError(`Unknown WebArena site "${site}"`);
  }
  const container = `${CONTAINER_PREFIX}${normalizedSite}`;
  const exec = options?.exec ?? defaultExecDocker;
  const ports = sitePorts(normalizedSite, container, exec, options?.config);
  const dataDir = resolveSiteDataDir(normalizedSite, container, exec, options);
  startSiteExec(normalizedSite, exec, ports, dataDir);
  return siteResult(normalizedSite, container, ports, dataDir);
}

/** Returns known WebArena site IDs whose `webarena_verified_<site>` container is currently running. */
export function listRunningWebArenaSites(options?: { exec?: ExecDocker }): string[] {
  const exec = options?.exec ?? defaultExecDocker;
  try {
    const out = exec("docker", ["ps", "--format", "{{.Names}}"]);
    const sites: string[] = [];
    for (const raw of out.split(/\r?\n/)) {
      const name = raw.trim();
      if (!name.startsWith(CONTAINER_PREFIX)) continue;
      const site = name.slice(CONTAINER_PREFIX.length);
      if (SITES_BY_ID.has(site) && !sites.includes(site)) sites.push(site);
    }
    return sites;
  } catch {
    return [];
  }
}

/** Stops and removes one WebArena site container via `uvx webarena-verified env stop --site <site>`. */
export function stopSiteContainer(site: string, options?: { exec?: ExecDocker }): { site: string; container: string } {
  const normalizedSite = normalizeSiteKey(site);
  if (!SITES_BY_ID.has(normalizedSite)) {
    throw new WebArenaError(`Unknown WebArena site "${site}"`);
  }
  const exec = options?.exec ?? defaultExecDocker;
  try {
    exec("uvx", ["webarena-verified", "env", "stop", "--site", normalizedSite]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebArenaError(`Failed to stop WebArena site "${normalizedSite}": ${message}`);
  }
  return { site: normalizedSite, container: `${CONTAINER_PREFIX}${normalizedSite}` };
}

/** Stops running WebArena site containers not listed in `keepSites`. */
export function stopUnusedSiteContainers(
  keepSites: string[],
  options?: { exec?: ExecDocker },
): Array<{ site: string; container: string }> {
  const keep = new Set(keepSites.map(normalizeSiteKey));
  return listRunningWebArenaSites(options)
    .filter((site) => !keep.has(site))
    .map((site) => stopSiteContainer(site, options));
}
