// bi-oku - the EPUB webview.
//
// Reads the EPUB through the extension (which unzips it), lays out the whole
// book as one scrolling column of chapters with the publisher's stylesheet
// (scoped to the book's text), and lets Bilen highlight and write notes, as in
// the PDF reader. Highlights are drawn with the CSS Custom Highlight API, so
// the book's text is never changed.
//
// Annotation shapes (see README.md):
//   highlight: {id, type:"highlight", author, created, chapter, chapterTitle, start, end, text, comment}
//              start/end are character offsets in the chapter's text; Claude may give "quote" instead.
//   note:      {id, type:"note", author, created, chapter?, text, near?, on?}
// "chapter" is the chapter file as the EPUB's manifest names it (e.g. "ch03.html");
// a chapter title or a file's base name is accepted too.
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const viewer = $('viewer'), col = $('col');
const MARGIN_W = 262;

let cfg;
let anns = [];
let chaps = [];          // {ref, path, title, el, text, margin, idx}
let toc = [];            // outline entries
let fontScale = 1;

// ---------- messages ----------
let reqId = 0;
const waiting = new Map();
function get(path, as) {
  return new Promise((resolve, reject) => {
    const id = ++reqId;
    waiting.set(id, { resolve, reject });
    vscode.postMessage({ type: 'get', id, path, as });
  });
}
window.addEventListener('message', async (e) => {
  const m = e.data;
  if (m.type === 'got') {
    const w = waiting.get(m.id); if (!w) return; waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error)); else w.resolve(m.text !== undefined ? m.text : m.url);
  } else if (m.type === 'init') { cfg = m; try { await start(); } catch (err) { status('Could not open: ' + err.message, true); log(err.stack); } }
  else if (m.type === 'annotations') { anns = m.annotations; resolved.clear(); renderAllAnns(); }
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
const closest = (t, sel) => (t && t.closest ? t.closest(sel) : (t && t.parentElement ? t.parentElement.closest(sel) : null));

