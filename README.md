# PKM PDF Reader

A VS Code extension for reading the PDF books in `Books/`. Bilen highlights and writes notes; Claude reads them and writes notes back; both show up at once, with no saving, closing or reopening. Built on 2026-11-28 on the thinking machine. pdf.js draws the pages.

**Install or update:** `bash .claude/tools/pdf-reader/install.sh`, then *Developer: Reload Window*. PDFs then open in the reader (to use VS Code's other PDF views: right-click the file › *Open With…*).

## Using it

- Select text on one page: a bar offers **Highlight** (`H`) and **Highlight + note** (`N`).
- Click a highlight or a margin note to edit its note or delete it (Delete asks for a second click). `Ctrl+Enter` saves, `Esc` closes.
- **Right-click** a highlight or a note: *Add/Edit note*, *Copy text*, *Delete*. A delete can be undone for ten seconds (*Undo* in the toolbar, or `Ctrl+Z`).
- **Highlights and notes** (✎, next to ☰, with the count): every mark in the book, by page, Bilen's yellow and Claude's blue. Click one to go to it (it flashes); right-click for the same menu as on the page.
- **Outline** (☰, top left): the PDF's own bookmarks with their PDF pages. Click one to jump there; the section you are reading is marked as you scroll. The panel's open or closed state is remembered.
- *Fit* (the default) makes the page fill the tab; notes are then round markers on the page's right edge, level with their place (yellow: Bilen, blue: Claude). Hover to read, click to edit. Zoomed out far enough, they show as a full column beside the page.
- The toolbar has the page number (type one and press Enter), zoom and *Fit*. The reader remembers the last page of each book.
- Page numbers are **PDF pages**, not printed pages.

## The notes file

Every change is written at once to `<book>.annotations.json` beside the PDF (`Books/<book>.pdf` → `Books/<book>.annotations.json`). The extension reads the file, changes it and writes it again each time (temp file, then rename), so outside edits are never overwritten by a stale copy. It watches the file, so an edit from Claude shows in the open reader within a moment. The PDF itself is never written; marks made here are not seen by Okular or Papers, and theirs are drawn here as part of the page but can't be edited.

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
- **Claude writes** notes (`type: "note"`, `author: "Claude"`) placed by `on` (the id of a highlight it answers), or `near` (a few words on the page; matched ignoring case, spaces and hyphens), or neither (top of the page). Claude can also highlight with `type: "highlight"`, `author: "Claude"` and `quote` (exact words on the page) instead of `rects`; the reader finds the words.
- Claude writes the file the same safe way (whole file to a temp name in `Books/`, then rename), and gives every new item a unique `id`.
- An edit adds `modified`. The notes files are in git with the PDFs, so a book and its notes travel to every machine with the repo.
