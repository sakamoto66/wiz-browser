(C, nodes, dom, el, reg, sec) => {
  const { state, nodeId } = nodes;
  const { walkDeep, queryAllDeep, closestDeep, flatParent, deepElementFromPoint } = dom;
  const { regionOf, actionRegions, viewing, decide } = reg;

  // A DOMRect has width and height; the rect of an action has w and h.
  const centerOf = (rect) => ({ x: rect.x + (rect.width ?? rect.w) / 2, y: rect.y + (rect.height ?? rect.h) / 2 });
  const centerInViewport = (rect) => {
    const { x, y } = centerOf(rect);
    return x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
  };

  // The element has a role and a nonempty box.
  const isTarget = (element, role, rect) => {
    if (!role || rect.width <= 0 || rect.height <= 0) return false;
    if (el.isVisuallyHidden?.(element) && rect.width <= 1 && rect.height <= 1) return false;
    // A grid cell that holds a button is acted on through the button.
    return !(role === "gridcell" && element.querySelector('button,[role="button"]'));
  };

  const TOKEN_CLOSE_CLASS_RE =
    /(?:^|[\s_-])(?:token|chip|tag|pill|choice)[_-]?(?:close|remove|delete)\b|select2-selection__choice__remove/i;
  const TOKEN_CONTAINER_SELECTOR =
    '.gl-token,.select2-selection__choice,[class*="gl-token"],[class*="token-item" i],[class*="chip" i],[class*="tag-item" i]';
  const AVATAR_CLOSE_RE = /^avatar\s+(.+?)\s+(?:close|remove|delete)$/i;
  const CLOSE_ONLY_RE = /^(?:close|remove|delete|×|✕|✖|x)$/i;
  const TRAILING_CLOSE_RE = /\s+(?:close|remove|delete|×|✕|✖)$/i;
  const NON_CHIP_CONTAINER_SELECTOR =
    'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],.modal,.alert,.toast,.banner';

  const tokenRemoveLabel = (element, role, rawLabel) => {
    if (["textbox", "searchbox", "spinbutton", "combobox"].includes(role)) return null;
    const flat = el.squash(rawLabel, 120);
    const avatarMatch = AVATAR_CLOSE_RE.exec(flat);
    if (avatarMatch) return `Remove selected: ${avatarMatch[1].trim()}`;

    const cls = typeof element.className === "string" ? element.className : "";
    const testId = element.getAttribute("data-testid") || "";
    const isExplicitClose = TOKEN_CLOSE_CLASS_RE.test(cls) || TOKEN_CLOSE_CLASS_RE.test(testId);
    const parentEl = flatParent(element);
    const parentChip = parentEl instanceof Element ? closestDeep(parentEl, TOKEN_CONTAINER_SELECTOR) : null;
    const validParentChip = parentChip && !parentChip.matches(NON_CHIP_CONTAINER_SELECTOR);

    if (isExplicitClose || (validParentChip && CLOSE_ONLY_RE.test(flat))) {
      const container = validParentChip ? parentChip : element.parentElement;
      const rawChipText = container ? el.squash(el.accessibleName(container), 100) : "";
      const cleaned = rawChipText
        .replace(/^avatar\s+/i, "")
        .replace(TRAILING_CLOSE_RE, "")
        .trim();
      return cleaned ? `Remove selected: ${cleaned}` : "Remove selected item";
    }
    const selfChip = element.matches(TOKEN_CONTAINER_SELECTOR) && !element.matches(NON_CHIP_CONTAINER_SELECTOR);
    if (
      selfChip &&
      TRAILING_CLOSE_RE.test(flat) &&
      element.querySelector('[aria-label="Close" i],[aria-label="Remove" i],[class*="close" i],[class*="remove" i]')
    ) {
      const cleaned = flat
        .replace(/^avatar\s+/i, "")
        .replace(TRAILING_CLOSE_RE, "")
        .trim();
      if (cleaned) return `Remove selected: ${cleaned}`;
    }
    return null;
  };

  const SAFE_VIEW_PAGINATION_RE = /^(?:next|prev(?:ious)?|first|last)\s+page$/i;
  const SAFE_VIEW_FILTER_RE =
    /^(?:columns?|filters?|show\s+filters?|hide\s+filters?|reset\s+filters?|clear\s+filters?|sort\b.*)$/i;
  const isSafeViewButton = (element) => {
    if (element.form && element.matches(C.SUBMIT_SELECTOR)) return false;
    const label = el.squash(el.accessibleName(element), 80);
    if (!label) return false;
    if (SAFE_VIEW_PAGINATION_RE.test(label)) return true;
    if (
      element.closest?.('.admin__data-grid-pager,.pager,.pagination,[role="navigation"]') &&
      /^(?:next|prev(?:ious)?|\d+)$/i.test(label)
    ) {
      return true;
    }
    if (element.hasAttribute("aria-expanded") && SAFE_VIEW_FILTER_RE.test(label)) return true;
    if (/^(?:reset\s+filters?|clear\s+filters?)$/i.test(label)) return true;
    return false;
  };

  // What a read-only session needs to refuse: non-GET form submits (including methodless JS forms with no action
  // and no search role/input), or buttons outside forms (except explicit read-only view/pagination controls).
  const changeOf = (element, role) => {
    const form = element.form || null;
    if (form && element.matches(C.SUBMIT_SELECTOR)) {
      const rawMethod = element.getAttribute("formmethod") || form.getAttribute("method");
      if (rawMethod) return rawMethod.toLowerCase() === "get" ? null : "form";
      const hasAction = Boolean(element.getAttribute("formaction") || form.getAttribute("action"));
      const hasOnSubmit = form.hasAttribute("onsubmit");
      const isSearch = Boolean(
        form.matches("[role='search'],search") ||
          form.closest("[role='search'],search") ||
          form.querySelector('input[type="search"]'),
      );
      return (hasAction && !hasOnSubmit) || isSearch ? null : "form";
    }
    if (role === "button" && !element.matches("summary,a[href]") && !isSafeViewButton(element)) return "control";
    return null;
  };

  const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
  const linkDestHint = (element) => {
    if (element.tagName !== "A") return null;
    const raw = (element.getAttribute("href") || "").trim();
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel):/i.test(raw)) return null;
    try {
      const target = new URL(raw, location.href);
      if (target.protocol !== "http:" && target.protocol !== "https:") return null;
      if (target.origin !== location.origin) return { ext: target.hostname };
      if (IMAGE_EXT_RE.test(target.pathname)) return { media: "image" };
      if (/\.pdf$/i.test(target.pathname)) return { media: "pdf" };
    } catch {
      return null;
    }
    return null;
  };

  // Where an anchor goes, by destination kind: same-site http(s), a fragment, a script, or anything else.
  // The raw href is never carried into the action; ext already names a cross-origin host when there is one.
  const hrefKindOf = (element) => {
    const raw = (element.getAttribute("href") || "").trim();
    if (!raw) return "other";
    if (raw.startsWith("#")) return "fragment";
    if (/^javascript:/i.test(raw)) return "javascript";
    try {
      const target = new URL(raw, document.baseURI);
      if ((target.protocol === "http:" || target.protocol === "https:") && target.origin === location.origin) {
        return "same_origin";
      }
    } catch {}
    return "other";
  };

  // The identifier of a form: its id, then its name, then its place among the page's forms (`#3`).
  // Duplicate identifiers get the place appended so two forms never share one within an observation.
  let formIds = null;
  const formIdOf = (form) => {
    if (!formIds) {
      formIds = new Map();
      const seen = new Map();
      queryAllDeep("form").forEach((each, index) => {
        const raw = (each.getAttribute("id") || each.getAttribute("name") || "").trim() || `#${index + 1}`;
        const count = (seen.get(raw) ?? 0) + 1;
        seen.set(raw, count);
        formIds.set(each, count > 1 ? `${raw}#${index + 1}` : raw);
      });
    }
    return formIds.get(form) ?? ((form.getAttribute("id") || form.getAttribute("name") || "").trim() || "form");
  };

  // The method a form explicitly declares for this control: its own formmethod wins, then the form's method.
  // Absent (the browser default) stays absent, so an explicit method="get" remains distinguishable.
  const explicitMethodOf = (element, form) => {
    const own = element.matches?.(C.SUBMIT_SELECTOR)
      ? (element.getAttribute("formmethod") || "").trim().toLowerCase()
      : "";
    const declared = own || (form.getAttribute("method") || "").trim().toLowerCase();
    return declared || null;
  };

  const baseAction = (element, role, rect) => {
    const rawLabel = el.accessibleName(element) || role;
    const chipRemove = tokenRemoveLabel(element, role, rawLabel);
    const base = {
      node: nodeId(element),
      role,
      label: chipRemove || rawLabel,
      rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
    };
    if (chipRemove) base.token_remove = true;
    if (el.isCodeEditorInput(element)) base.code_editor = true;
    const dest = linkDestHint(element);
    if (dest?.ext) base.ext = dest.ext;
    if (dest?.media) base.media = dest.media;
    if (element.tagName === "A") base.href_kind = hrefKindOf(element);
    // A custom element or page script may put something that is not a form on `.form`.
    const containingForm = element.form?.tagName === "FORM" ? element.form : null;
    if (containingForm) {
      base.form = formIdOf(containingForm);
      const method = explicitMethodOf(element, containingForm);
      if (method) base.method = method;
    }
    const row = rowInfoOf(element);
    if (row?.heading) base.row_heading = row.heading;
    if (row?.link) base.row_link = row.link;
    for (const key of ["checked", "selected", "expanded"]) {
      const value = element.getAttribute(`aria-${key}`);
      if (value !== null) base[key] = value;
    }
    if (["checkbox", "radio"].includes(element.type)) base.checked = String(element.checked);
    if (element.hasAttribute?.("required") || element.getAttribute?.("aria-required") === "true") base.required = true;
    const change = changeOf(element, role);
    if (change) base.change = change;
    // A submit control in a form that also holds an empty password field: pressing it attempts a sign-in
    // with no credentials. Presence and emptiness only are read; the value itself never leaves the page
    // (a prefilled password field means the submit is some other form's, e.g. a booking form).
    const form = element.form || null;
    if (form && element.matches(C.SUBMIT_SELECTOR)) {
      const passwords = [...form.querySelectorAll('input[type="password"]')];
      if (passwords.some((input) => !input.value)) base.password_submit = true;
    }
    return base;
  };

  // One action per option that could be chosen (or deselected in a multi-select).
  const selectActions = (select, base) => {
    const currentValue = [...select.selectedOptions].map((option) => option.label).join(", ");
    return [...select.options]
      .filter(
        (option) => (!option.selected || select.multiple) && !option.disabled && !option.closest("optgroup[disabled]"),
      )
      .map((option) => ({
        ...base,
        rect: { ...base.rect },
        kind: "select",
        value: option.value,
        ...(select.multiple && option.selected ? { deselect: true } : {}),
        current_value: currentValue,
        label: `${base.label} → ${select.multiple && option.selected ? "deselect " : ""}${option.label}`,
      }));
  };

  const hasHiddenSubmenu = (element) => {
    const container =
      element.closest('li,[role="menuitem"],[role="treeitem"]') ||
      (closestDeep(element, 'nav,aside,header,[role="navigation"],[role="menubar"],[role="menu"]')
        ? element.parentElement
        : null);
    if (!container || C.SUBMENU_LANDMARKS.has(container.tagName)) return false;
    const primary = container.querySelector(C.INTERACTIVE_SELECTOR);
    if (primary && primary !== element) return false;
    return [...container.querySelectorAll(C.SUBMENU_SELECTOR)].some(
      (menu) => !el.isVisible(menu) && menu.querySelector(C.SUBMENU_ITEM_SELECTOR),
    );
  };

  const isHoverTrigger = (element, role) =>
    ["link", "button", "menuitem", "tab", "clickable"].includes(role) &&
    (element.hasAttribute("onmouseenter") ||
      element.hasAttribute("onmouseover") ||
      element.getAttribute("aria-haspopup") === "menu" ||
      element.getAttribute("aria-haspopup") === "true" ||
      hasHiddenSubmenu(element));

  // The format a text field asks for (such as DD/MM/YYYY). The accessible name hides a placeholder behind a label.
  const formatHints = (element, label) => {
    const hints = {};
    for (const key of ["placeholder", "pattern"]) {
      const text = el.squash(element.getAttribute(key), C.FORMAT_HINT_LIMIT);
      if (text && text !== label) hints[key] = text;
    }
    return hints;
  };

  const OPEN_CLICK_INPUT_TYPES = new Set(["date", "datetime-local", "month", "time", "week"]);
  const OPEN_CLICK_CONTAINER_SELECTOR =
    '[role="combobox"],.select2,.select2-container,[class*="datepicker" i],[class*="date-picker" i],[class*="autocomplete" i],[class*="token-selector" i],[class*="dropdown" i]';

  // Only editable widgets that can open a picker/listbox on click need a duplicate "Open <label>" click action.
  const needsOpenClick = (element, role) => {
    if (role === "combobox" || OPEN_CLICK_INPUT_TYPES.has(element.type)) return true;
    if (
      element.hasAttribute?.("aria-haspopup") ||
      element.hasAttribute?.("aria-autocomplete") ||
      element.hasAttribute?.("aria-controls") ||
      element.hasAttribute?.("aria-owns") ||
      element.hasAttribute?.("list")
    ) {
      return true;
    }
    return Boolean(closestDeep(element, OPEN_CLICK_CONTAINER_SELECTOR));
  };

  // A fill for editable fields (plus a click to open picker/combobox fields), otherwise a click (plus hover on submenu triggers).
  const otherActions = (element, role, base) => {
    if (el.isFileInput(element)) return [{ ...base, kind: "upload" }];
    const editable = el.isEditable(element, role);
    let value = "";
    if ("value" in element) value = String(element.value);
    // biome-ignore lint/performance/useDomNodeTextContent: rendered text (excludes hidden CSS) is required for editable/combobox values.
    else if (element.isContentEditable || role === "combobox") value = element.innerText.trim();
    if (base.code_editor && !value) {
      const editor = closestDeep(element, C.CODE_EDITOR_SELECTOR);
      const surface = editor?.querySelector?.(C.CODE_EDITOR_SURFACE_SELECTOR);
      if (surface) {
        // biome-ignore lint/performance/useDomNodeTextContent: rendered code-editor lines exclude hidden styling/markers.
        value = surface.innerText
          .replace(/\u00a0/g, " ")
          .trim()
          .slice(0, 500);
      }
    }
    if (sec?.isSecret(element, el.accessibleName(element))) value = sec.maskValue(value);
    const hinted = editable ? { ...base, ...formatHints(element, base.label) } : base;
    const actions = [{ ...hinted, kind: editable ? "fill" : "click", value }];
    if (editable && !base.code_editor && needsOpenClick(element, role)) {
      actions.push({ ...hinted, kind: "click", value, label: `Open ${base.label}` });
    } else if (!editable && isHoverTrigger(element, role)) {
      actions.push({ ...base, kind: "hover", value: "" });
    }
    return actions;
  };

  const resolveElementBox = (element, file) => {
    // Code editors keep their real <textarea> 0x0/1x1 or offscreen even when opacity=1; always use the editor surface box.
    if (element.tagName === "TEXTAREA") {
      const editorRect = el.codeEditorBox(element);
      if (editorRect) return { rect: editorRect, hidden: null };
    }
    if (el.isVisible(element)) {
      const rect = element.getBoundingClientRect();
      // A radio or checkbox shrunk to a pixel and drawn by its label (star ratings): the label is what is on screen.
      const drawnByLabel = rect.width <= 1 && rect.height <= 1 && el.isToggleWithVisibleLabel(element);
      return { rect: drawnByLabel ? el.labelBoxOf(element) : rect, hidden: null };
    }
    if (file) {
      const hidden = el.fileTrigger(element);
      return hidden ? { rect: hidden.rect, hidden } : null;
    }
    if (el.isToggleInput(element) && !closestDeep(element, C.HIDDEN_SELECTOR)) {
      return { rect: el.labelBoxOf(element), hidden: null };
    }
    return null;
  };

  const beyond = [];
  const disabledActions = [];

  const collectActions = () => {
    const actions = [];
    for (const element of walkDeep(document, NodeFilter.SHOW_ELEMENT)) {
      if (element.type === "password") state.everPassword?.add(element);
      const role = el.targetRole(element);
      const file = el.isFileInput(element);
      if (!role || !(el.isObservableInput(element) || file)) continue;
      if (el.isDisabled(element)) {
        if (element.type !== "password" && el.isVisible(element)) {
          const region = regionOf(element);
          disabledActions.push({
            role,
            label: el.accessibleName(element) || "",
            region: region.key,
            disabled: true,
          });
        }
        continue;
      }
      const box = resolveElementBox(element, file);
      if (!box?.rect || !isTarget(element, role, box.rect)) continue;
      const { rect, hidden } = box;
      const region = regionOf(element);
      if (!centerInViewport(rect)) {
        region.offscreen_actions++;
        const base = baseAction(element, role, rect);
        const found = element.tagName === "SELECT" ? selectActions(element, base) : otherActions(element, role, base);
        const at = el.where(rect);
        const distance = rect.bottom <= 0 ? -rect.bottom : rect.top - innerHeight;
        for (const action of found) {
          action.at = at;
          action.offscreen = true;
          actionRegions.set(action, region);
          beyond.push({ action, distance });
        }
        continue;
      }
      const base = baseAction(element, role, rect);
      if (hidden) Object.assign(base, { hidden: true, label: hidden.label || role });
      const found = element.tagName === "SELECT" ? selectActions(element, base) : otherActions(element, role, base);
      for (const action of found) actionRegions.set(action, region);
      region.actions += found.length;
      actions.push(...found);
    }
    return actions;
  };

  const CONTEXT_STOP_TAGS = new Set([
    "HTML",
    "BODY",
    "MAIN",
    "ASIDE",
    "NAV",
    "HEADER",
    "FOOTER",
    "DIALOG",
    "TABLE",
    "TBODY",
    "THEAD",
  ]);
  const CONTEXT_SKIP_SELECTOR = "script,style,noscript,template,input,textarea,select,option";
  const CONTEXT_MAX_CHARS = 60;

  // Flat-tree containment: Node.contains does not cross a shadow boundary, so climb flat parents instead.
  const containsDeep = (ancestor, node) => {
    for (let cur = node; cur; cur = flatParent(cur)) if (cur === ancestor) return true;
    return false;
  };

  // Elements matching `selector` under `root`, entering open shadow roots (including root's own).
  const queryAllDeepWithin = (root, selector) => {
    const found = [];
    const visit = (scope) => {
      for (const element of walkDeep(scope, NodeFilter.SHOW_ELEMENT)) {
        if (element.matches?.(selector)) found.push(element);
      }
    };
    visit(root);
    if (root instanceof Element && root.shadowRoot) visit(root.shadowRoot);
    return found;
  };

  const firstDeepWithin = (root, selector) => {
    const visit = (scope) => {
      for (const element of walkDeep(scope, NodeFilter.SHOW_ELEMENT)) {
        if (element.matches?.(selector)) return element;
      }
      return null;
    };
    return visit(root) ?? (root instanceof Element && root.shadowRoot ? visit(root.shadowRoot) : null);
  };

  // Text nodes under `root`, entering root's own shadow root as well as descendants'.
  const walkTextDeep = function* (root) {
    yield* walkDeep(root, NodeFilter.SHOW_TEXT);
    if (root instanceof Element && root.shadowRoot) yield* walkDeep(root.shadowRoot, NodeFilter.SHOW_TEXT);
  };

  // Visible text inside `root` excluding `skipEl` and form controls (never reads field or password values).
  const contextText = (root, skipEl) => {
    const parts = [];
    for (const node of walkTextDeep(root)) {
      const text = node.textContent.replace(/\s+/g, " ").trim();
      if (!text) continue;
      const parent = node.parentElement;
      if (
        !parent ||
        containsDeep(skipEl, parent) ||
        closestDeep(parent, CONTEXT_SKIP_SELECTOR) ||
        !el.isVisible(parent)
      )
        continue;
      parts.push(text);
    }
    return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, CONTEXT_MAX_CHARS);
  };

  // A row or list item an action belongs to, for the row's stable identifiers below.
  const ROW_SCOPE_SELECTOR = 'tr,[role="row"],li,[role="listitem"],article';
  const nearestRowOf = (element) => {
    for (let cur = element; cur instanceof Element; cur = flatParent(cur)) {
      if (cur.matches?.(ROW_SCOPE_SELECTOR)) return cur;
    }
    return null;
  };

  // A detail link's shown path: pathname and query, without the fragment (a local file keeps its file name).
  // The query stays because a row may be told apart by it alone; the fragment names nothing on the server.
  const shownPathOf = (anchor) => {
    try {
      const target = new URL(anchor.getAttribute("href") || "", document.baseURI);
      if (target.protocol === "file:") return `${target.pathname.split("/").at(-1) ?? ""}${target.search}`;
      const path = target.host === location.host ? target.pathname : `//${target.host}${target.pathname}`;
      return `${path}${target.search}`;
    } catch {
      return "";
    }
  };

  const rowInfoCache = new Map();
  const rowInfoOf = (element) => {
    const row = nearestRowOf(element);
    if (!row) return null;
    let info = rowInfoCache.get(row);
    if (!info) {
      let headingEl = null;
      for (const selector of [C.HEADING_SELECTOR, 'th,[role="rowheader"]']) {
        for (const candidate of queryAllDeepWithin(row, selector)) {
          if (nearestRowOf(candidate) !== row || !el.isVisible(candidate) || !contextText(candidate, null)) continue;
          headingEl = candidate;
          break;
        }
        if (headingEl) break;
      }
      const headingText = headingEl ? contextText(headingEl, null) : "";
      const links = queryAllDeepWithin(row, "a[href]").filter((anchor) => {
        if (nearestRowOf(anchor) !== row || !el.isVisible(anchor)) return false;
        // An empty or fragment href names no detail page: every row would show the same path.
        const raw = anchor.getAttribute("href").trim();
        if (!raw || raw.startsWith("#")) return false;
        try {
          const protocol = new URL(anchor.getAttribute("href") || "", document.baseURI).protocol;
          return protocol === "http:" || protocol === "https:" || protocol === "file:";
        } catch {
          return false;
        }
      });
      // The link that is, holds or sits in the heading; else one named like it.
      const titled = headingText
        ? (links.find((anchor) => containsDeep(headingEl, anchor) || containsDeep(anchor, headingEl)) ??
          links.find((anchor) => el.squash(el.accessibleName(anchor), CONTEXT_MAX_CHARS) === headingText))
        : null;
      info = { headingEl, headingText, link: links.length ? shownPathOf(titled ?? links[0]) : "" };
      rowInfoCache.set(row, info);
    }
    // A heading the action is inside, or that contains the action's element, does not name its row.
    const heading =
      info.headingEl && !containsDeep(element, info.headingEl) && !containsDeep(info.headingEl, element)
        ? info.headingText
        : "";
    return { heading, link: info.link };
  };

  // When two or more distinct elements share (role, label), attach disambiguating context from each unique container.
  const attachDuplicateContexts = (allActions) => {
    const groups = new Map();
    for (const action of allActions) {
      if (!action.node || action.kind === "select") continue;
      const key =
        `${action.role}|` +
        (action.kind === "click" && String(action.label).startsWith("Open ") ? action.label.slice(5) : action.label);
      let map = groups.get(key);
      if (!map) {
        map = new Map();
        groups.set(key, map);
      }
      const list = map.get(action.node) ?? [];
      list.push(action);
      map.set(action.node, list);
    }
    for (const nodeMap of groups.values()) {
      if (nodeMap.size < 2) continue;
      const elements = [...nodeMap.keys()].map((id) => state.nodes.get(id)).filter(Boolean);
      if (elements.length < 2) continue;
      // How many of the group each flat-tree ancestor holds, counted once: comparing every pair is too slow.
      const held = new Map();
      for (const element of elements) {
        for (let cur = element; cur; cur = flatParent(cur)) held.set(cur, (held.get(cur) ?? 0) + 1);
      }
      const contexts = new Map();
      for (const id of nodeMap.keys()) {
        const element = state.nodes.get(id);
        if (!element) continue;
        let container = null;
        for (
          let cur = flatParent(element), depth = 0;
          cur instanceof Element && depth < 5;
          cur = flatParent(cur), depth++
        ) {
          if (CONTEXT_STOP_TAGS.has(cur.tagName)) break;
          if (held.get(cur) > 1) break;
          container = cur;
        }
        if (!container) continue;
        const heading = firstDeepWithin(container, 'label,legend,h1,h2,h3,h4,h5,h6,[role="heading"]');
        let ctx =
          heading && !containsDeep(element, heading) && el.isVisible(heading) ? contextText(heading, element) : "";
        if (!ctx) ctx = contextText(container, element);
        if (ctx) contexts.set(id, ctx);
      }
      if (new Set(contexts.values()).size < 2) continue;
      for (const [id, ctx] of contexts) {
        for (const action of nodeMap.get(id) ?? []) action.context = ctx;
      }
    }
  };

  // Each <select> expands to one action per option; count it once against the cap so a long dropdown cannot evict siblings.
  const takeCapped = (items, limit, getAction) => {
    const out = [];
    const seenSelects = new Set();
    let slots = 0;
    for (const item of items) {
      const action = getAction(item);
      if (action.kind === "select") {
        if (!seenSelects.has(action.node)) {
          if (slots >= limit) break;
          seenSelects.add(action.node);
          slots++;
        }
        out.push(item);
      } else {
        if (slots >= limit) break;
        slots++;
        out.push(item);
      }
    }
    return out;
  };

  const DIALOG_SELECTOR = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const safeMatchesModal = (d) => {
    try {
      return d.tagName === "DIALOG" && d.matches(":modal");
    } catch {
      return false;
    }
  };
  const isBackdropLayer = (elNode) => {
    for (let cur = elNode; cur instanceof Element && cur.tagName !== "BODY"; cur = flatParent(cur)) {
      if (getComputedStyle(cur).position === "fixed") {
        const r = cur.getBoundingClientRect();
        if (r.width >= innerWidth * 0.7 && r.height >= innerHeight * 0.7) return true;
      }
    }
    return false;
  };

  const scopeToActiveDialogs = (actions) => {
    const openDialogs = queryAllDeep(DIALOG_SELECTOR).filter(
      (d) => el.isVisible(d) && el.boxOf(d) && (!viewing || decide(regionOf(d)).view !== "skip"),
    );
    if (!openDialogs.length) return { actions, activeDialogs: [] };

    const actionDialogOf = (action) => {
      const element = state.nodes.get(action.node);
      if (!element) return null;
      return (
        openDialogs.find((d) => d === element || d.contains(element) || closestDeep(element, DIALOG_SELECTOR) === d) ||
        null
      );
    };

    const withActions = new Set();
    for (const a of actions) {
      const d = actionDialogOf(a);
      if (d) withActions.add(d);
    }
    for (const entry of beyond) {
      const d = actionDialogOf(entry.action);
      if (d) withActions.add(d);
    }
    const activeDialogs = openDialogs.filter((d) => withActions.has(d));
    if (!activeDialogs.length) return { actions, activeDialogs: [] };

    const inActive = (action) => {
      const d = actionDialogOf(action);
      return Boolean(d && withActions.has(d));
    };

    const hasModal =
      activeDialogs.some((d) => {
        if (d.getAttribute("aria-modal") === "true" || safeMatchesModal(d)) return true;
        if (getComputedStyle(d).position === "fixed") {
          const r = d.getBoundingClientRect();
          if (r.width * r.height >= innerWidth * innerHeight * 0.5) return true;
        }
        return false;
      }) ||
      [
        [4, 4],
        [innerWidth - 5, 4],
        [4, innerHeight - 5],
        [innerWidth - 5, innerHeight - 5],
      ].some(([x, y]) => {
        const top = deepElementFromPoint(x, y);
        return Boolean(top && (activeDialogs.some((d) => d.contains(top)) || isBackdropLayer(top)));
      });

    if (hasModal) {
      const keptBeyond = beyond.filter((entry) => inActive(entry.action));
      beyond.length = 0;
      beyond.push(...keptBeyond);
      const modalActions = actions.filter(inActive);
      return { actions: modalActions, activeDialogs };
    }

    // Non-modal dialog with actions: drop only background viewport controls physically occluded by the dialog.
    const visibleActions = actions.filter((action) => {
      if (inActive(action)) return true;
      const { x, y } = centerOf(action.rect);
      const top = deepElementFromPoint(x, y);
      if (!top) return true;
      return !activeDialogs.some((d) => d.contains(top));
    });
    return { actions: visibleActions, activeDialogs };
  };

  return { collectActions, scopeToActiveDialogs, attachDuplicateContexts, takeCapped, beyond, disabledActions };
};