// ---------- paths inside the EPUB ----------
const dirOf = (p) => p.replace(/[^/]*$/, '');
function resolvePath(base, rel) {
  rel = rel.replace(/#.*$/, '');
  try { rel = decodeURIComponent(rel); } catch { /* keep as is */ }
  if (!rel) return base;
  const parts = (rel.startsWith('/') ? rel.slice(1) : dirOf(base) + rel).split('/');
  const out = [];
  for (const s of parts) { if (s === '..') out.pop(); else if (s !== '.' && s !== '') out.push(s); }
  return out.join('/');
}
function parseXml(text, html) {
  const p = new DOMParser();
  if (!html) {
    const d = p.parseFromString(text, 'application/xhtml+xml');
    if (!d.getElementsByTagName('parsererror').length) return d;
  }
  return p.parseFromString(text, 'text/html');
}
const byTag = (root, name) => [...root.getElementsByTagName('*')].filter((e) => e.localName === name);

// ---------- start ----------
async function start() {
  $('title').textContent = cfg.title;
  document.title = cfg.title;
  fontScale = cfg.font || 1;
  applyFont();
  status('Loading…');

  const container = parseXml(await get('META-INF/container.xml'));
  const opfPath = byTag(container, 'rootfile')[0].getAttribute('full-path');
  const opf = parseXml(await get(opfPath));
  const manifest = new Map();
  for (const it of byTag(opf, 'item')) {
    manifest.set(it.getAttribute('id'), {
      href: decodeURIComponentSafe(it.getAttribute('href') || ''),
      path: resolvePath(opfPath, it.getAttribute('href') || ''),
      type: it.getAttribute('media-type') || '',
      props: it.getAttribute('properties') || '',
    });
  }
  const spineEl = byTag(opf, 'spine')[0];
  const spine = byTag(spineEl, 'itemref').map((r) => manifest.get(r.getAttribute('idref'))).filter(Boolean);

  // The publisher's stylesheets, scoped to the book's text.
  const cssItems = [...manifest.values()].filter((it) => it.type === 'text/css');
  let css = (await Promise.all(cssItems.map((it) => get(it.path).then((t) => scopeCss(t, it.path))
    .catch((err) => { log('css ' + it.path + ': ' + err.message); return ''; })))).join('');

  // Contents: EPUB 3 nav, else the NCX.
  const navItem = [...manifest.values()].find((it) => /\bnav\b/.test(it.props));
  const ncxItem = manifest.get(spineEl.getAttribute('toc')) || [...manifest.values()].find((it) => it.type === 'application/x-dtbncx+xml');
  let tocTree = [];
  try {
    if (navItem) tocTree = navToc(parseXml(await get(navItem.path)), navItem.path);
    if (!tocTree.length && ncxItem) tocTree = ncxToc(parseXml(await get(ncxItem.path)), ncxItem.path);
  } catch (err) { log('toc: ' + err.message); }
  const tocTitle = new Map();
  const walk = (items) => items.forEach((t) => { if (!tocTitle.has(t.path)) tocTitle.set(t.path, t.title); walk(t.items); });
  walk(tocTree);

  // The chapters, in reading order.
  let lastTitle = cfg.title;
  const docs = spine.filter((it) => /html|xml/.test(it.type) || /\.x?html?$/i.test(it.path));
  const texts = await Promise.all(docs.map((it) => get(it.path).catch((err) => { log(err.message); return null; })));
  for (const [i, it] of docs.entries()) {
    const text = texts[i];
    if (text === null) continue;
    const doc = parseXml(text);
    for (const st of byTag(doc, 'style')) { try { css += await scopeCss(st.textContent, it.path, `.bookText[data-c="${chaps.length}"]`); } catch { /* skip */ } }
    const body = byTag(doc, 'body')[0] || doc.documentElement;
    const el = document.createElement('div'); el.className = 'chap';
    const paper = document.createElement('div'); paper.className = 'paper';
    // .bookText stands for <html>, the .ebody inside it for <body> (with the body's classes).
    const bt = document.createElement('div'); bt.className = 'bookText'; bt.dataset.c = chaps.length;
    const eb = document.createElement('div'); eb.className = 'ebody';
    const bc = body.getAttribute && body.getAttribute('class'); if (bc) eb.className += ' ' + bc;
    for (const n of [...body.childNodes]) eb.append(document.importNode(n, true));
    bt.append(eb);
    sanitize(bt, it.path);
    const margin = document.createElement('div'); margin.className = 'margin';
    paper.append(bt); el.append(paper, margin); col.append(el);
    let title = tocTitle.get(it.path);
    if (!title) { const h = bt.querySelector('h1,h2,h3'); title = h && clean(h.textContent).slice(0, 80); }
    if (title) lastTitle = title; else title = lastTitle;
    const c = { ref: it.href, path: it.path, title, el, bt, margin, idx: chaps.length, text: null };
    el._c = c;
    chaps.push(c);
  }
  const style = document.createElement('style'); style.textContent = css; document.head.append(style);

  toc = []; buildOutline(tocTree);
  lazyImages();
  setPanel(cfg.sidebar || '', false);
  layoutMode();
  restorePlace(cfg.lastPlace);
  renderAllAnns();
  status('');
  viewer.dispatchEvent(new Event('scroll'));   // chapter name, progress, contents mark
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s); } catch { return s; } }

// Remove what must not run or load, and point images at the EPUB's files.
function sanitize(root, base) {
  root.querySelectorAll('script, style, link, meta, title, iframe, object, embed, form, input, button, textarea, select, base').forEach((e) => e.remove());
  for (const e of root.querySelectorAll('*')) {
    for (const a of [...e.attributes]) {
      if (/^on/i.test(a.name)) e.removeAttribute(a.name);
    }
    const tag = e.localName;
    if (tag === 'img') {
      const src = e.getAttribute('src');
      e.removeAttribute('src'); e.removeAttribute('srcset');
      if (src && !/^data:/i.test(src)) e.dataset.res = resolvePath(base, src);
      else if (src) e.setAttribute('src', src);
    } else if (tag === 'image') {
      const href = e.getAttribute('href') || e.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
      if (href) { e.removeAttribute('href'); e.removeAttributeNS('http://www.w3.org/1999/xlink', 'href'); e.dataset.res = resolvePath(base, href); }
    } else if (tag === 'a') {
      const href = e.getAttribute('href');
      if (href && /^javascript:/i.test(href)) e.removeAttribute('href');
    }
    if (e.hasAttribute('style') && /url\(/i.test(e.getAttribute('style'))) e.setAttribute('style', e.getAttribute('style').replace(/url\([^)]*\)/gi, 'none'));
  }
}

