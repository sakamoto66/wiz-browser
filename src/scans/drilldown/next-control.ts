/** The page script that finds the control for the next part of a list: a next-page link or a load-more button. */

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
