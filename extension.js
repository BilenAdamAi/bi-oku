// PKM PDF Reader - the extension host side.
//
// Opens PDFs in a webview (media/reader.js, drawn by pdf.js) and keeps the
// book's marks in <book>.annotations.json beside the PDF. Every change is
// written at once (read, change, write to a temp file, rename), so the file on
// disk is always current and Claude can read it at any moment. The file is
// watched: when Claude (or anyone) writes to it, the open reader updates.
//
// The PDF itself is never written.
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

function annPathFor(pdfPath) {
  return pdfPath.replace(/\.pdf$/i, '') + '.annotations.json';
}

function readAnns(file, pdfName) {
  if (!fs.existsSync(file)) return { book: pdfName, annotations: [] };
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));   // throws on a bad file
  if (!Array.isArray(data.annotations)) data.annotations = [];
  return data;
}

function writeAnns(file, data) {
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '.tmp');
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

class Provider {
  constructor(context) { this.context = context; }

  openCustomDocument(uri) { return { uri, dispose() {} }; }

  resolveCustomEditor(doc, panel) {
    const pdfPath = doc.uri.fsPath;
    const pdfName = path.basename(pdfPath);
    const annFile = annPathFor(pdfPath);
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const pdfDir = vscode.Uri.file(path.dirname(pdfPath));
    const wv = panel.webview;
    wv.options = { enableScripts: true, localResourceRoots: [media, pdfDir] };

    const post = (msg) => wv.postMessage(msg);
    const sendAnns = () => {
      try { post({ type: 'annotations', annotations: readAnns(annFile, pdfName).annotations }); }
      catch (e) { post({ type: 'error', text: 'The notes file can\'t be read: ' + e.message }); }
    };
    const change = (fn) => {
      let data;
      try { data = readAnns(annFile, pdfName); }
      catch (e) { post({ type: 'error', text: 'Not saved: the notes file can\'t be read (' + e.message + ')' }); return; }
      fn(data.annotations);
      data.book = pdfName;
      try { writeAnns(annFile, data); post({ type: 'saved' }); }
      catch (e) { post({ type: 'error', text: 'Not saved: ' + e.message }); }
      sendAnns();
    };

    const stateKey = 'lastPage:' + pdfPath;
    wv.onDidReceiveMessage((m) => {
      switch (m.type) {
        case 'ready':
          post({
            type: 'init',
            title: pdfName.replace(/\.pdf$/i, ''),
            pdfUrl: wv.asWebviewUri(doc.uri).toString(),
            pdfjs: wv.asWebviewUri(vscode.Uri.joinPath(media, 'pdfjs')).toString(),
            lastPage: this.context.globalState.get(stateKey, 1),
            sidebar: this.context.globalState.get('sidebar', this.context.globalState.get('outlineOpen', true) ? 'outline' : ''),
          });
          sendAnns();
          break;
        case 'add':
          change((list) => { list.push(m.annotation); });
          break;
        case 'update':
          change((list) => {
            const a = list.find((x) => x.id === m.id);
            if (a) Object.assign(a, m.changes, { modified: m.modified });
          });
          break;
        case 'delete':
          change((list) => {
            const i = list.findIndex((x) => x.id === m.id);
            if (i >= 0) list.splice(i, 1);
          });
          break;
        case 'page':
          this.context.globalState.update(stateKey, m.page);
          break;
        case 'pref':
          if (m.key === 'sidebar') this.context.globalState.update('sidebar', String(m.value || ''));
          break;
        case 'log':
          console.log('[pkm-pdf-reader]', m.text);
          break;
      }
    });

    // Watch the notes file so outside writes (Claude) show up live.
    let timer = null;
    const onFs = () => { clearTimeout(timer); timer = setTimeout(sendAnns, 150); };
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(pdfDir, path.basename(annFile)));
    watcher.onDidChange(onFs); watcher.onDidCreate(onFs); watcher.onDidDelete(onFs);
    panel.onDidDispose(() => { watcher.dispose(); clearTimeout(timer); });

    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const css = wv.asWebviewUri(vscode.Uri.joinPath(media, 'reader.css'));
    const js = wv.asWebviewUri(vscode.Uri.joinPath(media, 'reader.js'));
    const src = wv.cspSource;
    wv.html = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${src} blob: data:; style-src ${src} 'unsafe-inline'; font-src ${src} blob: data:; connect-src ${src}; script-src 'nonce-${nonce}' ${src} 'wasm-unsafe-eval'; worker-src blob:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}">
</head><body>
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
<div id="viewer"></div>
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
</div>
<script type="module" nonce="${nonce}" src="${js}"></script>
</body></html>`;
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider('pkmPdfReader.reader', new Provider(context), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }));
}

function deactivate() {}

module.exports = { activate, deactivate };
