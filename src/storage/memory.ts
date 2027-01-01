/**
 * What wiz-browser remembers about a site from its own runs, kept in the user's folder:
 * $WIZ_BROWSER_HOME/memory/<host>.json, and for a local page .wiz-browser/memory/ of the project (see memory-key.ts). For each kind of page (the address with ids and query values taken out),
 * the operations tried on it (kind and label) and what each did: how often the page changed, and where it went.
 * Only labels of controls that read as plain names are kept, and none from inside a list item; typed text,
 * values, query values, and anything that looks like personal data never are.
 */

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../core/fs.ts";
import type { Redactor } from "../core/redactor.ts";
import type { NormalizedBox } from "../core/types.ts";
import { memoryLocation, pageKey } from "./memory-key.ts";
import {
  defaultMemoryDir,
  type HostMemory,
  memoryEnabled,
  memoryUseEnabled,
  migrateMemory,
  type PageMemory,
  pageShape,
  plainLabel,
  safeLesson,
  type VisualLandmark,
} from "./memory-shape.ts";

export { type HostMemory, memoryEnabled, memoryUseEnabled, pageShape, plainLabel, type VisualLandmark };

const MAX_PAGES = 200;
const MAX_TRANSITIONS = 30;
const MAX_LESSONS = 15;
const MAX_LANDMARKS = 15;
/** An operation that left the page unchanged this many times in a row is forgotten. */
const DROP_MISSES = 5;

const today = (): string => new Date().toISOString().slice(0, 10);
const RECORDED_KINDS = new Set(["click", "select", "hover"]);
// Entries in a run's history that are not an operation. After a step, an answer or a NOT_VISIBLE choice means the run was stuck there.
const DEAD_END = new Set(["answer", "missing"]);

/**
 * The memory keys a site's records may be under: with and without its approved site profile, and the user's own, which
 * a local page has until the project gets its `.wiz-browser/`.
 */
function siteKeys(url: unknown): string[] {
  return [...new Set([pageKey(url)?.host, pageKey(url, false)?.host, pageShape(url)?.host])].filter(
    (host) => host !== undefined,
  );
}

export class SiteMemory {
  private readonly dir: string;
  private readonly use: boolean;
  private readonly redactor?: Redactor;

  /** use: whether landmarks() offers what is remembered; recording goes on either way. */
  constructor(dir?: string, use = true, redactor?: Redactor) {
    this.dir = dir ?? defaultMemoryDir();
    this.use = use;
    this.redactor = redactor;
  }

  /** A control label safe to keep: plain, and not a known value or secret in any part. */
  private cleanLabel(raw: unknown): string | null {
    const label = plainLabel(raw);
    if (!label) return null;
    if (this.redactor && this.redactor.label(label) !== label) return null;
    return label;
  }

  /** A lesson with known values masked; one holding a known secret is not kept at all. */
  private cleanLesson(raw: unknown): string | null {
    const lesson = safeLesson(raw);
    if (!lesson) return null;
    if (!this.redactor) return lesson;
    const masked = this.redactor.text(lesson);
    return masked.includes("[secret:") ? null : masked;
  }

  private file(host: string): string {
    const { dir, name } = memoryLocation(host, this.dir);
    // A name of dots only would lead out of the folder.
    const parts = name.split("/").map((part) => part.replace(/[^a-z0-9.-]|^\.+$/g, "_"));
    return join(dir, ...parts.slice(0, -1), `${parts.at(-1)}.json`);
  }

  private save(host: string, memory: HostMemory): void {
    writeFileAtomic(this.file(host), JSON.stringify(memory, null, 1), { mode: 0o600 });
    // Recorded with no one reviewing it: a project keeps it out of git.
    const { dir } = memoryLocation(host, this.dir);
    const ignore = join(dir, ".gitignore");
    if (dir !== this.dir && !existsSync(ignore)) writeFileSync(ignore, "*\n");
  }

  private ensurePage(memory: HostMemory, shape: string): PageMemory | null {
    if (!memory.pages[shape] && Object.keys(memory.pages).length >= MAX_PAGES) return null;
    memory.pages[shape] ??= { seen: 0, transitions: {} };
    return memory.pages[shape];
  }

