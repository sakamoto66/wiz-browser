/**
 * `browser_playbook`'s interactive recording: start, stop and distill a recorded session into a playbook.
 */

import type { Browser } from "../browser/index.ts";
import { CliExit, deps } from "../commands/context.ts";
import { sleep } from "../core/format.ts";
import { gitState, Recorder, safeUrl } from "../core/metrics.ts";
import { browserUrl } from "../engines/chrome.ts";
import { engineFor } from "../engines/index.ts";
import { resolvePlaybookUrl, validatePlaybookId } from "../storage/playbook.ts";
import * as session from "../storage/session.ts";
import { distillRecordedOutput } from "./playbook-distill.ts";
import { defaultLog, isPersistentMode, registerInteractiveAbort, resolveEngine } from "./runtime.ts";
import type { PlaybookInput, PlaybookResult } from "./types.ts";

const DEFAULT_RECORD_MAX_MINUTES = 30;

interface ActiveRecording {
  id: string;
  log: string;
  title?: string;
  facts?: string[];
  mode?: PlaybookInput["mode"];
  scope?: PlaybookInput["scope"];
  allowed_domains?: string[];
  viewport?: string;
  focus?: string[];
  skip?: string[];
  counts: Record<string, number>;
  stopRequested: boolean;
  done: Promise<void>;
}

interface PendingRecording {
  abort: () => Promise<void>;
  done: Promise<void>;
}

const activeRecordings = new Map<string, ActiveRecording>();
const pendingRecordings = new Map<string, PendingRecording>();

/** The browser's own engine connects, so a `local` browser is recorded as Chrome is. Every engine gives a Browser. */
async function attachRecorder(state: session.State): Promise<Browser> {
  const engine = engineFor(state.engine, state.browser ?? null);
  return (await engine.attach(state, null, null, undefined, undefined, undefined, false)) as Browser;
}

function prepareRecordingTarget(input: PlaybookInput): {
  id: string;
  chromeHost: "linux" | "windows";
  engine: string;
  resolvedUrl: string;
  targetUrl: string;
  log: string;
} {
  if (!input.id || !input.url) throw new CliExit('`id` and `url` are required for action="record".');
  const id = validatePlaybookId(input.id);
  const engine = resolveEngine({ chrome: input.chrome, headed: true, profile: input.profile ?? null });
  const chromeHost = engineFor(engine).windows ? "windows" : "linux";
  const rawUrl = input.url.trim();
  const resolvedUrl = resolvePlaybookUrl(rawUrl, process.cwd(), {
    mustExist: !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawUrl),
  });
  const targetUrl = browserUrl(resolvedUrl, chromeHost);
  const log = defaultLog(`record-${id.replace(/\//g, "-")}`);
  return { id, chromeHost, engine, resolvedUrl, targetUrl, log };
}

export async function handleRecord(input: PlaybookInput): Promise<PlaybookResult> {
  const { id, chromeHost, engine, resolvedUrl, targetUrl, log } = prepareRecordingTarget(input);
  const { startRecording } = await import("../record.ts");
  const maxMinutes = input.max_minutes && input.max_minutes > 0 ? input.max_minutes : DEFAULT_RECORD_MAX_MINUTES;
  const deadline = performance.now() + maxMinutes * 60_000;

  let stopSignal = false;
  const controller = new AbortController();
  const onStop = () => {
    stopSignal = true;
    controller.abort(new CliExit("Recording aborted by shutdown"));
  };
  const unregisterAbort = registerInteractiveAbort(onStop);
  process.on("SIGINT", onStop);
  process.on("SIGTERM", onStop);

  const recorder = new Recorder(log);
  let chromeState: session.State | null = null;
  let counts: Record<string, number> = {};
  try {
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.profile ?? null,
      engine,
      signal: controller.signal,
    });
    if (stopSignal) throw new CliExit("Recording aborted by MCP shutdown");
    const browser = await attachRecorder(chromeState);
    try {
      recorder.event("record_start", {
        name: id,
        url: safeUrl(resolvedUrl) ?? resolvedUrl,
        scope: input.scope ?? "project",
        chrome: browser.version,
        chrome_host: chromeHost,
        session: input.profile ? "profile" : "new",
        git: gitState(),
        started_at: new Date().toISOString(),
      });
      const rec = await startRecording(browser, targetUrl, recorder);
      counts = await rec.wait(() => stopSignal || performance.now() >= deadline);
      recorder.event("record_end", { counts });
    } finally {
      await browser.close().catch(() => {});
    }
  } finally {
    unregisterAbort();
    process.off("SIGINT", onStop);
    process.off("SIGTERM", onStop);
    recorder.close();
    if (chromeState) await session.stopChrome(chromeState).catch(() => {});
  }

  const { summary, saved } = distillRecordedOutput(id, log, counts, input, Boolean(input.save));
  const warn = counts.unsupported ? "WARNING: recording contains unsupported operations (marked [person]). " : "";
  const note = saved
    ? `${warn}Saved draft playbook "${saved.id}" to ${saved.path} from recording (${log}).`
    : `${warn}Recording finished (${log}). Convert it into a draft playbook with browser_playbook(action: "save", id: "${id}", from_log: "${log}")`;

  return {
    action: "record",
    record_log: log,
    counts,
    ...(summary ? { distill_summary: summary } : {}),
    ...(saved ? { playbook: saved } : {}),
    note,
  };
}

