/** Shared types for the unified predicate parser and evaluator. */

import type { ConsoleEntry, NetworkEntry } from "../browser/telemetry.ts";
import type { CheckVerdict, Downloaded, Page } from "../core/types.ts";
import type { Element } from "../policies/base.ts";

const DOM_KINDS = [
  "text",
  "no-text",
  "field",
  "field-contains",
  "checked",
  "exists",
  "enabled",
  "count",
  "number",
  "url",
  "url-contains",
  "title",
  "title-contains",
  "console-errors",
  "network-errors",
  "network-errors-all",
  "network",
  "downloaded",
] as const;

export const MODEL_KINDS = ["visual", "aux", "aux-visual"] as const;

export const KINDS = [...DOM_KINDS, ...MODEL_KINDS] as const;
export type Kind = (typeof KINDS)[number];
export type CompareOp = "=" | "!=" | ">=" | "<=" | ">" | "<";

export interface Expectation {
  kind: Kind;
  /** The text, label, role, path, title, request substring, filename substring, or claim. */
  subject: string;
  /** The expected value, for field, checked, count, number, network, and telemetry comparisons. */
  expected: string | null;
  /** Comparison operator when applicable. */
  op?: CompareOp;
  /** Negated via `not:` prefix (or `no-text:` alias). */
  negated?: boolean;
  /** Region scope via `in:<region>|` prefix. */
  region?: string;
  raw: string;
}

export interface Outcome {
  verdict: CheckVerdict;
  /** INCONCLUSIVE only: reason code describing why the verdict could not be determined. */
  reason?:
    | "not_visible"
    | "not_found"
    | "ambiguous"
    | "not_numeric"
    | "unsupported"
    | "download_dir_unset"
    | "aux_disabled"
    | "password_field";
  /** What was observed, quoted. */
  evidence: string;
}

export interface TelemetryContext {
  console?: ConsoleEntry[] | null;
  network?: NetworkEntry[] | null;
  downloads?: Downloaded[] | null;
  downloadDirSet?: boolean;
  allowedDomains?: string[] | null;
  sinceTs?: number;
}

export interface EvalContext {
  page: Page;
  whole: boolean;
  elements: Element[];
  disabledActions: Array<{ role?: string; label?: string; region?: string; disabled?: boolean }>;
  telemetry?: TelemetryContext;
}

export interface ExpectationHandler {
  kind: Kind;
  parse(rest: string, raw: string, options?: { allowParams?: boolean }): Expectation;
  evaluate(ctx: EvalContext, item: Expectation): Outcome;
}
