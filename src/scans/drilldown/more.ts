/**
 * More items for drilldown: inspects page.actions (`kind === "click"`) via `policy.scoreNoul`
 * and checks read-only refusals before pressing the pagination/load-more control.
 */

import type { Actor } from "../../agent/outcomes.ts";
import type { ScanPressGate } from "../../agent/press-scan.ts";
import { CliExit } from "../../commands/context.ts";
import { sleep } from "../../core/format.ts";
import type { Recorder } from "../../core/metrics.ts";
import { type Action, type Page, type Plan, PolicyError, StalePage } from "../../core/types.ts";
import type { LoadMore } from "../list-scanner.ts";
import { NOUL_YES, type RowFilter } from "./types.ts";

const SETTLE_MS = 3000;
const SETTLE_POLL_MS = 250;

/** Waits for the page to change after the control was pressed: a new page, more content, or other text. */
async function changed(browser: Actor, before: Page): Promise<Page | null> {
  for (let waited = 0; waited < SETTLE_MS; waited += SETTLE_POLL_MS) {
    await sleep(SETTLE_POLL_MS);
    let page: Page;
    try {
      page = await browser.observe();
    } catch (error) {
      if (error instanceof StalePage) continue; // Still navigating.
      throw error;
    }
    if (page.url !== before.url || page.scroll.height > before.scroll.height || page.text !== before.text) {
      return page;
    }
  }
  return null;
}

export function drilldownLoadMore(
  browser: Actor,
  policy: RowFilter,
  plan: Plan,
  control: string,
  recorder: Recorder,
  attempt: number,
  /** A read-only session: why this action may not be pressed, or null. */
  refuse: ((action: Action) => string | null) | null = null,
  gate?: ScanPressGate,
): LoadMore {
  return async (page) => {
    const seen = new Set<number>();
    const clicks = ((page.actions ?? []) as Action[]).filter((action) => {
      if (action.kind !== "click" || seen.has(action.node)) return false;
      seen.add(action.node);
      return true;
    });
    if (!clicks.length) {
      recorder.event("more", { attempt, url: page.url, pressed: null, offered: 0 });
      return null;
    }
    if (!policy.scoreNoul) {
      throw new PolicyError("Active policy does not support scoreNoul for drilldown --more.");
    }
    const items = clicks.map((action, i) => ({
      key: String(i + 1),
      instructions: {
        question: `Is this control the "${control}" control to show or load more items?`,
        control,
        label: String(action.label ?? ""),
        ...(action.context ? { context: String(action.context) } : {}),
      },
    }));
    const scores = await policy.scoreNoul(
      { goal: plan.goal, url: page.url, title: page.title, control },
      items,
      "drilldown_more",
    );
    recorder.flushCalls(policy);

    let chosen: Action | null = null;
    let bestScore = -1;
    for (let i = 0; i < clicks.length; i++) {
      const score = scores.get(String(i + 1)) ?? 0;
      if (score >= NOUL_YES && score > bestScore) {
        bestScore = score;
        chosen = clicks[i];
      }
    }
    if (!chosen) {
      recorder.event("more", { attempt, url: page.url, pressed: null, offered: clicks.length });
      return null;
    }
    const refused = refuse?.(chosen) ?? null;
    if (refused) {
      recorder.event("read_only_refused", { attempt, kind: chosen.kind, target: chosen.label });
      throw new CliExit(`read-only: ${refused}; nothing was pressed.`);
    }
    if (!(await browser.fresh(page, chosen))) {
      recorder.event("more", { attempt, url: page.url, pressed: chosen.label, changed: "stale" });
      return null;
    }
    let ticket: { seq: number; token?: unknown } | undefined;
    if (gate) {
      const got = await gate.before(chosen, page, null);
      if ("refused" in got) {
        recorder.event("more", { attempt, url: page.url, pressed: chosen.label, changed: "refused" });
        return null;
      }
      ticket = got;
    }
    try {
      await browser.act(chosen, page, null, ticket?.token);
    } catch (error) {
      // The freshness check refused: nothing ran.
      if (ticket && error instanceof StalePage) gate?.fail(ticket.seq, ticket.token);
      else if (ticket) gate?.unknown(ticket.seq);
      throw error;
    }
    if (ticket) gate?.after(ticket.seq, Boolean(await browser.sentRequest?.().catch(() => false)));
    const next = await changed(browser, page);
    recorder.event("more", {
      attempt,
      url: page.url,
      pressed: chosen.label,
      changed: next === null ? "nothing" : next.url !== page.url ? "page" : "content",
    });
    return next;
  };
}
