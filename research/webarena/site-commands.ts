/** Subcommands that look at or change a WebArena site's container: its reachability and its resets. */

import { UsageError } from "../../src/args.ts";
import type { IO } from "../../src/cli.ts";
import { OK } from "../../src/commands/context.ts";
import { inspectSiteConfigs, loadConfig } from "./config.ts";
import {
  resetShoppingAdminBookmarks,
  resetSiteContainer,
  startSiteContainer,
  stopSiteContainer,
  stopUnusedSiteContainers,
} from "./docker.ts";
import { parsePositiveInt, parseSitesList, takeOptions } from "./options.ts";

export async function probeUrl(url: string, timeoutMs: number): Promise<{ reachable: boolean; detail: string }> {
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    return { reachable: true, detail: `HTTP ${res.status}` };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { reachable: false, detail: msg.split("\n")[0] };
  }
}

export async function commandResetBookmarks(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["container"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const result = resetShoppingAdminBookmarks({ container: values.container, allowMissing: false });
  if (result) io.out(`RESET_BOOKMARKS container=${result.container} deleted=${result.deleted}\n`);
  return OK;
}

export async function commandResetSite(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["site", "config", "data-dir"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const site = values.site?.trim();
  if (!site) throw new UsageError("--site is required");
  const { config } = loadConfig(values.config);
  const res = resetSiteContainer(site, { config, dataDir: values["data-dir"] });
  const portPart = res.port !== undefined ? ` port=${res.port}` : "";
  const ctrlPart = res.envCtrlPort !== undefined ? ` env_ctrl_port=${res.envCtrlPort}` : "";
  const dataPart = res.dataDir ? ` data_dir=${res.dataDir}` : "";
  io.out(`RESET_SITE site=${res.site} container=${res.container}${portPart}${ctrlPart}${dataPart}\n`);
  return OK;
}

/** Starts a site's container when it is not reachable yet; a reachable site is left as it is. */
export async function commandStartSite(args: string[], io: IO): Promise<number> {
  const { values, rest } = takeOptions(args, ["site", "config", "timeout-ms", "data-dir"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const site = values.site?.trim();
  if (!site) throw new UsageError("--site is required");
  const timeoutMs = values["timeout-ms"] !== null ? parsePositiveInt(values["timeout-ms"], "--timeout-ms") : 2500;
  const { config } = loadConfig(values.config);
  const [summary] = inspectSiteConfigs(config, [site]);
  if (summary) {
    const probe = await probeUrl(summary.url, timeoutMs);
    if (probe.reachable) {
      io.out(`SITE_RUNNING site=${summary.site} url=${summary.url}\n`);
      return OK;
    }
  }
  const res = startSiteContainer(site, { config, dataDir: values["data-dir"] });
  const portPart = res.port !== undefined ? ` port=${res.port}` : "";
  const ctrlPart = res.envCtrlPort !== undefined ? ` env_ctrl_port=${res.envCtrlPort}` : "";
  const dataPart = res.dataDir ? ` data_dir=${res.dataDir}` : "";
  io.out(`START_SITE site=${res.site} container=${res.container}${portPart}${ctrlPart}${dataPart}\n`);
  return OK;
}

/** Stops one site container (`--site`), all running containers except `--keep` (`--unused`), or all (`--all`). */
export async function commandStopSite(args: string[], io: IO): Promise<number> {
  const { values, flags, rest } = takeOptions(args, ["site", "keep"], ["unused", "all"]);
  if (rest.length) throw new UsageError(`unrecognized arguments: ${rest.join(" ")}`);
  const modes = Number(Boolean(values.site)) + Number(flags.unused) + Number(flags.all);
  if (modes !== 1) throw new UsageError("Specify exactly one of --site SITE, --unused [--keep SITES], or --all");
  if (values.keep && !flags.unused) throw new UsageError("--keep is only valid with --unused");
  if (values.site) {
    const res = stopSiteContainer(values.site.trim());
    io.out(`STOP_SITE site=${res.site} container=${res.container}\n`);
    return OK;
  }
  const keep = flags.all ? [] : (parseSitesList(values.keep) ?? []);
  const stopped = stopUnusedSiteContainers(keep);
  if (stopped.length === 0) {
    io.out("STOP_SITE none\n");
    return OK;
  }
  for (const res of stopped) io.out(`STOP_SITE site=${res.site} container=${res.container}\n`);
  return OK;
}
