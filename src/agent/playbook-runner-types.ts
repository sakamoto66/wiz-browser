/** Types and hints shared by the Playbook step runner and its step kinds. */

import type { Action, Page } from "../core/types.ts";
import type { Attempt } from "./attempt.ts";
import type { ExecuteChoice } from "./execute.ts";
import { pendingHumanStep } from "./human-gate.ts";
import type { AgentOptions, AgentResult } from "./outcomes.ts";
import type { AgentState } from "./state.ts";

export interface PlaybookStepResult {
  done?: AgentResult;
  handled?: boolean;
  page?: Page;
  before?: Page;
}

export interface PlaybookRunParams {
  run: Attempt;
  state: AgentState;
  options: AgentOptions;
  refuse: ((action: Action) => string | null) | null;
  reobserve: () => Promise<void>;
  execStep: (
    choice: ExecuteChoice,
    sig: string,
    by: string,
  ) => Promise<{ refusedResult?: AgentResult; page: Page; before: Page; progressed: boolean }>;
  onAttemptedChoice: (choice: ExecuteChoice) => void;
}

export function addHint(run: Attempt, text: string): void {
  if (!run.tacticalHints.includes(text)) run.tacticalHints.push(text);
}

export function stepHint(run: Attempt, what: string): string {
  const upcomingHuman = pendingHumanStep(run.plan);
  const humanNote = upcomingHuman ? ` Stop before manual human step: ${upcomingHuman.step.what}` : "";
  return `Current playbook step: ${what}.${humanNote}`;
}
