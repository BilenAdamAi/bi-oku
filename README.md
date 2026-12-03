# bi-oku (PDF and EPUB)

A VS Code extension for reading the books in `Books/`, PDF and EPUB. Bilen highlights and writes notes; Claude reads them and writes notes back; both show up at once, with no saving, closing or reopening. Built on 2026-11-28 on the thinking machine for PDFs (pdf.js draws the pages); the EPUB reader was added on 2026-11-29.

**Install or update:** `bash install.sh`, then *Developer: Reload Window*. PDFs and EPUBs then open in the reader (to use another viewer: right-click the file › *Open With…*).

## Using it

- Select text on one page (PDF) or in one chapter (EPUB): a bar offers **Highlight** (`H`) and **Highlight + note** (`N`).
- Click a highlight or a margin note to edit its note or delete it (Delete asks for a second click). `Ctrl+Enter` saves, `Esc` closes.
- **Right-click** a highlight or a note: *Add/Edit note*, *Copy text*, *Delete*. A delete can be undone for ten seconds (*Undo* in the toolbar, or `Ctrl+Z`).
- **Highlights and notes** (✎, next to ☰, with the count): every mark in the book, by page or chapter, Bilen's yellow and Claude's blue. Click one to go to it (it flashes); right-click for the same menu as on the page.
- **Outline** (☰, top left): the PDF's bookmarks with their PDF pages, or the EPUB's contents. Click one to jump there; the section you are reading is marked as you scroll. The panel's open or closed state is remembered.
- When the tab is narrow, notes are round markers at the right edge, level with their place (yellow: Bilen, blue: Claude). Hover to read, click to edit. With room enough they show as a full column beside the page.
- The reader remembers where you were in each book.

**PDF:** the toolbar has the page number (type one and press Enter), zoom and *Fit* (the default: the page fills the tab). Page numbers are **PDF pages**, not printed pages.

**EPUB:** the whole book is one scrolling column, a chapter per sheet, laid out with the publisher's own stylesheet and fonts (so italics, small caps and drop caps are as in the book). The toolbar shows the chapter you are in, how far into the book you are, and the text size (− / +). Links inside the book (notes, cross-references) jump to their place; web links open in the browser. An EPUB has no pages: marks are placed by chapter.

## Claude sees what you read

bi-oku writes where you are to `.bi-oku/now.json` in the root of the git repository that holds the book (or, outside a repository, in its workspace folder): the book in front, its PDF page (and page count) or EPUB chapter (and how far into the book), and the text you have selected, with the page or chapter it is in. The file changes as you scroll or select; it says `"open": false` when the book is closed. Books in neither are not reported. Add `.bi-oku/` to that repository's `.gitignore`.

A Claude Code hook, `hook/now-reading.pl` (Perl, core modules only), passes it to Claude with every prompt, so "what does this mean?" or "add a note here" needs no page number or quote. It prints nothing when no book is open or the file is older than 12 hours. Add it to the workspace's `.claude/settings.json` (path as installed there):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command", "timeout": 10,
          "command": "perl .claude/tools/bi-oku/hook/now-reading.pl 2>/dev/null || true" } ] }
    ]
  }
}
```

Start a new Claude session after adding the hook, in that repository's folder (Claude Code reads the hooks and `now.json` of the folder it was started in). Claude then sees, for example:

```
[bi-oku] Reading now in the bi-oku reader: Books/Make it stick.pdf
Position: PDF page 4 of 250 (PDF pages, not printed page numbers)
Selected text (page 4): "Retrieval practice"
Highlights and notes for this book: Books/Make it stick.annotations.json (its format is in …/README.md).
```

## The notes file

Every change is written at once to `<book>.annotations.json` beside the book (`Books/<book>.pdf` or `Books/<book>.epub` → `Books/<book>.annotations.json`). The extension reads the file, changes it and writes it again each time (temp file, then rename), so outside edits are never overwritten by a stale copy. It watches the file, so an edit from Claude shows in the open reader within a moment. The book itself is never written; marks made in a PDF here are not seen by Okular or Papers, and theirs are drawn here as part of the page but can't be edited.

**PDF:**

```json
{
  "book": "<book>.pdf",
  "annotations": [
    { "id": "h…", "type": "highlight", "author": "bilen", "created": "2026-11-28T14:05",
      "page": 13, "text": "the passage as selected", "comment": "Bilen's note, or empty",
      "rects": [[0.12, 0.40, 0.70, 0.02]] },
    { "id": "c…", "type": "note", "author": "Claude", "created": "2026-11-28T14:10",
      "page": 13, "on": "h…", "text": "Claude's note" }
  ]
}
```

- `page` is the PDF page (1-based). `rects` are `[left, top, width, height]` as fractions of the page.

**EPUB:**

```json
{
  "book": "<book>.epub",
  "annotations": [
    { "id": "h…", "type": "highlight", "author": "bilen", "created": "2026-11-29T14:05",
      "chapter": "text/part0005_split_000.html", "chapterTitle": "1. The Challenge of the Future",
      "start": 159, "end": 184, "text": "This question sounds easy", "comment": "" },
    { "id": "c…", "type": "highlight", "author": "Claude", "created": "2026-11-29T14:10",
      "chapter": "1. The Challenge of the Future", "quote": "Whenever I interview someone for a job",
      "comment": "Claude's note" }
  ]
}
```

- `chapter` is the chapter's file as the EPUB's manifest names it (`unzip -l` lists them); the chapter's title from the contents, or the file's base name, is accepted too. Without `chapter`, `quote` and `near` are looked for in the whole book (first match). `chapterTitle` is only for reading the file.
- `start` and `end` are character offsets in the chapter's text, written by the reader. If the text there no longer matches `text`, the reader looks for `text` instead, nearest the old place.

**Both formats:**

- **Claude writes** notes (`type: "note"`, `author: "Claude"`) placed by `on` (the id of a highlight it answers), or `near` (a few words on the page or in the chapter; matched ignoring case, spaces and hyphens), or neither (top of the page or chapter). Claude can also highlight with `type: "highlight"`, `author: "Claude"` and `quote` (exact words) instead of `rects` or offsets; the reader finds the words.
- Claude writes the file the same safe way (whole file to a temp name in `Books/`, then rename), and gives every new item a unique `id`.
- An edit adds `modified`. The notes files are in git with the books, so a book and its notes travel to every machine with the repo.

## License

[MIT](LICENSE)
