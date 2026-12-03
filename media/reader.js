// bi-oku - the PDF webview.
//
// Draws the PDF with pdf.js (canvas + text layer, pages rendered lazily),
// lets Bilen select text and highlight it, with or without a note, and shows
// every mark from <book>.annotations.json: highlights on the page, notes in
// the right margin. Changes go to the extension, which writes the file at once.
//
// Annotation shapes (see README.md):
//   highlight: {id, type:"highlight", author, created, page, text, comment, rects:[[l,t,w,h],...]}
//              rects are fractions of the page size; Claude may give "quote" instead of rects.
//   note:      {id, type:"note", author, created, page, text, near?, on?}
//              placed level with the "near" words, or with the highlight "on" names.
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const viewer = $('viewer');
const MARGIN_W = 262;

let cfg, pdfjsLib, pdf;
let pages = [];
let anns = [];
let scale = 1, fitMode = true;
const resolved = new Map();   // cache: annotation anchor text -> rects found in the text layer

// ---------- messages ----------
window.addEventListener('message', async (e) => {
  const m = e.data;
  if (m.type === 'init') { cfg = m; try { await start(); } catch (err) { status('Could not open: ' + err.message, true); log(err.stack); } }
  else if (m.type === 'annotations') { anns = m.annotations; renderAllAnns(); }
  else if (m.type === 'saved') status('Saved ' + nowStr().slice(11));
  else if (m.type === 'error') status(m.text, true);
});
vscode.postMessage({ type: 'ready' });

function status(t, err) { const s = $('status'); s.textContent = t || ''; s.classList.toggle('error', !!err); }
function log(t) { vscode.postMessage({ type: 'log', text: String(t) }); }
function nowStr() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
}
function newId(p) { return p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
const clean = (s) => s.replace(/\s+/g, ' ').trim();
const isClaude = (a) => /^claude$/i.test(a.author || '');

// ---------- start ----------
async function start() {
  $('title').textContent = cfg.title;
  document.title = cfg.title;
  status('Loading…');
  pdfjsLib = await import(cfg.pdfjs + '/build/pdf.mjs');
  // The worker comes from another origin, so start it from a blob of its source.
  const wsrc = await (await fetch(cfg.pdfjs + '/build/pdf.worker.mjs')).text();
  pdfjsLib.GlobalWorkerOptions.workerPort =
    new Worker(URL.createObjectURL(new Blob([wsrc], { type: 'text/javascript' })), { type: 'module' });
  const data = await (await fetch(cfg.pdfUrl)).arrayBuffer();
  pdf = await pdfjsLib.getDocument({
    data, useWorkerFetch: false, isEvalSupported: false,
    standardFontDataUrl: cfg.pdfjs + '/web/standard_fonts/',
    cMapUrl: cfg.pdfjs + '/web/cmaps/',
    wasmUrl: cfg.pdfjs + '/web/wasm/',
    iccUrl: cfg.pdfjs + '/web/iccs/',
  }).promise;

  const vp1 = (await pdf.getPage(1)).getViewport({ scale: 1 });
  for (let i = 1; i <= pdf.numPages; i++) pages.push(makePage(i, vp1.width, vp1.height));
  $('pagecount').textContent = '/ ' + pdf.numPages;
  setPanel(cfg.sidebar || '', false);
  computeScale(); layoutAll();
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = e.target._p;
      p.visible = e.isIntersecting;
      if (p.visible) renderPage(p); else releasePage(p);
    }
  }, { root: viewer, rootMargin: '1500px 0px' });
  pages.forEach((p) => obs.observe(p.wrap));
  goTo(Math.min(Math.max(1, cfg.lastPage || 1), pdf.numPages));
  renderAllAnns();
  status('');
  buildOutline().catch((err) => log('outline: ' + err.message));
  // Real page sizes, in the background (pages may differ from page 1).
  for (const p of pages) {
    const vp = (await pdf.getPage(p.num)).getViewport({ scale: 1 });
    if (Math.abs(vp.width - p.w) > 0.5 || Math.abs(vp.height - p.h) > 0.5) {
      const keep = anchor(); p.w = vp.width; p.h = vp.height; layout(p); restore(keep);
    }
  }
}

