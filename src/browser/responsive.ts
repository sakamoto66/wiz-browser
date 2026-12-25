/** Whether the browser still answers a CDP round trip, so a page close can be told apart from a dead browser. */

import type { CDPSession, Browser as PlaywrightBrowser } from "playwright-core";

/**
 * `stopped` says whether this Browser is closing or its connection has dropped. The probe gives up after 200 ms.
 */
export async function isBrowserResponsive(browser: PlaywrightBrowser, stopped: () => boolean): Promise<boolean> {
  if (stopped() || !browser?.isConnected()) return false;
  if (typeof browser.newBrowserCDPSession !== "function") return true;
  let cdp: CDPSession | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const probe = (async () => {
      const session = await browser.newBrowserCDPSession();
      if (timedOut) {
        await session.detach().catch(() => {});
        return;
      }
      cdp = session;
      await session.send("Browser.getVersion");
    })();
    probe.catch(() => {});
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("CDP probe timed out"));
      }, 200);
      timer.unref();
    });
    await Promise.race([probe, timeout]);
    return !stopped() && Boolean(browser?.isConnected());
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
    await cdp?.detach().catch(() => {});
  }
}
