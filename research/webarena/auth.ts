/** Pre-authentication strategies (header vs form) run before HAR recording starts. */

import { type BrowserContext, chromium, type Page } from "playwright-core";
import { readStorageState } from "../../src/browser/storage.ts";
import { CliExit } from "../../src/commands/context.ts";
import type { StorageState } from "../../src/storage/auth.ts";
import type * as session from "../../src/storage/session.ts";
import type { AutoLoginTarget } from "./config.ts";

function normalizeLoginUrl(url: string): string {
  return url.split(/[?#]/)[0].replace(/\/+$/, "");
}

async function loginByHeader(page: Page, target: Extract<AutoLoginTarget, { mode: "header" }>): Promise<void> {
  await page.setExtraHTTPHeaders({ [target.header.name]: target.header.value });
  await page.goto(target.url, { waitUntil: "domcontentloaded" });
}

async function loginByForm(page: Page, target: Extract<AutoLoginTarget, { mode: "form" }>): Promise<void> {
  await page.goto(target.loginUrl, { waitUntil: "domcontentloaded" });
  await page.locator(target.userSelector).first().fill(target.user);
  await page.locator(target.passwordSelector).first().fill(target.password);
  const loginNorm = normalizeLoginUrl(target.loginUrl);
  const [postResponse] = await Promise.all([
    page.waitForResponse((res) => res.request().method() === "POST", { timeout: 15_000 }).catch(() => null),
    page.locator(target.submitSelector).first().click(),
  ]);
  await page.waitForLoadState("load").catch(() => {});
  if (normalizeLoginUrl(page.url()) === loginNorm) {
    await page
      .waitForURL((url) => normalizeLoginUrl(url.href) !== loginNorm, { waitUntil: "load", timeout: 2_000 })
      .catch(() => {});
  }
  if (
    normalizeLoginUrl(page.url()) === loginNorm &&
    (await page
      .locator(target.passwordSelector)
      .first()
      .isVisible()
      .catch(() => false))
  ) {
    const postStatus = postResponse ? String(postResponse.status()) : "no-response";
    throw new CliExit(
      `Form pre-login failed for ${target.site} at ${target.loginUrl} (post=${postStatus}, final=${normalizeLoginUrl(page.url())})`,
    );
  }
}

function cdpEndpointOf(chromeState: session.State): { url: string; shared: boolean } | null {
  if (chromeState.port) return { url: `http://127.0.0.1:${chromeState.port}`, shared: false };
  const raw = chromeState.browser?.url;
  if (typeof raw === "string" && raw.trim()) return { url: raw.trim(), shared: true };
  return null;
}

/**
 * Authenticates each configured WebArena test-environment site in Chrome BEFORE HAR recording
 * begins, so session cookies are stored while credentials never appear in network.har, CLI
 * arguments, host agent, or Jev.
 *
 * When the browser is a shared endpoint (no per-session port, fresh `newContext()` per session),
 * authentication runs inside an isolated temporary context and returns its `StorageState` in
 * memory so the caller restores it into the session's context before opening the start URL.
 */
export async function preAuthenticate(
  chromeState: session.State,
  targets: AutoLoginTarget[],
): Promise<StorageState | undefined> {
  const endpoint = cdpEndpointOf(chromeState);
  if (!targets.length || !endpoint) return undefined;
  const browser = await chromium.connectOverCDP(endpoint.url);
  let tempContext: BrowserContext | null = null;
  try {
    let context: BrowserContext;
    if (endpoint.shared) {
      tempContext = await browser.newContext();
      context = tempContext;
    } else {
      context = browser.contexts()[0] ?? (await browser.newContext());
    }
    const openTabs: Page[] = [];
    try {
      for (const target of targets) {
        const page = await context.newPage();
        openTabs.push(page);
        if (target.mode === "header") await loginByHeader(page, target);
        else await loginByForm(page, target);
      }
      if (!endpoint.shared) return undefined;
      const state = await readStorageState(context, openTabs);
      return state.cookies.length > 0 || state.origins.length > 0 ? state : undefined;
    } finally {
      for (const page of openTabs) await page.close().catch(() => {});
    }
  } finally {
    if (tempContext) await tempContext.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}
