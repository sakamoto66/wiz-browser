/**
 * Records what a person demonstrates in a disposable Chrome. The agent turns the record into a runbook.
 *
 * The record is untrusted: pages can forge binding calls, so it only ever becomes a draft for review.
 */

import { asset, type Browser, READ_STATE } from "./browser/index.ts";
import type { Recorder } from "./core/metrics.ts";
import { Redactor } from "./core/redactor.ts";

// A function replacer: the snapshot holds "$" sequences that a string replacement would expand.
const SECRET_HELPER = asset("snapshot/secret.js").trim().replace(/;+$/, "");
const RECORDER = asset("recorder.js")
  .replaceAll("__SNAPSHOT__", () => READ_STATE.trim())
  .replaceAll("__SECRET__", () => SECRET_HELPER);
const FIELDS = ["change", "operation", "role", "label", "value", "checked", "reason", "url", "title", "text", "region"];
const KINDS = new Set(["action", "page", "unsupported", "tab"]);
const MAX_REGIONS = 60;
const MAX_SCROLL_REGIONS = 50;
const MAX_SCROLL_VALUE = 10_000_000;
export const REGION_FIELDS: Record<string, "str" | "int"> = {
  key: "str",
  position: "str",
  text_chars: "int",
  actions: "int",
  offscreen_actions: "int",
};
const SCROLL_FIELDS = [
  "id",
  "x",
  "y",
  "viewport_width",
  "viewport_height",
  "content_width",
  "content_height",
  "rect_left",
  "rect_top",
  "rect_width",
  "rect_height",
] as const;

function clip(value: unknown): unknown {
  return typeof value === "string" ? [...value].slice(0, 2000).join("") : value;
}

/** The page's region outline, keeping only well-typed fields. A page can send anything here. */
export function outline(regions: unknown): Record<string, unknown>[] {
  if (!Array.isArray(regions)) return [];
  const kept: Record<string, unknown>[] = [];
  for (const region of regions.slice(0, MAX_REGIONS)) {
    if (region === null || typeof region !== "object" || Array.isArray(region)) continue;
    const fields: Record<string, unknown> = {};
    for (const [key, kind] of Object.entries(REGION_FIELDS)) {
      const value = (region as Record<string, unknown>)[key];
      if (kind === "str" && typeof value === "string") fields[key] = [...value].slice(0, 200).join("");
      if (kind === "int" && Number.isInteger(value)) fields[key] = value;
    }
    kept.push(fields);
  }
  return kept;
}

/** Bounded numeric scroll state from the page. Binding data is untrusted. */
export function scrollMetadata(regions: unknown): Record<string, number>[] {
  if (!Array.isArray(regions)) return [];
  const kept: Record<string, number>[] = [];
  for (const region of regions.slice(0, MAX_SCROLL_REGIONS)) {
    if (region === null || typeof region !== "object" || Array.isArray(region)) continue;
    const data = region as Record<string, unknown>;
    if (!Number.isInteger(data.id) || (data.id as number) < 0 || (data.id as number) >= MAX_SCROLL_REGIONS) continue;
    const fields: Record<string, number> = { id: data.id as number };
    let valid = true;
    for (const key of SCROLL_FIELDS.slice(1)) {
      const value = data[key];
      if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > MAX_SCROLL_VALUE) {
        valid = false;
        break;
      }
      if (key.startsWith("viewport_") || key.startsWith("content_") || key === "rect_width" || key === "rect_height") {
        if (value < 0) {
          valid = false;
          break;
        }
      }
      fields[key] = value;
    }
    if (valid) kept.push(fields);
  }
  return kept;
}

/** Attaches recording listeners and navigates to `url`. Call `wait(until)` to run until stopped or window closes. */
export async function startRecording(
  browser: Browser,
  url: string,
  recorder: Recorder,
): Promise<{
  counts: Record<string, number>;
  wait: (until: () => boolean | Promise<boolean>) => Promise<Record<string, number>>;
}> {
  const counts: Record<string, number> = {};
  // Nothing tells this recorder the values a person types, so each one is registered as it
  // passes and replaced by the field's name everywhere it appears later (data-protection §2).
  const typed = new Redactor();
  const started = performance.now();

  const write = (kind: string, fields: Record<string, unknown>) => {
    counts[kind] = (counts[kind] ?? 0) + 1;
    recorder.event(kind, { at_ms: Math.round(performance.now() - started), ...fields });
  };

  const receive = (_source: unknown, event: unknown) => {
    if (event === null || typeof event !== "object" || Array.isArray(event)) return;
    const data = event as Record<string, unknown>;
    if (typeof data.kind !== "string" || !KINDS.has(data.kind)) return;
    // A page can only say that its tab came to the front; opened and closed tabs are seen from outside.
    if (data.kind === "tab" && data.change !== "switched") return;
    const fields: Record<string, unknown> = {};
    for (const key of FIELDS) if (key in data) fields[key] = clip(data[key]);
    if (data.kind === "action" && fields.operation === "fill" && typeof fields.value === "string" && fields.value) {
      const label = typeof fields.label === "string" ? fields.label : "";
      if (fields.value !== "<redacted>") {
        // A field name that holds an earlier typed value cannot name this one: it would carry it along.
        const name = label && typed.label(label) === label ? label : "value";
        typed.addValue(name, fields.value);
        fields.value = label ? `{${name}}` : "<redacted>";
      }
    }
    // A value typed before can name a control, a heading or an option.
    if (typeof fields.label === "string") fields.label = typed.label(fields.label);
    if (typeof fields.region === "string") fields.region = typed.text(fields.region);
    if (fields.operation === "select" && typeof fields.value === "string") fields.value = typed.label(fields.value);
    if (typeof fields.url === "string") fields.url = typed.url(fields.url);
    if (typeof fields.title === "string") fields.title = typed.text(fields.title);
    if (typeof fields.text === "string") fields.text = typed.text(fields.text);
    if (data.kind === "page") {
      fields.regions = outline(data.regions).map((region) =>
        typeof region.key === "string" ? { ...region, key: typed.text(region.key) } : region,
      );
    }
    if (data.kind === "action") fields.scroll = scrollMetadata(data.scroll);
    write(data.kind, fields);
  };

  const context = browser.context;
  await context.exposeBinding("__browserLabRecord", receive);
  await context.addInitScript({ content: RECORDER });
  // A tab is a change the agent can follow (TAB_n), so it is recorded as an event, not as unsupported.
  context.on("page", (page) => {
    write("tab", { change: "opened", count: context.pages().length });
    page.on("close", () => write("tab", { change: "closed", count: context.pages().length }));
  });
  await browser.page.goto(url, { waitUntil: "load" });
  return {
    counts,
    wait: async (until: () => boolean | Promise<boolean>) => {
      while (browser.browser.isConnected() && context.pages().length && !(await until())) {
        try {
          await context.pages()[0]?.waitForTimeout(100);
        } catch {
          // The window closed while waiting.
        }
      }
      return counts;
    },
  };
}

/** Records until the window closes or until() is true. Returns how many events of each kind, in first-seen order. */
export async function record(
  browser: Browser,
  url: string,
  recorder: Recorder,
  until: () => boolean | Promise<boolean>,
): Promise<Record<string, number>> {
  const started = await startRecording(browser, url, recorder);
  return await started.wait(until);
}