// ---------- the book's CSS ----------
// url(...) points into the EPUB, so fonts and images become data URLs; every
// selector is put under .bookText (html becomes .bookText, body its .ebody;
// a chapter's own <style> applies to that chapter only), and @font-face stays
// at the top level.
async function scopeCss(text, base, scope = '.bookText') {
  const urls = new Map();
  for (const m of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
    const u = m[2].trim();
    if (/^(data|https?):/i.test(u) || urls.has(u)) continue;
    urls.set(u, null);
  }
  await Promise.all([...urls.keys()].map((u) => get(resolvePath(base, u), 'data').then((d) => urls.set(u, d), () => urls.set(u, ''))));
  text = text.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (all, q, u) => {
    u = u.trim();
    if (!urls.has(u)) return all;
    return urls.get(u) ? `url("${urls.get(u)}")` : 'none';
  });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(text.replace(/@import[^;]*;/gi, ''));
  return rulesOut(sheet.cssRules, scope) + '\n';
}
function scopeSel(sel, scope) {
  return sel.split(',').map((s) => {
    s = s.trim();
    if (!s) return s;
    const r = s.replace(/^(html\s*>?\s*)?body\b/i, scope + ' > .ebody').replace(/^(html|:root)\b/i, scope);
    return r.startsWith(scope) ? r : scope + ' ' + r;
  }).join(', ');
}
function rulesOut(rules, scope) {
  let out = '';
  for (const r of rules) {
    if (r instanceof CSSStyleRule) out += `${scopeSel(r.selectorText, scope)} { ${r.style.cssText} }\n`;
    else if (r instanceof CSSFontFaceRule) out += r.cssText + '\n';
    else if (r instanceof CSSMediaRule) out += `@media ${r.conditionText} {\n${rulesOut(r.cssRules, scope)}}\n`;
    else if (typeof CSSSupportsRule !== 'undefined' && r instanceof CSSSupportsRule) out += `@supports ${r.conditionText} {\n${rulesOut(r.cssRules, scope)}}\n`;
    // @page, @namespace and the rest are left out
  }
  return out;
}

// ---------- images, loaded as they come near ----------
const imgCache = new Map();
function lazyImages() {
  const obs = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target; obs.unobserve(img);
      const p = img.dataset.res;
      if (!imgCache.has(p)) imgCache.set(p, get(p, 'data'));
      imgCache.get(p).then((url) => {
        if (img.localName === 'image') img.setAttributeNS('http://www.w3.org/1999/xlink', 'href', url);
        else img.src = url;
        const c = closest(img, '.chap'); if (c) { c._c && relayoutSoon(c._c); }
      }).catch((err) => log('image ' + p + ': ' + err.message));
    }
  }, { root: viewer, rootMargin: '2000px 0px' });
  col.querySelectorAll('[data-res]').forEach((i) => obs.observe(i));
}
const relayoutSet = new Set(); let relayoutT;
function relayoutSoon(c) {
  relayoutSet.add(c); clearTimeout(relayoutT);
  relayoutT = setTimeout(() => { posCache = null; for (const x of relayoutSet) renderChapAnns(x); relayoutSet.clear(); }, 120);
}

// ---------- text size and layout ----------
function applyFont() {
  document.documentElement.style.setProperty('--fs', fontScale);
  $('zoomlabel').textContent = Math.round(fontScale * 100) + '%';
}
function rezoom(fn) {
  const keep = place(); fn(); applyFont(); layoutMode(); restorePlace(keep);
  posCache = null; renderAllAnns();
  vscode.postMessage({ type: 'pref', key: 'font', value: fontScale });
}
$('zoomin').onclick = () => rezoom(() => { fontScale = Math.min(2.5, Math.round(fontScale * 110) / 100); });
$('zoomout').onclick = () => rezoom(() => { fontScale = Math.max(0.6, Math.round(fontScale / 1.1 * 100) / 100); });
function layoutMode() {
  // A full note column only when there is room for it beside the text.
  // (36em of 17px at the chosen size, as in epub.css)
  viewer.classList.toggle('compact', viewer.clientWidth - 36 * 17 * fontScale - 40 < MARGIN_W);
}
let resizeT;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  resizeT = setTimeout(() => { if (chaps.length) { const k = place(); layoutMode(); restorePlace(k); posCache = null; renderAllAnns(); } }, 200);
});