  load(host: string): HostMemory {
    let parsed: HostMemory;
    try {
      parsed = JSON.parse(readFileSync(this.file(host), "utf8")) as HostMemory;
    } catch {
      return { host, pages: {} };
    }
    const { memory, changed } = migrateMemory(parsed, host, this.redactor);
    if (changed) {
      // The rewritten keys go back at once, so an old key holding a name leaves the disk.
      try {
        this.save(host, memory);
      } catch {
        // A read-only folder keeps the migrated copy in memory only.
      }
    }
    return memory;
  }

  /** One executed operation: what was tried on the page at `from`, and whether the page at `to` differs. */
  record(step: {
    from: unknown;
    to: unknown;
    kind: string;
    label: unknown;
    changed: boolean;
    /** The control sits in a list item (a row, a card, a result): its label is content, not a control. */
    inItem?: boolean;
  }): boolean {
    if (!RECORDED_KINDS.has(step.kind) || step.inItem) return false;
    const label = this.cleanLabel(step.label);
    const from = pageKey(step.from, true, this.redactor);
    if (!label || !from) return false;
    const to = pageKey(step.to, true, this.redactor);
    const memory = this.load(from.host);
    const page = this.ensurePage(memory, from.shape);
    if (!page) return false;
    page.seen += 1;
    const key = `${step.kind}|${label}`;
    if (!page.transitions[key] && Object.keys(page.transitions).length >= MAX_TRANSITIONS) return false;
    page.transitions[key] ??= { kind: step.kind, label, tried: 0, changed: 0, to: {} };
    const transition = page.transitions[key];
    transition.tried += 1;
    transition.miss = step.changed ? 0 : (transition.miss ?? 0) + 1;
    if (!transition.miss) delete transition.miss;
    if (transition.miss && transition.miss >= DROP_MISSES) {
      delete page.transitions[key];
      this.save(from.host, memory);
      return true;
    }
    if (step.changed) {
      transition.changed += 1;
      if (to && to.host === from.host && to.shape !== from.shape) {
        transition.to[to.shape] = (transition.to[to.shape] ?? 0) + 1;
      }
    }
    this.save(from.host, memory);
    return true;
  }

  /** Keeps a short non-PII lesson as a candidate under the page shape it was learned on. */
  recordLesson(url: unknown, lesson: unknown): boolean {
    const clean = this.cleanLesson(lesson);
    const from = pageKey(url, true, this.redactor);
    if (!clean || !from) return false;
    const memory = this.load(from.host);
    const page = this.ensurePage(memory, from.shape);
    if (!page) return false;
    page.lessons ??= [];
    if (page.lessons.includes(clean)) return false;
    if (page.lessons.length >= MAX_LESSONS) page.lessons.shift();
    page.lessons.push(clean);
    this.save(from.host, memory);
    return true;
  }

  /** Records a visual bounding box hit on a page shape so future Jev Vision fallbacks have prior hints. */
  recordLandmark(url: unknown, intent: unknown, box: NormalizedBox): boolean {
    const clean = this.cleanLabel(intent);
    const from = pageKey(url, true, this.redactor);
    if (!clean || !from) return false;
    const memory = this.load(from.host);
    const page = this.ensurePage(memory, from.shape);
    if (!page) return false;
    page.landmarks ??= [];
    const existing = page.landmarks.find((l) => l.intent.toLowerCase() === clean.toLowerCase());
    if (existing) {
      existing.box = box;
      existing.hits += 1;
    } else {
      if (page.landmarks.length >= MAX_LANDMARKS) page.landmarks.shift();
      page.landmarks.push({ intent: clean, box, hits: 1 });
    }
    this.save(from.host, memory);
    return true;
  }

  /**
   * Lessons waiting for the user's approval, anywhere on this url's site. They are offered to no one: an approved
   * one becomes a fact of the site profile. A profile changes a local page's key, so the key without it is read too.
   */
  candidates(url: unknown): string[] {
    const found = siteKeys(url).flatMap((host) => Object.values(this.load(host).pages).flatMap((p) => p.lessons ?? []));
    return [...new Set(found)];
  }

