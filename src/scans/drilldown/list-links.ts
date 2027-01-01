/** The page script that reads a list's rows and their links. */

import { ITEMS } from "../../browser/scripts/items.ts";

export function listLinksExpression(linkText: string | null): string {
  const fn = (wanted: string | null, items: Element[]) => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    // biome-ignore lint/performance/useDomNodeTextContent: only rendered text is wanted, skipping inline style and script tags.
    const textOf = (el: Element) => norm(String((el as HTMLElement).innerText || ""));
    const wantedLow = wanted ? wanted.toLowerCase() : null;
    const isVisible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const skipChrome = (el: Element) => Boolean(el.closest("nav,header,footer,[role='navigation']"));
    const rowSelectors = "tbody tr, table tr, [role='row'], main li, article";
    const eligible = (el: Element) => !skipChrome(el) && isVisible(el) && !el.querySelector("table");
    const isHeader = (el: Element) =>
      Boolean(el.closest("thead")) ||
      Boolean(el.querySelector("th,[role='columnheader']") && !el.querySelector("td,[role='cell'],[role='gridcell']"));
    const usableLinks = (root: Element) =>
      [...root.querySelectorAll<HTMLAnchorElement>("a[href]")].filter((a) => {
        if (!isVisible(a) || skipChrome(a)) return false;
        const raw = a.getAttribute("href") ?? "";
        if (!raw || raw.startsWith("#") || raw.toLowerCase().startsWith("javascript:")) return false;
        if (!wantedLow) return true;
        const txt = norm(textOf(a) || a.getAttribute("aria-label") || a.getAttribute("title") || "");
        return txt.toLowerCase().includes(wantedLow);
      });
    // Repeated items (as compare and collect read them) come first, so that cards built of divs are rows. The fixed
    // selectors add the rows of lists too short to repeat, where they do not overlap one of those items.
    const repeated = items.filter((el) => eligible(el) && usableLinks(el).length > 0);
    const listed = [...document.querySelectorAll(rowSelectors)].filter(
      (el) => eligible(el) && !isHeader(el) && !repeated.some((item) => item.contains(el) || el.contains(item)),
    );
    const containers = [...repeated, ...listed].sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    );
    const nameOf = (a: Element) =>
      norm(
        textOf(a) ||
          a.getAttribute("aria-label") ||
          a.getAttribute("title") ||
          a.querySelector("img[alt]")?.getAttribute("alt") ||
          "",
      );
    const position = (el: Element, root: Element) => {
      const path: string[] = [];
      for (let e: Element | null = el; e && e !== root; e = e.parentElement) {
        let n = 1;
        for (let s = e.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === e.tagName) n += 1;
        path.unshift(`${e.tagName.toLowerCase()}:${n}`);
      }
      return path.join(">");
    };
    const listOf = (row: Element) =>
      [row.parentElement?.parentElement, row.parentElement, row]
        .map((e, i) => (e ? `${e.tagName}.${i < 2 ? (e.getAttribute("class") ?? "") : ""}` : ""))
        .join(">");
    const results: {
      row: string;
      list: string;
      bare: boolean;
      side?: true;
      links: { href: string; name: string; at: string }[];
    }[] = [];
    // A side column holds menus and "you may also like" lists: links, but not the items of the page's list.
    const inSideColumn = (el: Element) => Boolean(el.closest("aside,[role='complementary'],.sidebar"));
    for (const root of containers) {
      const links = usableLinks(root)
        .filter((a) => a.href)
        .map((a) => ({ href: a.href, name: nameOf(a), at: position(a, root) }));
      const row = textOf(root).slice(0, 320);
      if (!row || !links.length) continue;
      const side = inSideColumn(root) ? { side: true as const } : {};
      results.push({ row, list: listOf(root), bare: false, ...side, links });
    }
    // Rows in the same sequence as linked rows but carrying no link: reported so the caller can
    // count them as read-but-unopenable instead of dropping them silently.
    const linkedLists = new Set(results.filter((r) => !r.side).map((r) => r.list));
    for (const root of containers) {
      if (results.some((r) => r.row === textOf(root).slice(0, 320) && r.list === listOf(root))) continue;
      if (usableLinks(root).length || inSideColumn(root)) continue;
      if (!linkedLists.has(listOf(root))) continue;
      const row = textOf(root).slice(0, 320);
      if (!row) continue;
      results.push({ row, list: listOf(root), bare: false, links: [] });
    }
    if (!results.length) {
      for (const a of usableLinks(document.documentElement)) {
        if (!a.href) continue;
        const name = nameOf(a);
        results.push({ row: name || a.href, list: "", bare: true, links: [{ href: a.href, name, at: "" }] });
      }
    }
    return results;
  };
  return `(${fn.toString()})(${JSON.stringify(linkText)}, ${ITEMS}())`;
}
