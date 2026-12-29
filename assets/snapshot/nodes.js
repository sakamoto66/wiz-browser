() => {
  // Stable node ids across snapshots of the same document.
  if (!window.__browserLab) window.__browserLab = { ids: new WeakMap(), nodes: new Map(), next: 1 };
  const state = window.__browserLab;
  state.everPassword ??= new WeakSet();

  const nodeId = (element) => {
    if (!state.ids.has(element)) state.ids.set(element, state.next++);
    const id = state.ids.get(element);
    state.nodes.set(id, element);
    return id;
  };

  // Text nodes are numbered apart from elements, whose ids reach the actions.
  const textId = (node) => {
    state.textIds ??= new WeakMap();
    if (!state.textIds.has(node)) {
      state.nextText = (state.nextText ?? 0) + 1;
      state.textIds.set(node, state.nextText);
    }
    return state.textIds.get(node);
  };

  const forgetDisconnected = () => {
    for (const [id, element] of state.nodes) {
      if (!element.isConnected) state.nodes.delete(id);
    }
  };
  forgetDisconnected();

  return { state, nodeId, textId, forgetDisconnected };
};