// ---------- where we are ----------
function currentChap() {
  const y = viewer.scrollTop + viewer.clientHeight * 0.3;
  let lo = 0, hi = chaps.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (chaps[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1; }
  return chaps[lo];
}
function place() {
  const c = currentChap(); if (!c) return null;
  return { chapter: c.path, f: Math.max(0, (viewer.scrollTop - c.el.offsetTop) / Math.max(1, c.el.offsetHeight)) };
}
function restorePlace(p) {
  if (!p) return;
  const c = chaps.find((x) => x.path === p.chapter); if (!c) return;
  viewer.scrollTop = c.el.offsetTop + (p.f || 0) * c.el.offsetHeight;
}
let placeT, ticking = false;
viewer.addEventListener('scroll', () => {
  hideMenu();
  if (ticking) return; ticking = true;
  requestAnimationFrame(() => {
    ticking = false;
    const c = currentChap(); if (!c) return;
    $('chapname').textContent = c.title || '';
    const max = Math.max(1, viewer.scrollHeight - viewer.clientHeight);
    $('progress').textContent = Math.round(100 * viewer.scrollTop / max) + '%';
    markOutline();
    clearTimeout(placeT);
    const progress = Math.round(100 * viewer.scrollTop / max);
    placeT = setTimeout(() => vscode.postMessage({ type: 'place', place: place(),
      chapter: c.ref, chapterTitle: c.title || '', progress }), 600);
  });
});

// ---------- chapter text: offsets <-> ranges ----------
function chapText(c) {
  if (c.text) return c.text;
  const nodes = []; let s = '';
  const w = document.createTreeWalker(c.bt, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) { nodes.push({ n, at: s.length }); s += n.nodeValue; }
  return (c.text = { s, nodes });
}
function rangeAt(c, start, end) {
  const { nodes } = chapText(c);
  const find = (off, isEnd) => {
    let lo = 0, hi = nodes.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (nodes[mid].at <= off - (isEnd ? 1 : 0)) lo = mid; else hi = mid - 1; }
    const x = nodes[lo]; return x ? [x.n, Math.min(x.n.nodeValue.length, Math.max(0, off - x.at))] : null;
  };
  const a = find(start, false), b = find(end, true);
  if (!a || !b) return null;
  const r = document.createRange();
  try { r.setStart(a[0], a[1]); r.setEnd(b[0], b[1]); } catch { return null; }
  return r;
}
function offsetOf(c, node, off) {
  const { nodes } = chapText(c);
  if (node.nodeType !== 3) {   // an element boundary: take the first text node at or after it
    const r = document.createRange(); r.setStart(node, off);
    const hit = nodes.find((x) => r.comparePoint(x.n, 0) >= 0);
    return hit ? hit.at : chapText(c).s.length;
  }
  const x = nodes.find((y) => y.n === node);
  return x ? x.at + off : null;
}
// Matched ignoring case, spaces, hyphens and curly quotes, as in the PDF reader.
const compact = (s) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\s­‐‑-]+/g, '');
function findIn(c, needle, near) {
  const want = compact(needle || ''); if (!want) return null;
  const { s } = chapText(c);
  const chars = [], map = [];
  for (let i = 0; i < s.length; i++) for (const ch of compact(s[i])) { chars.push(ch); map.push(i); }
  const hay = chars.join('');
  let at = hay.indexOf(want), best = at;
  if (at >= 0 && typeof near === 'number') {   // several matches: the one nearest the old place
    while (at >= 0) { if (Math.abs(map[at] - near) < Math.abs(map[best] - near)) best = at; at = hay.indexOf(want, at + 1); }
  }
  if (best < 0) return null;
  return [map[best], map[best + want.length - 1] + 1];
}

