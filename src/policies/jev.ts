/**
 * Jev's role: choose the next operation, target, and value toward Claude's goal, one page at a time.
 *
 * Adapted from jev-ultrafast (MIT); see THIRD_PARTY_LICENSE_jev-ultrafast.txt.
 */

import { Agent, fetch as undiciFetch } from "undici";
import { toJson } from "../core/format.ts";
import {
  type ClaimVerdict,
  type Decision,
  type ExemptionSuggestion,
  type HistoryEntry,
  type ModelCall,
  modelCall,
  type Page,
  type Plan,
  type Policy,
  PolicyError,
  type VisualClaimVerdict,
  type VisualLocateResult,
  type VisualQueryResult,
} from "../core/types.ts";
import type { Row } from "../scans/collect.ts";
import type { Best, Candidate } from "../scans/compare.ts";
import type { FieldMatch, LabelView, LinkView } from "../scans/drilldown.ts";
import { fileChoices, modelState, valueChoices } from "./base.ts";
import { type BinaryPart, type Fetch, type Json, postJson, postMultipart, validateChoice } from "./jev-client.ts";
import { estimateTokens, FIT_TRIES, fitChoose, OVER_LIMIT, requestSize, SHRINK, TOKEN_BUDGET } from "./jev-fit.ts";
import { buildVerifyClaims, parseVerifyClaims } from "./tasks/attempt.ts";
import { ASK_WHOLE, chooseRequest, parseChoice, viewportSkipReason, visibleOnly } from "./tasks/choose.ts";
import { buildDecline, type DeclineAnswer, parseDecline } from "./tasks/decline.ts";
import { buildDetailLink, buildFieldMatch, parseDetailLink, parseFieldMatch } from "./tasks/drilldown.ts";
import { buildExemptionSuggestions, buildPickItem, parseExemptionSuggestions, parsePickItem } from "./tasks/items.ts";
import {
  buildCollect,
  buildCompare,
  buildMore,
  collectState,
  compareState,
  parseCompare,
  parseMatches,
  parseMore,
} from "./tasks/list.ts";
import { buildBlockSelect, buildNoulQuestions, parseNouls } from "./tasks/read.ts";
import {
  buildLocateBox,
  buildVisualChecks,
  buildVisualQuery,
  parseLocateBox,
  parseVisualChecks,
  parseVisualQuery,
} from "./tasks/vision.ts";

export { type Fetch, validateChoice };

export class JevPolicy implements Policy {
  name = "jev";
  calls: ModelCall[] = [];
  events: { type: string; fields: Record<string, unknown> }[] = [];
  servedModel: string | null = null;
  readonly key: string;
  readonly model: string;
  private readonly fetchJson: Fetch;
  private readonly agent: Agent | null;
  private readonly signal?: AbortSignal;
  /** Addresses where the viewport alone did not serve, asked about whole from then on. */
  private readonly missedViewport = new Set<unknown>();
  /** Lowered for the rest of the run when Jev refuses a request over its limit. */
  private budget = TOKEN_BUDGET;

  constructor(options: { fetch?: Fetch; signal?: AbortSignal } = {}) {
    const key = process.env.TYPESAFE_API_KEY;
    if (!key) throw new PolicyError("TYPESAFE_API_KEY is not set.");
    this.key = key;
    this.model = process.env.TYPESAFE_MODEL ?? "jev-1.16.0";
    this.signal = options.signal;
    if (options.fetch) {
      this.fetchJson = options.fetch;
      this.agent = null;
    } else {
      if (process.env.VITEST) {
        throw new PolicyError("Refusing to create a live JevPolicy under Vitest without an explicit fetch stub.");
      }
      // HTTP/2 when the server offers it; HTTP/1.1 otherwise.
      const agent = new Agent({ allowH2: true });
      this.agent = agent;
      this.fetchJson = (url, init) => {
        const { rawBody, ...rest } = init;
        return undiciFetch(url, { ...rest, body: rawBody ?? rest.body, dispatcher: agent });
      };
    }
  }

  config(): Record<string, unknown> {
    return { chooser: this.servedModel ?? this.model };
  }

  async close(): Promise<void> {
    await this.agent?.close();
  }

  async compare(
    page: Page,
    plan: Plan,
    criterion: string,
    best: Best | null,
    candidates: Candidate[],
  ): Promise<string> {
    const questions = buildCompare(plan, criterion, best, candidates);
    const answers = await this.ask(compareState(page, plan), questions, "compare");
    return parseCompare(answers, best, candidates);
  }

