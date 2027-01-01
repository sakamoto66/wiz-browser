/**
 * Which remembered-experience file a page belongs to.
 * A development server's address says little about the app behind it: two projects both use localhost:3000, and one
 * app gets a new port on every start. So a local address is keyed by what the user declared (an approved site
 * profile, or $WIZ_BROWSER_MEMORY_SITE). Its memory lives in the project it was opened from ("project/..." keys),
 * except under a name declared in $WIZ_BROWSER_MEMORY_SITE. Public hosts keep the host as the key, in the user's folder.
 */
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isLocalHostname } from "../core/hosts.ts";
import type { Redactor } from "../core/redactor.ts";
import { projectHome } from "../core/workspace.ts";
import { pageShape } from "./memory-shape.ts";
import { matchPlaybooks } from "./playbook.ts";

function short(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 8);
}

const PROJECT_PREFIX = "project/";

/** The folder that holds a key's file, and the key's path under it. */
export function memoryLocation(key: string, userDir: string): { dir: string; name: string } {
  const project = key.startsWith(PROJECT_PREFIX) ? projectHome() : null;
  return project
    ? { dir: join(project, "memory"), name: key.slice(PROJECT_PREFIX.length) }
    : { dir: userDir, name: key };
}

function siteKey(id: string): string {
  return `sites/${id.toLowerCase().replace(/[^a-z0-9-]/g, "_")}`;
}

/** The page's shape and the key of the memory file that holds it. */
export function pageKey(url: unknown, bySite = true, redactor?: Redactor): { host: string; shape: string } | null {
  const page = pageShape(url, redactor);
  if (!page || typeof url !== "string") return null;
  const parsed = new URL(url);
  const local = parsed.protocol === "file:" || isLocalHostname(parsed.hostname);
  if (!local) return page;
  const declared = process.env.WIZ_BROWSER_MEMORY_SITE?.trim();
  if (declared) return { ...page, host: siteKey(declared) };
  const site = bySite ? matchPlaybooks(url).matchedSite : null;
  const project = projectHome();
  if (!project) return site ? { ...page, host: siteKey(site.site) } : page;
  if (site) return { ...page, host: `${PROJECT_PREFIX}${siteKey(site.site)}` };
  // A file's folder is named relative to the project, so a moved checkout keeps its memory.
  const where =
    parsed.protocol === "file:"
      ? `local-${short(relative(dirname(project), dirname(fileURLToPath(parsed))))}`
      : page.host;
  return { ...page, host: `${PROJECT_PREFIX}${where}` };
}
