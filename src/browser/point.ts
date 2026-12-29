/** Inspects the DOM element at viewport coordinates (x, y) to enforce read-only guards on visual box clicks. */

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
    const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
    if (!el) return null;
    const tag = (el.tagName || "").toLowerCase();
    const role = (el.getAttribute && el.getAttribute("role")) || "";
    const label = ((el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"))) || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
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
