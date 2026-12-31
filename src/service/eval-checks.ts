/**
 * Unified predicate evaluator service used by `browser_verify`, `browser_do` (`checkpoints`,
 * `stop_if`, `phases`), and Playbook steps (`when`, `expect`).
 * Handles:
 * - Single parser/evaluator (`src/check/index.ts`), 3-value AND (`PASS` / `FAIL` / `INCONCLUSIVE`)
 * - One-shot automatic full-text observation (`read: ["text"]`) on `not_visible` per page marker
 * - Read-only `wait_ms` polling without re-executing mutations or repeating model checks
 * - Short-circuiting model calls on DOM `FAIL` when requested (`when` / `stop_if`)
 * - Batched `visual:` (Jev Vision), `aux:` (opt-in LLM), and `aux-visual:` (opt-in Vision LLM)
 */

import { evaluateAuxChecks, evaluateAuxVisualChecks } from "../agent/aux-check.ts";
import type { AuxSelection } from "../agent/aux-config.ts";
import type { Driver } from "../browser/driver.ts";
import * as check from "../check/index.ts";
import { takeLateDownloads, withWholeText } from "../check/late.ts";
import { sleepAbortable } from "../core/format.ts";
import type { Recorder } from "../core/metrics.ts";
import type { CheckItemRecord, CheckVerdict, Downloaded, Page, Policy } from "../core/types.ts";

const MAX_WALL_MS = 180_000;
const WAIT_POLL_INTERVAL_MS = 200;

export interface UnifiedEvalOptions {
  sinceTs?: number;
  stepId?: string;
  stepIndex?: number;
  phaseIndex?: number;
  shortCircuitOnFail?: boolean;
  skipNonDeterministic?: boolean;
  waitMs?: number;
  allowedDomains?: string[] | null;
  downloads?: Downloaded[];
  downloadDirSet?: boolean;
  aux?: AuxSelection;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  startedAt?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Set of page markers that already had a one-shot automatic full-text observation. */
  autoReadMarkers?: Set<string>;
}

export interface UnifiedEvalResult {
  verdict: CheckVerdict;
  items: CheckItemRecord[];
  failed: string[];
  page: Page;
}

function markerKey(page: Page): string {
  try {
    // The marker covers the viewport only; the signature also changes with text beyond it.
    return `${String(page.url ?? "")}|${JSON.stringify([page.marker ?? "", page.doc_text_sig ?? ""])}`;
  } catch {
    return String(page.url ?? "");
  }
}

/** The full-text layers read in a run, by page marker, so that a later look at the same page has them too. */
const fullReads = new WeakMap<Set<string>, Map<string, unknown>>();

function combineVerdicts(items: CheckItemRecord[]): CheckVerdict {
  if (items.some((i) => i.verdict === "FAIL")) return "FAIL";
  if (items.some((i) => i.verdict === "INCONCLUSIVE")) return "INCONCLUSIVE";
  return "PASS";
}

function annotate(item: CheckItemRecord, opts: UnifiedEvalOptions): CheckItemRecord {
  return {
    ...item,
    ...(opts.stepId ? { step_id: opts.stepId } : {}),
    ...(opts.stepIndex !== undefined ? { step_index: opts.stepIndex } : {}),
    ...(opts.phaseIndex !== undefined ? { phase_index: opts.phaseIndex } : {}),
  };
}

function buildTelemetry(driver: Driver, opts: UnifiedEvalOptions): check.TelemetryContext {
  const hasConsole = typeof driver.getConsoleMessages === "function";
  const hasNetwork = typeof driver.getNetworkRequests === "function";
  return {
    console: hasConsole ? driver.getConsoleMessages?.(undefined, opts.sinceTs) : null,
    network: hasNetwork ? driver.getNetworkRequests?.(undefined, opts.sinceTs) : null,
    downloads: opts.downloads ?? [],
    downloadDirSet: opts.downloadDirSet,
    allowedDomains: opts.allowedDomains ?? null,
    sinceTs: opts.sinceTs,
  };
}

interface ModelCheckEntry {
  raw: string;
  subject: string;
  negated: boolean;
}

function applyModelNegation(item: CheckItemRecord, entry: ModelCheckEntry): CheckItemRecord {
  let verdict = item.verdict;
  if (entry.negated) {
    if (verdict === "PASS") verdict = "FAIL";
    else if (verdict === "FAIL") verdict = "PASS";
  }
  return { ...item, check: entry.raw, verdict };
}

