/** Jev replaced for CLI and browser tests: no paid API. */

import { join } from "node:path";
import { vi } from "vitest";
import { deps } from "../src/commands/context.ts";
import {
  type ModelCall,
  modelCall,
  type Page,
  type PerceptionRequest,
  type PerceptionResult,
  type Plan,
  type Policy,
} from "../src/core/types.ts";
import { OPERATIONS } from "../src/policies/base.ts";
import type { FieldMatch, LabelView, LinkView } from "../src/scans/drilldown.ts";
import * as session from "../src/storage/session.ts";
import { tmpPath } from "./helpers.ts";

/** [operation, element label, value label]. The value label picks one of host values; null: none fits. */
export type Move = [string, string | null, string | null];

function exactFields(wanted: string[], labels: LabelView[]): Map<string, FieldMatch> {
  return new Map(
    wanted.map((word) => {
      const found = labels.find((item) => item.label.toLowerCase() === word.toLowerCase());
      return [word, { key: found?.key ?? labels[0].key, noul: found ? 0.95 : 0.05 }];
    }),
  );
}

/** Plays Jev: chooses from the observed candidates and records the plan and perception state it was given. */
export class ScriptedJev implements Policy {
  static moves: Move[] = [];
  static plans: Plan[] = [];
  static states: Record<string, unknown>[] = [];
  name = "jev";
  calls: ModelCall[] = [];

  config() {
    return { chooser: "scripted-jev" };
  }

  /** Takes each row's first link as its detail link. */
  async detailLink(_row: string, links: LinkView[]): Promise<{ key: string; noul: number }> {
    this.calls.push(modelCall("typesafe", "jev", "detail_link", 1, 10, 1));
    return { key: links[0].key, noul: 0.95 };
  }

  /** Takes only a field name equal to the word, ignoring case. */
  async matchFields(wanted: string[], labels: LabelView[]): Promise<Map<string, FieldMatch>> {
    this.calls.push(modelCall("typesafe", "jev", "match_fields", 1, 10, 1));
    return exactFields(wanted, labels);
  }

  async selectBlocks(_page: Page, _plan: Plan, _query: string, _blocks: { key: string; text: string }[]) {
    this.calls.push(modelCall("typesafe", "jev", "select_blocks", 1, 10, 1));
    return new Set<string>();
  }

  async scoreNoul(_state: Record<string, unknown>, items: { key: string; instructions: unknown }[], purpose = "noul") {
    this.calls.push(modelCall("typesafe", "jev", purpose, 1, 10, 1));
    return new Map(items.map((item) => [item.key, 0.95]));
  }

  async perceive(request: PerceptionRequest): Promise<PerceptionResult> {
    ScriptedJev.plans.push(
      structuredClone({
        goal: request.goal,
        values: request.values,
        ...(request.files ? { files: request.files } : {}),
        ...(request.notes ? { notes: request.notes } : {}),
        ...(request.instructions ? { instructions: request.instructions } : {}),
      }),
    );
    ScriptedJev.states.push(structuredClone(request as unknown as Record<string, unknown>));
    this.calls.push(modelCall("typesafe", "jev", "perceive", 1, 10, 1));

    const move = ScriptedJev.moves.shift();
    if (!move) throw new Error("ScriptedJev ran out of moves");
    const [operation, label, value] = move;
    const scores = new Map<string, number>(request.candidates.map((c) => [c.key, 0]));
    const destructive = new Map<string, number>();

    if (operation === "DONE") {
      return { goalDone: 1, hasBlocker: 0, scores, destructive, fillValue: null, confidence: 0.9 };
    }
    if (operation === "BLOCKED") {
      return { goalDone: 0, hasBlocker: 0.95, scores, destructive, fillValue: null, confidence: 0.9 };
    }
    if (operation === "STUCK" || operation === "ESCALATE" || operation === "NEEDS_HUMAN") {
      return { goalDone: 0, hasBlocker: 0, scores, destructive, fillValue: null, confidence: 0.9 };
    }

    if (label === null) {
      const ctrl = request.candidates.find(
        (c) =>
          String(c.raw.id ?? "").toUpperCase() === operation ||
          (operation === "SCROLL_DOWN" && c.raw.kind === "scroll" && Number(c.raw.delta ?? 1) > 0) ||
          (operation === "SCROLL_UP" && c.raw.kind === "scroll" && Number(c.raw.delta ?? -1) < 0),
      );
      if (!ctrl) throw new Error(`ScriptedJev control ${operation} not found in candidates`);
      scores.set(ctrl.key, 4);
      return { goalDone: 0, hasBlocker: 0, scores, destructive, fillValue: null, confidence: 0.9 };
    }

    const kind = Object.entries(OPERATIONS).find(([, op]) => op === operation)?.[0];
    const match = request.candidates.find(
      (c) => (kind ? c.raw.kind === kind : true) && String(c.raw.label ?? "").includes(label),
    );
    if (!match) {
      throw new Error(`ScriptedJev candidate ${operation} ${JSON.stringify(label)} not found`);
    }
    scores.set(match.key, 4);
    let fillValue: string | null = null;
    if (operation === "TYPE_TEXT" && value !== null) {
      fillValue = request.values.find((v) => v.label === value)?.value ?? null;
    }
    let uploadFile: string | null = null;
    if (operation === "UPLOAD_FILE" && value !== null) {
      uploadFile = request.files?.find((f) => f.label === value)?.value ?? null;
    }
    return {
      goalDone: 0,
      hasBlocker: 0,
      scores,
      destructive,
      fillValue,
      uploadFile,
      confidence: 0.9,
    };
  }
}

/** Isolates a CLI test: its own home and log, a fake key, and ScriptedJev. Returns the log path. */
export function isolate(): { log: string; cleanup: () => Promise<void> } {
  const dir = tmpPath();
  vi.stubEnv("WIZ_BROWSER_HOME", join(dir, "home"));
  const log = join(dir, "run.jsonl");
  vi.stubEnv("WIZ_BROWSER_LOG", log);
  vi.stubEnv("TYPESAFE_API_KEY", "test");
  deps.policy = () => new ScriptedJev();
  ScriptedJev.moves = [];
  ScriptedJev.plans = [];
  ScriptedJev.states = [];
  return {
    log,
    cleanup: async () => {
      const state = session.load();
      if (state) {
        await session.stopChrome(state);
        session.clear();
      }
    },
  };
}
