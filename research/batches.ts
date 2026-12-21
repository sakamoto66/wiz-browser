/**
 * Task verification and session health of the latest batches, from the batch registry and results.jsonl. Reads only.
 * `node research/batches.ts [--last N]` lists one line per batch; `node research/batches.ts ID` one line per run.
 * OK, NG and pending are the one verify() verdict over every run; RUN_CLEAN requires every recorded session to
 * finish done and verified.
 */

import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { type BatchRecord, readBatches, registryFile } from "./batch/registry.ts";
import { type Outcome, summarize } from "./batch/summary.ts";
import { batchName, hostOf } from "./progress/dashboard.ts";
import { clip } from "./progress/records.ts";

const USAGE = "usage: node research/batches.ts [--last N] | node research/batches.ts ID";

const when = (iso: string) => {
  const at = new Date(iso);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
};

const STATES: Record<string, string> = { finished: "終了", stopped: "エラーで停止", dead: "プロセス消失" };
const stateOf = (batch: BatchRecord) =>
  batch.endReason === null ? "実行中" : (STATES[batch.endReason] ?? batch.endReason);

/** The starts of one --out folder, the latest first: a start on a folder again makes the runs still without a line. */
type Folder = BatchRecord[];

function folders(batches: BatchRecord[]): Folder[] {
  const byOut = new Map<string, Folder>();
  for (const batch of batches) byOut.set(batch.out, [...(byOut.get(batch.out) ?? []), batch]);
  return [...byOut.values()];
}

/** One line for a folder: the ID, host and state of its latest start, the time of its first, and all its runs. */
function folderLine(starts: Folder): string {
  const [latest] = starts;
  const { outcomes, total, ok, ng, pending, clean, cleanChecked, cleanUnchecked, missing } = summarize(...starts);
  const hosts = [...new Set(outcomes.map((one) => one.host))];
  return [
    batchName(latest),
    when(starts[starts.length - 1].startedAt),
    hosts.length > 1 ? clip(hosts.join(","), 60) : hostOf(latest),
    `${total}件`,
    `OK ${ok}`,
    `NG ${ng}`,
    `RUN_CLEAN ${clean}/${cleanChecked}`,
    `CLEAN_UNCHECKED ${cleanUnchecked}`,
    `未判定 ${pending}`,
    stateOf(latest) + (missing ? "（結果ファイルなし）" : ""),
    clip(latest.out, 1000),
  ].join("  ");
}

const RESULTS: Record<Outcome["result"], string> = {
  ok: "OK",
  ng: "NG",
  pending: "未判定",
};

const RUN_STATES: Record<string, string> = {
  waiting: "順番待ち",
  running: "実行中",
  done: "行なし",
  interrupted: "中断",
  dropped: "実行せず",
};

function runLine({ run, result, row, clean }: Outcome, host: string | null): string {
  const how = row
    ? `end_reason=${clip(row.end_reason, 20)} status=${clip(row.status ?? "-", 20)}`
    : (RUN_STATES[run.state] ?? run.state);
  const by = host ? `  ${host}` : "";
  const health = row && run.kind !== "webarena" ? ` run_clean=${clean ?? "unchecked"}` : "";
  return `  ${clip(run.task, 40).padEnd(30)} #${run.n}  ${RESULTS[result].padEnd(5)} ${how}${health}${by}`;
}

/** The lines to print; throws on a wrong argument or an unknown ID. */
export function batchReport(argv: string[], registry = registryFile()): string[] {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { last: { type: "string", default: "10" } },
    allowPositionals: true,
  });
  const last = Number(values.last);
  const [id, ...rest] = positionals;
  if (rest.length > 0 || !Number.isInteger(last) || last < 1) throw new Error(USAGE);
  const all = folders(readBatches(registry));
  if (id === undefined) {
    return all.length > 0 ? all.slice(0, last).map(folderLine) : [`No batch is recorded in ${registry}`];
  }
  // The ID of any start of the folder names it.
  const starts = all.find((one) => one.some((batch) => String(batch.id) === id.replace(/^#/, "")));
  if (!starts) throw new Error(`No batch ${id} in ${registry}\n${USAGE}`);
  const { outcomes } = summarize(...starts);
  // The host and model, with the profile, are named on each run only when the runs differ in them.
  const by = outcomes.map(({ host, row }) => clip(row?.profile ? `${host} ${row.profile}` : host, 60));
  const mixed = new Set(by).size > 1;
  return [folderLine(starts), ...outcomes.map((one, i) => runLine(one, mixed ? by[i] : null))];
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  for (const line of batchReport(process.argv.slice(2))) process.stdout.write(`${line}\n`);
}
