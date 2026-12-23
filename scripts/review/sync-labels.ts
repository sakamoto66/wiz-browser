/**
 * Syncs standardized PR review labels from .github/review/labels.json to GitHub using `gh label create --force`.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface LabelSpec {
  name: string;
  color: string;
  description: string;
}

const dryRun = process.argv.includes("--dry-run");
const repo = process.env.GITHUB_REPOSITORY ?? "sakamoto66/wiz-browser";
const specs = JSON.parse(readFileSync(resolve(".github/review/labels.json"), "utf8")) as LabelSpec[];

for (const spec of specs) {
  const args = [
    "label",
    "create",
    spec.name,
    "--repo",
    repo,
    "--color",
    spec.color,
    "--description",
    spec.description,
    "--force",
  ];
  if (dryRun) {
    process.stdout.write(`gh ${args.join(" ")}\n`);
  } else {
    execFileSync("gh", args, { stdio: "inherit" });
  }
}
process.stdout.write(`Synced ${specs.length} labels (${dryRun ? "dry-run" : repo}).\n`);
