/** The page script that reads a detail page's field names and values. */

export function detailExtractExpression(withText: boolean): string {
  const fn = (wanted: boolean) => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const isVisible = (el: Element): boolean => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const textWithoutControls = (label: Element): string => {
      const clone = label.cloneNode(true) as Element;
      for (const ctrl of clone.querySelectorAll("input,select,textarea")) ctrl.remove();
      return norm(clone.textContent || "");
    };
    const labelFor = (el: HTMLElement): string => {
      const aria = el.getAttribute("aria-label");
      if (aria) return norm(aria);
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) return norm(lbl.textContent || "");
      }
      const parentLabel = el.closest("label");
      if (parentLabel) {
        const t = textWithoutControls(parentLabel);
        if (t) return t;
      }
      const field = el.closest(".field,.admin__field,tr,fieldset");
      const head = field?.querySelector("label,legend,th");
      if (head && !head.contains(el)) {
        const t = norm(head.textContent || "");
        if (t) return t;
      }
      return norm(el.getAttribute("placeholder") || el.getAttribute("name") || "");
    };

    const rawFields: Record<string, string> = {};
    // The element or name that each checkbox field was named after, to tell its other boxes from a namesake field.
    const boxFields = new Map<string, Element | string>();
    const addField = (key: string, value: string, boxField?: Element | string) => {
      const k = norm(key)
        .replace(/[:*]+$/, "")
        .trim();
      const v = norm(value);
      if (!k || !v) return;
      if (!(k in rawFields)) {
        rawFields[k] = v;
        if (boxField !== undefined) boxFields.set(k, boxField);
      } else if (boxField !== undefined && boxFields.get(k) === boxField) {
        rawFields[k] += `, ${v}`;
      }
    };

    /** The field a checked radio or checkbox belongs to: its name and what it was taken from. */
    const groupOf = (el: HTMLInputElement): { source: Element | string; label: string } => {
      const fieldContainer = el.closest(".admin__field,.field,tr");
      const fieldHead = fieldContainer?.querySelector(":scope > label, :scope > .admin__field-label, label, th");
      // A label that wraps a radio or checkbox names that option, not the field. So does one that points to
      // an option with label[for] when the field has several.
      const options = 'input[type="radio"],input[type="checkbox"]';
      const headNamesOption =
        fieldHead?.matches(`label:has(${options})`) ||
        (fieldHead instanceof HTMLLabelElement &&
          Boolean(fieldHead.control?.matches(options)) &&
          (fieldContainer?.querySelectorAll(options).length ?? 0) > 1);
      const head = fieldHead && !headNamesOption && !fieldHead.contains(el) ? fieldHead : null;
      const legend = el.closest("fieldset")?.querySelector("legend");
      const groupSource = head?.textContent ? head : legend?.textContent ? legend : el.name || "Choice";
      const groupText = typeof groupSource === "string" ? groupSource : groupSource.textContent;
      return { source: groupSource, label: norm(groupText || "") || "Choice" };
    };

    /** "2/5 (id)" for a radio whose labels say nothing: its place in its group, in the order it is shown. */
    const radioPosition = (el: HTMLInputElement): string => {
      const group = [
        ...document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(el.name)}"]`),
      ];
      if (group.length <= 1) return "";
      const isDescending = (nums: number[]) => nums.every((n, i) => Number.isFinite(n) && (i === 0 || nums[i - 1] > n));
      const idNums = group.map((g) => {
        const match = /(\d+)$/.exec(g.id);
        return match ? Number(match[1]) : Number.NaN;
      });
      const valNums = group.map((g) => {
        const trimmed = g.value.trim();
        return trimmed ? Number(trimmed) : Number.NaN;
      });
      const lefts = group.map((g) => {
        const label = g.id ? document.querySelector(`label[for="${CSS.escape(g.id)}"]`) : null;
        const target = label && isVisible(label) ? label : isVisible(g) ? g : null;
        return target ? target.getBoundingClientRect().left : Number.NaN;
      });
      // CSS star widgets (like Magento Admin) often order radios 5..1 in DOM for sibling selectors.
      const reversed = isDescending(idNums) || isDescending(valNums) || (document.dir !== "rtl" && isDescending(lefts));
      const idx = group.indexOf(el);
      if (idx < 0) return "";
      const pos = reversed ? group.length - idx : idx + 1;
      return `${pos}/${group.length}${el.id ? ` (${el.id})` : ""}`;
    };

    /** What a checked radio or checkbox says it is. */
    const optionLabel = (el: HTMLInputElement, type: string): string => {
      const forLabel = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
      const wrapper = [...(el.labels ?? [])].find((l) => l !== forLabel && l.contains(el));
      const labels = [forLabel, wrapper].filter((l) => l != null);
      const elAttr = norm(el.getAttribute("aria-label") || el.getAttribute("title") || "");
      // A label with a letter or digit of any script names the option; a symbol-only one (a star) does not.
      const meaningful = (s: string) => /[\p{L}\p{N}]/u.test(s);
      const lblTexts = labels.map(textWithoutControls);
      const lblTitles = labels.map((l) => norm(l.getAttribute("title") || l.getAttribute("aria-label") || ""));
      const groupPos = type === "radio" && el.name ? radioPosition(el) : "";
      return (
        lblTexts.find(meaningful) ||
        lblTitles.find(meaningful) ||
        (meaningful(elAttr) ? elAttr : "") ||
        groupPos ||
        norm(el.value || "") ||
        lblTexts.find(Boolean) ||
        "checked"
      );
    };

    /** One input: a checked radio or checkbox by its option, a visible text input by its value. */
    const addInput = (el: HTMLInputElement) => {
      const type = (el.type || "text").toLowerCase();
      if (["password", "hidden", "file", "submit", "button", "reset", "image"].includes(type)) return;
      if (type === "radio" || type === "checkbox") {
        if (!el.checked) return;
        const group = groupOf(el);
        addField(group.label, optionLabel(el, type), type === "checkbox" ? group.source : undefined);
        return;
      }
      if (isVisible(el)) addField(labelFor(el), el.value);
    };

    // 1. Form inputs (never password, hidden, or file).
    const addFormFields = () => {
      for (const el of [
        ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          "input,textarea,select",
        ),
      ]) {
        if (el instanceof HTMLInputElement) addInput(el);
        else if (!isVisible(el)) continue;
        else if (el instanceof HTMLTextAreaElement) addField(labelFor(el), el.value);
        else if (el instanceof HTMLSelectElement) {
          const selected = [...el.selectedOptions]
            .map((o) => norm(o.textContent || o.label || o.value))
            .filter(Boolean);
          addField(labelFor(el), selected.join(", "));
        }
      }
    };

    // 2. Definition lists and 2-column detail tables.
    const addDefinitionFields = () => {
      for (const dt of [...document.querySelectorAll("dt")]) {
        if (!isVisible(dt)) continue;
        const dd = dt.nextElementSibling;
        if (dd?.tagName === "DD") addField(dt.textContent || "", dd.textContent || "");
      }
      for (const tr of [...document.querySelectorAll("tr")]) {
        if (!isVisible(tr)) continue;
        const th = tr.querySelector(":scope > th");
        const td = tr.querySelector(":scope > td");
        if (th && td && tr.children.length === 2) addField(th.textContent || "", td.textContent || "");
      }
    };

    // 3. With --fields, also names and values built of divs: two short cells side by side, repeated under one parent.
    const addPairFields = () => {
      const CELLS = new Set(["DIV", "SPAN", "P", "B", "STRONG", "EM"]);
      const isCell = (el: Element) =>
        CELLS.has(el.tagName) &&
        el.children.length < 2 &&
        !el.querySelector("div,p,ul,ol,table,input,select,textarea,button") &&
        isVisible(el) &&
        Boolean(norm(el.textContent || ""));
      const isPair = (el: Element) => {
        const [name, value] = el.children;
        return (
          el.children.length === 2 &&
          !el.closest("nav,header,footer,[role='navigation']") &&
          ![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && norm(n.textContent || "")) &&
          isCell(name) &&
          isCell(value) &&
          norm(name.textContent || "").length <= 40
        );
      };
      const pairs = [...document.querySelectorAll("div,li")].filter(isPair);
      for (const pair of pairs) {
        if (!pairs.some((other) => other !== pair && other.parentElement === pair.parentElement)) continue;
        const [name, value] = pair.children as unknown as HTMLElement[];
        // biome-ignore lint/performance/useDomNodeTextContent: only rendered text, with its line breaks, is wanted.
        addField(name.innerText, value.innerText);
      }
    };

    addFormFields();
    addDefinitionFields();
    addPairFields();

    const mainRoot =
      document.querySelector<HTMLElement>("main,[role='main'],#anchor-content,.page-content") ?? document.body;
    const page = { url: location.href, title: norm(document.title || ""), fields: rawFields };
    // biome-ignore lint/performance/useDomNodeTextContent: only rendered text, with its line breaks, is wanted.
    if (wanted) return { ...page, text: mainRoot?.innerText ?? "" };
    if (!mainRoot) return page;
    const clone = mainRoot.cloneNode(true) as Element;
    for (const junk of clone.querySelectorAll("script,style,noscript,template")) junk.remove();
    const snippet = norm(clone.textContent || "").slice(0, 800);
    return Object.keys(rawFields).length >= 4 || !snippet ? page : { ...page, snippet };
  };
  return `(${fn.toString()})(${withText})`;
}