  async more(page: Page, plan: Plan, control: string, candidates: Candidate[]): Promise<string> {
    const answers = await this.ask(modelState(page, [], plan), buildMore(control, candidates), "more");
    return parseMore(answers, candidates);
  }

  async collect(page: Page, plan: Plan, criterion: string, rows: Row[]): Promise<Set<string>> {
    const answers = await this.ask(collectState(page, plan, criterion), buildCollect(criterion, rows), "collect");
    return parseMatches(answers, "item", rows);
  }

  async decline(page: Page, plan: Plan, controls: { key: string; label: string }[]): Promise<DeclineAnswer> {
    const answers = await this.ask(modelState(page, [], plan), buildDecline(controls), "decline");
    return parseDecline(answers, controls);
  }

  async detailLink(row: string, links: LinkView[]): Promise<{ key: string; noul: number }> {
    const answers = await this.ask({ row, links }, buildDetailLink(links), "detail_link");
    return parseDetailLink(answers, links);
  }

  async matchFields(wanted: string[], labels: LabelView[]): Promise<Map<string, FieldMatch>> {
    const state = { field_names: labels.map((item) => item.label) };
    const answers = await this.ask(state, buildFieldMatch(wanted, labels), "match_fields");
    return parseFieldMatch(answers, wanted, labels);
  }

  async verifyClaims(page: Page, plan: Plan, claims: string[]): Promise<Map<string, ClaimVerdict>> {
    const state = modelState(page, [], plan);
    delete state.elements; // Verification inspects URL, title, text, read layer, and regions only.
    const answers = await this.ask(state, buildVerifyClaims(plan, claims), "verify");
    return parseVerifyClaims(answers, claims);
  }

  async pickItem(page: Page, plan: Plan): Promise<{ id: string | null; confidence: number }> {
    const state = modelState(page, [], plan);
    delete state.elements;
    delete state.action_history;
    const answers = await this.ask(state, buildPickItem(plan), "pick_item");
    return parsePickItem(answers, plan);
  }

  async suggestExemptions(page: Page, plan: Plan, ids: string[]): Promise<ExemptionSuggestion[]> {
    if (!ids.length) return [];
    const answers = await this.ask(modelState(page, [], plan), buildExemptionSuggestions(plan, ids), "exemptions");
    return parseExemptionSuggestions(answers, ids);
  }

  async selectBlocks(
    page: Page,
    plan: Plan,
    query: string,
    blocks: { key: string; text: string }[],
  ): Promise<Set<string>> {
    const answers = await this.ask(compareState(page, plan), buildBlockSelect(query, blocks), "select_blocks");
    return parseMatches(answers, "block", blocks);
  }

  async scoreNoul(
    state: Record<string, unknown>,
    items: { key: string; instructions: unknown }[],
    purpose = "noul",
  ): Promise<Map<string, number>> {
    if (!items.length) return new Map();
    const answers = await this.ask(state, buildNoulQuestions(items), purpose);
    return parseNouls(answers, items);
  }

  async locateBox(
    jpegBase64: string,
    instruction: string,
    context: Record<string, unknown> = {},
  ): Promise<VisualLocateResult> {
    const { state, assets, parts, questions } = buildLocateBox(jpegBase64, instruction, context);
    const answers = await this.askWithAssets(state, assets, parts, questions, "vision_box");
    return parseLocateBox(answers);
  }

  async askVisual(jpegBase64: string, question: string, choices?: string[]): Promise<VisualQueryResult> {
    const { state, assets, parts, questions, choiceMap } = buildVisualQuery(jpegBase64, question, choices);
    const answers = await this.askWithAssets(state, assets, parts, questions, "vision_query");
    return parseVisualQuery(answers, choiceMap);
  }

  async verifyVisualClaims(jpegBase64: string, claims: string[]): Promise<Map<string, VisualClaimVerdict>> {
    if (!claims.length) return new Map();
    const { state, assets, parts, questions } = buildVisualChecks(jpegBase64, claims);
    const answers = await this.askWithAssets(state, assets, parts, questions, "vision_verify");
    return parseVisualChecks(answers, claims);
  }

  /** One request over a state, and its answers. */
  private async ask(state: unknown, questions: Record<string, unknown>, purpose: string): Promise<Json> {
    const body = { model: this.model, state, questions };
    return (await this.post(body, purpose)).answers ?? {};
  }

