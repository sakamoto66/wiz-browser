/** The page script that finds the control for the next part of a list: a next-page link or a load-more button. */

import type { Driver } from "../../browser/driver.ts";
import { hostAllowed } from "../../core/hosts.ts";
import type { Page } from "../../core/types.ts";

export interface NextControl {
  name: string;
  /** The page the control links to, or null for one that only a press would work. */
  href: string | null;
}

export function nextControlExpression(): string {
  const fn = () => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const visible = (el: Element) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    // A bare "Next" also turns a carousel, so it counts only inside a pager.
    const named = /^((next page|page next|load more|show more)\b|次のページ|もっと見る)/i;
    const inPager = /^(next\b|次|›|»|>)/i;
    let more: { name: string; href: null } | null = null;
    for (const el of document.querySelectorAll('a,button,[role="button"]')) {
      if (!visible(el) || el.matches(':disabled,[aria-disabled="true"],.disabled')) continue;
      // biome-ignore lint/performance/useDomNodeTextContent: the name as shown, without hidden script or style text.
      const shown = (el as HTMLElement).innerText;
      const name = norm(shown || el.getAttribute("aria-label") || el.getAttribute("title") || "");
      const pager = el.closest('.pager,.pagination,[class*="pagination"],[aria-label*="pagination" i]');
      if (el.getAttribute("rel") === "next" || named.test(name) || (pager && inPager.test(name))) {
        const link = el instanceof HTMLAnchorElement && !/^(#|javascript:)/i.test(el.getAttribute("href") ?? "#");
        // A link named もっと見る often opens another list, so it is reported but not followed.
        if (!name.startsWith("もっと見る")) return { name: name || "next", href: link ? el.href : null };
        more ??= { name, href: null };
      }
    }
    return more;
  };
  return `(${fn.toString()})()`;
}

/** Validates that a detail href stays within the same origin (or configured allowed_domains) and safe schemes. */
export function isAllowedDetailUrl(href: string, listUrl: string, allowedDomains?: string[] | null): boolean {
  let target: URL;
  let base: URL;
  try {
    base = new URL(listUrl);
    target = new URL(href, base);
  } catch {
    return false;
  }
  if (!["http:", "https:", "file:"].includes(target.protocol)) return false;
  if (target.protocol !== base.protocol) return false;
  if (allowedDomains?.length) return hostAllowed(target.href, allowedDomains);
  if (target.protocol === "file:") return true;
  return target.origin === base.origin;
}

export const nextControl = async (browser: Driver): Promise<NextControl | null> => {
  const found = (await browser.evaluate(nextControlExpression())) as NextControl | null;
  return typeof found?.name === "string" ? found : null;
};

/** Opens the page a next-page link leads to, by GET: nothing is pressed. Null when there is no such link to follow. */
export async function followNext(
  browser: Driver,
  listUrl: string,
  opened: Set<string>,
  allowedDomains?: string[] | null,
): Promise<Page | null> {
  const href = typeof browser.goto === "function" ? (await nextControl(browser))?.href : null;
  if (!href || opened.has(href) || !isAllowedDetailUrl(href, listUrl, allowedDomains)) return null;
  opened.add(href);
  await browser.goto?.(href);
  return await browser.observe();
}
