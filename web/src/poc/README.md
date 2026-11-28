# Selection POCs

These files are experiments, not production imports. They answer whether rich
text sections can share one native selection while keeping sections as a
concept.

Run them with:

```sh
cd web
bun run test:browser -- src/poc
```

## POC A — one editor, virtual sections

Files: `virtualSections.ts`, `virtualSections.browser.test.ts`

One ProseMirror document owns the whole page body. Sections are top-level
`section` nodes with an `id`/`kind` attribute instead of separate DOM
contenteditable roots.

Proven:

- Native selection crosses section boundaries, heading blocks, and inline
  references in one gesture.
- Sections can still be serialized back to the existing per-section HTML map
  (`serializeVirtualSections`).
- A ProseMirror position maps back to a section id (`sectionIdAt`), which is
  what presence/awareness needs when there is only one editor.
- Adding a virtual section does not create another contenteditable root.

Integration cost:

- The page body schema, section commands, Enter/backspace behavior, and
  checklist/table blocks must become editor nodes or explicit boundaries.
- Collaboration currently binds one `Y.XmlFragment` per section. A single
  editor needs either one page-body fragment (and derived per-section HTML) or
  a custom binding that maps section nodes to the existing fragments.
- Heading sections move from `<input>` to editor nodes.
- This is the Notion-style architecture and the cleanest long-term answer.

## POC B — editable ancestor bridge over the current editors

Files: `selectionBridge.ts`, `selectionBridge.browser.test.ts`

Keep one ProseMirror editor per section, but put the section list under a
`contenteditable="true"` ancestor and stop each editor from calling
`preventDefault()` on `mousedown`. The browser then owns one native selection
across the nested editables, while each editor still synchronizes its own
state from `selectionchange`.

Proven:

- Without the bridge the selection stays inside one editor.
- With the bridge the selection crosses editors and a contenteditable heading
  section.
- A native click still places the caret before typing.
- Copying sees the whole cross-section selection.
- Sections stay separate editors, so per-section Yjs fragments, persistence,
  and most existing component code are preserved.

Caveats:

- Headings must become contenteditable text (a single-line editor or a
  contenteditable heading element) instead of `<input>`.
- The editable ancestor should wrap only the page body, not the whole app.
  Non-editable blocks between sections do not stop a drag that starts inside an
  editable section.
- Bypassing ProseMirror's `mousedown` means click/caret behavior depends on
  ProseMirror syncing from `selectionchange`; caret placement, double/triple
  click, drag-to-move, and IME need explicit regression tests.
- Read-only editors need their own bridge variant: make the ancestor editable
  and temporarily remove the `contenteditable="false"` attributes from section
  roots and references.
- Typing after a cross-section selection still edits only the focused section;
  cross-section replacement is out of scope for a selection-only bridge.

## Recommendation

POC B is the short-term workaround: it keeps the current data model and
collaboration intact. POC A is the architectural fix if cross-section editing,
not only selection/copy, is a goal.
