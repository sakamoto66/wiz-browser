(() => {
  if (window.__browserLabRecorder) return;
  window.__browserLabRecorder = true;
  const read = () => __SNAPSHOT__;
  const inFrame = window !== window.top;
  // Words that mark a field or region name as secret. A match only ever masks more, never less.
  // A space in a phrase matches any separator or none: 'api key' covers api_key, api-key, apiKey, user[api][key].
  const phrases = (list, gap) => list.map(phrase => phrase.replaceAll(' ', gap));
  const latinGap = '[\\s_.:\\/[\\]-]*';
  const secretWords = new RegExp([
    /pass|pwd|\bpw\b|secret|token|otp|cvv|cvc|card|ssn|\bpin\b|パスワード|暗証|認証コード|カード/.source,
    ...phrases([
      'api key', 'private key', 'access key', 'credential', 'recovery phrase', 'seed phrase', 'mnemonic',
      'security answer', 'security question', 'security code', 'verification code', 'confirmation code',
      'one time code', 'auth code', '2fa code', 'mfa code', 'two factor code', 'recovery code',
      'account number', 'routing number', 'iban', 'my number',
    ], latinGap),
    // 'no' must end there, so that account_notes and account_notification stay readable.
    ...phrases(['account no', 'routing no'], latinGap).map(pattern => pattern + '(?![a-z])'),
    ...phrases([
      '秘密の 質問', '秘密の 答え', '合言葉', 'ワンタイム コード', '認証 番号', '確認 コード', '確認 番号',
      'セキュリティー? コード', '口座 番号', '口座 名義', '個人 番号', 'マイナンバー',
    ], '[\\s・･_-]*'),
  ].join('|'), 'i');
  // accountNoConfirm: here the capital ends 'no'. This needs a pattern without the i flag.
  const camelNo = new RegExp('(?:[Aa]ccount|[Rr]outing)' + latinGap + '[Nn]o(?=[A-Z])');
  const secretName = text => secretWords.test(text) || camelNo.test(text);
  const secretAutocomplete = /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/;
  const everPassword = new WeakSet();
  const secret = (e, label) => e.type === 'password' || everPassword.has(e) ||
    secretAutocomplete.test(e.getAttribute('autocomplete') || '') ||
    secretName([e.name, e.id, e.getAttribute('aria-label'), e.getAttribute('placeholder'), label].join(' '));
  // A GET form copies field values into the URL under any key, so no query value is kept.
  const safeUrl = () => {
    const url = new URL(location.href);
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, '<redacted>');
    if (url.hash.includes('=')) url.hash = '<redacted>';
    return url.href;
  };
  // A region key is built from labels and headings. A segment whose name looks secret keeps only its kind.
  const safeRegion = key => (key || '').split('/').map(segment => {
    const [kind, ...name] = segment.split(':');
    return name.length && secretName(name.join(':')) ? kind + ':<redacted>' : segment;
  }).join('/');
  const send = event => {
    const payload = {...event, url: safeUrl()};
    window.__browserLabRecord?.(inFrame ? {...payload, kind: 'unsupported', reason: 'iframe'} : payload);
  };
  // Listeners on window see shadow DOM events retargeted to the host; use the original target.
  const origin = event => event.composedPath()[0];
  const describe = target => {
    const element = target instanceof Element ? target : target?.parentElement;
    if (!element) return null;
    read();
    const lab = window.__browserLab;
    // Only what the snapshot offers is recorded, under the name the agent sees. A plain
    // paragraph or the page margin has no such action, and its innerText is the page, not a label.
    const found = lab?.describe(element);
    if (!found) return null;
    return {...found, region: safeRegion(lab?.region?.(found.element))};
  };
  let timer = null;
  const sendPage = () => {
    if (inFrame) return;
    const state = read();
    if (!state) return;
    // The outline only: where each region is and how much it holds. No text from inside it.
    const regions = state.regions.map(r => ({key: safeRegion(r.key), position: r.position,
      text_chars: r.text_chars, actions: r.actions, offscreen_actions: r.offscreen_actions}));
    window.__browserLabRecord?.({kind: 'page', url: safeUrl(), title: state.title, text: state.text.slice(0, 2000), regions});
  };
  const action = event => {
    send({kind: 'action', ...event, scroll: scrollState()});
    clearTimeout(timer);
    timer = setTimeout(sendPage, 400);
  };
  const MAX_SCROLL_REGIONS = 50;
  const scrollState = () => {
    const root = document.scrollingElement || document.documentElement;
    const regions = [{
      id: 0, x: window.scrollX, y: window.scrollY,
      viewport_width: document.documentElement.clientWidth, viewport_height: document.documentElement.clientHeight,
      content_width: root.scrollWidth, content_height: root.scrollHeight,
      rect_left: 0, rect_top: 0,
      rect_width: document.documentElement.clientWidth, rect_height: document.documentElement.clientHeight,
    }];
    const visit = parent => {
      if (regions.length >= MAX_SCROLL_REGIONS) return;
      for (const element of parent.children || []) {
        if (regions.length >= MAX_SCROLL_REGIONS) return;
        const style = getComputedStyle(element);
        const scrollableX = /^(auto|scroll|overlay)$/.test(style.overflowX) && element.scrollWidth > element.clientWidth;
        const scrollableY = /^(auto|scroll|overlay)$/.test(style.overflowY) && element.scrollHeight > element.clientHeight;
        if (scrollableX || scrollableY) {
          const rect = element.getBoundingClientRect();
          regions.push({
            id: regions.length, x: element.scrollLeft, y: element.scrollTop,
            viewport_width: element.clientWidth, viewport_height: element.clientHeight,
            content_width: element.scrollWidth, content_height: element.scrollHeight,
            rect_left: rect.left, rect_top: rect.top, rect_width: rect.width, rect_height: rect.height,
          });
        }
        if (element.shadowRoot) visit(element.shadowRoot);
        visit(element);
      }
    };
    visit(document);
    return regions;
  };
  const textField = e => e.matches?.('input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=image]),textarea,select');

  addEventListener('focusin', event => {
    if (event.isTrusted && origin(event).type === 'password') everPassword.add(origin(event));
  }, true);
  addEventListener('click', event => {
    if (!event.isTrusted) return;
    const found = describe(origin(event));
    if (!found || textField(found.element) || ['checkbox', 'radio'].includes(found.element.type)) return;
    action({operation: 'click', role: found.role, label: found.label, region: found.region});
  }, true);
  const onChange = event => {
    if (!event.isTrusted) return;
    const found = describe(origin(event)), e = found?.element;
    if (!e) return;
    const base = {role: found.role, label: found.label, region: found.region};
    if (e.type === 'file') send({kind: 'unsupported', reason: 'file_input', ...base});
    else if (['checkbox', 'radio'].includes(e.type)) action({operation: 'toggle', checked: e.checked, ...base});
    else if (secret(e, found.label)) action({operation: 'fill', value: '<redacted>', ...base});
    else if (e.tagName === 'SELECT') {
      action({operation: 'select', value: [...e.selectedOptions].map(o => o.label).join(', '), ...base});
    } else action({operation: 'fill', value: e.value, ...base});
  };
  addEventListener('focusout', event => {
    if (!event.isTrusted || !origin(event).isContentEditable) return;
    const found = describe(origin(event));
    if (found) action({operation: 'fill', role: found.role, label: found.label, region: found.region,
      value: secret(found.element, found.label) ? '<redacted>' : found.element.innerText.slice(0, 500)});
  }, true);
  const onSubmit = event => {
    if (!event.isTrusted) return;
    action({operation: 'submit', role: 'form', label: event.target.getAttribute('aria-label') || event.target.name || ''});
  };
  // change and submit are not composed, so they stop at their shadow root and never reach window.
  // Each open shadow root gets these two listeners; composed events are heard on window only once.
  const listen = root => {
    root.addEventListener('change', onChange, true);
    root.addEventListener('submit', onSubmit, true);
  };
  listen(window);
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (...args) {
    const root = attach.apply(this, args);
    if (root.mode === 'open') listen(root);
    return root;
  };
  // Declarative shadow roots are created by the parser without attachShadow.
  const listenDeclarative = () => {
    const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
    for (let e = walker.nextNode(); e; e = walker.nextNode()) if (e.shadowRoot) listen(e.shadowRoot);
  };
  addEventListener('DOMContentLoaded', listenDeclarative);
  // Enter is the only key ever looked at. Nothing else typed reaches this listener's output.
  addEventListener('keydown', event => {
    if (!event.isTrusted || event.key !== 'Enter') return;
    const found = describe(origin(event));
    if (found) action({operation: 'press_enter', role: found.role, label: found.label, region: found.region});
  }, true);
  addEventListener('load', sendPage);
  // The tab came to the front: the person switched to it. Not sent for the tab's first view.
  addEventListener('visibilitychange', () => {
    if (!inFrame && document.visibilityState === 'visible') send({kind: 'tab', change: 'switched', title: document.title});
  });
})();
