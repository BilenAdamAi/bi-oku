// bi-oku - the extension host side.
//
// Opens PDFs (media/reader.js, drawn by pdf.js) and EPUBs (media/epub.js) in a
// webview and keeps the book's marks in <book>.annotations.json beside the
// book. Every change is written at once (read, change, write to a temp file,
// rename), so the file on disk is always current and Claude can read it at any
// moment. The file is watched: when Claude (or anyone) writes to it, the open
// reader updates.
//
// The book itself is never written.
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function annPathFor(bookPath) {
  return bookPath.replace(/\.(pdf|epub)$/i, '') + '.annotations.json';
}

function readAnns(file, bookName) {
  if (!fs.existsSync(file)) return { book: bookName, annotations: [] };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));   // throws on a bad file
  if (!Array.isArray(data.annotations)) data.annotations = [];
  return data;
}

function writeJson(file, data) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------- now reading
// Where you are reading, for Claude: the book last in front, its page or
// chapter, and the text selected in it, written to .bi-oku/now.json whenever
// one of them changes. The file goes in the root of the git repository that
// holds the book (where Claude Code looks for its hooks), or else in the
// book's workspace folder. A Claude Code hook (hook/now-reading.pl) adds it to
// every prompt. Books in neither are not reported.
function rootFor(bookPath) {
  for (let d = path.dirname(bookPath); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) break;
  }
  const f = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(bookPath));
  return f ? f.uri.fsPath : null;
}
let front = null;   // the tracker of the book last in front
function nowReading(panel, bookPath, format) {
  const root = rootFor(bookPath);
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  const state = root ? { open: true, book: rel(bookPath), format, notes: rel(annPathFor(bookPath)), selection: null } : null;
  let last = '';
  const t = {
    write() {
      if (!state || front !== t) return;
      const key = JSON.stringify(state);
      if (key === last) return;
      last = key;
      try {
        const dir = path.join(root, '.bi-oku');
        fs.mkdirSync(dir, { recursive: true });
        writeJson(path.join(dir, 'now.json'), { ...state, updated: new Date().toISOString() });
      } catch (e) { console.log('[bi-oku] now.json not written: ' + e.message); }
    },
    update(fields) {
      if (!state) return;
      Object.assign(state, fields);
      if (panel.active || !front) front = t;
      t.write();
    },
  };
  panel.onDidChangeViewState(() => { if (panel.active && front !== t) { front = t; last = ''; t.write(); } });
  panel.onDidDispose(() => {
    if (front !== t) return;
    state && Object.assign(state, { open: false, selection: null });
    last = ''; t.write(); front = null;
  });
  if (panel.active || !front) front = t;
  return t;
}

// The notes file of one open book: send, change, watch. Shared by both readers.
function notesChannel(panel, bookPath) {
  const wv = panel.webview;
  const bookName = path.basename(bookPath);
  const annFile = annPathFor(bookPath);
  const post = (msg) => wv.postMessage(msg);
  const send = () => {
    try { post({ type: 'annotations', annotations: readAnns(annFile, bookName).annotations }); }
    catch (e) { post({ type: 'error', text: 'The notes file can\'t be read: ' + e.message }); }
  };
  const change = (fn) => {
    let data;
    try { data = readAnns(annFile, bookName); }
    catch (e) { post({ type: 'error', text: 'Not saved: the notes file can\'t be read (' + e.message + ')' }); return; }
    fn(data.annotations);
    data.book = bookName;
    try { writeJson(annFile, data); post({ type: 'saved' }); }
    catch (e) { post({ type: 'error', text: 'Not saved: ' + e.message }); }
    send();
  };
  // Handles add / update / delete; returns false for other messages.
  const handle = (m) => {
    switch (m.type) {
      case 'add': change((list) => { list.push(m.annotation); }); return true;
      case 'update':
        change((list) => {
          const a = list.find((x) => x.id === m.id);
          if (a) Object.assign(a, m.changes, { modified: m.modified });
        });
        return true;
      case 'delete':
        change((list) => {
          const i = list.findIndex((x) => x.id === m.id);
          if (i >= 0) list.splice(i, 1);
        });
        return true;
    }
    return false;
  };
  // Watch the notes file so outside writes (Claude) show up live.
  let timer = null;
  const onFs = () => { clearTimeout(timer); timer = setTimeout(send, 150); };
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(path.dirname(bookPath)), path.basename(annFile)));
  watcher.onDidChange(onFs); watcher.onDidCreate(onFs); watcher.onDidDelete(onFs);
  panel.onDidDispose(() => { watcher.dispose(); clearTimeout(timer); });
  return { send, handle, post };
}

