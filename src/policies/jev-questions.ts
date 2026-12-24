/**
 * What Jev is asked. Each task's questions and answer reading are in tasks/; this keeps the question builders
 * that are used by name from outside.
 */

import type { Plan, Value } from "../core/types.ts";
import type { Controls, Targets } from "./base.ts";
import { chooseQuestions } from "./tasks/choose.ts";

export { buildDetailLink, buildFieldMatch } from "./tasks/drilldown.ts";
export { buildCollect, buildCompare, buildMore, collectState, compareState } from "./tasks/list.ts";

export function buildQuestions(
  plan: Plan,
  targets: Targets,
  controls: Controls,
  values: Map<string, Value>,
  reading = false,
  tabbed = false,
  files: Map<string, Value> = new Map(),
  visibleFirst = false,
  offscreenTables = false,
): [Record<string, unknown>, Record<string, string>] {
  return chooseQuestions(plan, targets, controls, values, { reading, tabbed, files, visibleFirst, offscreenTables });
}
