/**
 * Keeping a run inside its hosts: CDP's Fetch pauses each request, redirect hops included, and a refused one is failed
 * before it is sent. Playwright's route does not see redirect hops.
 */

import type { CDPSession } from "playwright-core";
import { hostAllowed } from "../core/hosts.ts";
import { socketUrl } from "./connect.ts";
import type { OpenOptions } from "./types.ts";

type Endpoint = NonNullable<OpenOptions["endpoint"]>;

export interface ContextGuard {
  close(): void;
}

const GUARDED_TARGET_TYPES = new Set(["page", "iframe"]);

function answerPausedRequest(
  requestId: string,
  resourceType: string,
  url: string,
  allow: () => string[],
): { method: "Fetch.failRequest" | "Fetch.continueRequest"; params: Record<string, string> } {
  const refused = resourceType === "Document" && !hostAllowed(url, allow());
  return refused
    ? { method: "Fetch.failRequest", params: { requestId, errorReason: "BlockedByClient" } }
    : { method: "Fetch.continueRequest", params: { requestId } };
}

/**
 * allowed_domains: document requests outside the hosts are refused, while the session lasts. A Chrome browser session
 * covers every tab and frame, new ones included; Lightpanda's page session covers its one page and the windows that
 * page asks for.
 */
export async function guardDocuments(cdp: CDPSession, allow: () => string[]): Promise<void> {
  cdp.on("Fetch.requestPaused", (paused) => {
    const { method, params } = answerPausedRequest(paused.requestId, paused.resourceType, paused.request.url, allow);
    cdp.send(method, params as never).catch(() => {}); // A request left unanswered stays paused: nothing is sent.
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
}

interface CdpMessage {
  id?: number;
  sessionId?: string;
  method?: string;
  result?: unknown;
  error?: { message?: string };
  params?: {
    sessionId?: string;
    targetInfo?: { targetId?: string; type?: string; browserContextId?: string };
    waitingForDebugger?: boolean;
    requestId?: string;
    resourceType?: string;
    request?: { url?: string };
  };
}

/**
 * Context-scoped allowed_domains for a fresh context on a shared CDP endpoint.
 *
 * Uses a dedicated browser-level CDP WebSocket with `Target.setAutoAttach({ flatten: true, waitForDebuggerOnStart: true })`
 * so `Fetch.enable` is attached only to `page`/`iframe` targets whose `browserContextId` matches this context,
 * while immediately resuming and detaching targets belonging to other contexts.
 */
export async function guardContextDocuments(
  endpoint: Endpoint,
  pageCdp: CDPSession,
  allow: () => string[],
): Promise<ContextGuard> {
  const { targetInfo } = await pageCdp.send("Target.getTargetInfo");
  const contextId = targetInfo.browserContextId;
  const initialTargetId = targetInfo.targetId;
  if (!contextId) {
    throw new Error("Cannot isolate allowed_domains per context: browser did not report browserContextId");
  }

  const ws = new WebSocket(await socketUrl(endpoint), { headers: endpoint.headers } as never);
  let closed = false;
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const guardedSessions = new Set<string>();

  const settlePending = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  let resolveInitial: (() => void) | undefined;
  let rejectInitial: ((error: Error) => void) | undefined;
  const initialReady = new Promise<void>((resolve, reject) => {
    resolveInitial = resolve;
    rejectInitial = reject;
  });

  const markInitialReady = () => {
    resolveInitial?.();
    resolveInitial = undefined;
    rejectInitial = undefined;
  };
  const markInitialFailed = (error: Error) => {
    rejectInitial?.(error);
    resolveInitial = undefined;
    rejectInitial = undefined;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    const error = new Error("Context domain guard closed");
    settlePending(error);
    markInitialFailed(error);
    ws.close();
  };

  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> => {
    if (closed) return Promise.reject(new Error("Context domain guard closed"));
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
      ws.send(JSON.stringify(payload));
    });
  };

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("Failed to connect CDP WebSocket for context domain guard"));
  });

  ws.onerror = () => {
    const error = new Error("CDP WebSocket error in context domain guard");
    settlePending(error);
    markInitialFailed(error);
  };
  ws.onclose = () => {
    const error = new Error("CDP WebSocket closed in context domain guard");
    settlePending(error);
    markInitialFailed(error);
  };

  ws.onmessage = (event) => {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(String(event.data)) as CdpMessage;
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method === "Target.attachedToTarget") {
      const sessionId = msg.params?.sessionId;
      const attached = msg.params?.targetInfo;
      const waiting = Boolean(msg.params?.waitingForDebugger);
      if (!sessionId || !attached) return;
      const isMine =
        attached.browserContextId === contextId &&
        typeof attached.type === "string" &&
        GUARDED_TARGET_TYPES.has(attached.type);
      const isInitial = attached.targetId === initialTargetId;
      void (async () => {
        try {
          if (isMine) {
            guardedSessions.add(sessionId);
            await send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] }, sessionId);
            // Nested auto-attach catches OOPIF child frames created inside this context.
            await send(
              "Target.setAutoAttach",
              { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
              sessionId,
            ).catch(() => {});
          }
          if (waiting) {
            await send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
          }
          if (!isMine) {
            await send("Target.detachFromTarget", { sessionId }).catch(() => {});
          }
          if (isInitial) markInitialReady();
        } catch (error) {
          if (waiting) await send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
          if (isInitial) markInitialFailed(error instanceof Error ? error : new Error(String(error)));
        }
      })();
      return;
    }
    if (msg.method === "Target.detachedFromTarget") {
      if (msg.params?.sessionId) guardedSessions.delete(msg.params.sessionId);
      return;
    }
    if (msg.method === "Fetch.requestPaused" && msg.sessionId && guardedSessions.has(msg.sessionId)) {
      const requestId = msg.params?.requestId;
      const resourceType = msg.params?.resourceType;
      const url = msg.params?.request?.url;
      if (!requestId || !resourceType || typeof url !== "string") return;
      const { method, params } = answerPausedRequest(requestId, resourceType, url, allow);
      send(method, params, msg.sessionId).catch(() => {});
    }
  };

  try {
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    if (initialTargetId) await initialReady;
    else markInitialReady();
    return { close };
  } catch (error) {
    close();
    throw error;
  }
}