// ---------- which chapter an annotation is in, and where ----------
function chapByRef(ref) {
  if (!ref) return null;
  const r = String(ref).toLowerCase(), base = r.replace(/^.*\//, '');
  return chaps.find((c) => c.ref.toLowerCase() === r || c.path.toLowerCase() === r)
    || chaps.find((c) => c.path.toLowerCase().replace(/^.*\//, '') === base)
    || chaps.find((c) => (c.title || '').toLowerCase() === r);
}
const resolved = new Map();   // annotation id -> {c, s, e} | null
function locate(a) {
  if (resolved.has(a.id)) return resolved.get(a.id);
  let out = null;
  const c0 = chapByRef(a.chapter);
  const search = (txt, near) => {
    if (c0) { const r = findIn(c0, txt, near); return r ? { c: c0, s: r[0], e: r[1] } : null; }
    for (const c of chaps) { const r = findIn(c, txt); if (r) return { c, s: r[0], e: r[1] }; }
    return null;
  };
  if (a.type === 'highlight') {
    if (c0 && Number.isInteger(a.start) && Number.isInteger(a.end)) {
      const t = chapText(c0).s.slice(a.start, a.end);
      if (!a.text || compact(t) === compact(a.text)) out = { c: c0, s: a.start, e: a.end };
    }
    if (!out) out = search(a.text || a.quote, a.start);
  } else {
    if (a.on) { const h = anns.find((x) => x.id === a.on); const r = h && h !== a ? locate(h) : null; if (r) out = { c: r.c, s: r.s, e: r.s }; }
    if (!out && a.near) out = search(a.near);
    if (!out && c0) out = { c: c0, s: 0, e: 0 };
  }
  resolved.set(a.id, out);
  return out;
}

// ---------- drawing annotations ----------
const hasHighlights = typeof Highlight !== 'undefined' && CSS.highlights;
let flashId = null, flashUntil = 0;
function flashing(a) { return Date.now() < flashUntil && (a.id === flashId || a.on === flashId); }
let hoverId = null;
function drawHighlights() {
  if (!hasHighlights) return;
  const sets = { 'oku-bilen': [], 'oku-claude': [], 'oku-active': [] };
  for (const a of anns) {
    if (a.type !== 'highlight') continue;
    const L = locate(a); if (!L || L.e <= L.s) continue;
    const r = rangeAt(L.c, L.s, L.e); if (!r) continue;
    sets[isClaude(a) ? 'oku-claude' : 'oku-bilen'].push(r);
    if (flashing(a) || a.id === hoverId) sets['oku-active'].push(r);
  }
  for (const [k, v] of Object.entries(sets)) CSS.highlights.set(k, new Highlight(...v));
}
function anchorTop(a, L) {   // y of the annotation inside its chapter, in px
  const cr = L.c.el.getBoundingClientRect();
  if (L.e > L.s || L.s > 0) {
    const r = rangeAt(L.c, L.s, Math.max(L.e, L.s + 1));
    const rr = r && [...r.getClientRects()].find((x) => x.height > 0);
    if (rr) return rr.top - cr.top;
  }
  return 0;
}
function renderAllAnns() { drawHighlights(); chaps.forEach(renderChapAnns); renderMarks(); }
function renderChapAnns(c) {
  c.margin.textContent = '';
  const cards = [];
  for (const a of anns) {
    const note = a.type === 'highlight' ? (a.comment || '').trim() : (a.text || '').trim();
    if (!note) continue;
    const L = locate(a); if (!L || L.c !== c) continue;
    cards.push({ a, y: anchorTop(a, L) });
  }
  cards.sort((x, y) => x.y - y.y);
  let bottom = 0;
  for (const { a, y } of cards) {
    const el = document.createElement('div');
    el.className = 'card' + (isClaude(a) ? ' claude' : '');
    const who = document.createElement('div'); who.className = 'who';
    who.textContent = (a.author || '?') + ' · ' + (a.modified || a.created || '').replace('T', ' ');
    const body = document.createElement('div');
    body.textContent = a.type === 'highlight' ? a.comment : a.text;
    el.append(who, body);
    el._ann = a;
    if (flashing(a)) el.classList.add('flash');
    c.margin.append(el);
    const top = Math.max(y, bottom);
    el.style.top = top + 'px';
    bottom = top + el.offsetHeight + 6;
    const hid = a.type === 'highlight' ? a.id : a.on;
    el.addEventListener('click', (e) => { e.stopPropagation(); openPopup({ mode: 'edit', ann: a }, e.clientX, e.clientY); });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); showMenu(a, e.clientX, e.clientY); });
    el.addEventListener('mouseenter', () => { hoverId = hid; drawHighlights(); });
    el.addEventListener('mouseleave', () => { hoverId = null; drawHighlights(); });
  }
}

