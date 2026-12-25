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

// The widest space between two rows of one list that still counts as unbroken. A virtual list's spacer is wider.
const ROW_GAP_PX = 64;

/**
 * The items in view. With \`ahead\`, also the items already in the document that follow them without a break, and
 * \`reach\`: how far down (in viewport pixels) every list in view has been read, so a scan can scroll there at once.
 * A list breaks at a wide gap, an item with no text yet, or a repeated text (a placeholder).
 */
export function rowsScript(knownSigs: string[] = [], ahead = false): string {
  return `(() => {
  ${GROUP_SIG}
  const lists=new Map(), read=new Set(), ends=[];
  const textOf=e=>String(e.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  // Inside a box that scrolls or clips its content, being in the document does not mean the page scrolls to it.
  const boxed=e=>{
    for (let a=e.parentElement; a && a!==document.body && a!==document.documentElement; a=a.parentElement)
      if (a.scrollHeight>a.clientHeight+1 && getComputedStyle(a).overflowY!=='visible') return true;
    return false;
  };
  const all=${itemsScript(knownSigs)}();
  for (const e of all) {
    const r=e.getBoundingClientRect();
    if (r.height<=0 || r.width<=0) continue;
    const key=groupSig(e)+'<'+(e.parentElement ? groupSig(e.parentElement) : '');
    if (!lists.has(key)) lists.set(key, []);
    lists.get(key).push({e, top: r.top, bottom: r.bottom, seen: r.bottom>0 && r.top<innerHeight});
  }
  for (const list of lists.values()) {
    const view=list.filter(row=>row.seen);
    for (const row of view) read.add(row.e);
    if (!${ahead} || !view.length) continue;
    let end=Math.max(...view.map(row=>row.bottom));
    const below=list.filter(row=>row.top>=innerHeight).sort((a,b)=>a.top-b.top);
    // Counted before reading, so that the first of several placeholders is left out too.
    const times=new Map();
    for (const row of [...view, ...below]) times.set(textOf(row.e), (times.get(textOf(row.e)) || 0) + 1);
    for (const row of below) {
      const text=textOf(row.e);
      if (row.top>end+${ROW_GAP_PX} || !text || times.get(text)>1 || boxed(row.e)) break;
      read.add(row.e);
      end=Math.max(end, row.bottom);
    }
    ends.push(end);
  }
  const rows=all.filter(e=>read.has(e)).map(textOf).filter(Boolean);
  return ${ahead} ? {rows, reach: ends.length ? Math.floor(Math.min(...ends)) : 0} : rows;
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