function makePage(num, w, h) {
  const wrap = document.createElement('div'); wrap.className = 'wrap';
  const page = document.createElement('div'); page.className = 'page';
  const label = document.createElement('div'); label.className = 'pagelabel'; label.textContent = num;
  const hl = document.createElement('div'); hl.className = 'hlLayer';
  const margin = document.createElement('div'); margin.className = 'margin';
  page.append(label, hl, margin); wrap.append(page); viewer.append(wrap);
  const p = { num, w, h, wrap, page, hl, margin, canvas: null, text: null, rendered: null, busy: false, visible: false };
  wrap._p = p;
  page.addEventListener('click', (e) => onPageClick(p, e));
  page.addEventListener('contextmenu', (e) => {
    const card = closest(e.target, '.card');
    const a = card ? card._ann : hitHighlight(p, e);
    e.preventDefault();
    if (a) showMenu(a, e.clientX, e.clientY); else hideMenu();
  });
  return p;
}

// ---------- layout and zoom ----------
function computeScale() {
  if (!fitMode) return;
  const maxW = Math.max(...pages.map((p) => p.w));
  const avail = viewer.clientWidth - 32;   // the page fills the tab; notes become markers
  scale = Math.min(4, Math.max(0.3, avail / maxW));
}
function layout(p) {
  p.page.style.width = p.w * scale + 'px';
  p.page.style.height = p.h * scale + 'px';
  p.page.style.setProperty('--total-scale-factor', scale);
}
function layoutAll() {
  // A full note column only when there is room for it beside the page.
  const maxW = Math.max(...pages.map((p) => p.w)) * scale;
  viewer.classList.toggle('compact', viewer.clientWidth - maxW - 40 < 2 * MARGIN_W);
  pages.forEach(layout);
  $('zoomlabel').textContent = Math.round(scale * 100) + '%';
}
function anchor() {   // current page and how far into it, to keep the place on zoom
  const p = currentPage();
  return p ? { p, f: (viewer.scrollTop - p.wrap.offsetTop) / p.wrap.offsetHeight } : null;
}
function restore(a) { if (a) viewer.scrollTop = a.p.wrap.offsetTop + a.f * a.p.wrap.offsetHeight; }
function rezoom(fn) {
  const a = anchor(); fn(); layoutAll(); restore(a);
  pages.filter((p) => p.visible).forEach(renderPage);
  renderAllAnns();
}
$('zoomin').onclick = () => rezoom(() => { fitMode = false; scale = Math.min(4, scale * 1.15); });
$('zoomout').onclick = () => rezoom(() => { fitMode = false; scale = Math.max(0.3, scale / 1.15); });
$('fit').onclick = () => rezoom(() => { fitMode = true; computeScale(); });
let resizeT;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => { if (fitMode && pages.length) rezoom(computeScale); }, 200);
});

// ---------- pages ----------
async function renderPage(p) {
  if (p.rendered === scale || p.busy) return;
  p.busy = true;
  const s = scale;
  try {
    const page = await pdf.getPage(p.num);
    const vp = page.getViewport({ scale: s });
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width * dpr); canvas.height = Math.floor(vp.height * dpr);
    canvas.style.width = '100%'; canvas.style.height = '100%';
    await page.render({
      canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    }).promise;
    const text = document.createElement('div'); text.className = 'textLayer';
    const tl = new pdfjsLib.TextLayer({
      textContentSource: page.streamTextContent({ includeMarkedContent: true, disableNormalization: true }),
      container: text, viewport: vp,
    });
    await tl.render();
    const end = document.createElement('div'); end.className = 'endOfContent'; text.append(end);
    if (p.canvas) p.canvas.remove();
    if (p.text) p.text.remove();
    p.page.prepend(canvas); p.page.append(text);
    p.canvas = canvas; p.text = text; p.rendered = s;
  } catch (err) {
    if (!(err instanceof pdfjsLib.RenderingCancelledException)) log('page ' + p.num + ': ' + err.message);
  }
  p.busy = false;
  if (p.rendered === s) renderPageAnns(p);
  if (p.visible && p.rendered !== scale) renderPage(p);
  else if (!p.visible) releasePage(p);
}
function releasePage(p) {
  if (p.busy || !p.canvas) return;
  p.canvas.width = 0; p.canvas.remove(); p.canvas = null;
  if (p.text) { p.text.remove(); p.text = null; }
  p.rendered = null;
}

