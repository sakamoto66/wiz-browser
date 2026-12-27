/**
 * Runs WebArena-Verified shopping tasks with `browser_do` `hostless: true` and writes each task's network.har and
 * agent_response.json, through the same session setup as a host run (sign-in and HAR). Each task runs in a process of
 * its own on one shared browser; those named by --serial change the shop's data and run one at a time, at the end.
 * Score them with `uvx webarena-verified eval-tasks`.
 */

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { stamp } from "../src/core/format.ts";
import { startSharedChrome, writeSharedBrowserConfig } from "./batch/shared-browser.ts";
import { isolate, runHostless } from "./lib/hostless.ts";
import { loadConfig } from "./webarena/config.ts";
import { resolveDatasetPath } from "./webarena/dataset.ts";
import { finalizeHar } from "./webarena/har-trim.ts";
import { validateAgentResponse } from "./webarena/response.ts";
import { prepareWebArenaSession } from "./webarena/session-start.ts";

const SHARED_URL = "WIZ_BROWSER_RESEARCH_SHARED_URL";
/** The stratified shopping set of experiment 9; the last four change the shop's data. */
const DEFAULT_IDS = "260,274,269,298,351,21,163,96,188,313,358,516,521,689,465";
const { config, path: configPath } = loadConfig(null);
const dataset = resolve(resolveDatasetPath(config));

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

const ANSWER_STATUS = {
  success: "SUCCESS",
  not_found: "NOT_FOUND_ERROR",
  not_allowed: "ACTION_NOT_ALLOWED_ERROR",
  failed: "UNKNOWN_ERROR",
} as const;

async function run(id: number, folder: string) {
  const prepared = prepareWebArenaSession(String(id), folder, { config: configPath, dataset });
  const { task, taskDir, harPath, hooks } = prepared;
  const got = await runHostless(
    { url: task.start_urls[0], goal: task.intent, har: harPath },
    { ...hooks, log: hooks.log ?? join(taskDir, "wiz-browser.jsonl") },
  );
  finalizeHar(taskDir, config.trace_file_name);
  // A dropped connection here would otherwise lose the whole round.
  const type = await taskType(task.intent).catch(() => taskType(task.intent));
  const data = got.answer?.data ?? got.extracted;
  const found = type !== "RETRIEVE" || Boolean(data?.length);
  const fallback = got.outcome !== "done" ? "UNKNOWN_ERROR" : found ? "SUCCESS" : "NOT_FOUND_ERROR";
  const given = got.answer ? ANSWER_STATUS[got.answer.status] : fallback;
  const status = given === "SUCCESS" && !found ? "NOT_FOUND_ERROR" : given;
  const answer = validateAgentResponse({
    taskType: type,
    status,
    retrievedDataRaw: type === "RETRIEVE" && status === "SUCCESS" ? JSON.stringify(data) : null,
    errorDetails: status === "UNKNOWN_ERROR" ? "Not completed" : null,
  });
  writeFileSync(join(taskDir, config.agent_response_file_name), `${JSON.stringify(answer, null, 2)}\n`, {
    mode: 0o600,
  });
  const row = { task: id, ...got };
  console.log(`${id} ${type} ${got.outcome} ${status} ${got.seconds}s ${got.detail ?? ""}`);
  return row;
}

const { values } = parseArgs({
  options: {
    tasks: { type: "string", default: DEFAULT_IDS },
    serial: { type: "string", default: "" },
    parallel: { type: "string", default: "3" },
    one: { type: "string" },
    out: { type: "string" },
  },
});

/** The child process: one task, its row written beside its answer. */
async function runOne(id: number, folder: string): Promise<void> {
  process.env.WIZ_BROWSER_VIEWPORT ??= "1280x800";
  isolate();
  writeSharedBrowserConfig(String(process.env.WIZ_BROWSER_HOME), String(process.env[SHARED_URL]));
  const row = await run(id, folder);
  writeFileSync(join(folder, String(id), "row.json"), JSON.stringify(row));
}

function child(id: number, folder: string): Promise<void> {
  return new Promise((done) => {
    const script = fileURLToPath(import.meta.url);
    spawn(process.execPath, [script, "--one", String(id), "--out", folder], { stdio: "inherit" }).on("close", () =>
      done(),
    );
  });
}

function rowOf(id: number, folder: string) {
  try {
    return JSON.parse(readFileSync(join(folder, String(id), "row.json"), "utf8"));
  } catch {
    return { task: id, outcome: "crash", providers: {}, seconds: 0 };
  }
}

async function runAll(): Promise<void> {
  const folder = resolve("runs", `hostless-webarena-${stamp()}`);
  mkdirSync(folder, { recursive: true });
  const ids = String(values.tasks).split(",").map(Number);
  const serial = new Set(String(values.serial).split(",").filter(Boolean).map(Number));
  const shared = await startSharedChrome();
  process.env[SHARED_URL] = shared.url;
  try {
    const queue = ids.filter((id) => !serial.has(id));
    await Promise.all(
      Array.from({ length: Math.max(1, Number(values.parallel)) }, async () => {
        for (let id = queue.shift(); id !== undefined; id = queue.shift()) await child(id, folder);
      }),
    );
    for (const id of ids.filter((id) => serial.has(id))) await child(id, folder);
  } finally {
    await shared.stop();
  }
  writeFileSync(
    join(folder, "results.json"),
    `${JSON.stringify(
      ids.map((id) => rowOf(id, folder)),
      null,
      2,
    )}\n`,
  );
  console.log(`Results: ${folder}`);
}

if (values.one) await runOne(Number(values.one), String(values.out));
else await runAll();
