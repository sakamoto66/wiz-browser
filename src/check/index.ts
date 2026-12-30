/**
 * Unified predicate parser and evaluator for `browser_do`, `browser_verify`, and Playbooks.
 * Pure and read-only: DOM/telemetry/download evaluation never touches the browser or a model.
 * Model-backed kinds (`visual:`, `aux:`, `aux-visual:`) are parsed here and executed by service/agent runners.
 */

import { ExpectationError } from "../core/errors.ts";
import { quote } from "../core/format.ts";
import type { Page } from "../core/types.ts";
import { actionSpace } from "../policies/base.ts";
import { negateOutcome, normalize, seenWhole } from "./helpers.ts";
import { countHandler } from "./kinds/count.ts";
import { checkedHandler, enabledHandler, existsHandler, fieldContainsHandler, fieldHandler } from "./kinds/field.ts";
import { numberHandler } from "./kinds/number.ts";
import { titleContainsHandler, titleHandler, urlContainsHandler, urlHandler } from "./kinds/page.ts";
import {
  consoleErrorsHandler,
  downloadedHandler,
  networkErrorsAllHandler,
  networkErrorsHandler,
  networkHandler,
} from "./kinds/telemetry.ts";
import { noTextHandler, textHandler } from "./kinds/text.ts";
import {
  type Expectation,
  type ExpectationHandler,
  KINDS,
  type Kind,
  MODEL_KINDS,
  type Outcome,
  type TelemetryContext,
} from "./types.ts";

export type { Expectation, Kind, Outcome, TelemetryContext };
export { ExpectationError, seenWhole };

const makeModelHandler = (kind: (typeof MODEL_KINDS)[number]): ExpectationHandler => ({
  kind,
  parse: (rest, raw) => ({ kind, subject: rest.trim(), expected: null, raw }),
  evaluate: () => ({
    verdict: "INCONCLUSIVE",
    reason: kind === "visual" ? "unsupported" : "aux_disabled",
    evidence: `${kind}: check requires model evaluation`,
  }),
});

const HANDLERS: ExpectationHandler[] = [
  textHandler,
  noTextHandler,
  fieldHandler,
  fieldContainsHandler,
  checkedHandler,
  existsHandler,
  enabledHandler,
  countHandler,
  numberHandler,
  urlHandler,
  urlContainsHandler,
  titleHandler,
  titleContainsHandler,
  consoleErrorsHandler,
  networkErrorsHandler,
  networkErrorsAllHandler,
  networkHandler,
  downloadedHandler,
  ...MODEL_KINDS.map(makeModelHandler),
];
const BY_KIND = new Map<Kind, ExpectationHandler>(HANDLERS.map((handler) => [handler.kind, handler]));

const BARE_COMPARISON_KINDS = new Set<Kind>(["console-errors", "network-errors", "network-errors-all"]);
const MODEL_KIND_SET = new Set<Kind>(MODEL_KINDS);
const NON_DETERMINISTIC_KIND_SET = new Set<Kind>(["aux", "aux-visual"]);

/** True when a predicate string is evaluated by Jev Vision or an opt-in aux LLM. */
export function isModelBackedKind(kind: Kind): boolean {
  return MODEL_KIND_SET.has(kind);
}

/** True when a predicate is non-deterministic (`aux:` or `aux-visual:`). */
export function isNonDeterministicKind(kind: Kind): boolean {
  return NON_DETERMINISTIC_KIND_SET.has(kind);
}

