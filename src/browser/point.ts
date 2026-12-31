/**
 * Inspects the DOM element at viewport coordinates (x, y) to enforce read-only guards on visual box clicks. It is looked
 * for inside open shadow roots and frames of the same origin; a frame of another origin is reported as the frame.
 */

export interface PointInfo {
  tag: string;
  role: string;
  label: string;
  change: "form" | "control" | null;
  isPassword?: boolean;
}

export async function inspectPoint(
  evaluate: (expression: string) => Promise<unknown>,
  x: number,
  y: number,
): Promise<PointInfo | null> {
  const expr = `(() => {
    let x = ${Math.round(x)}, y = ${Math.round(y)}, el = document.elementFromPoint(x, y);
    while (el) {
      let root = el.shadowRoot;
      if (/^I?FRAME$/.test(el.tagName) && el.offsetWidth && el.offsetHeight) {
        try { root = el.contentDocument; } catch (e) { root = null; }
        const r = el.getBoundingClientRect(), s = getComputedStyle(el);
        const inX = (x - r.x) * el.offsetWidth / r.width - el.clientLeft - (parseFloat(s.paddingLeft) || 0);
        const inY = (y - r.y) * el.offsetHeight / r.height - el.clientTop - (parseFloat(s.paddingTop) || 0);
        if (root) [x, y] = [inX, inY];
      }
      const inner = root && root.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el) return null;
    const tag = (el.tagName || "").toLowerCase();
    const role = (el.getAttribute && el.getAttribute("role")) || "";
    // An icon or a word inside a button is that button, by the name the observation gives it.
    const lab = el.ownerDocument.defaultView.__browserLab;
    const control = lab && lab.describe ? lab.describe(el) : null;
    const ownLabel = ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    // Without a name it is called after its role, which says less than what was asked for.
    const named = control && control.role !== "clickable" && control.label !== control.role;
    const label = (named && control.label) || ownLabel;
    const form = el.closest && el.closest("form");
    const rawMethod = form ? (el.getAttribute && el.getAttribute("formmethod")) || form.getAttribute("method") : null;
    const type = String(el.getAttribute && el.getAttribute("type") || "").toLowerCase();
    const autocomplete = String((el.getAttribute && el.getAttribute("autocomplete")) || "").toLowerCase();
    const isPassword = (tag === "input" && type === "password") || autocomplete.includes("password");
    const isSubmit = tag === "button" && type !== "button" && type !== "reset" || (tag === "input" && (type === "submit" || type === "image"));
    let change = null;
    if (form && isSubmit) {
      if (rawMethod) {
        if (String(rawMethod).toLowerCase() !== "get") change = "form";
      } else {
        const hasAction = Boolean((el.getAttribute && el.getAttribute("formaction")) || form.getAttribute("action"));
        const isSearch = Boolean(
          form.matches("[role='search'],search") ||
            form.closest("[role='search'],search") ||
            form.querySelector('input[type="search"]'),
        );
        if (!(hasAction && !form.hasAttribute("onsubmit")) && !isSearch) change = "form";
      }
    } else if (!form && (tag === "button" || role === "button")) {
      change = "control";
    }
    return { tag, role, label, change, isPassword };
  })()`;
  return (await evaluate(expr)) as PointInfo | null;
}