export async function handleRecordStart(input: PlaybookInput): Promise<PlaybookResult> {
  if (!isPersistentMode()) {
    throw new CliExit("`record_start` requires persistent MCP mode. Use action `record`.");
  }
  const { id, chromeHost, engine, resolvedUrl, targetUrl, log } = prepareRecordingTarget(input);
  if (activeRecordings.has(id) || pendingRecordings.has(id)) {
    throw new CliExit(`Recording already active for "${id}". Stop it with \`record_stop\` first.`);
  }
  const { startRecording } = await import("../record.ts");
  const maxMinutes = input.max_minutes && input.max_minutes > 0 ? input.max_minutes : DEFAULT_RECORD_MAX_MINUTES;
  const deadline = performance.now() + maxMinutes * 60_000;

  let aborted = false;
  const controller = new AbortController();
  let chromeState: session.State | null = null;
  let chromeStopPromise: Promise<void> | null = null;
  const stopChromeOnce = () => {
    if (!chromeState) return Promise.resolve();
    const target = chromeState;
    chromeStopPromise ??= session.stopChrome(target).catch(() => {});
    return chromeStopPromise;
  };
  let browser: Browser | null = null;
  let browserClosePromise: Promise<void> | null = null;
  const closeBrowserOnce = () => {
    if (!browser) return Promise.resolve();
    const target = browser;
    browserClosePromise ??= target.close().catch(() => {});
    return browserClosePromise;
  };
  let recorder: Recorder | null = null;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  pendingRecordings.set(id, {
    abort: async () => {
      aborted = true;
      controller.abort(new CliExit("Recording startup aborted by MCP shutdown"));
      await closeBrowserOnce();
      await stopChromeOnce();
    },
    done,
  });

  try {
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    recorder = new Recorder(log);
    chromeState = await deps.startChrome({
      headed: true,
      profile: input.profile ?? null,
      engine,
      signal: controller.signal,
    });
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    browser = await attachRecorder(chromeState);
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    recorder.event("record_start", {
      name: id,
      url: safeUrl(resolvedUrl) ?? resolvedUrl,
      scope: input.scope ?? "project",
      chrome: browser.version,
      chrome_host: chromeHost,
      session: input.profile ? "profile" : "new",
      git: gitState(),
      started_at: new Date().toISOString(),
    });
    const rec = await startRecording(browser, targetUrl, recorder);
    if (aborted) throw new CliExit("Recording startup aborted by MCP shutdown");
    const activeRecorder = recorder;
    const entry: ActiveRecording = {
      id,
      log,
      title: input.title,
      facts: input.facts,
      mode: input.mode,
      scope: input.scope,
      allowed_domains: input.allowed_domains,
      viewport: input.viewport,
      focus: input.focus,
      skip: input.skip,
      counts: rec.counts,
      stopRequested: false,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      try {
        await rec.wait(() => entry.stopRequested || performance.now() >= deadline);
        activeRecorder.event("record_end", { counts: entry.counts });
      } finally {
        await closeBrowserOnce();
        await stopChromeOnce();
        activeRecorder.close();
      }
    })();
    pendingRecordings.delete(id);
    activeRecordings.set(id, entry);
  } catch (error) {
    await closeBrowserOnce();
    recorder?.close();
    await stopChromeOnce();
    throw error;
  } finally {
    pendingRecordings.delete(id);
    resolveDone();
  }

  return {
    action: "record_start",
    record_log: log,
    note: `Recording started in Chrome (${log}). Ask the user to operate the browser, then call browser_playbook(action="record_stop", id="${id}").`,
  };
}

export async function handleRecordStop(input: PlaybookInput): Promise<PlaybookResult> {
  if (!activeRecordings.size) {
    throw new CliExit("No active recording found. Start one with `record_start`.");
  }
  const id = input.id
    ? validatePlaybookId(input.id)
    : activeRecordings.size === 1
      ? ([...activeRecordings.keys()][0] as string)
      : (() => {
          throw new CliExit("Multiple recordings are active; specify `id` for `record_stop`.");
        })();
  const entry = activeRecordings.get(id);
  if (!entry) throw new CliExit(`No active recording found for "${id}".`);

  entry.stopRequested = true;
  await entry.done;
  activeRecordings.delete(id);

  const mergedInput: PlaybookInput = {
    ...input,
    id,
    title: input.title ?? entry.title,
    facts: input.facts ?? entry.facts,
    mode: input.mode ?? entry.mode,
    scope: input.scope ?? entry.scope,
    allowed_domains: input.allowed_domains ?? entry.allowed_domains,
    viewport: input.viewport ?? entry.viewport,
    focus: input.focus ?? entry.focus,
    skip: input.skip ?? entry.skip,
  };
  const autoSave = input.save !== false;
  const { summary, saved, save_error } = distillRecordedOutput(id, entry.log, entry.counts, mergedInput, autoSave);
  const warn = entry.counts.unsupported ? "WARNING: recording contains unsupported operations (marked [person]). " : "";
  const note = saved
    ? `${warn}Recording stopped and saved draft playbook "${saved.id}" (${saved.path}).`
    : save_error
      ? `${warn}Recording stopped (${entry.log}), but the draft was not saved: ${save_error}`
      : `${warn}Recording stopped (${entry.log}).`;

  return {
    action: "record_stop",
    record_log: entry.log,
    counts: entry.counts,
    ...(summary ? { distill_summary: summary } : {}),
    ...(saved ? { playbook: saved } : {}),
    note,
  };
}

export async function stopAllActiveRecordings(): Promise<boolean> {
  const entries = [...activeRecordings.values()];
  activeRecordings.clear();
  const pending = [...pendingRecordings.values()];
  if (entries.length === 0 && pending.length === 0) return false;
  await Promise.allSettled([
    ...entries.map((entry) => {
      entry.stopRequested = true;
      return Promise.race([entry.done, sleep(1500)]);
    }),
    ...pending.map(async (p) => {
      await p.abort();
      await Promise.race([p.done, sleep(1500)]);
    }),
  ]);
  return true;
}