function partitionChecks(rawChecks: string[]) {
  const dom: Array<{ raw: string; parsed: check.Expectation }> = [];
  const visual: ModelCheckEntry[] = [];
  const aux: ModelCheckEntry[] = [];
  const auxVisual: ModelCheckEntry[] = [];
  const parseErrors: CheckItemRecord[] = [];
  for (const raw of rawChecks) {
    try {
      const parsed = check.parseExpectation(raw);
      const entry: ModelCheckEntry = { raw, subject: parsed.subject, negated: Boolean(parsed.negated) };
      if (parsed.kind === "visual") visual.push(entry);
      else if (parsed.kind === "aux") aux.push(entry);
      else if (parsed.kind === "aux-visual") auxVisual.push(entry);
      else dom.push({ raw, parsed });
    } catch (error) {
      parseErrors.push({
        check: raw,
        verdict: "FAIL",
        evidence: error instanceof Error ? error.message : String(error),
        deterministic: true,
      });
    }
  }
  return { dom, visual, aux, auxVisual, parseErrors };
}

async function observeWithFullText(driver: Driver): Promise<Page> {
  const prevView = driver.view;
  driver.view = { ...(prevView ?? {}), read: ["text"] };
  try {
    return await driver.observe();
  } finally {
    driver.view = prevView;
  }
}

function evaluateDomList(
  page: Page,
  dom: Array<{ raw: string; parsed: check.Expectation }>,
  driver: Driver,
  opts: UnifiedEvalOptions,
): CheckItemRecord[] {
  const telemetry = buildTelemetry(driver, opts);
  return dom.map(({ raw, parsed }) => {
    const out = check.evaluate(page, parsed, telemetry);
    return annotate(
      {
        check: raw,
        verdict: out.verdict,
        evidence: out.evidence || out.reason || "",
        ...(out.reason ? { reason: out.reason } : {}),
        deterministic: true,
      },
      opts,
    );
  });
}

async function runVisualBatch(
  driver: Driver,
  policy: Policy | null,
  recorder: Recorder | null,
  entries: ModelCheckEntry[],
  opts: UnifiedEvalOptions,
  cachedJpeg: { value: string | null | undefined },
): Promise<CheckItemRecord[]> {
  if (!entries.length) return [];
  if (!driver.screenshotJpeg || !policy?.verifyVisualClaims) {
    return entries.map((entry) =>
      annotate(
        {
          check: entry.raw,
          verdict: "INCONCLUSIVE",
          reason: "unsupported",
          evidence: "visual verification unsupported",
          deterministic: true,
        },
        opts,
      ),
    );
  }
  if (cachedJpeg.value === undefined) {
    cachedJpeg.value = await driver.screenshotJpeg(70).catch(() => null);
  }
  if (!cachedJpeg.value) {
    return entries.map((entry) =>
      annotate(
        {
          check: entry.raw,
          verdict: "INCONCLUSIVE",
          reason: "unsupported",
          evidence: "failed to capture viewport JPEG for visual check",
          deterministic: true,
        },
        opts,
      ),
    );
  }
  const uniqueClaims = [...new Set(entries.map((e) => e.subject))];
  const verdicts = await policy.verifyVisualClaims(cachedJpeg.value, uniqueClaims);
  recorder?.flushCalls(policy);
  return entries.map((entry) => {
    const v = verdicts.get(entry.subject);
    const rawVerdict: CheckVerdict = v?.verdict === "MET" ? "PASS" : v?.verdict === "NOT_MET" ? "FAIL" : "INCONCLUSIVE";
    return annotate(
      applyModelNegation(
        {
          check: entry.raw,
          verdict: rawVerdict,
          evidence: v ? `Jev vision noul=${v.confidence.toFixed(2)}` : "no visual response",
          deterministic: true,
        },
        entry,
      ),
      opts,
    );
  });
}

function missingRecorderItems(
  entries: ModelCheckEntry[],
  kind: "aux" | "aux-visual",
  opts: UnifiedEvalOptions,
): CheckItemRecord[] {
  return entries.map((entry) =>
    annotate(
      {
        check: entry.raw,
        verdict: "INCONCLUSIVE",
        reason: "aux_disabled",
        evidence: `${kind} check requires an active recorder`,
        deterministic: false,
      },
      opts,
    ),
  );
}

/**
 * Evaluates a list of predicate strings against the current page with auto full-text observation
 * on `not_visible`, optional read-only `wait_ms` polling, short-circuiting, and batched model calls.
 */
