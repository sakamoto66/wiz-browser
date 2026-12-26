/**
 * Jev's v3 4-layer execution loop: Layer 1 (facts/diff/candidates) -> Layer 2 (Jev perception) ->
 * Layer 3 (fast-path/scanners/arbiter) -> Layer 4 (optional helper).
 */

import { captureScreenshot, checkPage } from "./execute.ts";
import { executed } from "./guards.ts";
import { runAgent } from "./loop.ts";
import {
  type Actor,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  CHECKED_OUTCOMES,
  ESCALATE,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_HUMAN,
  NEEDS_VALUE,
  READ_ONLY,
  STUCK,
  UNCERTAIN,
} from "./outcomes.ts";

export {
  type Actor,
  type AgentResult,
  ATTEMPT_BUDGET,
  BLOCKED,
  Budget,
  CHECKED_OUTCOMES,
  captureScreenshot,
  checkPage,
  ESCALATE,
  executed,
  GOAL_REPORTED,
  JEV_FAILED,
  NEEDS_HUMAN,
  NEEDS_VALUE,
  READ_ONLY,
  runAgent,
  STUCK,
  UNCERTAIN,
};
