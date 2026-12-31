/**
 * A browser that runs somewhere else, at a `url`, or made for each session by an HTTP API (`session`) that also ends
 * it. Nothing runs locally, so the state has no pid and no folder.
 */

import type { DownloadStaging } from "../browser/downloads.ts";
import { Browser, DEFAULT_VIEWPORT } from "../browser/index.ts";
import { SessionError } from "../core/errors.ts";
import type { State } from "../storage/state.ts";
import { attachServed, untilServing } from "./attach.ts";
import { browserEnv, expand, expandAll, type RemoteDef } from "./config.ts";
import { validateEndpointUrl } from "./endpoint.ts";
import { type Engine, rejectWindowAndProfile, type StartOptions } from "./types.ts";

/** The address and headers of a `url` definition. */
function remoteEndpoint(def: RemoteDef, label: string): { url: string; headers: Record<string, string> } {
  const env = browserEnv(def);
  return { url: validateEndpointUrl(expand(def.url ?? "", env), label), headers: expandAll(def.headers, env) };
}

/** The headers of a connection to a session the API made. Built on each use, so a key is never saved. */
function headers(def: RemoteDef): Record<string, string> {
  return expandAll(def.headers, browserEnv(def));
}

/** No message here carries the URL or a header: they may hold a key. */
async function createSession(
  name: string,
  def: RemoteDef & { session: NonNullable<RemoteDef["session"]> },
  signal: AbortSignal,
  aborted: () => boolean,
): Promise<{ url: string; id: string }> {
  const { create, url_from, id_from } = def.session;
  const env = browserEnv(def);
  const url = expand(create.url, env);
  const sent = {
    ...expandAll(create.headers ?? def.headers, env),
    ...(create.body === undefined ? {} : { "content-type": "application/json" }),
  };
  let response: Response;
  try {
    response = await fetch(url, {
      method: create.method ?? "POST",
      headers: sent,
      ...(create.body === undefined ? {} : { body: JSON.stringify(create.body) }),
      signal,
    });
  } catch {
    if (aborted()) throw new SessionError(`${name} startup aborted`);
    throw new SessionError(`${name} did not start: the API could not be reached`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const after = response.headers.get("retry-after");
    const wait = response.status === 429 ? ` Wait${after ? ` ${after} seconds` : ""} and try again.` : "";
    throw new SessionError(`${name} did not start: the API answered ${response.status}.${wait}`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  const cdp = body?.[url_from];
  const id = id_from ? body?.[id_from] : "";
  if (typeof cdp !== "string" || typeof id !== "string") {
    throw new SessionError(`${name} did not start: the API gave no session`);
  }
  return { url: validateEndpointUrl(cdp, name), id };
}

/** Failing to end the session is not an error: it closes by itself when idle. */
async function deleteSession(def: RemoteDef, sessionId: string): Promise<void> {
  const request = def.session?.delete;
  if (!request) return;
  try {
    const env = browserEnv(def);
    const response = await fetch(expand(request.url, env).replaceAll("{session_id}", encodeURIComponent(sessionId)), {
      method: request.method ?? "DELETE",
      headers: expandAll(request.headers ?? def.headers, env),
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
  } catch {
    // Gone already, or the key is not set here: it closes after its idle time.
  }
}

/** Where the browser saves before the files are read back, if the session wants downloads. */
function stagingOf(def: RemoteDef, state: State): DownloadStaging | null {
  if (!state.download_dir || !def.remote_tmp_dir) return null;
  return { there: expand(def.remote_tmp_dir, browserEnv(def)) };
}

export function remoteEngine(name: string, def: RemoteDef): Engine {
  return {
    id: name,
    label: name,
    capabilities: {
      files: false,
      downloads: Boolean(def.remote_tmp_dir),
      allowedDomains: false,
      sharedContext: !def.session && !def.compat,
    },
    async start(options: StartOptions): Promise<State> {
      rejectWindowAndProfile(name, options);
      if (options.signal?.aborted) throw new SessionError(`${name} startup aborted`);
      const viewport = options.viewport ?? DEFAULT_VIEWPORT;
      const startupMs = Math.max(options.startupMs, def.startup_ms ?? 0);
      const { session } = def;
      const state = {
        profile: "",
        saved_profile: null,
        chrome: "linux",
        engine: name,
        browser: def,
        headed: false,
        viewport: { width: viewport.width, height: viewport.height },
      };
      if (!session) {
        await untilServing(name, remoteEndpoint(def, name), { startupMs, signal: options.signal });
        return state;
      }
      const timeout = AbortSignal.timeout(startupMs);
      const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
      const made = await createSession(name, { ...def, session }, signal, () => Boolean(options.signal?.aborted));
      return { ...state, session_id: made.id, cdp: made.url };
    },
    async stop(state: State): Promise<void> {
      if (def.session) await deleteSession(def, state.session_id);
    },
    async attach(state, url, view, onStuckTabsClosed, onPageClosed, sessionId, _rememberTab, sharedContext) {
      if (!def.session) {
        return attachServed(
          {
            address: remoteEndpoint(def, name),
            shared: true,
            compat: def.compat ?? false,
            dedupe: def.dedupe_targets ?? false,
            sameHost: false,
            downloadStaging: stagingOf(def, state),
          },
          { state, url, view, onStuckTabsClosed, onPageClosed, sessionId, sharedContext },
        );
      }
      const connect = headers(def);
      return await Browser.open(url, {
        endpoint: { url: state.cdp, headers: connect },
        view,
        viewport: state.viewport ?? null,
        har: state.har?.path ?? null,
        harSkipStatic: Boolean(state.har?.skipStatic),
        downloadDir: state.download_dir ?? null,
        downloadStaging: stagingOf(def, state),
        sessionId,
        onStuckTabsClosed,
        onPageClosed,
      });
    },
  };
}