// ---------- selecting and highlighting ----------
let pending = null;
document.addEventListener('mousedown', (e) => { if (!closest(e.target, '#selbar')) hideSelbar(); });
document.addEventListener('mouseup', (e) => {
  if (closest(e.target, '#selbar, #popup, #toolbar, #sidebar, #ctxmenu')) return;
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
  const c = closest(range.startContainer, '.chap'), c2 = closest(range.endContainer, '.chap');
  if (!c || !closest(range.startContainer, '.bookText')) { hideSelbar(); return; }
  if (c !== c2) { status('Select within one chapter', true); hideSelbar(); return; }
  pending = { c: c._c, range: range.cloneRange(), text: clean(sel.toString()) };
  reportSelection({ text: pending.text, chapter: c._c.ref, chapterTitle: c._c.title || '' });
  const r = range.getBoundingClientRect(), bar = $('selbar');
  bar.hidden = false;
  bar.style.left = Math.min(window.innerWidth - bar.offsetWidth - 8, Math.max(8, r.left)) + 'px';
  bar.style.top = Math.min(window.innerHeight - bar.offsetHeight - 8, r.bottom + 6) + 'px';
}
function hideSelbar() { $('selbar').hidden = true; }
function highlight(withNote) {
  if (!pending) return;
  const { c, range, text } = pending; pending = null;
  let s = offsetOf(c, range.startContainer, range.startOffset), e = offsetOf(c, range.endContainer, range.endOffset);
  const rb = range.getBoundingClientRect();
  getSelection().removeAllRanges(); hideSelbar();
  if (s === null || e === null || e <= s) { status('Nothing to highlight there', true); return; }
  // Trim the spaces at either end, so the offsets cover the words.
  const full = chapText(c).s;
  while (s < e && /\s/.test(full[s])) s++;
  while (e > s && /\s/.test(full[e - 1])) e--;
  const ann = { id: newId('h'), type: 'highlight', author: 'bilen', created: nowStr(),
    chapter: c.ref, chapterTitle: c.title, start: s, end: e, text, comment: '' };
  if (withNote) openPopup({ mode: 'new', ann }, rb.left, rb.bottom);
  else commitAdd(ann);
}
function commitAdd(ann) {
  anns.push(ann); resolved.delete(ann.id); renderAllAnns();
  status('Saving…'); vscode.postMessage({ type: 'add', annotation: ann });
}
$('hl').onclick = () => highlight(false);
$('hlnote').onclick = () => highlight(true);

function hitHighlight(e) {
  const chapEl = closest(e.target, '.chap'); if (!chapEl) return null;
  const c = chapEl._c;
  for (const a of anns) {
    if (a.type !== 'highlight') continue;
    const L = locate(a); if (!L || L.c !== c || L.e <= L.s) continue;
    const r = rangeAt(c, L.s, L.e); if (!r) continue;
    for (const q of r.getClientRects()) {
      if (e.clientX >= q.left && e.clientX <= q.right && e.clientY >= q.top && e.clientY <= q.bottom) return a;
    }
  }
  return null;
}

// Clicks in the text: a highlight opens its note; links go to their place.
viewer.addEventListener('click', (e) => {
  const link = closest(e.target, 'a');
  if (link && closest(link, '.bookText')) {
    const href = link.getAttribute('href');
    if (href) { e.preventDefault(); followLink(link, href); return; }
  }
  if (!getSelection().isCollapsed) return;
  if (closest(e.target, '.card')) return;
  const hit = hitHighlight(e);
  if (hit) openPopup({ mode: 'edit', ann: hit }, e.clientX, e.clientY);
});
viewer.addEventListener('contextmenu', (e) => {
  if (closest(e.target, '.card')) return;
  const a = hitHighlight(e);
  if (a) { e.preventDefault(); showMenu(a, e.clientX, e.clientY); } else hideMenu();
});
function followLink(link, href) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) { vscode.postMessage({ type: 'open', url: href }); return; }
  const from = closest(link, '.chap')._c;
  const [file, frag] = href.split('#');
  const c = file ? chaps.find((x) => x.path === resolvePath(from.path, file)) : from;
  if (!c) return;
  goToTarget(c, frag ? decodeURIComponentSafe(frag) : '');
}
function goToTarget(c, frag) {
  let y = c.el.offsetTop;
  const t = frag && (c.bt.querySelector(`[id="${CSS.escape(frag)}"]`) || c.bt.querySelector(`[name="${CSS.escape(frag)}"]`));
  if (t) y = t.getBoundingClientRect().top - viewer.getBoundingClientRect().top + viewer.scrollTop;
  viewer.scrollTop = y - 12;
}

