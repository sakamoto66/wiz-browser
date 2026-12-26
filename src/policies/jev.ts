/**
 * Jev's v3 role: Layer 2 parallel perception (`perceive` + `scoreZones`), plus Vision, Read,
 * Decline, and Drilldown support.
 *
 * Adapted from jev-ultrafast (MIT); see THIRD_PARTY_LICENSE_jev-ultrafast.txt.
 */

import { Agent, fetch as undiciFetch } from "undici";
import {
  type HelperReplanAdvice,
  type ModelCall,
  modelCall,
  type Page,
  type PerceptionRequest,
  type PerceptionResult,
  type Plan,
  type Policy,
  PolicyError,
  type VisualClaimVerdict,
  type VisualLocateResult,
  type VisualQueryResult,
  type ZoneKind,
} from "../core/types.ts";
import type { FieldMatch, LabelView, LinkView } from "../scans/drilldown/types.ts";
import { modelState } from "./base.ts";
import { type BinaryPart, type Fetch, type Json, postJson, postMultipart, validateChoice } from "./jev-client.ts";
import {
  estimateTokens,
  FIT_TRIES,
  fitPerception,
  OVER_LIMIT,
  requestJson,
  requestSize,
  SHRINK,
  TOKEN_BUDGET,
} from "./jev-fit.ts";
import { buildPerceptionRequest, buildZoneQuestions, parsePerceptionResult, parseZoneScores } from "./perception.ts";
import { buildDecline, type DeclineAnswer, parseDecline } from "./tasks/decline.ts";
import { buildDetailLink, buildFieldMatch, parseDetailLink, parseFieldMatch } from "./tasks/drilldown.ts";
import { buildBlockSelect, buildNoulQuestions, parseBlockSelect, parseNouls } from "./tasks/read.ts";
import {
  buildLocateBox,
  buildVisualChecks,
  buildVisualQuery,
  parseLocateBox,
  parseVisualChecks,
  parseVisualQuery,
} from "./tasks/vision.ts";

export { type Fetch, validateChoice };

function planOnlyState(page: Page, plan: Plan): Record<string, unknown> {
  const { page: _page, elements: _elements, action_history: _history, ...state } = modelState(page, [], plan);
  return state;
}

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

  /** Layer 2 parallel perception: goal_done, has_blocker, per-candidate score (0..4), conditional dest & values. */
  async perceive(request: PerceptionRequest): Promise<PerceptionResult> {
    const { result, fitted } = await this.postPerceptionFitted(request);
    return parsePerceptionResult(result.answers ?? {}, fitted);
  }

  /** Stage-1 zone routing when usable actions exceed 34. */
  async scoreZones(
    goal: string,
    page: { url: string; title: string },
    zoneSummaries: Partial<Record<ZoneKind, string>>,
    replan?: HelperReplanAdvice | null,
  ): Promise<Partial<Record<ZoneKind, number>>> {
    const built = buildZoneQuestions(goal, page, zoneSummaries, replan, this.model);
    if (Object.keys(built.questions).length === 0) return {};
    const answers = await this.ask(built.state, built.questions, "score_zones");
    return parseZoneScores(answers, zoneSummaries);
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

  async selectBlocks(
    page: Page,
    plan: Plan,
    query: string,
    blocks: { key: string; text: string }[],
  ): Promise<Set<string>> {
    const answers = await this.ask(planOnlyState(page, plan), buildBlockSelect(query, blocks), "select_blocks");
    return parseBlockSelect(answers, blocks);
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

  private async ask(state: unknown, questions: Record<string, unknown>, purpose: string): Promise<Json> {
    const body = { model: this.model, state, questions };
    return (await this.post(body, purpose)).answers ?? {};
  }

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

  /** Posts a `perceive` request fitted to the token budget; retries smaller if Jev refuses over limit. */
  private async postPerceptionFitted(request: PerceptionRequest) {
    const build = (req: PerceptionRequest) => buildPerceptionRequest(this.model, req);
    let fitted = fitPerception(request, build, this.budget);
    const refused: NonNullable<ModelCall["refused"]> = [];
    for (let tries = 1; ; tries++) {
      const extra: Partial<ModelCall> = fitted.dropped ? { dropped_elements: fitted.dropped } : {};
      if (this.budget !== TOKEN_BUDGET) extra.token_budget = this.budget;
      if (refused.length) extra.refused = refused;
      extra.request = requestSize(fitted);
      try {
        const result: Json = await this.post(fitted.body, "perceive", extra);
        return { result, fitted };
      } catch (error) {
        const over = error instanceof PolicyError && String(error.diagnostic?.error ?? "").includes(OVER_LIMIT);
        if (!over) throw error;
        refused.push({ ...requestSize(fitted), budget: this.budget });
        if (tries >= FIT_TRIES) {
          throw new PolicyError(error.message, { ...error.diagnostic, refused });
        }
        this.budget = Math.floor(estimateTokens(requestJson(fitted.body)) * SHRINK);
        fitted = fitPerception(request, build, this.budget);
      }
    }
  }
}