// ---------- page navigation ----------
function currentPage() {
  const y = viewer.scrollTop + viewer.clientHeight * 0.3;
  let lo = 0, hi = pages.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pages[mid].wrap.offsetTop <= y) lo = mid; else hi = mid - 1; }
  return pages[lo];
}
function goTo(n) { const p = pages[n - 1]; if (p) viewer.scrollTop = p.wrap.offsetTop - 8; }
let pageT, lastPosted = 0, ticking = false;
viewer.addEventListener('scroll', () => {
  if (ticking) return; ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const p = currentPage(); if (!p) return;
    if (document.activeElement !== $('pageno')) $('pageno').value = p.num;
    markOutline();
    clearTimeout(pageT);
    pageT = setTimeout(() => { if (p.num !== lastPosted) { lastPosted = p.num; vscode.postMessage({ type: 'page', page: p.num, pages: pages.length }); } }, 600);
  });
});
$('pageno').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const n = parseInt($('pageno').value, 10); if (n) goTo(n); $('pageno').blur(); }
});
$('prev').onclick = () => { const p = currentPage(); if (p) goTo(p.num - 1); };
$('next').onclick = () => { const p = currentPage(); if (p) goTo(p.num + 1); };

// ---------- finding text in a page (for Claude's quote/near anchors) ----------
const compact = (s) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\s­‐‑-]+/g, '');
function findText(p, needle) {
  if (!p.text || !needle) return null;
  const want = compact(needle);
  if (!want) return null;
  const chars = [], map = [];
  const walker = document.createTreeWalker(p.text, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    const t = n.nodeValue;
    for (let i = 0; i < t.length; i++) {
      const c = compact(t[i]);
      for (const ch of c) { chars.push(ch); map.push([n, i]); }
    }
  }
  const at = chars.join('').indexOf(want);
  if (at < 0) return null;
  const [sn, so] = map[at], [en, eo] = map[at + want.length - 1];
  const r = document.createRange(); r.setStart(sn, so); r.setEnd(en, eo + 1);
  return rangeRects(p, r);
}

// Rects of the text a range covers, as page fractions [l,t,w,h], merged by line.
function rangeRects(p, range) {
  const pr = p.page.getBoundingClientRect();
  const raw = [];
  const root = range.commonAncestorContainer.nodeType === 1 ? range.commonAncestorContainer : range.commonAncestorContainer.parentNode;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n;
  const nodes = root.nodeType === 3 ? [root] : [];
  while ((n = walker.nextNode())) nodes.push(n);
  if (range.startContainer.nodeType === 3 && !nodes.includes(range.startContainer)) nodes.unshift(range.startContainer);
  for (const node of nodes) {
    if (!range.intersectsNode(node)) continue;
    const r = document.createRange(); r.selectNodeContents(node);
    if (node === range.startContainer) r.setStart(node, range.startOffset);
    if (node === range.endContainer) r.setEnd(node, range.endOffset);
    for (const c of r.getClientRects()) {
      if (c.width < 0.5 || c.height < 0.5) continue;
      raw.push({ l: (c.left - pr.left) / pr.width, t: (c.top - pr.top) / pr.height, r: (c.right - pr.left) / pr.width, b: (c.bottom - pr.top) / pr.height });
    }
  }
  raw.sort((a, b) => a.t - b.t || a.l - b.l);
  const lines = [];
  for (const r of raw) {
    const line = lines.find((L) => Math.abs((L.t + L.b) / 2 - (r.t + r.b) / 2) < (r.b - r.t) * 0.5);
    if (line) { line.l = Math.min(line.l, r.l); line.r = Math.max(line.r, r.r); line.t = Math.min(line.t, r.t); line.b = Math.max(line.b, r.b); }
    else lines.push({ ...r });
  }
  const f = (x) => Math.round(x * 1e5) / 1e5;
  return lines.map((L) => [f(L.l), f(L.t), f(L.r - L.l), f(L.b - L.t)]);
}