// ---------- the note popup ----------
let pop = null, armedDelete = false;
const whereOf = (a) => { const L = locate(a); return (L && L.c.title) || a.chapterTitle || a.chapter || ''; };
function openPopup(state, x, y) {
  pop = state; armedDelete = false;
  const a = state.ann, el = $('popup');
  $('popup-head').textContent = state.mode === 'new'
    ? 'New note · ' + whereOf(a)
    : (a.author || '?') + ' · ' + (a.created || '').replace('T', ' ') + ' · ' + whereOf(a);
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
    Object.assign(a, changes, { modified }); renderAllAnns();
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
  if (e.key === 'Escape') { closePopup(); hideSelbar(); hideMenu(); return; }
  if (!$('popup').hidden) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('popup-save').click();
    return;
  }
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
  if (!$('selbar').hidden && (e.key === 'h' || e.key === 'H')) { e.preventDefault(); highlight(false); }
  else if (!$('selbar').hidden && (e.key === 'n' || e.key === 'N')) { e.preventDefault(); highlight(true); }
  else if ((e.ctrlKey || e.metaKey) && e.key === 'z' && lastDeleted) { e.preventDefault(); undoDelete(); }
});

// ---------- contents ----------
function navToc(doc, base) {
  const navs = byTag(doc, 'nav');
  const nav = navs.find((n) => /\btoc\b/.test(n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '')) || navs[0];
  if (!nav) return [];
  const fromOl = (ol) => byTag(ol, 'li').filter((li) => closestTag(li.parentNode, 'ol') === ol).map((li) => {
    const a = [...li.children].find((x) => x.localName === 'a' || x.localName === 'span');
    const sub = [...li.children].find((x) => x.localName === 'ol');
    const href = a && a.getAttribute('href');
    return { title: clean(a ? a.textContent : li.textContent), path: href ? resolvePath(base, href) : null,
      frag: href && href.includes('#') ? decodeURIComponentSafe(href.split('#')[1]) : '', items: sub ? fromOl(sub) : [] };
  });
  const ol = byTag(nav, 'ol')[0];
  return ol ? fromOl(ol) : [];
}
function closestTag(n, name) { while (n && n.localName !== name) n = n.parentNode; return n; }
function ncxToc(doc, base) {
  const fromParent = (p) => [...p.children].filter((x) => x.localName === 'navPoint').map((np) => {
    const label = [...np.children].find((x) => x.localName === 'navLabel');
    const content = [...np.children].find((x) => x.localName === 'content');
    const src = content && content.getAttribute('src');
    return { title: clean(label ? label.textContent : ''), path: src ? resolvePath(base, src) : null,
      frag: src && src.includes('#') ? decodeURIComponentSafe(src.split('#')[1]) : '', items: fromParent(np) };
  });
  const map = byTag(doc, 'navMap')[0];
  return map ? fromParent(map) : [];
}

