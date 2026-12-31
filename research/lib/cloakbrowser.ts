// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} is browsers.json syntax.
/** CloakBrowser in Docker, for research batches: its constants and the wait for a license seat. */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SessionError } from "../../src/core/errors.ts";
import { sleepAbortable } from "../../src/core/format.ts";
import { registerBrowser } from "../../src/engines/config.ts";
import { lockAbandoned } from "./lock.ts";

const SESSION_COUNT_URL = "https://cloakbrowser.dev/api/license/session/count";
export const CLOAKBROWSER_IMAGE = "cloakhq/cloakbrowser";
export const CLOAKBROWSER_PORT = 9222;
export const CLOAKBROWSER_DEFAULT_DOCKER_ARGS = [
  "--shm-size=1g",
  "-v",
  "wiz-browser-cloakbrowser-cache:/root/.cloakbrowser",
];
export const GRACEFUL_STOP_SECONDS = 12;
const DEFAULT_SEAT_WAIT_MS = 300_000;
const SEAT_POLL_MS = 5_000;
const START_LOCK_POLL_MS = 500;
const READY_POLL_MS = 250;
export const MIN_STARTUP_MS = 60_000;

/** Host probes replaced in unit tests so CloakBrowser seat waiting never hits the network. */
export const cloakbrowserProbes = {
  async querySeats(licenseKey: string, signal?: AbortSignal): Promise<{ active: number; limit: number } | null> {
    if (process.env.VITEST) return null;
    try {
      const timeoutSignal = AbortSignal.timeout(10_000);
      const response = await fetch(SESSION_COUNT_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ license_key: licenseKey }),
        signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { active?: unknown; limit?: unknown };
      if (typeof body.active !== "number" || typeof body.limit !== "number") return null;
      return { active: body.active, limit: body.limit };
    } catch {
      return null;
    }
  },
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return sleepAbortable(ms, signal);
  },
  now(): number {
    return Date.now();
  },
  jitterMs(): number {
    return Math.floor(Math.random() * 1000);
  },
  async waitForReady(url: string, timeoutMs: number): Promise<void> {
    const deadline = cloakbrowserProbes.now() + timeoutMs;
    for (;;) {
      const remaining = Math.ceil(deadline - cloakbrowserProbes.now());
      if (remaining > 0) {
        try {
          const response = await fetch(`${url}/json/version`, {
            signal: AbortSignal.timeout(Math.min(5_000, remaining)),
          });
          if (response.ok) return;
        } catch {
          // Container is still starting up.
        }
      }
      if (cloakbrowserProbes.now() >= deadline) {
        throw new SessionError("CloakBrowser (Docker) did not start");
      }
      await cloakbrowserProbes.sleep(READY_POLL_MS);
    }
  },
  async withStartLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (process.env.VITEST) return fn();
    const lockDir = join(homedir(), ".wiz-browser", "state");
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockPath = join(lockDir, "cloakbrowser-start.lock");
    const deadline = cloakbrowserProbes.now() + seatWaitMs() + 120_000;
    for (;;) {
      if (signal?.aborted) throw new SessionError("CloakBrowser (Docker) startup aborted");
      try {
        writeFileSync(lockPath, String(process.pid), { flag: "wx" });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (lockAbandoned(lockPath)) {
          rmSync(lockPath, { force: true });
          continue;
        }
        if (cloakbrowserProbes.now() >= deadline) {
          throw new SessionError("CloakBrowser (Docker) timed out waiting for another local start to finish");
        }
        await cloakbrowserProbes.sleep(START_LOCK_POLL_MS, signal);
      }
    }
    try {
      return await fn();
    } finally {
      rmSync(lockPath, { force: true });
    }
  },
};

function seatWaitMs(): number {
  const raw = process.env.WIZ_BROWSER_CLOAKBROWSER_SEAT_WAIT_MS?.trim();
  if (!raw) return DEFAULT_SEAT_WAIT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : DEFAULT_SEAT_WAIT_MS;
}

/**
 * Waits until a CloakBrowser license seat is available, or throws a SessionError on timeout.
 * Returns `true` if a seat was initially full and subsequently freed; `false` if no wait occurred.
 */
export async function waitForAvailableSeat(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) throw new SessionError("CloakBrowser (Docker) startup aborted");
  const key = process.env.CLOAKBROWSER_LICENSE_KEY?.trim();
  const waitMs = seatWaitMs();
  if (!key || waitMs <= 0) return false;

  let seats = await cloakbrowserProbes.querySeats(key, signal);
  if (signal?.aborted) throw new SessionError("CloakBrowser (Docker) startup aborted");
  if (!seats || seats.active < seats.limit) return false;

  let lastSeats = seats;
  process.stderr.write(
    `CloakBrowser (Docker): session limit reached (${seats.active}/${seats.limit}); waiting up to ${Math.round(waitMs / 1000)}s for a free seat...\n`,
  );

  const deadline = cloakbrowserProbes.now() + waitMs;
  while (cloakbrowserProbes.now() < deadline && !signal?.aborted) {
    const remaining = Math.max(0, deadline - cloakbrowserProbes.now());
    const delay = Math.min(SEAT_POLL_MS + cloakbrowserProbes.jitterMs(), remaining);
    if (delay > 0) await cloakbrowserProbes.sleep(delay, signal);
    if (signal?.aborted) throw new SessionError("CloakBrowser (Docker) startup aborted");
    seats = await cloakbrowserProbes.querySeats(key, signal);
    if (seats) {
      lastSeats = seats;
      if (seats.active < seats.limit) return true;
    }
  }
  if (signal?.aborted) throw new SessionError("CloakBrowser (Docker) startup aborted");

  throw new SessionError(
    `CloakBrowser (Docker) session limit reached (${lastSeats.active}/${lastSeats.limit}); no seat freed within ${Math.round(waitMs / 1000)}s`,
  );
}

/** Makes `docker:cloakbrowser` name the container the batch holds, when it passed its address. */
export function registerResearchBrowsers(): void {
  if (!process.env.WIZ_BROWSER_CLOAKBROWSER_URL?.trim()) return;
  registerBrowser("docker:cloakbrowser", { type: "remote", url: "${WIZ_BROWSER_CLOAKBROWSER_URL}" });
}