// ---------- drawing annotations ----------
function rectsOf(a, p) {
  if (Array.isArray(a.rects) && a.rects.length) return a.rects;
  const q = a.type === 'highlight' ? a.quote : null;
  if (!q) return null;
  const key = p.num + '|' + q;
  if (!resolved.has(key) && p.text) resolved.set(key, findText(p, q));
  return resolved.get(key) || null;
}
function anchorY(a, p) {
  if (a.type === 'highlight') { const r = rectsOf(a, p); return r ? r[0][1] : 0; }
  if (a.on) { const h = anns.find((x) => x.id === a.on); if (h) { const r = rectsOf(h, p); if (r) return r[0][1]; } }
  if (a.near) {
    const key = p.num + '|' + a.near;
    if (!resolved.has(key) && p.text) resolved.set(key, findText(p, a.near));
    const r = resolved.get(key); if (r) return r[0][1];
  }
  return typeof a.y === 'number' ? a.y : 0;
}
function renderAllAnns() { pages.forEach(renderPageAnns); renderMarks(); }
function renderPageAnns(p) {
  if (!p) return;
  p.hl.textContent = ''; p.margin.textContent = '';
  const mine = anns.filter((a) => a.page === p.num);
  for (const a of mine) {
    if (a.type !== 'highlight') continue;
    for (const [l, t, w, h] of rectsOf(a, p) || []) {
      const d = document.createElement('div');
      if (isClaude(a)) d.className = 'claude';
      d.dataset.id = a.id;
      if (flashing(a)) d.classList.add('active');
      Object.assign(d.style, { left: l * 100 + '%', top: t * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' });
      p.hl.append(d);
    }
  }
  const H = p.h * scale;
  const cards = mine
    .filter((a) => (a.type === 'highlight' ? (a.comment || '').trim() : (a.text || '').trim()))
    .map((a) => ({ a, y: anchorY(a, p) * H }))
    .sort((x, y) => x.y - y.y);
  let bottom = 0;
  for (const { a, y } of cards) {
    const c = document.createElement('div');
    c.className = 'card' + (isClaude(a) ? ' claude' : '');
    const who = document.createElement('div'); who.className = 'who';
    who.textContent = (a.author || '?') + ' · ' + (a.modified || a.created || '').replace('T', ' ');
    const body = document.createElement('div');
    body.textContent = a.type === 'highlight' ? a.comment : a.text;
    c.append(who, body);
    c._ann = a;
    if (flashing(a)) c.classList.add('flash');
    p.margin.append(c);
    const top = Math.max(y, bottom);
    c.style.top = top + 'px';
    bottom = top + c.offsetHeight + 6;
    c.addEventListener('click', (e) => { e.stopPropagation(); openPopup({ mode: 'edit', ann: a }, e.clientX, e.clientY); });
    c.addEventListener('mouseenter', () => markActive(p, a.type === 'highlight' ? a.id : a.on, true));
    c.addEventListener('mouseleave', () => markActive(p, a.type === 'highlight' ? a.id : a.on, false));
  }
}
function markActive(p, id, on) { if (id) p.hl.querySelectorAll(`[data-id="${CSS.escape(id)}"]`).forEach((d) => d.classList.toggle('active', on)); }

// ---------- selecting and highlighting ----------
let pending = null;
const pageOfNode = (n) => { const el = n.nodeType === 1 ? n : n.parentElement; const w = el && el.closest('.wrap'); return w ? w._p : null; };
const closest = (t, sel) => (t && t.closest ? t.closest(sel) : null);
document.addEventListener('mousedown', (e) => {
  const tl = closest(e.target, '.textLayer');
  if (tl) tl.classList.add('selecting');
  if (!closest(e.target, '#selbar')) hideSelbar();
});
document.addEventListener('mouseup', (e) => {
  document.querySelectorAll('.textLayer.selecting').forEach((t) => t.classList.remove('selecting'));
  if (closest(e.target, '#selbar, #popup, #toolbar')) return;
  setTimeout(checkSelection, 0);
});
// The selected text goes to the extension for .bi-oku/now.json (Claude reads it).
let lastSel = 'null';
function reportSelection(s) {
  const k = JSON.stringify(s);
  if (k !== lastSel) { lastSel = k; vscode.postMessage({ type: 'selection', selection: s }); }
}
function checkSelection() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !clean(sel.toString())) { hideSelbar(); reportSelection(null); return; }
  const range = sel.getRangeAt(0);
  const p = pageOfNode(range.startContainer), p2 = pageOfNode(range.endContainer);
  if (!p || !p.text || !p.text.contains(range.startContainer)) { hideSelbar(); return; }
  if (p !== p2) { status('Select within one page', true); hideSelbar(); return; }
  pending = { p, range: range.cloneRange(), text: clean(sel.toString()) };
  reportSelection({ text: pending.text, page: p.num });
  const r = range.getBoundingClientRect(), bar = $('selbar');
  bar.hidden = false;
  bar.style.left = Math.min(window.innerWidth - bar.offsetWidth - 8, Math.max(8, r.left)) + 'px';
  bar.style.top = Math.min(window.innerHeight - bar.offsetHeight - 8, r.bottom + 6) + 'px';
}
function hideSelbar() { $('selbar').hidden = true; }
function highlight(withNote) {
  if (!pending) return;
  const { p, range, text } = pending; pending = null;
  const rects = rangeRects(p, range);
  const rb = range.getBoundingClientRect();
  getSelection().removeAllRanges(); hideSelbar();
  if (!rects.length) { status('Nothing to highlight there', true); return; }
  const ann = { id: newId('h'), type: 'highlight', author: 'bilen', created: nowStr(), page: p.num, text, comment: '', rects };
  if (withNote) openPopup({ mode: 'new', ann }, rb.left, rb.bottom);
  else commitAdd(ann);
}
function commitAdd(ann) {
  anns.push(ann); renderPageAnns(pages[ann.page - 1]); renderMarks();
  status('Saving…'); vscode.postMessage({ type: 'add', annotation: ann });
}
$('hl').onclick = () => highlight(false);
$('hlnote').onclick = () => highlight(true);

