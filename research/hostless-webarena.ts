/**
 * Runs WebArena-Verified shopping tasks with the agent alone and writes each task's network.har and
 * agent_response.json. Score them with `uvx webarena-verified eval-tasks`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type Browser as Chrome, chromium } from "playwright-core";
import { runAgent } from "../src/agent/index.ts";
import { Browser } from "../src/browser/index.ts";
import { readStorageState } from "../src/browser/storage.ts";
import { describeError, stamp } from "../src/core/format.ts";
import { Recorder, summarize } from "../src/core/metrics.ts";
import { createHelperFromEnv } from "../src/policies/helper.ts";
import { JevPolicy } from "../src/policies/jev.ts";
import type { StorageState } from "../src/storage/auth.ts";
import { loadConfig, resolveAutoLoginTargets } from "./webarena/config.ts";
import { loadTaskPublic, resolveDatasetPath } from "./webarena/dataset.ts";
import { validateAgentResponse } from "./webarena/response.ts";

/** The stratified shopping set of experiment 9; the last four change the shop's data. */
const DEFAULT_IDS = "260,274,269,298,351,21,163,96,188,313,358,516,521,689,465";
const { config } = loadConfig(null);
const dataset = resolveDatasetPath(config);

const PORT = 19229; // HAR is recorded only on a Chrome that is attached to over CDP.

async function login(chrome: Chrome): Promise<StorageState> {
  const context = await chrome.newContext();
  try {
    const page = await context.newPage();
    for (const target of resolveAutoLoginTargets(config, ["shopping"])) {
      if (target.mode !== "form") continue;
      await page.goto(target.loginUrl, { waitUntil: "domcontentloaded" });
      await page.locator(target.userSelector).first().fill(target.user);
      await page.locator(target.passwordSelector).first().fill(target.password);
      await page.locator(target.submitSelector).first().click();
      await page.waitForLoadState("load");
      await page.waitForTimeout(1000);
    }
    return await readStorageState(context, [page]);
  } finally {
    await context.close();
  }
}

/** The response's task_type, read from the intent alone (never from the dataset's expected answer). */
async function taskType(intent: string): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'Classify a shop task. NAVIGATE: open, filter or sort a page. RETRIEVE: find and report data. MUTATE: change data (cart, wishlist, newsletter, form, address, review). Return JSON {"task_type": "..."}.',
        },
        { role: "user", content: intent },
      ],
    }),
  });
  if (!response.ok) throw new Error(`OpenAI returned HTTP ${response.status}`);
  const body = (await response.json()) as { choices: { message: { content: string } }[] };
  return (JSON.parse(body.choices[0].message.content) as { task_type: string }).task_type;
}

async function run(id: number, folder: string, state: StorageState) {
  const dir = join(folder, String(id));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const task = loadTaskPublic(dataset, id, config);
  const started = performance.now();
  const policy = new JevPolicy();
  const helper = createHelperFromEnv();
  const recorder = new Recorder(join(dir, "run.jsonl"));
  let browser: Browser | null = null;
  let outcome = "ERROR";
  let detail: string | null = null;
  let extracted: unknown[] | null = null;
  try {
    browser = await Browser.open(null, {
      port: PORT,
      freshContext: true,
      newTabIfNone: true,
      har: join(dir, config.trace_file_name),
      viewport: { width: 1280, height: 800 },
    });
    await browser.restore(state, task.start_urls[0]);
    recorder.event("run_start", { task: id, goal: task.intent, policy: policy.name });
    const result = await runAgent(browser, policy, { goal: task.intent, values: [] }, recorder, undefined, { helper });
    [outcome, detail, extracted] = [result.outcome, result.detail, result.extracted ?? null];
    await browser.stopHar();
  } catch (error) {
    detail = describeError(error);
  } finally {
    await browser?.close();
    await policy.close?.();
    await helper?.close?.();
  }
  const type = await taskType(task.intent);
  const done = outcome === "GOAL_REPORTED";
  const found = type !== "RETRIEVE" || Boolean(extracted?.length);
  const status = !done ? "UNKNOWN_ERROR" : found ? "SUCCESS" : "NOT_FOUND_ERROR";
  const answer = validateAgentResponse({
    taskType: type,
    status,
    retrievedDataRaw: type === "RETRIEVE" && status === "SUCCESS" ? JSON.stringify(extracted) : null,
    errorDetails: status === "UNKNOWN_ERROR" ? "Not completed" : null,
  });
  writeFileSync(join(dir, config.agent_response_file_name), `${JSON.stringify(answer, null, 2)}\n`, { mode: 0o600 });
  const usage = summarize(recorder.calls);
  const seconds = Math.round((performance.now() - started) / 100) / 10;
  const row = { task: id, outcome, detail, seconds, ...usage };
  recorder.event("run_end", row);
  recorder.close();
  console.log(`${id} ${type} ${outcome} ${seconds}s ${detail ?? ""}`);
  return row;
}

const { values } = parseArgs({ options: { tasks: { type: "string", default: DEFAULT_IDS } } });
const folder = join(process.cwd(), "runs", `hostless-webarena-${stamp()}`);
const chrome = await chromium.launch({
  headless: true,
  channel: "chrome",
  args: [`--remote-debugging-port=${PORT}`],
});
const rows = [];
try {
  const state = await login(chrome);
  for (const id of values.tasks.split(",").map(Number)) rows.push(await run(id, folder, state));
} finally {
  await chrome.close();
}
writeFileSync(join(folder, "results.json"), `${JSON.stringify(rows, null, 2)}\n`);
console.log(`Results: ${folder}`);