export async function evaluateUnifiedChecks(
  initialPage: Page,
  rawChecks: string[],
  driver: Driver,
  policy: Policy | null,
  recorder: Recorder | null,
  opts: UnifiedEvalOptions = {},
): Promise<UnifiedEvalResult> {
  const now = opts.now ?? (() => Date.now());
  const doSleep = opts.sleep ?? sleepAbortable;
  const autoReadMarkers = opts.autoReadMarkers ?? new Set<string>();
  const reads = fullReads.get(autoReadMarkers) ?? new Map<string, unknown>();
  fullReads.set(autoReadMarkers, reads);
  const { dom, visual, aux, auxVisual, parseErrors } = partitionChecks(rawChecks);
  const waitMs = Math.max(0, Math.min(10_000, opts.waitMs ?? 0));
  const deadline = waitMs > 0 ? now() + waitMs : 0;
  const wallDeadline = opts.startedAt !== undefined ? opts.startedAt + MAX_WALL_MS : Number.POSITIVE_INFINITY;

  let page = initialPage;
  await takeLateDownloads(driver, dom, opts.downloads);
  let domItems = evaluateDomList(page, dom, driver, opts);

  const tryAutoFullText = async (): Promise<void> => {
    if (!domItems.some((i) => i.verdict === "INCONCLUSIVE" && i.reason === "not_visible")) return;
    if (check.seenWhole(page)) return;
    const key = markerKey(page);
    if (autoReadMarkers.has(key)) {
      if (reads.has(key)) domItems = evaluateDomList({ ...page, read: reads.get(key) }, dom, driver, opts);
      return;
    }
    autoReadMarkers.add(key);
    if (opts.signal?.aborted) return;
    page = await observeWithFullText(driver);
    if (page.read && markerKey(page) === key) reads.set(key, page.read);
    domItems = evaluateDomList(page, dom, driver, opts);
  };

  await tryAutoFullText();

  while (
    waitMs > 0 &&
    domItems.some((i) => i.verdict !== "PASS") &&
    !opts.signal?.aborted &&
    now() < deadline &&
    now() < wallDeadline
  ) {
    const remaining = Math.min(WAIT_POLL_INTERVAL_MS, deadline - now(), wallDeadline - now());
    if (remaining <= 0) break;
    await doSleep(remaining, opts.signal);
    if (opts.signal?.aborted) break;
    page = await driver.observe();
    await takeLateDownloads(driver, dom, opts.downloads);
    domItems = evaluateDomList(page, dom, driver, opts);
    await tryAutoFullText();
  }

  const items: CheckItemRecord[] = [...parseErrors.map((e) => annotate(e, opts)), ...domItems];
  const domFailed = items.some((i) => i.verdict === "FAIL");
  const shouldSkipModels = Boolean(opts.skipNonDeterministic) || Boolean(opts.shortCircuitOnFail && domFailed);

  if (!shouldSkipModels) {
    const cachedJpeg: { value: string | null | undefined } = { value: undefined };
    const auxOpts = { ...opts.aux, signal: opts.signal, fetchFn: opts.fetchFn };
    if (visual.length) {
      items.push(...(await runVisualBatch(driver, policy, recorder, visual, opts, cachedJpeg)));
    }
    if (aux.length && recorder) {
      const auxRes = await evaluateAuxChecks(
        withWholeText(page),
        aux.map((e) => e.subject),
        recorder,
        auxOpts,
      );
      items.push(...auxRes.map((r, idx) => annotate(applyModelNegation(r, aux[idx]), opts)));
    } else if (aux.length) {
      items.push(...missingRecorderItems(aux, "aux", opts));
    }
    if (auxVisual.length && recorder) {
      if (cachedJpeg.value === undefined) {
        cachedJpeg.value = driver.screenshotJpeg ? await driver.screenshotJpeg(70).catch(() => null) : null;
      }
      const auxVisRes = await evaluateAuxVisualChecks(
        page,
        cachedJpeg.value ?? null,
        auxVisual.map((e) => e.subject),
        recorder,
        auxOpts,
      );
      items.push(...auxVisRes.map((r, idx) => annotate(applyModelNegation(r, auxVisual[idx]), opts)));
    } else if (auxVisual.length) {
      items.push(...missingRecorderItems(auxVisual, "aux-visual", opts));
    }
  }

  const verdict = combineVerdicts(items);
  const failed = items
    .filter((i) => i.verdict !== "PASS")
    .map((i) => `${i.check} (${i.verdict}: ${i.evidence || i.reason || "failed"})`);

  return { verdict, items, failed, page };
}
