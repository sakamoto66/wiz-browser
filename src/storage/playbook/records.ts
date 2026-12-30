/** Persistent check-record helpers for Playbook E2E regression tracking. */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../../core/fs.ts";
import { home, projectRoot } from "../../core/workspace.ts";
import { type Playbook, type PlaybookCheckRecord, validatePlaybookId } from "./format.ts";

export type CheckedPlaybook = Pick<Playbook, "id" | "scope" | "digest">;

function stateDir(): string {
  return join(home(), "playbooks-state");
}

const checkRecordName = (id: string) => `${validatePlaybookId(id).replace(/\//g, "__")}.json`;

/** A project's playbook keeps its history in the project: another project may use the same id. */
function checkRecordDir(pb: CheckedPlaybook): string {
  const project = pb.scope === "project" ? projectRoot() : null;
  return project ? join(project, "playbooks-state") : stateDir();
}

function readCheckRecord(file: string): PlaybookCheckRecord | null {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PlaybookCheckRecord;
  } catch {
    return null;
  }
}

/** The last recorded verdicts of this playbook. */
export function loadCheckRecord(pb: CheckedPlaybook): PlaybookCheckRecord | null {
  const name = checkRecordName(pb.id);
  const dir = checkRecordDir(pb);
  const record = readCheckRecord(join(dir, name));
  if (record || dir === stateDir()) return record;
  // A project's history used to be in the user's folder; take it over only for the same file content.
  const earlier = readCheckRecord(join(stateDir(), name));
  return earlier?.digest === pb.digest ? earlier : null;
}

export function saveCheckRecord(record: PlaybookCheckRecord, pb: CheckedPlaybook): void {
  const dir = checkRecordDir(pb);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(join(dir, checkRecordName(record.id)), JSON.stringify(record, null, 2), { mode: 0o600 });
  const ignore = join(dir, ".gitignore");
  if (dir !== stateDir() && !existsSync(ignore)) writeFileSync(ignore, "*\n");
}

export function removeCheckRecord(pb: CheckedPlaybook): void {
  rmSync(join(checkRecordDir(pb), checkRecordName(pb.id)), { force: true });
}