const popupHtml = `
<div id="selbar" hidden>
  <button id="hl" title="Highlight (H)">Highlight</button>
  <button id="hlnote" title="Highlight with a note (N)">Highlight + note</button>
</div>
<div id="popup" hidden>
  <div id="popup-head"></div>
  <div id="popup-quote"></div>
  <textarea id="popup-text" rows="5" placeholder="Your note…"></textarea>
  <div id="popup-buttons">
    <button id="popup-delete" class="danger">Delete</button>
    <span class="spacer"></span>
    <button id="popup-cancel">Cancel</button>
    <button id="popup-save" class="primary">Save</button>
  </div>
</div>`;

function page(wv, media, nonce, cssFiles, jsFile, body) {
  const src = wv.cspSource;
  const links = cssFiles.map((f) => `<link rel="stylesheet" href="${wv.asWebviewUri(vscode.Uri.joinPath(media, f))}">`).join('\n');
  const js = wv.asWebviewUri(vscode.Uri.joinPath(media, jsFile));
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${src} blob: data:; style-src ${src} 'unsafe-inline'; font-src ${src} blob: data:; connect-src ${src}; script-src 'nonce-${nonce}' ${src} 'wasm-unsafe-eval'; worker-src blob:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
${links}
</head><body>
${body}
${popupHtml}
<script type="module" nonce="${nonce}" src="${js}"></script>
</body></html>`;
}
const makeNonce = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

// ---------------------------------------------------------------- PDF
class PdfProvider {
  constructor(context) { this.context = context; }

  openCustomDocument(uri) { return { uri, dispose() {} }; }

  resolveCustomEditor(doc, panel) {
    const pdfPath = doc.uri.fsPath;
    const pdfName = path.basename(pdfPath);
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const pdfDir = vscode.Uri.file(path.dirname(pdfPath));
    const wv = panel.webview;
    wv.options = { enableScripts: true, localResourceRoots: [media, pdfDir] };
    const notes = notesChannel(panel, pdfPath);
    const now = nowReading(panel, pdfPath, 'pdf');

    const stateKey = 'lastPage:' + pdfPath;
    wv.onDidReceiveMessage((m) => {
      if (notes.handle(m)) return;
      switch (m.type) {
        case 'ready':
          now.update({ page: this.context.globalState.get(stateKey, 1) });
          notes.post({
            type: 'init',
            title: pdfName.replace(/\.pdf$/i, ''),
            pdfUrl: wv.asWebviewUri(doc.uri).toString(),
            pdfjs: wv.asWebviewUri(vscode.Uri.joinPath(media, 'pdfjs')).toString(),
            lastPage: this.context.globalState.get(stateKey, 1),
            sidebar: this.context.globalState.get('sidebar', this.context.globalState.get('outlineOpen', true) ? 'outline' : ''),
          });
          notes.send();
          break;
        case 'page':
          this.context.globalState.update(stateKey, m.page);
          now.update({ page: m.page, pages: m.pages });
          break;
        case 'selection':
          now.update({ selection: m.selection || null });
          break;
        case 'pref':
          if (m.key === 'sidebar') this.context.globalState.update('sidebar', String(m.value || ''));
          break;
        case 'log':
          console.log('[bi-oku-pdf]', m.text);
          break;
      }
    });

    wv.html = page(wv, media, makeNonce(), ['reader.css'], 'reader.js', `
<div id="toolbar">
  <button id="outlineBtn" title="Outline (contents)">☰</button>
  <button id="marksBtn" title="Highlights and notes">✎ <span id="markcount"></span></button>
  <span id="title"></span>
  <span class="spacer"></span>
  <button id="prev" title="Previous page">‹</button>
  <input id="pageno" type="text" size="4" title="Go to PDF page"> <span id="pagecount"></span>
  <button id="next" title="Next page">›</button>
  <span class="sep"></span>
  <button id="zoomout" title="Zoom out">−</button>
  <span id="zoomlabel"></span>
  <button id="zoomin" title="Zoom in">+</button>
  <button id="fit" title="Fit width">Fit</button>
  <span class="sep"></span>
  <span id="status"></span>
</div>
<div id="sidebar" hidden><div id="outline"></div><div id="marks" hidden></div></div>
<div id="viewer"></div>`);
  }
}

// ---------------------------------------------------------------- EPUB
// A small zip reader: an EPUB is a zip file. Stored and deflated entries only.
function openZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map(), lower = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nlen);
    entries.set(name, { method, csize, off });
    lower.set(name.toLowerCase(), name);
    p += 46 + nlen + xlen + clen;
  }
  return {
    get(name) {
      const e = entries.get(name) || entries.get(lower.get(String(name).toLowerCase()));
      if (!e) return null;
      const nlen = buf.readUInt16LE(e.off + 26), xlen = buf.readUInt16LE(e.off + 28);
      const start = e.off + 30 + nlen + xlen;
      const raw = buf.subarray(start, start + e.csize);
      if (e.method === 0) return Buffer.from(raw);
      if (e.method === 8) return zlib.inflateRawSync(raw);
      throw new Error('unsupported zip compression ' + e.method + ' for ' + name);
    },
  };
}

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', svg: 'image/svg+xml',
  webp: 'image/webp', bmp: 'image/bmp', otf: 'font/otf', ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2',
};

class EpubProvider {
  constructor(context) { this.context = context; }

  openCustomDocument(uri) { return { uri, dispose() {} }; }

  resolveCustomEditor(doc, panel) {
    const epubPath = doc.uri.fsPath;
    const epubName = path.basename(epubPath);
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const wv = panel.webview;
    wv.options = { enableScripts: true, localResourceRoots: [media] };
    const notes = notesChannel(panel, epubPath);
    const now = nowReading(panel, epubPath, 'epub');
    let zip = null;
    const getZip = () => zip || (zip = openZip(epubPath));

    const stateKey = 'lastPlace:' + epubPath;
    wv.onDidReceiveMessage((m) => {
      if (notes.handle(m)) return;
      switch (m.type) {
        case 'ready':
          now.update({});
          notes.post({
            type: 'init',
            title: epubName.replace(/\.epub$/i, ''),
            lastPlace: this.context.globalState.get(stateKey, null),
            sidebar: this.context.globalState.get('sidebar', 'outline'),
            font: this.context.globalState.get('epubFont', 1),
          });
          notes.send();
          break;
        case 'get': {
          // A file from inside the EPUB: as text (XHTML, CSS, OPF) or as a data URL (images, fonts).
          let reply;
          try {
            const data = getZip().get(m.path);
            if (!data) reply = { error: 'not in the EPUB: ' + m.path };
            else if (m.as === 'data') {
              const ext = (m.path.match(/\.([a-z0-9]+)$/i) || [])[1] || '';
              reply = { url: 'data:' + (MIME[ext.toLowerCase()] || 'application/octet-stream') + ';base64,' + data.toString('base64') };
            } else reply = { text: data.toString('utf8').replace(/^﻿/, '') };
          } catch (e) { reply = { error: e.message }; }
          notes.post({ type: 'got', id: m.id, ...reply });
          break;
        }
        case 'place':
          this.context.globalState.update(stateKey, m.place);
          now.update({ chapter: m.chapter || null, chapterTitle: m.chapterTitle || null, progress: m.progress });
          break;
        case 'selection':
          now.update({ selection: m.selection || null });
          break;
        case 'pref':
          if (m.key === 'sidebar') this.context.globalState.update('sidebar', String(m.value || ''));
          if (m.key === 'font') this.context.globalState.update('epubFont', Number(m.value) || 1);
          break;
        case 'open':
          if (/^(https?|mailto):/i.test(m.url)) vscode.env.openExternal(vscode.Uri.parse(m.url));
          break;
        case 'log':
          console.log('[bi-oku-epub]', m.text);
          break;
      }
    });

    wv.html = page(wv, media, makeNonce(), ['reader.css', 'epub.css'], 'epub.js', `
<div id="toolbar">
  <button id="outlineBtn" title="Contents">☰</button>
  <button id="marksBtn" title="Highlights and notes">✎ <span id="markcount"></span></button>
  <span id="title"></span>
  <span class="spacer"></span>
  <span id="chapname"></span>
  <span id="progress"></span>
  <span class="sep"></span>
  <button id="zoomout" title="Smaller text">−</button>
  <span id="zoomlabel"></span>
  <button id="zoomin" title="Larger text">+</button>
  <span class="sep"></span>
  <span id="status"></span>
</div>
<div id="sidebar" hidden><div id="outline"></div><div id="marks" hidden></div></div>
<div id="viewer"><div id="col"></div></div>`);
  }
}

function activate(context) {
  const opts = { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false };
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('biOku.pdf', new PdfProvider(context), opts),
    vscode.window.registerCustomEditorProvider('biOku.epub', new EpubProvider(context), opts));
}

function deactivate() {}

module.exports = { activate, deactivate };
