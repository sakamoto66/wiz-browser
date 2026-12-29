/**
 * Classifies WebArena tasks into `unseen`, `studied`, or `excluded` cohorts from `studied-tasks.md`
 * and public dataset template IDs (never reading expected answers or eval fields).
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { WebArenaConfig } from "./config.ts";
import { listTasksPublic, resolveDatasetPath } from "./dataset.ts";

const DEFAULT_STUDIED_TASKS_PATH = ".agents/skills/wiz-browser-webarena-research/references/studied-tasks.md";

export type TaskCohort = "unseen" | "studied" | "excluded";
export const COHORT_ORDER: readonly TaskCohort[] = ["unseen", "studied", "excluded"];

export interface CohortIndex {
  studiedTasks: Set<number>;
  studiedTemplates: Set<number>;
  excludedTasks: Set<number>;
  templateByTask: Map<number, number>;
}

const INT_RE = /^\d+$/;

function splitTableCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return null;
  return trimmed
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

/** Parses `studied-tasks.md` into studied task IDs, studied template IDs, and excluded (left-out) task IDs. */
export function parseStudiedTasksMarkdown(markdown: string): {
  studiedTasks: Set<number>;
  studiedTemplates: Set<number>;
  excludedTasks: Set<number>;
} {
  const studiedTasks = new Set<number>();
  const studiedTemplates = new Set<number>();
  const excludedTasks = new Set<number>();
  let section: "studied" | "excluded" = "studied";

  for (const line of markdown.split(/\r?\n/)) {
    const heading = line.trim();
    if (/^##\s+/.test(heading)) {
      section = /left out/i.test(heading) ? "excluded" : "studied";
      continue;
    }
    const cells = splitTableCells(line);
    if (!cells || cells.length < 2) continue;
    const taskRaw = cells[1];
    if (!INT_RE.test(taskRaw)) continue;
    const taskId = Number.parseInt(taskRaw, 10);
    if (section === "excluded") {
      excludedTasks.add(taskId);
      continue;
    }
    studiedTasks.add(taskId);
    const tplRaw = cells[2];
    if (tplRaw && INT_RE.test(tplRaw)) {
      studiedTemplates.add(Number.parseInt(tplRaw, 10));
    }
  }

  return { studiedTasks, studiedTemplates, excludedTasks };
}

/** Loads cohort definitions from `studied-tasks.md` and public dataset `intent_template_id`s (when available). */
export function loadCohortIndex(options?: {
  config?: WebArenaConfig;
  datasetPath?: string | null;
  studiedTasksPath?: string | null;
}): CohortIndex | null {
  const studiedPath = resolve(options?.studiedTasksPath ?? DEFAULT_STUDIED_TASKS_PATH);
  if (!existsSync(studiedPath)) return null;
  const parsed = parseStudiedTasksMarkdown(readFileSync(studiedPath, "utf8"));
  const templateByTask = new Map<number, number>();
  if (options?.config) {
    try {
      const resolvedDataset = resolveDatasetPath(options.config, options.datasetPath);
      const { tasks } = listTasksPublic(resolvedDataset, options.config);
      for (const task of tasks) {
        if (typeof task.intent_template_id === "number") {
          templateByTask.set(task.task_id, task.intent_template_id);
        }
      }
    } catch {
      // Missing dataset: still classify by task ID from studied-tasks.md.
    }
  }
  return { ...parsed, templateByTask };
}

/** Classifies a single task ID: `excluded` takes precedence over `studied` (task or same template), else `unseen`. */
export function classifyTaskCohort(
  taskId: number,
  index: CohortIndex,
): { cohort: TaskCohort; intent_template_id: number | null } {
  const templateId = index.templateByTask.get(taskId) ?? null;
  if (index.excludedTasks.has(taskId)) {
    return { cohort: "excluded", intent_template_id: templateId };
  }
  if (index.studiedTasks.has(taskId) || (templateId !== null && index.studiedTemplates.has(templateId))) {
    return { cohort: "studied", intent_template_id: templateId };
  }
  return { cohort: "unseen", intent_template_id: templateId };
}
