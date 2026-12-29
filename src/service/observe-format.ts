/** The page as the host agent sees it: elements and text, compacted for its context. */

import type { Page } from "../core/types.ts";
import { actionSpace } from "../policies/base.ts";

/** Compact visible elements formatter for host LLM (omits offscreen unless requested, supports query filter). */
export function compactElements(
  page: Page,
  options: { all?: boolean; query?: string; maxOptions?: number } = {},
): { items: string[]; total: number } {
  const [elements, , controls] = actionSpace(page.actions ?? []);
  const all = options.all ?? false;
  const maxOptions = options.maxOptions ?? 8;
  const needle = options.query?.trim().toLowerCase() ?? "";
  const matched = elements.filter((el) => {
    if (!all && el.at && el.at !== "in view") return false;
    if (!needle) return true;
    const hay =
      `${el.role ?? ""} ${el.label ?? ""} ${el.value ?? ""} ${el.placeholder ?? ""} ${el.context ?? ""}`.toLowerCase();
    return needle.split(/\s+/).every((tok) => hay.includes(tok));
  });
  const items = matched.map((el) => {
    const parts = [`[${el.index}]`];
    if (el.role) parts.push(String(el.role));
    parts.push(JSON.stringify(String(el.label ?? "")));
    if (el.value !== undefined && el.value !== "") parts.push(`val=${JSON.stringify(String(el.value))}`);
    // Format hints and disambiguating context: the same non-empty attributes Jev and the CLI output show.
    for (const key of ["placeholder", "pattern", "context"] as const) {
      if (el[key]) parts.push(`${key}=${JSON.stringify(String(el[key]))}`);
    }
    if (el.checked !== undefined) parts.push(`checked=${String(el.checked)}`);
    if (el.selected !== undefined) parts.push(`selected=${String(el.selected)}`);
    if (el.expanded !== undefined) parts.push(`expanded=${String(el.expanded)}`);
    if (el.code_editor) parts.push("code_editor=replaces_all");
    if (el.at && el.at !== "in view") parts.push(`(${el.at})`);
    if (Array.isArray(el.options) && el.options.length) {
      const shown = el.options
        .slice(0, maxOptions)
        .map((o: { index: string; label: string }) => `${o.index}:${o.label}`);
      const more = el.options.length > maxOptions ? `, +${el.options.length - maxOptions}` : "";
      parts.push(`opts=[${shown.join(", ")}${more}]`);
    }
    if (Array.isArray(el.operations) && el.operations.length) parts.push(`(${el.operations.join("/")})`);
    return parts.join(" ");
  });
  for (const [op, ctrl] of controls) {
    if (!/^SCROLL_AREA_\d+_(UP|DOWN)$/.test(op)) continue;
    const label = String(ctrl.label ?? op);
    if (needle && !needle.split(/\s+/).every((tok) => `${op} ${label}`.toLowerCase().includes(tok))) continue;
    items.push(`[scroll] ${op} ${JSON.stringify(label)}`);
  }
  return { items, total: elements.length };
}

/** Compact visible page text, optionally capped to avoid blowing host context. */
export function compactPageText(page: Page, maxChars = 4000): string {
  const raw = typeof page?.text === "string" ? page.text.trim() : "";
  const readText = typeof page?.read?.text === "string" ? page.read.text.trim() : "";
  const combined = readText && !raw.includes(readText.slice(0, 80)) ? `${raw}\n\n[READ]\n${readText}`.trim() : raw;
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars)}\n...(${combined.length - maxChars} chars truncated)`;
}