let activeEntry = null, posCache = null;
function buildOutline(tree) {
  const box = $('outline');
  box.textContent = ''; toc = []; activeEntry = null;
  if (!tree.length) {
    const d = document.createElement('div'); d.className = 'empty'; d.textContent = 'This EPUB has no contents list.';
    box.append(d); return;
  }
  const mk = (items, depth) => {
    const ul = document.createElement('ul');
    for (const it of items) {
      const li = document.createElement('li');
      const row = document.createElement('div'); row.className = 'row';
      const tw = document.createElement('span'); tw.className = 'tw';
      const label = document.createElement('span'); label.className = 'label'; label.textContent = it.title;
      row.append(tw, label); li.append(row);
      if (it.items.length) {
        if (depth >= 1) li.classList.add('closed');
        const sync = () => { tw.textContent = li.classList.contains('closed') ? '▸' : '▾'; };
        tw.onclick = () => { li.classList.toggle('closed'); sync(); };
        li._sync = sync; sync();
        li.append(mk(it.items, depth + 1));
      }
      const entry = { it, row, li, c: chaps.find((c) => c.path === it.path) };
      toc.push(entry);
      label.onclick = () => { if (entry.c) goToTarget(entry.c, it.frag); };
      ul.append(li);
    }
    return ul;
  };
  box.append(mk(tree, 0));
  markOutline(true);
}
function entryY(e) {
  if (!e.c) return null;
  const t = e.it.frag && e.c.bt.querySelector(`[id="${CSS.escape(e.it.frag)}"]`);
  if (!t) return e.c.el.offsetTop;
  return t.getBoundingClientRect().top - viewer.getBoundingClientRect().top + viewer.scrollTop;
}
function markOutline(reveal) {
  if (!toc.length) return;
  if (!posCache) posCache = toc.map(entryY);
  const here = viewer.scrollTop + 40;
  let best = null, bestY = -1;
  toc.forEach((e, i) => { const y = posCache[i]; if (y !== null && y <= here && y >= bestY) { best = e; bestY = y; } });
  if (best === activeEntry && !reveal) return;
  if (activeEntry) activeEntry.row.classList.remove('active');
  activeEntry = best;
  if (!best) return;
  best.row.classList.add('active');
  for (let li = best.li.parentElement.closest('li'); li; li = li.parentElement.closest('li')) {
    if (li.classList.contains('closed')) { li.classList.remove('closed'); li._sync && li._sync(); }
  }
  if (!$('sidebar').hidden && $('outline').hidden === false) best.row.scrollIntoView({ block: 'nearest' });
}

// The side panel shows the contents or the marks (or is closed).
let panel = '';
function setPanel(mode, keep = true) {
  const k = keep && chaps.length ? place() : null;
  panel = mode;
  document.body.classList.toggle('outline-open', !!mode);
  $('sidebar').hidden = !mode;
  $('outline').hidden = mode !== 'outline';
  $('marks').hidden = mode !== 'marks';
  $('outlineBtn').classList.toggle('on', mode === 'outline');
  $('marksBtn').classList.toggle('on', mode === 'marks');
  if (k) { layoutMode(); restorePlace(k); posCache = null; renderAllAnns(); }
  if (mode === 'outline') markOutline(true);
  if (mode === 'marks') renderMarks();
}
const togglePanel = (mode) => {
  setPanel(panel === mode ? '' : mode);
  vscode.postMessage({ type: 'pref', key: 'sidebar', value: panel });
};
$('outlineBtn').onclick = () => togglePanel('outline');
$('marksBtn').onclick = () => togglePanel('marks');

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

let lastDeleted = null, undoT;
function deleteAnn(a) {
  anns = anns.filter((x) => x.id !== a.id); renderAllAnns();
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

// ---------- the marks panel: every highlight and note, by chapter ----------
function renderMarks() {
  const box = $('marks');
  const list = anns.map((a) => ({ a, L: locate(a) }))
    .sort((x, y) => (x.L ? x.L.c.idx : 1e9) - (y.L ? y.L.c.idx : 1e9) || (x.L ? x.L.s : 0) - (y.L ? y.L.s : 0));
  $('markcount').textContent = list.length || '';
  if (panel !== 'marks') return;
  box.textContent = '';
  if (!list.length) {
    const d = document.createElement('div'); d.className = 'empty';
    d.textContent = 'No highlights or notes yet. Select text to highlight it.';
    box.append(d); return;
  }
  let last = undefined;
  for (const { a, L } of list) {
    const head = L ? L.c.title : 'Not found in the book';
    if (head !== last) {
      const h = document.createElement('div'); h.className = 'mhead'; h.textContent = head;
      box.append(h); last = head;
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
  const L = locate(a); if (!L) return;
  viewer.scrollTop = L.c.el.offsetTop + anchorTop(a, L) - viewer.clientHeight * 0.25;
  flashId = a.id; flashUntil = Date.now() + 1800;
  renderAllAnns();
  setTimeout(renderAllAnns, 1900);
}
