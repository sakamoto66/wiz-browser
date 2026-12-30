/** Connects to a browser over CDP, closing tabs that never loaded when they block it. */

import { type Browser, chromium, errors } from "playwright-core";
import type { OpenOptions } from "./types.ts";

/** How long a connection may take, which is also how long a tab may take to load before it can be closed. */
const CONNECT_MS = 30_000;
const ENDPOINT_MS = 5000;

type Endpoint = NonNullable<OpenOptions["endpoint"]>;

/** The browser's own WebSocket: the address itself, or what its /json/version names. */
export async function socketUrl(endpoint: Endpoint): Promise<string> {
  if (/^wss?:/.test(endpoint.url)) return endpoint.url;
  const version = new URL(endpoint.url);
  version.pathname = `${version.pathname.replace(/\/$/, "")}/json/version`;
  const answered = await fetch(version, { headers: endpoint.headers, signal: AbortSignal.timeout(ENDPOINT_MS) });
  return ((await answered.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
}

/**
 * Closes the page targets with no URL: those whose first document never arrived. A loaded tab, a blank one included,
 * has a URL, so it is left alone. Plain CDP, which every address speaks, and no page is attached to, so a stuck one
 * holds nothing up. Returns how many were closed.
 */
async function closeUnloadedTabs(endpoint: Endpoint): Promise<number> {
  const socket = new WebSocket(await socketUrl(endpoint), { headers: endpoint.headers } as never);
  const waiting = new Map<number, (result: unknown) => void>();
  socket.onmessage = (event) => {
    const { id, result } = JSON.parse(String(event.data)) as { id?: number; result?: unknown };
    waiting.get(id ?? -1)?.(result);
  };
  const late = AbortSignal.timeout(ENDPOINT_MS);
  const failed = new Promise<never>((_resolve, reject) => {
    socket.onerror = () => reject(new Error("CDP connection failed"));
    late.onabort = () => reject(new Error("CDP did not answer"));
  });
  failed.catch(() => {});
  let sent = 0;
  const send = <T>(method: string, params: object = {}) => {
    const answer = new Promise<unknown>((resolve) => waiting.set(++sent, resolve));
    socket.send(JSON.stringify({ id: sent, method, params }));
    return Promise.race([answer, failed]) as Promise<T>;
  };
  try {
    await Promise.race([new Promise((resolve) => (socket.onopen = resolve)), failed]);
    const found = await send<{ targetInfos: { targetId: string; type: string; url: string }[] }>("Target.getTargets");
    let closed = 0;
    for (const { targetId, type, url } of found.targetInfos) {
      if (type !== "page" || url !== "") continue;
      if (await send("Target.closeTarget", { targetId })) closed += 1;
    }
    return closed;
  } finally {
    socket.close();
  }
}

/**
 * Asks the browser to close over plain CDP. Unlike a Playwright connection this answers even while a tab
 * never loads, so a stuck tab cannot keep the browser alive past the session's end. False when unanswered.
 */
export async function closeBrowserViaCdp(endpoint: Endpoint): Promise<boolean> {
  let socket: WebSocket;
  try {
    socket = new WebSocket(await socketUrl(endpoint), { headers: endpoint.headers } as never);
  } catch {
    return false;
  }
  try {
    return await new Promise<boolean>((resolve) => {
      const done = (value: boolean) => {
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => done(false), 5000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Browser.close", params: {} }));
      socket.onmessage = (event) => {
        try {
          if ((JSON.parse(String(event.data)) as { id?: number }).id === 1) done(true);
        } catch {
          // Not a reply to this call.
        }
      };
      socket.onerror = () => done(false);
      socket.onclose = () => done(true); // The browser went away: that was the point.
    });
  } finally {
    socket.close();
  }
}

/** Playwright's error names the address it tried. Edited in place, so the error keeps its class. */
function withoutAddress(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const hide = (text: string) => text.replace(/\b(?:https?|wss?):\/\/[^\s"']+/g, "<cdp address>");
  const stack = error.stack;
  error.message = hide(error.message);
  if (stack) error.stack = hide(stack);
  return error;
}

/**
 * Playwright's connection waits until every tab has its first document, so a tab that gets none (no answer, a 204)
 * times it out. With onClosed, such tabs are then closed and the connection is made once more. Only the connection is
 * made again: no command has done anything in the browser yet. No message here carries the address: it may hold a key.
 */
export async function connectCdp(
  endpoint: Endpoint,
  onClosed?: (count: number) => void,
  isLocal = false,
): Promise<Browser> {
  const timeout = endpoint.timeout ?? CONNECT_MS;
  const connect = () =>
    chromium
      .connectOverCDP(endpoint.url, { headers: endpoint.headers, isLocal, timeout })
      .catch((error) => Promise.reject(withoutAddress(error)));
  try {
    return await connect();
  } catch (error) {
    if (!onClosed || !(error instanceof errors.TimeoutError)) throw error;
    const closed = await closeUnloadedTabs(endpoint).catch(() => 0);
    if (closed === 0) throw error;
    onClosed(closed);
    return await connect();
  }
}