  /** One multipart request with image assets (automatically sends TypeSafe-Danger-Zone-Images: true). */
  private async askWithAssets(
    state: unknown,
    assets: Record<string, { type: "image"; part: string }>,
    parts: BinaryPart[],
    questions: Record<string, unknown>,
    purpose: string,
  ): Promise<Json> {
    const body = { model: this.model, state, assets, questions };
    return (await this.post(body, purpose, {}, parts)).answers ?? {};
  }

  private async post(
    body: unknown,
    purpose: string,
    extra: Partial<ModelCall> = {},
    parts?: BinaryPart[],
  ): Promise<Json> {
    const started = performance.now();
    const result = parts?.length
      ? await postMultipart(this.fetchJson, this.key, body, parts, this.signal)
      : await postJson(this.fetchJson, this.key, body, this.signal);
    const isObject = result && typeof result === "object" && !Array.isArray(result);
    const usage = (isObject && result.usage) || {};
    this.servedModel = isObject && "model" in result ? result.model : this.model;
    this.calls.push(
      modelCall(
        "typesafe",
        this.servedModel as string,
        purpose,
        Math.round(performance.now() - started),
        "input_tokens" in usage ? usage.input_tokens : (usage.prompt_tokens ?? null),
        "output_tokens" in usage ? usage.output_tokens : (usage.completion_tokens ?? null),
      ),
    );
    Object.assign(this.calls[this.calls.length - 1], extra);
    return isObject ? result : {};
  }

  /**
   * Viewport-first: asks about the elements in the viewport, and about the whole page only when the answer says
   * nothing listed serves. A page with few elements beyond the viewport, an address where that happened before,
   * or an address where a previous attempt replanned without navigating away is asked about whole at once.
   */
  async choose(whole: Page, plan: Plan, history: HistoryEntry[]): Promise<Decision> {
    const first = visibleOnly(whole);
    const hidden = first.hidden_elements ?? 0;
    const skipReason = viewportSkipReason(whole, plan, hidden, this.missedViewport);
    if (skipReason) {
      this.events.push({
        type: "context_visible",
        fields: { hidden_elements: hidden, skipped: true, skip_reason: skipReason, fallback: false },
      });
      return this.chooseFrom(whole, plan, history);
    }
    let decision = await this.chooseFrom(first, plan, history);
    const reason = ASK_WHOLE.includes(decision.operation) ? decision.operation.toLowerCase() : null;
    if (reason) {
      this.missedViewport.add(whole.url);
      if (typeof whole.url === "string" && !plan.missed_viewport_urls?.includes(whole.url)) {
        plan.missed_viewport_urls = [...(plan.missed_viewport_urls ?? []), whole.url];
      }
      decision = await this.chooseFrom(whole, plan, history);
    }
    this.events.push({
      type: "context_visible",
      fields: {
        hidden_elements: hidden,
        skipped: false,
        fallback: Boolean(reason),
        ...(reason ? { fallback_reason: reason } : {}),
      },
    });
    return decision;
  }

  private async chooseFrom(whole: Page, plan: Plan, history: HistoryEntry[]): Promise<Decision> {
    const values = valueChoices(plan);
    const files = fileChoices(plan);
    const { result, fitted } = await this.postFitted(whole, chooseRequest(this.model, plan, history, values, files));
    return parseChoice(result.answers || {}, fitted, values, files, plan.ask_done ?? []);
  }

  /** Posts a choose request fitted to the budget; one Jev refuses as over its limit is fitted again, smaller. */
  private async postFitted(whole: Page, build: ReturnType<typeof chooseRequest>) {
    let fitted = fitChoose(whole, build, this.budget);
    const refused: NonNullable<ModelCall["refused"]> = [];
    for (let tries = 1; ; tries++) {
      const extra: Partial<ModelCall> = fitted.dropped
        ? { dropped_elements: fitted.dropped, dropped_breakdown: fitted.breakdown }
        : {};
      if (this.budget !== TOKEN_BUDGET) extra.token_budget = this.budget;
      if (refused.length) extra.refused = refused;
      extra.request = requestSize(fitted);
      try {
        const result: Json = await this.post(fitted.body, "choose", extra);
        return { result, fitted };
      } catch (error) {
        const over = error instanceof PolicyError && String(error.diagnostic?.error ?? "").includes(OVER_LIMIT);
        if (!over) throw error;
        refused.push({ ...requestSize(fitted), budget: this.budget });
        if (tries >= FIT_TRIES) {
          throw new PolicyError(error.message, { ...error.diagnostic, refused });
        }
        this.budget = Math.floor(estimateTokens(toJson(fitted.body)) * SHRINK);
        fitted = fitChoose(whole, build, this.budget);
      }
    }
  }
}