function hitHighlight(p, e) {
  const pr = p.page.getBoundingClientRect();
  const x = (e.clientX - pr.left) / pr.width, y = (e.clientY - pr.top) / pr.height;
  return anns.find((a) => a.page === p.num && a.type === 'highlight' &&
    (rectsOf(a, p) || []).some(([l, t, w, h]) => x >= l && x <= l + w && y >= t && y <= t + h));
}
function onPageClick(p, e) {
  if (!getSelection().isCollapsed) return;
  const hit = hitHighlight(p, e);
  if (hit) openPopup({ mode: 'edit', ann: hit }, e.clientX, e.clientY);
}

// ---------- the note popup ----------
let pop = null, armedDelete = false;
function openPopup(state, x, y) {
  pop = state; armedDelete = false;
  const a = state.ann, el = $('popup');
  $('popup-head').textContent = state.mode === 'new'
    ? 'New note · PDF page ' + a.page
    : (a.author || '?') + ' · ' + (a.created || '').replace('T', ' ') + ' · PDF page ' + a.page;
  $('popup-quote').textContent = a.type === 'highlight' ? (a.text || a.quote || '') : '';
  $('popup-text').value = a.type === 'highlight' ? (a.comment || '') : (a.text || '');
  $('popup-delete').hidden = state.mode === 'new';
  $('popup-delete').textContent = 'Delete';
  el.hidden = false;
  el.style.left = Math.min(window.innerWidth - el.offsetWidth - 8, Math.max(8, x - 20)) + 'px';
  el.style.top = Math.min(window.innerHeight - el.offsetHeight - 8, Math.max(40, y + 8)) + 'px';
  $('popup-text').focus();
}
function closePopup() { $('popup').hidden = true; pop = null; }
$('popup-cancel').onclick = closePopup;
$('popup-save').onclick = () => {
  if (!pop) return;
  const a = pop.ann, v = $('popup-text').value.trim();
  if (pop.mode === 'new') { a.comment = v; commitAdd(a); }
  else {
    const changes = a.type === 'highlight' ? { comment: v } : { text: v };
    const modified = nowStr();
    Object.assign(a, changes, { modified }); renderPageAnns(pages[a.page - 1]); renderMarks();
    status('Saving…'); vscode.postMessage({ type: 'update', id: a.id, changes, modified });
  }
  closePopup();
};
$('popup-delete').onclick = () => {
  if (!pop) return;
  if (!armedDelete) { armedDelete = true; $('popup-delete').textContent = 'Click again to delete'; return; }
  deleteAnn(pop.ann);
  closePopup();
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closePopup(); hideSelbar(); return; }
  if (!$('popup').hidden) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('popup-save').click();
    return;
  }
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (!$('selbar').hidden && (e.key === 'h' || e.key === 'H')) { e.preventDefault(); highlight(false); }
  else if (!$('selbar').hidden && (e.key === 'n' || e.key === 'N')) { e.preventDefault(); highlight(true); }
});

