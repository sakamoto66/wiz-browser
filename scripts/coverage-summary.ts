/**
 * Writes the coverage summary as Markdown tables to the GitHub job summary (or stdout): one for src/, which has the
 * thresholds, and one for research/.
 * Usage: coverage-summary.ts [summary.json]; defaults to coverage/coverage-summary.json.
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

interface Metric {
  total: number;
  covered: number;
  pct: number | "Unknown";
}

type Entry = Record<"lines" | "statements" | "functions" | "branches", Metric>;

const SOURCE = resolve(process.argv[2] ?? "coverage/coverage-summary.json");
const COLUMNS = ["lines", "statements", "functions", "branches"] as const;

function cell(metric: Metric): string {
  const pct = typeof metric.pct === "number" ? `${metric.pct.toFixed(2)}%` : "-";
  return `${pct} (${metric.covered}/${metric.total})`;
}

function row(name: string, entry: Entry): string {
  return `| ${name} | ${COLUMNS.map((column) => cell(entry[column])).join(" | ")} |`;
}

function total(entries: Entry[]): Entry {
  const sum = (column: (typeof COLUMNS)[number]): Metric => {
    const all = entries.reduce((n, entry) => n + entry[column].total, 0);
    const covered = entries.reduce((n, entry) => n + entry[column].covered, 0);
    return { total: all, covered, pct: all === 0 ? "Unknown" : (100 * covered) / all };
  };
  return { lines: sum("lines"), statements: sum("statements"), functions: sum("functions"), branches: sum("branches") };
}

function render(title: string, files: (readonly [string, Entry])[]): string {
  const header = "| File | Lines | Statements | Functions | Branches |\n| --- | ---: | ---: | ---: | ---: |";
  return [
    `## ${title}`,
    "",
    header,
    row("**Total**", total(files.map(([, entry]) => entry))),
    "",
    "<details><summary>By file</summary>",
    "",
    header,
    ...files.map(([path, entry]) => row(`\`${path}\``, entry)),
    "",
    "</details>",
    "",
  ].join("\n");
}

function report(): string {
  if (!existsSync(SOURCE)) return "## Coverage\n\nNo coverage report was produced.\n";
  const summary: Record<string, Entry> = JSON.parse(readFileSync(SOURCE, "utf8"));
  const files = Object.entries(summary)
    .filter(([path]) => path !== "total")
    .map(([path, entry]) => [relative(process.cwd(), path), entry] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const research = files.filter(([path]) => path.startsWith("research/"));
  const src = files.filter(([path]) => !path.startsWith("research/"));
  return `${render("Coverage", src)}\n${render("Research coverage (supplementary, not gated)", research)}`;
}

const markdown = report();
const target = process.env.GITHUB_STEP_SUMMARY;
if (target) appendFileSync(target, markdown);
else process.stdout.write(markdown);
