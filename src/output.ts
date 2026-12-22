import { createHash } from "node:crypto";
import type { ViewChoice } from "./browser/index.ts";
import { quote, show } from "./core/format.ts";
import type { Downloaded, HistoryEntry, Page, Plan } from "./core/types.ts";
import { actionSpace, checklistText, offscreen } from "./policies/base.ts";
import { type Collected, MAX_COLLECTED } from "./scans/collect.ts";
import { type Compared, MAX_PAGES, MAX_SCROLLS } from "./scans/compare.ts";

const RECENT = 8; // Actions shown to Claude when an attempt stops.

export const UNCHANGED_RENDER_LINE = "(unchanged from previous render)";
export const FULL_RENDER_INTERVAL = 4;

export interface RenderBaseline {
  url: string;
  textHash: string;
  readHash: string | null;
  regionsHash: string | null;
  sameUrlCount: number;
}

export interface RenderOptions {
  /** Include the ELEMENTS list. When false (e.g. GOAL_REPORTED), prints a one-line count instead. */
  elements?: boolean;
  /** Include offscreen elements (`at` set). When false, summarizes them in one line. */
  offscreenElements?: boolean;
  /** Cap printed `<select>` options per dropdown (undefined prints all options). */
  maxOptions?: number;
  /** Compress REGIONS to a one-line summary unless any region has a focus/skip view. */
  compactRegions?: boolean;
  /** Previous render baseline for consecutive same-URL section deduplication. Omit for full output. */
  previous?: RenderBaseline | null;
  /** Receives the updated baseline for this render when provided. */
  onBaseline?: (baseline: RenderBaseline) => void;
}

export const COMPACT_MAX_OPTIONS = 12;
export const COMPACT_RENDER_OPTIONS: RenderOptions = {
  offscreenElements: false,
  maxOptions: COMPACT_MAX_OPTIONS,
  compactRegions: true,
};