// ---------- outline (the PDF's bookmarks) ----------
let outlineItems = [], activeEntry = null;
// The side panel shows the outline or the marks (or is closed).
let panel = '';
function setPanel(mode, refit = true) {
  const wasOpen = !!panel;
  panel = mode;
  document.body.classList.toggle('outline-open', !!mode);
  $('sidebar').hidden = !mode;
  $('outline').hidden = mode !== 'outline';
  $('marks').hidden = mode !== 'marks';
  $('outlineBtn').classList.toggle('on', mode === 'outline');
  $('marksBtn').classList.toggle('on', mode === 'marks');
  if (refit && pages.length && wasOpen !== !!mode) rezoom(computeScale);
  if (mode === 'outline') markOutline(true);
  if (mode === 'marks') renderMarks();
}
const togglePanel = (mode) => {
  setPanel(panel === mode ? '' : mode);
  vscode.postMessage({ type: 'pref', key: 'sidebar', value: panel });
};
$('outlineBtn').onclick = () => togglePanel('outline');
$('marksBtn').onclick = () => togglePanel('marks');
async function buildOutline() {
  const box = $('outline');
  box.textContent = ''; outlineItems = []; activeEntry = null;
  const ol = await pdf.getOutline();
  if (!ol || !ol.length) {
    const d = document.createElement('div'); d.className = 'empty'; d.textContent = 'This PDF has no outline.';
    box.append(d); return;
  }
  const mk = (items, depth) => {
    const ul = document.createElement('ul');
    for (const it of items) {
      const li = document.createElement('li');
      const row = document.createElement('div'); row.className = 'row';
      const tw = document.createElement('span'); tw.className = 'tw';
      const label = document.createElement('span'); label.className = 'label'; label.textContent = it.title;
      const pg = document.createElement('span'); pg.className = 'pg';
      row.append(tw, label, pg); li.append(row);
      const kids = it.items && it.items.length;
      if (kids) {
        if (depth >= 1) li.classList.add('closed');
        const sync = () => { tw.textContent = li.classList.contains('closed') ? '▸' : '▾'; };
        tw.onclick = () => { li.classList.toggle('closed'); sync(); };
        li._sync = sync; sync();
        li.append(mk(it.items, depth + 1));
      }
      const entry = { it, row, li, page: null, y: 0, parents: [] };
      outlineItems.push(entry);
      label.onclick = () => jumpTo(entry);
      ul.append(li);
    }
    return ul;
  };
  box.append(mk(ol, 0));
  for (const e of outlineItems) {
    try {
      const r = await resolveDest(e.it.dest);
      if (r) { e.page = r.page; e.y = r.y; e.row.querySelector('.pg').textContent = r.page; }
    } catch { /* a broken bookmark stays without a page */ }
  }
  markOutline(true);
}
async function resolveDest(dest) {
  if (!dest) return null;
  if (typeof dest === 'string') dest = await pdf.getDestination(dest);
  if (!Array.isArray(dest)) return null;
  const ref = dest[0];
  const idx = Number.isInteger(ref) ? ref : await pdf.getPageIndex(ref);
  const kind = dest[1] && dest[1].name;
  const top = kind === 'XYZ' ? dest[3] : (kind === 'FitH' || kind === 'FitBH') ? dest[2] : null;
  let y = 0;
  if (typeof top === 'number') {
    const vp = (await pdf.getPage(idx + 1)).getViewport({ scale: 1 });
    const [, vy] = vp.convertToViewportPoint(0, top);
    y = Math.min(1, Math.max(0, vy / vp.height));
  }
  return { page: idx + 1, y };
}
async function jumpTo(e) {
  if (!e.page) { const r = await resolveDest(e.it.dest).catch(() => null); if (!r) return; e.page = r.page; e.y = r.y; }
  const p = pages[e.page - 1];
  viewer.scrollTop = p.wrap.offsetTop + e.y * p.h * scale - 12;
}
function markOutline(reveal) {
  if (!outlineItems.length || !pages.length) return;
  const p = currentPage();
  const here = p.num + Math.max(0, viewer.scrollTop + 40 - p.wrap.offsetTop) / (p.h * scale);
  let best = null, bestPos = -1;
  for (const e of outlineItems) {
    if (!e.page) continue;
    const pos = e.page + e.y;
    if (pos <= here + 0.001 && pos >= bestPos) { best = e; bestPos = pos; }
  }
  if (best === activeEntry && !reveal) return;
  if (activeEntry) activeEntry.row.classList.remove('active');
  activeEntry = best;
  if (!best) return;
  best.row.classList.add('active');
  for (let li = best.li.parentElement.closest('li'); li; li = li.parentElement.closest('li')) {
    if (li.classList.contains('closed')) { li.classList.remove('closed'); li._sync && li._sync(); }
  }
  if (!$('sidebar').hidden) best.row.scrollIntoView({ block: 'nearest' });
}

