/** What a `hostless` call of `browser_do` adds: the helper it needs, and who runs which step. */

import type * as agent from "../agent/index.ts";
import { CliExit, deps } from "../commands/context.ts";
import type { HelperPolicy } from "../core/types.ts";
import { loadHelperConfig } from "../policies/helper-config.ts";
import * as session from "../storage/session.ts";
import { laterCall, targetUrlFor } from "./do-entry.ts";
import { type HelperContext, type HelperRun, helperHost } from "./do-helper.ts";
import { runHostTool } from "./helper-tools.ts";
import { attachDriver } from "./runtime.ts";
import type { DoInput } from "./types.ts";

/** The helper LLM for a `hostless` call. A hosted call uses none: the caller plans and retries. */
export function helperFor(input: DoInput, signal: AbortSignal): HelperPolicy | null {
  const helper = input.hostless ? (deps.helper?.({ signal }) ?? null) : null;
  if (input.hostless && !helper) {
    const key = loadHelperConfig().apiKeyEnv;
    throw new CliExit(
      `\`hostless\` needs an API key in ${key} (see hostless.toml). Omit \`hostless\` to run without a helper LLM.`,
    );
  }
  if (input.first_step !== undefined && helper?.jobs?.firstStep !== "host") {
    throw new CliExit('`first_step` needs `hostless: true` and jobs.first_step = "host" in hostless.toml.');
  }
  return helper;
}

/** Opens the page this call names, for a call whose first step the stand-in has still to write. */
async function openPage(sid: string, state: session.State, targetUrl: string | null): Promise<void> {
  if (!targetUrl) return;
  const { driver, release } = await attachDriver(state, targetUrl, state.view, sid);
  try {
    state.page = await driver.observe();
  } finally {
    await release();
  }
}

export interface StandInCall {
  sid: string;
  input: DoInput;
  state: session.State;
  helper: HelperPolicy;
  signal: AbortSignal;
  /** Runs the loop on the session; `url` is the page to open first, by default what the input names. */
  drive(input: DoInput, url?: string | null): Promise<agent.AgentResult>;
  report: HelperContext["report"];
  snapshot: HelperContext["snapshot"];
}

/** The first step, as jobs.first_step says, and then the stand-in's turns. */
export async function standInRun(call: StandInCall): Promise<HelperRun> {
  const { sid, input, state, helper, signal, drive } = call;
  const instruction = input.first_step?.trim() || undefined;
  let first: agent.AgentResult | null = null;
  if (helper.jobs?.firstStep === "stand-in") {
    await openPage(sid, state, targetUrlFor(input, state));
  } else {
    const goal = state.plan.goal;
    if (instruction) state.plan.goal = instruction;
    try {
      first = await drive(input);
    } finally {
      state.plan.goal = goal;
    }
  }
  return await helperHost(
    {
      sid,
      state,
      helper,
      signal,
      instruction,
      run: async (next) => {
        // The helper's `url` also holds on a restart: it opens that page with a fresh budget.
        const url = targetUrlFor(next.url ? { ...next, restart: false } : next, state);
        laterCall(state, next);
        return await drive(next, url);
      },
      report: call.report,
      snapshot: call.snapshot,
      tool: async (name, args) => {
        const reply = await runHostTool(name, args);
        // The tool worked on the saved session: keep what it changed.
        const saved = session.load(sid);
        if (saved) Object.assign(state, { page: saved.page, result_dir: saved.result_dir });
        return reply;
      },
    },
    first,
  );
}