  /** Removes a candidate lesson (approved or rejected). Returns whether there was one. */
  dropLesson(url: unknown, lesson: string): boolean {
    let dropped = false;
    for (const host of siteKeys(url)) {
      const memory = this.load(host);
      let changed = false;
      for (const page of Object.values(memory.pages)) {
        if (!page.lessons?.includes(lesson)) continue;
        page.lessons = page.lessons.filter((l) => l !== lesson);
        changed = true;
      }
      if (changed) this.save(host, memory);
      dropped ||= changed;
    }
    return dropped;
  }

  /** Stored visual landmarks for this page shape. */
  landmarks(url: unknown): VisualLandmark[] {
    const from = pageKey(url, true, this.redactor);
    if (!this.use || !from) return [];
    return [...(this.load(from.host).pages[from.shape]?.landmarks ?? [])];
  }

  /** Marks steps of a done run as having worked, skipping steps that did not change the page or hit a dead end. */
  confirm(history: { kind?: unknown; action?: unknown; url?: unknown; page_changed?: unknown }[]): void {
    const seen = new Set<string>();
    history.forEach((step, i) => {
      const label = this.cleanLabel(step.action);
      const from = pageKey(step.url, true, this.redactor);
      if (!label || !from || !RECORDED_KINDS.has(String(step.kind)) || step.page_changed === false) return;
      if (DEAD_END.has(String(history[i + 1]?.kind))) return;
      const memory = this.load(from.host);
      const transition = memory.pages[from.shape]?.transitions[`${step.kind}|${label}`];
      const mark = `${from.host}|${from.shape}|${step.kind}|${label}`;
      if (!transition || seen.has(mark)) return;
      seen.add(mark);
      transition.ok = (transition.ok ?? 0) + 1;
      transition.ok_at = today();
      this.save(from.host, memory);
    });
  }

  /** Every memory file: the user's, and the current project's. */
  private files(): string[] {
    // The user's folder, and the current project's (the same key prefix leads there).
    const dirs = [...new Set([this.dir, memoryLocation("project/", this.dir).dir])];
    return dirs.flatMap((dir) => {
      try {
        return (readdirSync(dir, { recursive: true }) as string[])
          .filter((name) => name.endsWith(".json"))
          .sort()
          .map((name) => join(dir, name));
      } catch {
        return [];
      }
    });
  }

  /** The sites that have remembered experience, with how much. A file that cannot be read is left out, as in `load`. */
  hosts(): { host: string; pages: number; operations: number; worked: number }[] {
    return this.files().flatMap((file) => {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as HostMemory;
        const memory = migrateMemory(parsed, parsed.host ?? "", this.redactor).memory;
        const transitions = Object.values(memory.pages).flatMap((page) => Object.values(page.transitions));
        return [
          {
            host: memory.host,
            pages: Object.keys(memory.pages).length,
            operations: transitions.length,
            worked: transitions.filter((t) => (t.ok ?? 0) > 0).length,
          },
        ];
      } catch {
        return [];
      }
    });
  }

  /** What is remembered about a site, as lines a person can read. */
  describe(host: string): string[] {
    const memory = this.load(host);
    return Object.entries(memory.pages).flatMap(([shape, page]) => [
      `${shape} (seen ${page.seen})`,
      ...Object.values(page.transitions).map((t) => {
        const goes = Object.entries(t.to).sort((a, b) => b[1] - a[1])[0]?.[0];
        return `  ${t.kind.toUpperCase()} "${t.label}": tried ${t.tried}, page changed ${t.changed}, worked ${t.ok ?? 0}${goes ? `, goes to ${goes}` : ""}`;
      }),
      ...(page.lessons ?? []).map((l) => `  CANDIDATE LESSON (not used until approved): ${l}`),
      ...(page.landmarks ?? []).map(
        (lm) =>
          `  VISUAL "${lm.intent}": hits ${lm.hits} box=[${lm.box.left.toFixed(2)},${lm.box.top.toFixed(2)},${lm.box.right.toFixed(2)},${lm.box.bottom.toFixed(2)}]`,
      ),
    ]);
  }

  /** Forgets a site, or every site when host is null. Returns how many files went. */
  forget(host: string | null): number {
    const files = host === null ? this.files() : [this.file(host)];
    let removed = 0;
    for (const file of files) {
      try {
        rmSync(file);
        removed += 1;
      } catch {
        // Nothing was remembered about it.
      }
    }
    return removed;
  }
}