function unwrapPrefixes(raw: string): { body: string; negated: boolean; region?: string } {
  let body = raw.trim();
  let negated = false;
  let region: string | undefined;

  while (true) {
    if (body.toLowerCase().startsWith("in:")) {
      if (region !== undefined) {
        throw new ExpectationError(`Nested region scope is not allowed: ${quote(raw)}`);
      }
      const sep = body.indexOf("|");
      if (sep < 0) {
        throw new ExpectationError(`Expected in:<region>|<predicate>, got ${quote(raw)}`);
      }
      const name = body.slice(3, sep).trim();
      if (!name) throw new ExpectationError(`Empty region scope in ${quote(raw)}`);
      region = name;
      body = body.slice(sep + 1).trim();
      continue;
    }
    if (body.toLowerCase().startsWith("not:")) {
      if (negated) {
        throw new ExpectationError(`Double negation is not allowed: ${quote(raw)}`);
      }
      negated = true;
      body = body.slice(4).trim();
      continue;
    }
    break;
  }
  if (!body) throw new ExpectationError(`Expectation ${quote(raw)} has nothing to check`);
  return { body, negated, ...(region ? { region } : {}) };
}

/** Parses any unified predicate string, including `in:<region>|`, `not:`, aliases, and model checks. */
export function parseExpectation(raw: string, options?: { allowParams?: boolean }): Expectation {
  const { body, negated, region } = unwrapPrefixes(raw);
  const lowerBody = body.toLowerCase();

  // Alias: `no-network-error` -> `network-errors=0`
  if (lowerBody === "no-network-error") {
    const parsed = networkErrorsHandler.parse("=0", raw, options);
    return { ...parsed, ...(negated ? { negated: true } : {}), ...(region ? { region } : {}) };
  }

  // Bare telemetry comparison: `console-errors=0`, `network-errors<=1`, `network-errors-all=0`
  for (const bareKind of BARE_COMPARISON_KINDS) {
    if (lowerBody.startsWith(bareKind)) {
      const tail = body.slice(bareKind.length);
      if (/^\s*(?:>=|<=|!=|=|>|<)/.test(tail)) {
        const handler = BY_KIND.get(bareKind) as ExpectationHandler;
        const parsed = handler.parse(tail, raw, options);
        return { ...parsed, ...(negated ? { negated: true } : {}), ...(region ? { region } : {}) };
      }
    }
  }

  const at = body.indexOf(":");
  const kind = (at < 0 ? body : body.slice(0, at)).toLowerCase() as Kind;
  const handler = BY_KIND.get(kind);
  if (!handler) {
    throw new ExpectationError(`Unknown expectation ${quote(raw)}. Kinds: ${KINDS.join(", ")}`);
  }
  const rest = at < 0 ? "" : body.slice(at + 1);
  if (!normalize(rest)) throw new ExpectationError(`Expectation ${quote(raw)} has nothing to check`);
  if (isModelBackedKind(kind) && region) {
    throw new ExpectationError(`Region scope in:<region>| cannot wrap ${kind}: checks: ${quote(raw)}`);
  }
  const parsed = handler.parse(rest, raw, options);
  return { ...parsed, ...(negated ? { negated: true } : {}), ...(region ? { region } : {}) };
}

/** Validates a predicate string statically (e.g. Playbook save/approve or global `stop_if`). */
export function validateExpectation(
  raw: string,
  options?: { allowParams?: boolean; forbidModel?: boolean },
): Expectation {
  const parsed = parseExpectation(raw, { allowParams: options?.allowParams });
  if (options?.forbidModel && isModelBackedKind(parsed.kind)) {
    throw new ExpectationError(`${parsed.kind}: checks are not allowed here: ${quote(raw)}`);
  }
  return parsed;
}

export function evaluate(page: Page, item: Expectation, telemetry?: TelemetryContext): Outcome {
  const handler = BY_KIND.get(item.kind) as ExpectationHandler;
  const [elements] = actionSpace(page.actions ?? []);
  const disabledActions = Array.isArray(page.disabled_actions)
    ? (page.disabled_actions as Array<{ role?: string; label?: string; region?: string; disabled?: boolean }>)
    : [];
  const rawOutcome = handler.evaluate({ page, whole: seenWhole(page), elements, disabledActions, telemetry }, item);
  return item.negated ? negateOutcome(rawOutcome) : rawOutcome;
}
