/** List/table item reading scripts used by compare and collect scans (read-only). */

// The text of the row, card, or list item each observed element is in, for comparing items. Page text only;
// field values are not part of innerText.
export const CONTEXTS = `(nodes => {
  const c=window.__browserLab, out={};
  for (const node of nodes) {
    const e=c?.nodes.get(node);
    if (!e?.isConnected) continue;
    const item=e.closest('tr,li,[role="row"],[role="listitem"],article,[role="article"]') || e.parentElement;
    out[node]=String(item?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  }
  return out;
})`;

// Shared signature for matching a repeated list container across pages (e.g. a shorter final page).
const GROUP_SIG = `const groupSig=e=>e.tagName+'|'+(e.getAttribute('class') ?? '')+'|'+(e.getAttribute('role') ?? '');`;

// The items of lists and tables, header rows left out, in document order. drilldown finds its rows with it too.
// When knownSigs is provided, containers whose signature matched a main list on a previous page keep 1-2 items.
function itemsScript(knownSigs: string[] = []): string {
  const known = JSON.stringify(knownSigs);
  return `(() => {
  const ROW='tr,[role="row"]', BLOCK=new Set(['DIV','LI','ARTICLE','SECTION','A','DD']);
  const SKIP='nav,header,footer,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[role="dialog"]';
  ${GROUP_SIG}
  const knownList=${known};
  const knownSet=new Set(knownList);
  const knownParents=new Set(knownList.map(s=>s.slice(s.indexOf('<')+1)));
  const items=new Set(document.querySelectorAll(ROW));
  for (const parent of document.querySelectorAll('body *')) {
    const pSig=knownSet.size ? groupSig(parent) : '';
    if (parent.childElementCount<3 && !(knownSet.size && knownParents.has(pSig))) continue;
    const groups=new Map();
    for (const child of parent.children) {
      if (!BLOCK.has(child.tagName) && !child.matches('[role="listitem"],[role="article"]')) continue;
      const key=groupSig(child);
      groups.set(key, [...(groups.get(key) || []), child]);
    }
    for (const [key, group] of groups.entries()) {
      if (group.length<3 && !(knownSet.size && knownSet.has(key+'<'+pSig))) continue;
      for (const e of group) if ((e.textContent || '').trim()) items.add(e);
    }
  }
  const length=e=>(e.textContent || '').replace(/\\s+/g, '').length;
  const up=new Map(), kids=new Map();
  for (const e of items) {
    let a=e.parentElement;
    while (a && !items.has(a)) a=a.parentElement;
    up.set(e, a);
    if (a) kids.set(a, [...(kids.get(a) || []), e]);
  }
  const wrapper=e=>{
    const inner=kids.get(e) || [];
    return inner.length>=2 && (length(e)>1500 || inner.reduce((n,d)=>n+length(d),0)>=0.85*length(e));
  };
  const kept=e=>{
    if (e.closest(SKIP) || wrapper(e)) return false;
    for (let a=up.get(e); a; a=up.get(a)) if (!a.closest(SKIP) && !wrapper(a)) return false;
    return true;
  };
  const header=e=>e.querySelector('th,[role="columnheader"]') && !e.querySelector('td,[role="cell"],[role="gridcell"]');
  return [...items].filter(e=>!header(e) && kept(e))
    .sort((a,b)=>a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING?-1:1);
})`;
}

export const ITEMS = itemsScript();

export function rowsScript(knownSigs: string[] = []): string {
  return `(() => {
  const out=[];
  for (const e of ${itemsScript(knownSigs)}()) {
    const r=e.getBoundingClientRect();
    if (r.height<=0 || r.width<=0 || r.bottom<=0 || r.top>=innerHeight) continue;
    const text=String(e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
    if (text) out.push(text);
  }
  return out;
})()`;
}

export const ROWS = rowsScript();

// Signatures of the longest rendered list(s) with at least 3 items, for carrying onto shorter later pages.
export const MAIN_LIST_SIGS = `(() => {
  ${GROUP_SIG}
  const lists=new Map();
  for (const e of ${ITEMS}()) {
    const r=e.getBoundingClientRect();
    if (r.height<=0 || r.width<=0) continue;
    if (!String(e.innerText || '').trim()) continue;
    const key=groupSig(e)+'<'+(e.parentElement ? groupSig(e.parentElement) : '');
    lists.set(key, (lists.get(key) || 0) + 1);
  }
  let max=0;
  for (const count of lists.values()) if (count>max) max=count;
  if (max<3) return [];
  return [...lists.entries()].filter(([, count]) => count===max).map(([key]) => key);
})()`;

// Where the main list ends: the bottom, in the viewport, of the last item of the longest list.
export const LIST_END = `(() => {
  const sig=e=>e.tagName+'|'+e.getAttribute('class');
  const lists=new Map();
  for (const e of ${ITEMS}()) {
    if (!(e.getBoundingClientRect().height>0)) continue;
    const key=sig(e)+'<'+(e.parentElement ? sig(e.parentElement) : '');
    lists.set(key, [...(lists.get(key) || []), e]);
  }
  let longest=[];
  for (const list of lists.values()) if (list.length>longest.length) longest=list;
  return longest.length>=3 ? Math.round(longest.at(-1).getBoundingClientRect().bottom) : null;
})()`;
