/** Target resolution, reveal, focus check, and dropdown option selection scripts. */

// Node ids are code-owned references to observed elements, never model output.
// Where to click an observed element, or why not: gone, disabled, hidden, read-only, outside the viewport, or
// covered (with what covers it).
export const RESOLVE_TARGET = `(action => {
  const c=window.__browserLab, e=c?.nodes.get(action.node);
  if (!e?.isConnected) return {reason:'gone'};
  if (e.matches(':disabled') || c.closest(e,'[aria-disabled="true"],[inert]')) return {reason:'disabled'};
  const toggle=e.tagName==='INPUT' && ['checkbox','radio'].includes(e.type);
  const editor=e.tagName==='TEXTAREA' ? c.closest(e, '.monaco-editor,.ace_editor,.CodeMirror') : null;
  const ownVisible=e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  const hiddenByAria=Boolean(c.closest(e,'[aria-hidden="true"],[inert]'));
  const labels=[...(e.labels || [])].filter(l=>l.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  const editorVisible=Boolean(editor && !hiddenByAria && editor.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  if (!ownVisible && !(toggle && !hiddenByAria && labels.length) && !editorVisible) return {reason:'hidden'};
  // Another option may have taken the value since: the label says which one was chosen.
  if (action.kind==='select' && e.tagName==='SELECT' &&
      ![...e.options].some(o=>o.value===action.value && String(action.label).endsWith('→ '+(action.deselect ? 'deselect ' : '')+o.label)))
    return {reason:'gone'};
  if (action.kind==='fill' && (e.readOnly || e.getAttribute('aria-readonly')==='true')) return {reason:'read_only'};
  const tryPoint=(x,y)=>{
    if (x<0 || y<0 || x>=innerWidth || y>=innerHeight) return null;
    if (c.hit(e,x,y)) return {x,y};
    covered ??= c.cover(x,y);
    return null;
  };
  // A link can hold a control of its own, such as "Add to cart" on a product card: that one takes the click there.
  const inner=({x,y})=>{
    if (action.kind!=='click' || !e.matches('a[href],summary')) return false;
    const found=c.describe(c.top(x,y));
    return Boolean(found && found.element!==e && e.contains(found.element) && found.label!==action.label);
  };
  let covered=null, onInner=null;
  if (ownVisible && !(editorVisible && editor)) {
    const rects=[e.getBoundingClientRect(), ...e.getClientRects()].filter(r=>r.width && r.height);
    for (const r of rects) {
      const hit=tryPoint(r.x+r.width/2, r.y+r.height/2);
      if (hit && !inner(hit)) return hit;
      onInner ??= hit;
    }
    for (const r of onInner ? rects : []) {
      for (const [fx,fy] of [[.5,.25],[.5,.75],[.25,.5],[.75,.5],[.1,.1],[.9,.1],[.1,.9],[.9,.9]]) {
        const hit=tryPoint(r.x+r.width*fx, r.y+r.height*fy);
        if (hit && !inner(hit)) return hit;
      }
    }
    if (onInner) return onInner;
  }
  for (const label of labels) {
    const r=label.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const y=r.y+r.height/2, edge=Math.min(8, r.width/4);
    for (const x of [r.x+r.width/2, r.right-edge, r.left+edge, r.x+r.width*0.75, r.x+r.width*0.25]) {
      const hit=tryPoint(x, y);
      if (hit) return hit;
    }
  }
  if (editorVisible && editor) {
    const surface=editor.querySelector('.view-lines,.ace_content,.CodeMirror-lines') || editor;
    const r=surface.getBoundingClientRect();
    if (r.width && r.height) {
      for (const [x, y] of [
        [r.x+Math.min(24, r.width/4), r.y+Math.min(18, r.height/4)],
        [r.x+r.width/2, r.y+r.height/2],
      ]) {
        if (x<0 || y<0 || x>=innerWidth || y>=innerHeight) continue;
        const top=c.top(x, y);
        if (top && editor.contains(top) && !top.closest('dialog,[role="dialog"],[aria-modal="true"],button,a[href]')) {
          return {x, y, widget:true};
        }
        covered ??= c.cover(x, y);
      }
    }
  }
  return covered ? {reason:'covered', cover:covered} : {reason:'outside'};
})`;

// Scrolls an observed element (or its visible label / code-editor surface when the input itself is hidden) into view.
export const REVEAL = `(node => {
  const c=window.__browserLab, e=c?.nodes.get(node);
  if (!e?.isConnected) return false;
  let target=e;
  if (!e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) {
    if (e.tagName==='INPUT' && ['checkbox','radio'].includes(e.type)) {
      target=[...(e.labels || [])].find(l=>l.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) || e;
    } else if (e.tagName==='TEXTAREA') {
      target=c.closest(e, '.monaco-editor,.ace_editor,.CodeMirror') || e;
    }
  }
  target.scrollIntoView({block: "center", inline: "nearest", behavior: "instant"});
  return true;
})`;

// Checks whether an observed node currently holds keyboard focus (in the document or its shadow root).
export const IS_FOCUSED = `(node => {
  const e=window.__browserLab?.nodes.get(node);
  if (!e?.isConnected) return false;
  const root=e.getRootNode();
  return root.activeElement===e || document.activeElement===e;
})`;

// Selects what an observed text field holds, for a page that keeps Ctrl+A from doing it (a digits-only key filter).
export const SELECT_TEXT = `(node => {
  const e=window.__browserLab?.nodes.get(node);
  if (!e?.isConnected || !/^(INPUT|TEXTAREA)$/.test(e.tagName) || e.getRootNode().activeElement!==e) return;
  if (e.value && !(e.selectionStart===0 && e.selectionEnd===e.value.length)) e.select();
})`;

export const SELECT_OPTION = `(action => {
  const e=window.__browserLab.nodes.get(action.node);
  if (e.tagName!=='SELECT') return false;
  const same=[...e.options].filter(o=>o.value===action.value &&
      !o.disabled && !o.closest('optgroup[disabled]'));
  // Options can share a value: the label says which one was offered.
  const opt=same.find(o=>String(action.label).endsWith('→ '+(action.deselect ? 'deselect ' : '')+o.label)) ?? same[0];
  if (!opt) return false;
  if (e.multiple) opt.selected=!action.deselect;
  else { e.value=action.value; if (!opt.selected) opt.selected=true; }
  e.dispatchEvent(new Event('input',{bubbles:true}));
  e.dispatchEvent(new Event('change',{bubbles:true}));
  return true;
})`;
