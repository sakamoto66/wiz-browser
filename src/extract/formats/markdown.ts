/** GitHub-Flavored Markdown formatter for extracted data. */

import type { Extraction } from "../types.ts";

const escapeCell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function formatMarkdown(extraction: Extraction): string {
  const { records, columns } = extraction;
  const countDetail =
    extraction.result === "COUNT_MISMATCH"
      ? `${extraction.result} (expected ${extraction.expected}, observed ${extraction.count})`
      : extraction.reason
        ? `${extraction.result} (${extraction.reason})`
        : extraction.result;

  const lines: string[] = [
    `# Extract: ${extraction.kind}`,
    "",
    `- **URL**: ${extraction.url}`,
    `- **Captured**: ${extraction.at}`,
    `- **Result**: ${countDetail}`,
    `- **Count**: ${extraction.count}`,
  ];

  if (extraction.missingColumns.length > 0) {
    lines.push(`- **Missing columns**: ${extraction.missingColumns.join(", ")}`);
  }

  // Tables with other columns get a header of their own.
  let head: string | null = null;
  records.forEach((record, idx) => {
    const own = record.columns ?? columns;
    if (!own.length) return;
    const header = `| # | ${own.map(escapeCell).join(" | ")} |`;
    if (header !== head) lines.push("", header, `| --- | ${own.map(() => "---").join(" | ")} |`);
    head = header;
    lines.push(`| ${idx + 1} | ${own.map((col) => escapeCell(record.values[col] ?? "")).join(" | ")} |`);
  });

  if (extraction.notes.length > 0) {
    lines.push("", "## Notes", "", ...extraction.notes.map((note) => `- ${note}`));
  }

  return lines.join("\n");
}
