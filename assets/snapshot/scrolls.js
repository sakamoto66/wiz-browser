(C, nodes, dom, el, reg) => {
  const { state, nodeId } = nodes;
  const { walkDeep, flatParent, closestDeep } = dom;
  const { readable } = reg;
  const CLIPPING = /^(auto|overlay|scroll|hidden|clip)$/;
  const OVERFLOW = /^(auto|overlay|scroll)$/;

  const visibleRect = (element) => {
    const own = element.getBoundingClientRect();
    let left = Math.max(0, own.left);
    let top = Math.max(0, own.top);
    let right = Math.min(innerWidth, own.right);
    let bottom = Math.min(innerHeight, own.bottom);
    for (let parent = flatParent(element); parent instanceof Element; parent = flatParent(parent)) {
      const style = getComputedStyle(parent);
      if (!CLIPPING.test(style.overflowX) && !CLIPPING.test(style.overflowY)) continue;
      const rect = parent.getBoundingClientRect();
      if (CLIPPING.test(style.overflowX)) {
        left = Math.max(left, rect.left + parent.clientLeft);
        right = Math.min(right, rect.left + parent.clientLeft + parent.clientWidth);
      }
      if (CLIPPING.test(style.overflowY)) {
        top = Math.max(top, rect.top + parent.clientTop);
        bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight);
      }
    }
    if (right <= left || bottom <= top) return null;
    return { x: left, y: top, w: right - left, h: bottom - top };
  };

  const scrollState = (element) => {
    if (
      !element?.isConnected ||
      element === document.scrollingElement ||
      element === document.documentElement ||
      element === document.body ||
      !el.isVisible(element)
    ) {
      return null;
    }
    const overflowY = getComputedStyle(element).overflowY;
    if (!OVERFLOW.test(overflowY) || element.scrollHeight <= element.clientHeight) return null;
    const rect = visibleRect(element);
    if (!rect) return null;
    return {
      rect,
      overflowY,
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    };
  };
  state.scrollState = scrollState;

  const position = (rect) =>
    `x=${Math.round(rect.x)}, y=${Math.round(rect.y)}, w=${Math.round(rect.w)}, h=${Math.round(rect.h)}`;

  const collect = () => {
    const areas = [];
    for (const element of walkDeep(document, NodeFilter.SHOW_ELEMENT)) {
      if (!readable(element)) continue;
      const targetState = scrollState(element);
      if (!targetState) continue;
      const node = nodeId(element);
      const choices = [];
      if (targetState.scrollTop > 0) choices.push({ direction: "up", delta: -C.SCROLL_STEP });
      if (targetState.scrollTop + targetState.clientHeight < targetState.scrollHeight - 1) {
        choices.push({ direction: "down", delta: C.SCROLL_STEP });
      }
      if (!choices.length) continue;
      const navRegion = Boolean(closestDeep(element, 'nav,aside,[role="navigation"]'));
      areas.push({ node, targetState, choices, navRegion });
      if (areas.length >= C.MAX_SCROLL_AREAS) break;
    }
    return areas.flatMap(({ node, targetState, choices, navRegion }) =>
      choices.map(({ direction, delta }) => ({
        id: `scroll_area_${node}_${direction}`,
        kind: "scroll_element",
        node,
        scroll_id: node,
        target_state: targetState,
        rect: targetState.rect,
        delta,
        ...(navRegion ? { nav_region: true } : {}),
        label: `Scroll area ${node} ${direction} 560 CSS px (${position(targetState.rect)})`,
      })),
    );
  };

  return { collect };
};
