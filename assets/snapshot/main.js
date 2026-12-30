(view, mods) => {
  const C = mods.constants();
  const nodes = mods.nodes();
  const dom = mods.dom();
  const el = mods.elements(C, dom);
  const sec = mods.secret(nodes.state.everPassword);
  const fresh = mods.freshness(C, nodes, dom, el, sec);
  const reg = mods.regions(view, C, dom, el);
  const scrolls = mods.scrolls(C, nodes, dom, el, reg);
  const readMod = mods.readLayer(view, C, dom, el, reg);
  const actMod = mods.actions(C, nodes, dom, el, reg, sec);

  const { state } = nodes;
  const { regions, pageRegion, regionOf, actionRegions, viewing, decide, positionOf } = reg;
  const { beyond, disabledActions } = actMod;

  const rawActions = actMod.collectActions();
  const { actions, activeDialogs } = actMod.scopeToActiveDialogs(rawActions);
  const scrollActions = scrolls.collect();
  const nestedScrollPositions = [
    ...new Map(scrollActions.map((action) => [action.scroll_id, action.target_state.scrollTop])),
  ].map(([node, top]) => [node, top]);
  // What the freshness marker compares: the actions as an observation of the viewport alone describes them. The check
  // before a choice observes that way, so context borrowed from beyond the viewport must not enter the marker.
  const marked = actions.map(({ rect, ...action }) => action);
  actMod.attachDuplicateContexts(marked);
  actMod.attachDuplicateContexts([...actions, ...beyond.map((entry) => entry.action)]);
  const lines = readMod.textLines();
  // Whole-document visible text digest + bounded unique lines so off-viewport AJAX additions are detectable and reportable.
  let docChars = 0;
  let docHash = 2166136261;
  const doc_lines = [];
  const seenDocLines = new Set();
  for (const line of lines) {
    const v = line.value;
    docChars += v.length;
    for (let i = 0; i < v.length; i++) {
      docHash ^= v.charCodeAt(i);
      docHash = Math.imul(docHash, 16777619);
    }
    const trimmed = v.trim();
    if (trimmed && !seenDocLines.has(trimmed)) {
      seenDocLines.add(trimmed);
      if (doc_lines.length < 1200) doc_lines.push(trimmed.slice(0, 120));
    }
  }
  const doc_text_sig = `${docChars}:${(docHash >>> 0).toString(16)}`;
  // The freshness marker always uses the viewport text in DOM order, whatever the view.
  const base = readMod.fitText(lines.filter((line) => line.inView));
  const text = base.text;
  const hasReadTable = readMod.readKinds.includes("table");
  const displayLines = hasReadTable ? lines.filter((line) => !readMod.inReadTable(line.parent)) : lines;
  const shown = viewing
    ? readMod.viewText(displayLines)
    : hasReadTable
      ? readMod.fitText(displayLines.filter((line) => line.inView))
      : base;
  for (const line of shown.taken) if (line.region) line.region.shown_chars += line.shown;
  const height = document.documentElement.scrollHeight;
  const formFields = fresh.formFieldsKey();
  // Clone formFields so marker and page_key share no array references (some CDP serializers mark shared refs circular).
  const page_key = [...fresh.viewportKey(), formFields.map((row) => [...row])];

  const guards = {};
  for (const action of actions) {
    if (!(action.node in guards)) guards[action.node] = state.guard(state.nodes.get(action.node));
  }

  // Compare meaning and identity. Geometry is always resolved and hit-tested just before input.
  const marker = [
    ...fresh.viewportKey(),
    document.title,
    text,
    marked,
    formFields,
    ...(nestedScrollPositions.length ? [nestedScrollPositions] : []),
  ];

  let chosen = actions;
  if (viewing) {
    chosen = actions
      .filter((action) => decide(actionRegions.get(action)).view !== "skip")
      .map((action, index) => ({ action, index }))
      .sort(
        (a, b) =>
          decide(actionRegions.get(a.action)).order - decide(actionRegions.get(b.action)).order || a.index - b.index,
      )
      .map(({ action }) => action);
  } else if (activeDialogs.length) {
    chosen = actions
      .map((action, index) => ({ action, index, order: decide(actionRegions.get(action)).order }))
      .sort((a, b) => a.order - b.order || a.index - b.index)
      .map(({ action }) => action);
  }
  chosen = actMod.takeCapped(chosen, C.MAX_ACTIONS, (action) => action);
  const omitted_actions = actions.length - chosen.length;
  // The region key goes on the action for the run log only; the marker above was taken without it.
  for (const action of chosen) {
    const region = actionRegions.get(action);
    region.shown_actions++;
    action.region = region.key;
  }

  // The nearest elements beyond the viewport, back in DOM order, after those in view.
  const beyondKept = actMod
    .takeCapped(
      beyond
        .map((entry, index) => ({ ...entry, index }))
        .filter(({ action }) => !viewing || decide(actionRegions.get(action)).view !== "skip")
        .sort((a, b) => a.distance - b.distance || a.index - b.index),
      C.MAX_BEYOND,
      (entry) => entry.action,
    )
    .sort((a, b) => a.index - b.index)
    .map(({ action }) => action);
  for (const action of beyondKept) {
    if (!(action.node in guards)) guards[action.node] = state.guard(state.nodes.get(action.node));
    action.region = actionRegions.get(action).key;
  }

  chosen = [...chosen, ...beyondKept, ...scrollActions];
  chosen.forEach((action, index) => {
    if (!action.id) action.id = `e${index + 1}`;
  });
  if (scrollY + innerHeight < height - 2) {
    chosen.push({ id: "scroll_down", kind: "scroll", label: "Scroll down", delta: C.SCROLL_STEP });
  }
  if (scrollY > 0) chosen.push({ id: "scroll_up", kind: "scroll", label: "Scroll up", delta: -C.SCROLL_STEP });
  chosen.push({ id: "wait", kind: "wait", label: "Wait for the page to update" });

  // The page's outline: every region with content, how much of it is shown, and where it is.
  const outline = [pageRegion, ...regions]
    .filter((region) => region.text_chars || region.actions || region.offscreen_actions)
    .filter((region) => !region.element || el.isVisible(region.element));
  const regionSummary = outline.slice(0, C.MAX_REGIONS).map((region) => {
    const summary = {
      key: region.key,
      position: positionOf(region),
      text_chars: region.text_chars,
      shown_chars: region.shown_chars,
      actions: region.actions,
      shown_actions: region.shown_actions,
      offscreen_actions: region.offscreen_actions,
    };
    if (viewing && decide(region).view) summary.view = decide(region).view;
    return summary;
  });

  state.region = (element) => regionOf(element).key;
  const read = readMod.buildReadLayer(lines);
  const offscreenTables = readMod.buildOffscreenTables();

  const regionTexts = {};
  const regionTextLen = {};
  for (const line of lines) {
    const key = line.region?.key;
    if (!key) continue;
    const prev = regionTextLen[key] ?? 0;
    if (prev >= 12000) continue;
    if (!(key in regionTexts) && Object.keys(regionTexts).length >= 50) continue;
    const piece = line.value.slice(0, 12000 - prev);
    regionTexts[key] = key in regionTexts ? `${regionTexts[key]}\n${piece}` : piece;
    regionTextLen[key] = prev + piece.length + 1;
  }

  return {
    url: location.href,
    title: document.title,
    w: innerWidth,
    h: innerHeight,
    text: shown.text,
    // The same text line by line, each with its text node's id (0 for a region heading), for reads that scroll.
    ...(view.lines
      ? { lines: shown.taken.map((l) => [l.node ? nodes.textId(l.node) : 0, l.value.slice(0, l.shown)]) }
      : {}),
    scroll: { y: scrollY, height },
    actions: chosen,
    marker,
    doc_text_sig,
    doc_lines,
    page_key,
    guards,
    omitted_actions,
    regions: regionSummary,
    omitted_regions: outline.length - regionSummary.length,
    ...(Object.keys(regionTexts).length ? { region_texts: regionTexts } : {}),
    ...(disabledActions.length ? { disabled_actions: disabledActions } : {}),
    ...(read ? { read } : {}),
    ...(offscreenTables ? { offscreen_tables: offscreenTables } : {}),
    ...(beyond.length > beyondKept.length ? { omitted_beyond: beyond.length - beyondKept.length } : {}),
  };
};
