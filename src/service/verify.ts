/**
 * `browser_verify`: unified predicate verification (DOM, telemetry, downloads, `visual:`, `aux:`, `aux-visual:`)
 * and Playbook regression tracking (`NEW FAIL`, `STILL FAILING`, `RECOVERED`).
 */

import { validateAuxSelection } from "../agent/aux-config.ts";
import * as check from "../check/index.ts";
import { CHECK_FAIL, CHECK_INCONCLUSIVE, CliExit, OK } from "../commands/context.ts";
import { splitFinalCheckpoints } from "../storage/playbook/steps.ts";
import { fillParams, loadCheckRecord, type Playbook, saveCheckRecord } from "../storage/playbook.ts";
import { redactorForState } from "./do-log.ts";
import { evaluateUnifiedChecks } from "./eval-checks.ts";
import {
  attachDriver,
  loadCheckedPlaybook,
  requireActiveSession,
  runSessionOp,
  saveActiveSession,
  throwIfOpAborted,
  useSession,
  withPolicyRecorder,
} from "./runtime.ts";
import type { CheckItemResult, VerifyInput, VerifyResult } from "./types.ts";

function classifyRegression(
  now: "PASS" | "FAIL" | "INCONCLUSIVE",
  previous: "PASS" | "FAIL" | "INCONCLUSIVE" | undefined,
  sameDigest: boolean,
): CheckItemResult["regression"] {
  if (!previous) return now === "FAIL" ? "NEW FAIL" : now;
  if (!sameDigest) return "CHANGED";
  if (now === "FAIL") return previous === "FAIL" ? "STILL FAILING" : "NEW FAIL";
  if (now === "PASS" && previous === "FAIL") return "RECOVERED";
  return now;
}

/** Builds a stable regression record key (step-scoped when `step_id` or `step_index` is present). */
function recordKeyFor(item: CheckItemResult): string {
  if (item.step_id) return `step:${item.step_id}:${item.check}`;
  if (item.step_index !== undefined) return `step:#${item.step_index + 1}:${item.check}`;
  return item.check;
}

/**
 * Compares and persists check verdicts for a Playbook.
 * - Preserves unreached prior results when `sameDigest` is true (partial evaluation on early stop/fail).
 * - Excludes non-deterministic checks (`deterministic === false`, e.g. `aux:` / `aux-visual:`) from triggering `REGRESSION`.
 */
export function applyRegression(pb: Playbook, items: CheckItemResult[]): VerifyResult["overall"] {
  const prev = loadCheckRecord(pb);
  const sameDigest = Boolean(prev && prev.digest === pb.digest);
  const nextResults: Record<string, "PASS" | "FAIL" | "INCONCLUSIVE"> = sameDigest && prev ? { ...prev.results } : {};
  let hasDeterministicRegression = false;

  for (const item of items) {
    const key = recordKeyFor(item);
    const prevVerdict = prev?.results[key];
    item.previous = prevVerdict;
    const isDeterministic = item.deterministic !== false;
    if (isDeterministic) {
      item.regression = classifyRegression(item.verdict, prevVerdict, sameDigest);
      if (item.regression === "NEW FAIL") hasDeterministicRegression = true;
      // A check that could not be judged says nothing: the next FAIL is compared with the last known verdict.
      if (item.verdict !== "INCONCLUSIVE" || !nextResults[key]) nextResults[key] = item.verdict;
    } else if (item.verdict === "PASS" || item.verdict === "INCONCLUSIVE") {
      item.regression = item.verdict;
    }
  }
  saveCheckRecord({ id: pb.id, digest: pb.digest, timestamp: new Date().toISOString(), results: nextResults }, pb);
  if (hasDeterministicRegression) return "REGRESSION";
  if (items.some((i) => i.verdict === "INCONCLUSIVE")) return "NOT CONFIRMED";
  if (prev && !sameDigest) return "NOT CONFIRMED";
  return "NO REGRESSION";
}

export async function executeVerify(input: VerifyInput): Promise<VerifyResult> {
  validateAuxSelection({ aux: input.aux, auxVision: input.aux_vision });
  const sid = useSession(input.session);
  const rawChecks: string[] = [...(input.expect ?? [])];
  const pb = input.playbook
    ? loadCheckedPlaybook(input.playbook, {
        allowDraft: input.allow_draft,
        production: input.production,
        draftMessage: 'Playbook "{id}" is draft. Approve it before verification/regression.',
      })
    : null;
  if (pb) {
    const params = input.params ?? {};
    for (const step of splitFinalCheckpoints(pb.step_specs).finals) {
      for (const c of step.expect ?? []) rawChecks.push(fillParams(c, params));
    }
  }
  if (!rawChecks.length)
    throw new CliExit("No conditions provided. Pass `expect` or a `playbook` with a final checkpoint.");
  const parsedChecks: check.Expectation[] = [];
  for (const raw of rawChecks) {
    try {
      parsedChecks.push(check.validateExpectation(raw));
    } catch (error) {
      if (raw.trim().toLowerCase().startsWith("visual:") && !raw.trim().slice("visual:".length).trim()) {
        throw new CliExit(`Empty visual check: "${raw}"`);
      }
      throw error;
    }
  }

  const needsPolicy = parsedChecks.some((parsed) => check.isModelBackedKind(parsed.kind));
  let items: CheckItemResult[] = [];
  const url = await runSessionOp(sid, async ({ signal }) => {
    const state = requireActiveSession(sid);
    const view = input.read_whole ? { ...(state.view ?? {}), read: ["text"] } : state.view;
    const { driver, release } = await attachDriver(state, null, view, sid);
    try {
      throwIfOpAborted(signal);
      const currentPage = await driver.observe();
      state.page = currentPage;
      throwIfOpAborted(signal);
      if (!Array.isArray(state.downloads)) state.downloads = [];
      const evalOpts = {
        sinceTs: state.plan?.attempt_started_ts,
        allowedDomains: state.allowed_domains ?? null,
        downloads: state.downloads,
        downloadDirSet: Boolean(state.download_dir),
        aux: { aux: input.aux, auxVision: input.aux_vision },
        signal,
      };
      if (needsPolicy) {
        const res = await withPolicyRecorder(
          state.log,
          async (policy, recorder) => evaluateUnifiedChecks(currentPage, rawChecks, driver, policy, recorder, evalOpts),
          { signal, sessionId: sid, redactor: redactorForState(state) },
        );
        state.page = res.page;
        items = res.items;
      } else {
        const res = await evaluateUnifiedChecks(currentPage, rawChecks, driver, null, null, evalOpts);
        state.page = res.page;
        items = res.items;
      }
      saveActiveSession(sid, state);
      return String(state.page?.url ?? "");
    } finally {
      await release();
    }
  });

  const overall: VerifyResult["overall"] = pb
    ? applyRegression(pb, items)
    : items.some((i) => i.verdict === "FAIL")
      ? "REJECT"
      : items.some((i) => i.verdict === "INCONCLUSIVE")
        ? "NOT CONFIRMED"
        : "ACCEPT";
  const exit_code = items.some((i) => i.verdict === "FAIL")
    ? CHECK_FAIL
    : items.some((i) => i.verdict === "INCONCLUSIVE")
      ? CHECK_INCONCLUSIVE
      : OK;

  return {
    session: sid,
    url,
    overall,
    items,
    ...(pb ? { playbook: pb.id } : {}),
    exit_code,
  };
}
