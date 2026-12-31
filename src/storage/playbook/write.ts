/** Saving, approving and deleting playbooks and site profiles. */

import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PlaybookError } from "../../core/errors.ts";
import { writeFileAtomic } from "../../core/fs.ts";
import { home } from "../../core/workspace.ts";
import { loadPlaybook, loadSite, projectPlaybooksWriteDir, tomlError, userPlaybooksDir } from "./files.ts";
import {
  assertScopeAllowsLocations,
  type Playbook,
  type PlaybookScope,
  type PlaybookSpec,
  parsePlaybookFile,
  parseSiteFile,
  parseSteps,
  type SiteProfile,
  type SiteSpec,
  validatePlaybookId,
  validatePlaybookRules,
  validateSiteId,
} from "./format.ts";
import { loadCheckRecord, removeCheckRecord, saveCheckRecord } from "./records.ts";
import { serializePlaybook, serializeSite } from "./serialize.ts";
import { requireFinalCheckpoint } from "./validate.ts";

/** Checked before writing: a file that cannot be read back would replace one that can. */
function assertReadable(text: string, key: "id" | "site", id: string): void {
  const reason = tomlError(text, key, id);
  if (reason) throw new PlaybookError(`Cannot save "${id}": ${reason}`);
}

/** Saves a playbook (always starting as `draft` unless explicitly approving an existing draft). */
export function savePlaybook(spec: PlaybookSpec, scope: PlaybookScope = "project", cwd = process.cwd()): Playbook {
  const id = validatePlaybookId(spec.id);
  const stepSpecs = spec.step_specs?.length ? spec.step_specs : parseSteps(spec.steps);
  validatePlaybookRules({
    stop_if: spec.stop_if,
    steps: stepSpecs,
    kind: spec.kind,
    wait_ms: spec.wait_ms,
    fallback: spec.fallback,
  });
  assertScopeAllowsLocations(scope, [spec.start_url], spec.domains);
  const root =
    scope === "project" ? projectPlaybooksWriteDir(cwd) : { dir: userPlaybooksDir(), baseDir: home(), scope };
  const filePath = join(root.dir, `${id}.toml`);
  mkdirSync(dirname(filePath), { recursive: true });
  const text = serializePlaybook({ ...spec, id, step_specs: stepSpecs });
  assertReadable(text, "id", id);
  writeFileAtomic(filePath, text);
  return parsePlaybookFile(filePath, root.dir, scope, root.baseDir) as Playbook;
}

/** Saves a site profile (`<site>/_site.toml`). */
export function saveSite(spec: SiteSpec, scope: PlaybookScope = "project", cwd = process.cwd()): SiteProfile {
  const site = validateSiteId(spec.site);
  assertScopeAllowsLocations(scope, [spec.base_url, ...spec.pages.map((page) => page.url)], spec.domains);
  const root =
    scope === "project" ? projectPlaybooksWriteDir(cwd) : { dir: userPlaybooksDir(), baseDir: home(), scope };
  const filePath = join(root.dir, site, "_site.toml");
  mkdirSync(dirname(filePath), { recursive: true });
  const text = serializeSite({ ...spec, site });
  assertReadable(text, "site", site);
  writeFileAtomic(filePath, text);
  return parseSiteFile(filePath, site, scope, root.baseDir) as SiteProfile;
}

/** Transitions an existing playbook's status from `draft` to `approved` (only after user confirmation). */
export function approvePlaybook(id: string, cwd = process.cwd()): Playbook {
  const pb = loadPlaybook(id, cwd);
  if (!pb) throw new PlaybookError(`Playbook not found: ${id}`);
  requireFinalCheckpoint(pb);
  const record = loadCheckRecord(pb);
  const approved = savePlaybook(
    {
      id: pb.id,
      title: pb.title,
      kind: pb.kind,
      status: "approved",
      domains: pb.domains,
      allowed_domains: pb.allowed_domains,
      start_url: pb.start_url,
      mode: pb.mode,
      facts: pb.facts,
      params: pb.params,
      steps: pb.steps,
      step_specs: pb.step_specs,
      stop_if: pb.stop_if,
      ...(pb.fallback ? { fallback: pb.fallback } : {}),
      ...(pb.wait_ms !== undefined ? { wait_ms: pb.wait_ms } : {}),
      ...(pb.no_checkpoint_reason ? { no_checkpoint_reason: pb.no_checkpoint_reason } : {}),
      ...(pb.output ? { output: pb.output } : {}),
      ...(pb.viewport ? { viewport: pb.viewport } : {}),
      ...(pb.focus ? { focus: pb.focus } : {}),
      ...(pb.skip ? { skip: pb.skip } : {}),
    },
    pb.scope,
    cwd,
  );
  // Approving does not change what is checked: the next run is compared with the trial, not taken for an edited playbook.
  if (record?.digest === pb.digest) saveCheckRecord({ ...record, digest: approved.digest }, approved);
  return approved;
}

/** Transitions an existing site profile's status from `draft` to `approved`. */
export function approveSite(site: string, cwd = process.cwd()): SiteProfile {
  const existing = loadSite(site, cwd);
  if (!existing) throw new PlaybookError(`Site profile not found: ${site}`);
  return saveSite(
    {
      site: existing.site,
      title: existing.title,
      description: existing.description,
      status: "approved",
      base_url: existing.base_url,
      domains: existing.domains,
      allowed_domains: existing.allowed_domains,
      ...(existing.viewport ? { viewport: existing.viewport } : {}),
      ...(existing.focus ? { focus: existing.focus } : {}),
      ...(existing.skip ? { skip: existing.skip } : {}),
      ...(existing.login ? { login: existing.login } : {}),
      pages: existing.pages,
      facts: existing.facts,
    },
    existing.scope,
    cwd,
  );
}

/** Deletes a saved playbook file (and its check record if present). Returns true when removed. */
export function deletePlaybook(id: string, cwd = process.cwd()): boolean {
  const pb = loadPlaybook(id, cwd);
  if (!pb) return false;
  rmSync(pb.path, { force: true });
  removeCheckRecord(pb);
  return true;
}

/** Deletes a saved site profile (`<site>/_site.toml`). Returns true when removed. */
export function deleteSite(site: string, cwd = process.cwd()): boolean {
  const existing = loadSite(site, cwd);
  if (!existing) return false;
  rmSync(existing.path, { force: true });
  return true;
}