// ---------- right-click menu, delete and undo ----------
const menu = document.createElement('div'); menu.id = 'ctxmenu'; menu.hidden = true; document.body.append(menu);
function showMenu(a, x, y) {
  menu.textContent = '';
  const item = (label, fn, cls) => {
    const b = document.createElement('div'); b.className = 'mi' + (cls ? ' ' + cls : ''); b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); hideMenu(); fn(); };
    menu.append(b);
  };
  const isHl = a.type === 'highlight';
  const hasNote = isHl ? !!(a.comment || '').trim() : true;
  item(hasNote ? 'Edit note' : 'Add note', () => openPopup({ mode: 'edit', ann: a }, x, y));
  if (isHl) item('Copy text', () => navigator.clipboard.writeText(a.text || a.quote || ''));
  item(isHl ? 'Delete highlight' : 'Delete note', () => deleteAnn(a), 'danger');
  menu.hidden = false;
  menu.style.left = Math.min(window.innerWidth - menu.offsetWidth - 6, x) + 'px';
  menu.style.top = Math.min(window.innerHeight - menu.offsetHeight - 6, y) + 'px';
}
function hideMenu() { menu.hidden = true; }
document.addEventListener('mousedown', (e) => { if (!closest(e.target, '#ctxmenu')) hideMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
viewer.addEventListener('scroll', hideMenu);

let lastDeleted = null, undoT;
function deleteAnn(a) {
  anns = anns.filter((x) => x.id !== a.id); renderPageAnns(pages[a.page - 1]); renderMarks();
  vscode.postMessage({ type: 'delete', id: a.id });
  lastDeleted = a;
  const s = $('status'); s.classList.remove('error'); s.textContent = 'Deleted. ';
  const u = document.createElement('a'); u.href = '#'; u.textContent = 'Undo'; u.id = 'undo';
  u.onclick = (e) => { e.preventDefault(); undoDelete(); };
  s.append(u);
  clearTimeout(undoT); undoT = setTimeout(() => { if ($('undo')) status(''); lastDeleted = null; }, 10000);
}
function undoDelete() {
  if (!lastDeleted) return;
  const a = lastDeleted; lastDeleted = null; clearTimeout(undoT);
  commitAdd(a);
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === 'z' && lastDeleted && $('popup').hidden && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); undoDelete(); }
});