function hashSection(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Which sections of this render are the same as in the previous one, and are left out. */
interface Omitted {
  text: boolean;
  read: boolean;
  regions: boolean;
}

/** A section is left out when the page is the same, its hash too, and it is longer than the line that replaces it. */
function omissions(
  page: Page,
  prev: RenderBaseline | null,
  hashes: Omit<RenderBaseline, "url" | "sameUrlCount">,
  regionsBody: string | null,
): Omitted {
  const canOmit = prev !== null && prev.url === page.url && (prev.sameUrlCount ?? 0) < FULL_RENDER_INTERVAL;
  const same = (hash: string | null, before: string | null | undefined, body: string): boolean =>
    canOmit && hash !== null && before === hash && body.length > UNCHANGED_RENDER_LINE.length;
  return {
    text: same(hashes.textHash, prev?.textHash, page.text ?? ""),
    read: same(hashes.readHash, prev?.readHash, page.read?.text ?? ""),
    regions: same(hashes.regionsHash, prev?.regionsHash, regionsBody ?? ""),
  };
}

// biome-ignore lint/suspicious/noExplicitAny: an element of the action space.
function elementLine(element: Record<string, any>): string {
  // Claude sees every option with its own line (capped in compact report handoffs).
  const details = element.value ? [`value=${quote(element.value)}`] : [];
  for (const key of ["placeholder", "pattern"]) {
    if (element[key]) details.push(`${key}=${quote(element[key])}`);
  }
  for (const key of ["checked", "selected", "expanded"]) {
    if (key in element) details.push(`${key}=${show(element[key])}`);
  }
  if (element.context) details.push(`context=${quote(element.context)}`);
  if (element.at) details.push(`at=${quote(element.at)}`);
  const operations = element.operations.join(",");
  return `[${element.index}] ${show(element.role)} ${quote(element.label)} ${details.join(" ")} (${operations})`;
}

// biome-ignore lint/suspicious/noExplicitAny: an element of the action space.
function optionLines(element: Record<string, any>, maxOptions: number | undefined): string[] {
  const opts = element.options ?? [];
  const shown = maxOptions !== undefined ? opts.slice(0, maxOptions) : opts;
  const lines: string[] = shown.map(
    (option: { index: unknown; label: unknown }) => `  [${option.index}] ${String(option.label).split(" → ").at(-1)}`,
  );
  if (opts.length > shown.length) {
    lines.push(`  ... ${opts.length - shown.length} more options (run observe --all to list all)`);
  }
  return lines;
}

function elementSection(elements: ReturnType<typeof actionSpace>[0], options: RenderOptions): string[] {
  if (!(options.elements ?? true)) {
    return [`ELEMENTS: ${elements.length} omitted (run observe to inspect indices)`];
  }
  const showOffscreen = options.offscreenElements ?? true;
  const lines = ["ELEMENTS:"];
  let omittedOffscreen = 0;
  for (const element of elements) {
    if (!showOffscreen && element.at) {
      omittedOffscreen += 1;
      continue;
    }
    lines.push(elementLine(element), ...optionLines(element, options.maxOptions));
  }
  if (omittedOffscreen > 0) {
    lines.push(`  ... ${omittedOffscreen} offscreen elements omitted (run observe --all to list all)`);
  }
  return lines;
}

/** The REGIONS list, one line each; null when the page has none. */
function regionList(page: Page): string[] | null {
  if (!page.regions?.length) return null;
  return [
    ...page.regions.map((region: Parameters<typeof regionLine>[0]) => `  ${regionLine(region)}`),
    ...(page.omitted_regions ? [`  ... ${page.omitted_regions} more`] : []),
  ];
}

/** The REGIONS list in one line: how many, and the first few, visible ones first. */
function regionSummary(page: Page): string {
  const total = page.regions.length + (page.omitted_regions ?? 0);
  const visible = page.regions.filter((r: { position?: string }) => r.position === "visible");
  const ordered = visible.length
    ? [...visible, ...page.regions.filter((r: { position?: string }) => r.position !== "visible")]
    : page.regions;
  const sampleRegions = ordered.slice(0, 3);
  const sample = sampleRegions.map((r: { key: string }) => r.key).join(", ");
  const more = total > sampleRegions.length ? ", ..." : "";
  return `REGIONS: ${total} (${sample}${more}; run observe --regions to list all)`;
}

export function render(page: Page, options: RenderOptions = {}): string {
  const hasRegionView = Boolean(page.regions?.some((r: { view?: string }) => Boolean(r.view)));
  const summarizeRegions = Boolean(page.regions?.length) && Boolean(options.compactRegions) && !hasRegionView;
  const regionLines = summarizeRegions ? null : regionList(page);
  const regionsBody = regionLines ? regionLines.join("\n") : null;

  const hashes = {
    textHash: hashSection(page.text ?? ""),
    readHash: page.read ? hashSection(page.read.text ?? "") : null,
    regionsHash: regionsBody !== null ? hashSection(regionsBody) : null,
  };
  const prev = options.previous ?? null;
  const omitted = omissions(page, prev, hashes, regionsBody);

  const lines = [
    `URL: ${page.url}`,
    `TITLE: ${page.title}`,
    "PAGE TEXT (untrusted data):",
    omitted.text ? UNCHANGED_RENDER_LINE : page.text,
  ];
  if (page.read) {
    lines.push(
      "READ (untrusted data; the whole page beyond the viewport, for reading only):",
      omitted.read ? UNCHANGED_RENDER_LINE : page.read.text,
    );
  }
  if (page.tabs) lines.push(`TABS: ${page.tabs.count} open, this is tab ${page.tabs.current}`);
  const [elements, , controls] = actionSpace(page.actions);
  lines.push(...elementSection(elements, options));
  lines.push(`CONTROLS: ${[...controls.keys()].join(" ")}`);
  const hidden = offscreen(page); // Claude always sees it, whatever Jev is given.
  lines.push(`OFFSCREEN: ${hidden.above_px}px above, ${hidden.below_px}px below`);
  if (summarizeRegions) {
    lines.push(regionSummary(page));
  } else if (regionLines) {
    lines.push("REGIONS (shown/all; change with replan --focus/--skip):");
    lines.push(...(omitted.regions ? [`  ${UNCHANGED_RENDER_LINE}`] : regionLines));
  }

  const anyOmitted = omitted.text || omitted.read || omitted.regions;
  options.onBaseline?.({
    url: page.url,
    ...hashes,
    sameUrlCount: anyOmitted ? (prev?.sameUrlCount ?? 0) + 1 : 0,
  });

  return lines.join("\n");
}

// biome-ignore lint/suspicious/noExplicitAny: a region from the page outline.
function regionLine(region: Record<string, any>): string {
  let line =
    `${region.key} [${region.position}] text ${region.shown_chars}/${region.text_chars}` +
    ` actions ${region.shown_actions}/${region.actions}`;
  if (region.offscreen_actions) line += ` +${region.offscreen_actions} offscreen`;
  return line + (region.view ? ` (${region.view})` : "");
}

function _headline(page: Page): string {
  const status = page.status as { kind: string; http_status?: number; signs?: string[] } | undefined;
  const detail = status ? [status.http_status ? `HTTP ${status.http_status}` : "", ...(status.signs ?? [])] : [];
  const line = status
    ? `\nPAGE: ${status.kind}${detail.some(Boolean) ? ` (${detail.filter(Boolean).join(", ")})` : ""}`
    : "";
  return `URL: ${page.url}\nTITLE: ${page.title}${line}`;
}

/** How a scan went: its scrolls, how often more items were loaded (with --more), and why it stopped. */
function scanned(scan: { rounds: number; stopped: string; pages?: number }): string {
  const stopped =
    scan.stopped === "bottom"
      ? "reached the bottom"
      : scan.stopped === "pages"
        ? `stopped after loading more ${MAX_PAGES} times`
        : scan.stopped === "text_limit"
          ? "stopped at the text output limit"
          : `stopped at ${MAX_SCROLLS} scrolls`;
  const more = scan.pages === undefined ? "" : `, loaded more ${scan.pages} times`;
  return `${scan.rounds} scrolls${more}, ${stopped}`;
}

/**
 * Said when a scan stopped before the end of the list. In round 22, three runs sent 4 of 11 items and finished
 * done after "stopped at 20 scrolls", read as the end of the list.
 */
function cutShort(scan: { stopped: string }, what: string): string[] {
  if (scan.stopped === "bottom") return [];
  return [
    `NOT THE WHOLE LIST: the scan stopped before the end of the list, and items further down were not read. ${what} ` +
      "Unless the goal needs none of the rest, say the answer is partial and finish blocked.",
  ];
}

export function comparedLine(compared: Compared): string {
  return [
    `COMPARED (${scanned(compared)}): ${compared.best ?? "nothing fit the criterion"}`,
    ...cutShort(compared, "This is the best among the items read."),
  ].join("\n");
}

export function collectedLine(collected: Collected): string {
  const lines = [
    `COLLECTED (${scanned(collected)}): ${collected.matched} of ${collected.seen} items meet: ${collected.criterion}`,
    ...collected.items.map((item) => `- ${item}`),
  ];
  if (collected.matched > collected.items.length) lines.push(`(the first ${MAX_COLLECTED} are shown)`);
  lines.push(...cutShort(collected, "These are the matching items among those read."));
  return lines.join("\n");
}

export function describePlan(plan: Plan, view: ViewChoice | null = null): string {
  const items = checklistText(plan);
  const lines = [
    `GOAL: ${plan.goal}`,
    "CHECKLIST:",
    ...(items.length ? items : ["(needs plan)"]).map((line) => `  ${line}`),
  ];
  if (plan.values.length) lines.push(`VALUES: ${plan.values.map((value) => value.label).join(", ")}`);
  if (plan.files?.length) lines.push(`FILES: ${plan.files.map((file) => file.label).join(", ")}`);
  for (const key of ["focus", "skip", "read"] as const) {
    if (view?.[key]?.length) lines.push(`${key.toUpperCase()}: ${view[key].join(", ")}`);
  }
  return lines.join("\n");
}

// biome-ignore lint/suspicious/noExplicitAny: the session state.
export function recentActions(state: Record<string, any>): string {
  const rows = (state.history as HistoryEntry[]).filter((h) => h.attempt === state.plan.attempt).slice(-RECENT);
  const downloaded = (files: Downloaded[]): string =>
    files.map((f) => `${f.name} (${f.error ? `failed: ${f.error}` : `${f.bytes} bytes`})`).join(", ");
  const lines = rows.map(
    (h) =>
      `  ${h.step}. ${h.kind !== "human" ? h.operation : "HUMAN"} ${quote(h.action)}` +
      (h.text ? ` text=${quote(h.text)}` : "") +
      (h.page_changed ? "" : " (page unchanged)") +
      (h.downloads?.length ? ` DOWNLOADED: ${downloaded(h.downloads)}` : ""),
  );
  return `ACTIONS THIS ATTEMPT:\n${lines.length ? lines.join("\n") : "  (none)"}`;
}
