/**
 * `browser_verify`: deterministic DOM checks + Jev Vision `visual:` checks +
 * Playbook regression tracking (`NEW FAIL`, `STILL FAILING`, `RECOVERED`).
 */

import type { Driver } from "../browser/driver.ts";
import * as check from "../check/index.ts";
import { CHECK_FAIL, CHECK_INCONCLUSIVE, CliExit, OK } from "../commands/context.ts";
import { fillParams, loadCheckRecord, type Playbook, saveCheckRecord } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import {
  attachDriver,
  loadCheckedPlaybook,
  requireActiveSession,
  runSessionOp,
  saveActiveSession,
  throwIfOpAborted,
  withPolicyRecorder,
} from "./runtime.ts";
import type { CheckItemResult, VerifyInput, VerifyResult } from "./types.ts";

const VISUAL_PREFIX = "visual:";

function classifyRegression(
  now: "PASS" | "FAIL" | "INCONCLUSIVE",
  previous: "PASS" | "FAIL" | "INCONCLUSIVE" | undefined,
  sameDigest: boolean,
): CheckItemResult["regression"] {
  if (!previous) return now === "FAIL" ? "NEW FAIL" : now;
  if (!sameDigest) return "CHANGED";
  if (now === "FAIL" && previous === "PASS") return "NEW FAIL";
  if (now === "FAIL" && previous === "FAIL") return "STILL FAILING";
  if (now === "PASS" && previous === "FAIL") return "RECOVERED";
  return now === "FAIL" ? "STILL FAILING" : now;
}

function splitChecks(rawChecks: string[]): { domChecks: string[]; visualChecks: string[] } {
  const domChecks: string[] = [];
  const visualChecks: string[] = [];
  for (const c of rawChecks) {
    if (!c.toLowerCase().startsWith(VISUAL_PREFIX)) {
      domChecks.push(c);
      continue;
    }
    const claim = c.slice(VISUAL_PREFIX.length).trim();
    if (!claim) throw new CliExit(`Empty visual check: "${c}"`);
    visualChecks.push(claim);
  }
  return { domChecks, visualChecks };
}

function inconclusiveVisualItems(claims: string[], evidence: string): CheckItemResult[] {
  return claims.map((claim) => ({ check: `${VISUAL_PREFIX}${claim}`, verdict: "INCONCLUSIVE", evidence }));
}

async function runVisualChecks(
  driver: Driver,
  logPath: string,
  claims: string[],
  signal: AbortSignal,
  sid: string,
): Promise<CheckItemResult[]> {
  if (!claims.length) return [];
  if (!driver.screenshotJpeg) {
    return inconclusiveVisualItems(claims, "Engine does not support JPEG screenshots for visual checks");
  }
  const screenshotJpeg = driver.screenshotJpeg.bind(driver);
  return await withPolicyRecorder(
    logPath,
    async (policy, recorder) => {
      if (!policy.verifyVisualClaims) {
        return inconclusiveVisualItems(claims, "Active policy does not support visual checks");
      }
      const jpeg = await screenshotJpeg(70);
      throwIfOpAborted(signal);
      const verdicts = await policy.verifyVisualClaims(jpeg, claims);
      throwIfOpAborted(signal);
      recorder.flushCalls(policy);
      return claims.map((claim) => {
        const v = verdicts.get(claim);
        const verdict = v?.verdict === "MET" ? "PASS" : v?.verdict === "NOT_MET" ? "FAIL" : "INCONCLUSIVE";
        return {
          check: `${VISUAL_PREFIX}${claim}`,
          verdict,
          evidence: v ? `Jev vision noul=${v.confidence.toFixed(2)}` : "no visual response",
        };
      });
    },
    { signal, sessionId: sid },
  );
}

export function applyRegression(pb: Playbook, items: CheckItemResult[]): VerifyResult["overall"] {
  const prev = loadCheckRecord(pb);
  const sameDigest = Boolean(prev && prev.digest === pb.digest);
  const nextResults: Record<string, "PASS" | "FAIL" | "INCONCLUSIVE"> = {};
  for (const item of items) {
    const prevVerdict = prev?.results[item.check];
    item.previous = prevVerdict;
    item.regression = classifyRegression(item.verdict, prevVerdict, sameDigest);
    nextResults[item.check] = item.verdict;
  }
  saveCheckRecord({ id: pb.id, digest: pb.digest, timestamp: new Date().toISOString(), results: nextResults }, pb);
  if (items.some((i) => i.regression === "NEW FAIL")) return "REGRESSION";
  if (items.some((i) => i.verdict === "INCONCLUSIVE")) return "NOT CONFIRMED";
  if (prev && !sameDigest) return "NOT CONFIRMED";
  return "NO REGRESSION";
}

export async function executeVerify(input: VerifyInput): Promise<VerifyResult> {
  const state = requireActiveSession(input.session);
  const sid = session.id();
  const rawChecks: string[] = [...(input.checks ?? [])];
  const pb = input.playbook
    ? loadCheckedPlaybook(input.playbook, {
        allowDraft: input.allow_draft,
        production: input.production,
        draftMessage: 'Playbook "{id}" is draft. Approve it before verification/regression.',
      })
    : null;
  if (pb) {
    const params = input.params ?? {};
    for (const c of pb.checks) rawChecks.push(fillParams(c, params));
  }
  if (!rawChecks.length) throw new CliExit("No checks provided. Pass `checks` or a `playbook` with `checks`.");

  const { domChecks, visualChecks } = splitChecks(rawChecks);
  const view = input.read_whole ? { ...(state.view ?? {}), read: ["text"] } : state.view;
  const items: CheckItemResult[] = [];
  await runSessionOp(sid, async ({ signal }) => {
    const { driver, release } = await attachDriver(state, null, view, sid);
    try {
      throwIfOpAborted(signal);
      state.page = await driver.observe();
      throwIfOpAborted(signal);
      saveActiveSession(sid, state);
      for (const raw of domChecks) {
        const outcome = check.evaluate(state.page, check.parseExpectation(raw));
        items.push({ check: raw, verdict: outcome.verdict, evidence: outcome.evidence || outcome.reason || "" });
      }
      items.push(...(await runVisualChecks(driver, state.log, visualChecks, signal, sid)));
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
    url: String(state.page?.url ?? ""),
    overall,
    items,
    ...(pb ? { playbook: pb.id } : {}),
    exit_code,
  };
}
