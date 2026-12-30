(C, dom) => {
  const { closestDeep, flatParent, flatChildren } = dom;

  const squash = (text, limit) =>
    String(text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, limit);

  // Where content is, rounded to 100px: the direction to scroll and how far.
  const where = (rect) => {
    if (rect.bottom <= 0) return `above ${Math.max(100, Math.round(-rect.bottom / 100) * 100)}px`;
    if (rect.top >= innerHeight) return `below ${Math.max(100, Math.round((rect.top - innerHeight) / 100) * 100)}px`;
    return "in view";
  };

  const isObservableInput = (element) => !C.UNOBSERVED_INPUT_TYPES.includes(element.type);
  const isFileInput = (element) => element.tagName === "INPUT" && element.type === "file";
  const isToggleInput = (element) => element.tagName === "INPUT" && ["checkbox", "radio"].includes(element.type);
  const isButtonInput = (element) =>
    element.tagName === "INPUT" && (C.BUTTON_INPUT_TYPES.includes(element.type) || element.type === "image");

  const boxOf = (element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? rect : null;
  };

  const isVisible = (element) =>
    !closestDeep(element, C.HIDDEN_SELECTOR) &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });

  const isSrOnly = (element) => {
    if (typeof getComputedStyle !== "function" || typeof Element !== "function" || !(element instanceof Element)) {
      return false;
    }
    const style = getComputedStyle(element);
    if (
      style.clip === "rect(0px, 0px, 0px, 0px)" ||
      style.clip === "rect(1px, 1px, 1px, 1px)" ||
      style.clipPath === "inset(50%)" ||
      style.clipPath === "inset(100%)"
    ) {
      return true;
    }
    const hiddenOverflow =
      style.overflow === "hidden" || (style.overflowX === "hidden" && style.overflowY === "hidden");
    const rect = element.getBoundingClientRect?.() ?? null;
    const indent = parseFloat(style.textIndent);
    if (
      Number.isFinite(indent) &&
      (indent <= -5000 ||
        (hiddenOverflow &&
          (indent <= -999 || (style.whiteSpace === "nowrap" && rect && rect.width > 0 && indent >= rect.width))))
    ) {
      if (!element.querySelector?.("img,svg,canvas")) return true;
    }
    if (
      parseFloat(style.fontSize) === 0 &&
      !element.querySelector?.("img,svg,canvas,picture,video,input,select,textarea,button,a")
    ) {
      return true;
    }
    if (
      rect &&
      (style.position === "absolute" || style.position === "fixed") &&
      (rect.right <= -500 || rect.bottom <= -500) &&
      !element.querySelector?.("img,svg,canvas")
    ) {
      return true;
    }
    if (hiddenOverflow && rect) {
      if (rect.width <= 1 && rect.height <= 1) return true;
      if ((style.position === "absolute" || style.position === "fixed") && (rect.width <= 1 || rect.height <= 1)) {
        return true;
      }
    }
    return false;
  };

  const isVisuallyHidden = (element) => {
    for (let cur = element; cur instanceof Element && cur.tagName !== "BODY"; cur = flatParent(cur)) {
      if (isSrOnly(cur)) return true;
    }
    return false;
  };

  // `<slot>` and `display:contents` wrappers have no CSS box, so `checkVisibility` is false even when their children are visible.
  const isNameVisible = (element) =>
    isVisible(element) ||
    (!closestDeep(element, C.HIDDEN_SELECTOR) &&
      (element.tagName === "SLOT" ||
        (typeof getComputedStyle === "function" &&
          typeof Element === "function" &&
          element instanceof Element &&
          getComputedStyle(element).display === "contents")));

  const isDisabled = (element) => element.matches(":disabled") || closestDeep(element, '[aria-disabled="true"]');

  const labelBoxOf = (element) => {
    for (const label of element.labels || []) {
      if (isVisible(label)) {
        const rect = boxOf(label);
        if (rect) return rect;
      }
    }
    return null;
  };

  const isToggleWithVisibleLabel = (element) =>
    isToggleInput(element) && !closestDeep(element, C.HIDDEN_SELECTOR) && Boolean(labelBoxOf(element));

  const codeEditorBox = (element) => {
    if (element.tagName !== "TEXTAREA" || closestDeep(element, C.HIDDEN_SELECTOR)) return null;
    const editor = closestDeep(element, C.CODE_EDITOR_SELECTOR);
    if (!editor || !isVisible(editor)) return null;
    const surface = editor.querySelector(C.CODE_EDITOR_SURFACE_SELECTOR);
    return (surface && isVisible(surface) && boxOf(surface)) || boxOf(editor);
  };

  const isCodeEditorInput = (element) => Boolean(codeEditorBox(element));

  const TABLE_SELECTOR = 'table,[role="table"],[role="grid"]';
  const ROW_SELECTOR = 'tr,[role="row"]';
  const CELL_SELECTOR = 'td,th,[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]';
  // `[role="gridcell"]` is already in C.INTERACTIVE_SELECTOR and exposed directly as an interactive element.
  const DATA_CELL_SELECTOR = 'td,[role="cell"]';
  const TABLE_CONTAINER_TAGS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT"]);
  const TABLE_CONTAINER_ROLES = new Set(["table", "grid", "rowgroup"]);
  const ROW_URL_ATTRS = ["data-href", "data-url", "data-link"];
  const HTTP_URL_RE = /^https?:\/\//i;
  const NON_CONTENT_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
  const SKIP_HEADER_TAGS = new Set(["INPUT", "SELECT", "TEXTAREA", ...NON_CONTENT_TAGS]);
  const FIELD_GROUP_STOP_TAGS = new Set(
    "HTML,BODY,MAIN,FORM,NAV,HEADER,FOOTER,ASIDE,DIALOG,TABLE,TBODY,THEAD,TFOOT,SECTION,ARTICLE".split(","),
  );
  const IGNORED_AUTOCOMPLETE = new Set(["on", "off", "true", "false", "nope"]);

  const fieldGroupLabel = (element, seen) => {
    if (isToggleInput(element) || isButtonInput(element)) return "";
    let cur = flatParent(element);
    for (let depth = 0; cur && cur.nodeType === Node.ELEMENT_NODE && depth < 5; cur = flatParent(cur), depth++) {
      if (FIELD_GROUP_STOP_TAGS.has(cur.tagName)) break;
      if (typeof cur.querySelectorAll !== "function") break;
      let labelEl = null;
      if (cur.tagName === "FIELDSET") {
        const legends = [...cur.querySelectorAll("legend")].filter((l) => flatParent(l) === cur && isVisible(l));
        if (legends.length === 1) labelEl = legends[0];
        else if (legends.length > 1) break;
      } else {
        const labels = [...cur.querySelectorAll("label")].filter(
          (l) => isVisible(l) && (!l.closest?.("fieldset") || l.closest("fieldset") === element.closest?.("fieldset")),
        );
        if (labels.length === 1) labelEl = labels[0];
        else if (labels.length > 1) break;
      }
      if (!labelEl) continue;
      const groupLabel = squash(accessibleName(labelEl, new Set(seen)), 80);
      if (!groupLabel) continue;
      const controls = [...cur.querySelectorAll(C.FORM_FIELD_SELECTOR)].filter(
        (f) => isObservableInput(f) && !isToggleInput(f) && !isButtonInput(f) && isVisible(f),
      );
      const idx = controls.indexOf(element);
      if (idx < 0) continue;
      if (controls.length === 1) return groupLabel;
      if (controls.length >= 2 && controls.length <= 6) return `${groupLabel} (${idx + 1})`;
      break;
    }
    const ac = squash(element.getAttribute("autocomplete") || "", 40).toLowerCase();
    if (ac && !IGNORED_AUTOCOMPLETE.has(ac)) {
      const token = ac.split(/\s+/).pop() || "";
      if (token && !IGNORED_AUTOCOMPLETE.has(token)) {
        return token.replace(/[-_]+/g, " ").replace(/([a-z])(\d+)$/i, "$1 $2");
      }
    }
    return "";
  };

  const visibleText = (root) => {
    const collect = (node) => {
      if (node.nodeType === Node.TEXT_NODE) return node.textContent;
      if (node.nodeType !== Node.ELEMENT_NODE) return "";
      if (SKIP_HEADER_TAGS.has(node.tagName) || node.getAttribute("aria-hidden") === "true" || !isVisible(node)) {
        return "";
      }
      return flatChildren(node).map(collect).join(" ");
    };
    return squash(collect(root), 80);
  };

  const rowCells = (row) => [...row.querySelectorAll(CELL_SELECTOR)].filter((c) => c.closest(ROW_SELECTOR) === row);

  const cellColumn = (cell, row) => {
    let col = 0;
    for (const item of rowCells(row)) {
      if (item === cell) return col;
      col += Math.max(1, Number(item.getAttribute("colspan")) || 1);
    }
    return -1;
  };

  const tableColumnLabel = (element) => {
    const cell = closestDeep(element, CELL_SELECTOR);
    const row = cell?.closest(ROW_SELECTOR);
    const table = row?.closest(TABLE_SELECTOR);
    if (!cell || !row || !table) return "";
    const col = cellColumn(cell, row);
    if (col < 0) return "";
    const rows = [...table.querySelectorAll(ROW_SELECTOR)].filter((r) => r.closest(TABLE_SELECTOR) === table);
    const rowIndex = rows.indexOf(row);
    for (let i = rowIndex - 1; i >= 0; i--) {
      let c = 0;
      for (const hcell of rowCells(rows[i])) {
        const span = Math.max(1, Number(hcell.getAttribute("colspan")) || 1);
        if (col >= c && col < c + span && hcell.matches('th,[role="columnheader"]')) {
          const text = visibleText(hcell);
          if (text) return text;
        }
        c += span;
      }
    }
    return "";
  };

  // A simplified accessible name computation. `seen` stops reference cycles; `fromRef` allows aria-labelledby to read hidden refs.
  const accessibleName = (element, seen = new Set(), fromRef = false) => {
    if (!element || seen.has(element) || NON_CONTENT_TAGS.has(element.tagName)) return "";
    seen.add(element);
    const nameOf = (node, ref = fromRef) => accessibleName(node, seen, ref);

    const referenced = (element.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => nameOf(element.getRootNode().getElementById?.(id), true))
      .filter(Boolean)
      .join(" ");
    if (referenced) return referenced;

    const ariaLabel = element.getAttribute("aria-label");
    // An aria-label that only repeats the described-by id (Magento admin selects) names nothing.
    if (ariaLabel && ariaLabel !== element.getAttribute("aria-describedby")) return ariaLabel;

    const labels = [...(element.labels || [])].map(nameOf).filter(Boolean).join(" ");
    if (labels) return labels;

    if (element.tagName === "INPUT" && C.BUTTON_INPUT_TYPES.includes(element.type) && element.value) {
      return element.value;
    }

    const alt = element.getAttribute("alt");
    if (alt) return alt;

    if (!["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName)) {
      const visibleParts = [];
      const srParts = [];
      for (const child of flatChildren(element)) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.textContent.trim()) visibleParts.push(child.textContent);
        } else if (
          child.nodeType === Node.ELEMENT_NODE &&
          !NON_CONTENT_TAGS.has(child.tagName) &&
          child.getAttribute("aria-hidden") !== "true" &&
          (fromRef || isNameVisible(child))
        ) {
          const part = nameOf(child);
          if (!part) continue;
          if (!fromRef && isSrOnly(child)) srParts.push(part);
          else visibleParts.push(part);
        }
      }
      const content = (visibleParts.length ? visibleParts : srParts).join(" ").trim();
      if (content) return content;
    }

    const fallback = element.getAttribute("title") || element.getAttribute("placeholder") || "";
    if (fallback) return fallback;
    if (["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName)) {
      return tableColumnLabel(element) || fieldGroupLabel(element, seen);
    }
    return "";
  };

  // A hidden file input is offered only through a visible label or single nearby trigger.
  const fileTrigger = (input) => {
    for (const label of input.labels || []) {
      if (isVisible(label) && boxOf(label)) {
        return { rect: boxOf(label), label: accessibleName(input) || accessibleName(label) };
      }
    }
    const scope = input.parentElement;
    if (!scope || !isVisible(scope)) return null;
    const near = [...scope.querySelectorAll('button,[role="button"],a[href],label')].filter(
      (item) => item !== input && !item.contains(input) && isVisible(item) && boxOf(item),
    );
    return near.length === 1 ? { rect: boxOf(near[0]), label: accessibleName(near[0]) || accessibleName(input) } : null;
  };

  const TAG_ROLES = { BUTTON: "button", SUMMARY: "button", A: "link", SELECT: "combobox", TEXTAREA: "textbox" };
  const roleOf = (element) => {
    const explicit = element.getAttribute("role");
    if (C.INTERACTIVE_ROLES.includes(explicit)) return explicit;
    if (element.tagName in TAG_ROLES) return TAG_ROLES[element.tagName];
    if (element.isContentEditable) return "textbox";
    if (element.tagName === "INPUT") return C.INPUT_ROLES[element.type] ?? null;
    return null;
  };

  const cursorOf = (node) => (node instanceof Element ? getComputedStyle(node).cursor : null);

  const isTableContainer = (node) =>
    node instanceof Element &&
    (TABLE_CONTAINER_TAGS.has(node.tagName) || TABLE_CONTAINER_ROLES.has(node.getAttribute("role")));

  const isDataRow = (element) => {
    if (!element.matches(ROW_SELECTOR)) return false;
    const section = element.closest("thead,tbody,tfoot");
    const table = element.closest(TABLE_SELECTOR);
    if (section && (!table || section.closest(TABLE_SELECTOR) === table) && section.tagName !== "TBODY") {
      return false;
    }
    return rowCells(element).some((cell) => cell.matches(DATA_CELL_SELECTOR));
  };

  const outsideTableContainer = (element) => {
    let current = flatParent(element);
    while (current && isTableContainer(current)) current = flatParent(current);
    return current;
  };

  const hasRowUrlAttr = (row) =>
    ROW_URL_ATTRS.some((attr) => Boolean((row.getAttribute(attr) || "").trim())) ||
    HTTP_URL_RE.test((row.getAttribute("title") || "").trim());

  const hasRowSignal = (row) => {
    if (hasRowUrlAttr(row)) return true;
    if (cursorOf(outsideTableContainer(row)) === "pointer") return false;
    if (cursorOf(row) === "pointer") return true;
    const cells = rowCells(row).filter((cell) => cell.matches(DATA_CELL_SELECTOR) && isVisible(cell));
    return cells.length > 0 && cells.every((cell) => cursorOf(cell) === "pointer");
  };

  const isClickable = (element) => {
    if (
      isVisuallyHidden(element) ||
      C.NOT_CLICKABLE_TAGS.includes(element.tagName) ||
      isTableContainer(element) ||
      element.matches(C.INTERACTIVE_SELECTOR)
    ) {
      return false;
    }
    if (element.matches(DATA_CELL_SELECTOR)) {
      const row = element.closest(ROW_SELECTOR);
      if (row && row !== element && isClickable(row)) return false;
    }
    const isRow = element.matches(ROW_SELECTOR);
    const signal =
      element.hasAttribute("onclick") ||
      (element.hasAttribute("tabindex") && element.tabIndex >= 0) ||
      (isRow
        ? isDataRow(element) && hasRowSignal(element)
        : cursorOf(element) === "pointer" && cursorOf(flatParent(element)) !== "pointer");
    if (!signal) return false;
    const parent = flatParent(element);
    if (parent instanceof Element && closestDeep(parent, C.INTERACTIVE_SELECTOR)) return false;
    if (element.querySelector(C.INTERACTIVE_SELECTOR) || element.shadowRoot?.querySelector(C.INTERACTIVE_SELECTOR)) {
      return false;
    }
    return Boolean(accessibleName(element));
  };

  // The role an action on element is observed with, or null when it is not acted on.
  const targetRole = (element) =>
    element.matches(C.INTERACTIVE_SELECTOR) ? roleOf(element) : isClickable(element) ? "clickable" : null;

  const isEditable = (element, role) =>
    !element.readOnly &&
    element.getAttribute("aria-readonly") !== "true" &&
    (C.TEXT_ROLES.includes(role) || (role === "combobox" && ["INPUT", "TEXTAREA"].includes(element.tagName)));

  return {
    squash,
    where,
    isObservableInput,
    isFileInput,
    isToggleInput,
    boxOf,
    labelBoxOf,
    isToggleWithVisibleLabel,
    codeEditorBox,
    isCodeEditorInput,
    fileTrigger,
    isVisible,
    isSrOnly,
    isVisuallyHidden,
    isDisabled,
    accessibleName,
    roleOf,
    isClickable,
    targetRole,
    isEditable,
  };
};