// ---------- the marks panel: every highlight and note, by page ----------
let flashId = null, flashUntil = 0;
function flashing(a) { return Date.now() < flashUntil && (a.id === flashId || a.on === flashId); }
function renderMarks() {
  const box = $('marks');
  const list = anns
    .map((a) => ({ a, y: pages[a.page - 1] ? anchorY(a, pages[a.page - 1]) : 0 }))
    .sort((x, y) => x.a.page - y.a.page || x.y - y.y);
  $('markcount').textContent = list.length || '';
  if (panel !== 'marks') return;
  box.textContent = '';
  if (!list.length) {
    const d = document.createElement('div'); d.className = 'empty';
    d.textContent = 'No highlights or notes yet. Select text on a page to highlight it.';
    box.append(d); return;
  }
  let lastPage = null;
  for (const { a } of list) {
    if (a.page !== lastPage) {
      const h = document.createElement('div'); h.className = 'mhead'; h.textContent = 'Page ' + a.page;
      box.append(h); lastPage = a.page;
    }
    const m = document.createElement('div');
    m.className = 'mark' + (isClaude(a) ? ' claude' : '');
    const quote = a.type === 'highlight' ? (a.text || a.quote || '') : '';
    const note = a.type === 'highlight' ? (a.comment || '') : (a.text || '');
    if (quote) { const q = document.createElement('div'); q.className = 'mquote'; q.textContent = quote; m.append(q); }
    if (note.trim()) { const n = document.createElement('div'); n.className = 'mnote'; n.textContent = note; m.append(n); }
    const w = document.createElement('div'); w.className = 'mwho';
    w.textContent = (a.type === 'highlight' ? 'Highlight' : 'Note') + ' · ' + (a.author || '?') + ' · ' + (a.modified || a.created || '').replace('T', ' ');
    m.append(w);
    m.onclick = () => jumpToAnn(a);
    m.oncontextmenu = (e) => { e.preventDefault(); showMenu(a, e.clientX, e.clientY); };
    box.append(m);
  }
}
function jumpToAnn(a) {
  const p = pages[a.page - 1]; if (!p) return;
  viewer.scrollTop = p.wrap.offsetTop + anchorY(a, p) * p.h * scale - viewer.clientHeight * 0.25;
  flashId = a.id; flashUntil = Date.now() + 1800;
  const top = viewer.scrollTop;
  renderPageAnns(p);
  // Claude's quote highlights are found only once the page is drawn: settle the place then.
  setTimeout(() => {
    if (viewer.scrollTop === top) viewer.scrollTop = p.wrap.offsetTop + anchorY(a, p) * p.h * scale - viewer.clientHeight * 0.25;
    renderPageAnns(p);
  }, 700);
  setTimeout(() => renderPageAnns(p), 1900);
}
