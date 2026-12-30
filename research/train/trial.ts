/** The playbooks folder of a validation run. */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Holds exactly what would be saved, and the site's approved facts. A Playbook is learnt only if a run given this and
 * no answer passes verify(). Candidate facts stay out: a pass that needed one says nothing about the saved file.
 */
export function makeTrialDir(playbook: { relPath: string; toml: string }, playbooksOut: string): string {
  const trial = mkdtempSync(join(tmpdir(), "wiz-browser-validate-"));
  const file = join(trial, playbook.relPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, playbook.toml);
  const siteFile = join(dirname(playbook.relPath), "_site.toml");
  const approved = join(playbooksOut, siteFile);
  if (existsSync(approved)) copyFileSync(approved, join(trial, siteFile));
  return trial;
}
