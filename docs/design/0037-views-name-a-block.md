# DR-0037: A view names one block of another page; every checklist block names its own list

Status: accepted (2026-12-01)

Partly supersedes DR-0023 on how a checklist block names its list and how a
pasted or unlinked checklist is stored. DR-0023's `parent`/`source`
ownership rules are unchanged.

## Context

A view block stored `{ "$ref": page, "section": "checklist" | "table" }`. It
named a *kind*, not a block:

- a table view showed the source page's first table, so a page with two
  tables could only be viewed through its first;
- a checklist view showed the page's `sections.checklist`. Every block added
  with `/checklist` showed that same list, so two checklist blocks on one page
  were one list under two blocks;
- text, headings, and canvases could not be viewed at all;
- the source picker could only offer "Checklist" or "Table", with no hint of
  what the reader would see.

A pasted checklist (`FR-CHECK-041`) and an unlinked one (`FR-CHECK-045`) were
stored as a `view` of a list document whose `parent` is the page. Whether a
`view` was really the page's own checklist was then guessed from the list's
`parent`, which is not always known and needed a cache and a server lookup.
A list document has no blocks, so it cannot be named by a block id.

Existing data is not migrated: the development database and the seed data
are recreated, as DR-0014 and DR-0019 already allow.

## Decision

- **A checklist block names its own list.** It is stored as
  `{ "id", "type": "checklist", "checklist": { "$ref": list } }`. The list
  document is a part of the page (`parent` is the page, DR-0023) and holds the
  entries in its `checklist` section. Every writer that makes a checklist
  block makes its list with it: the `/checklist` command, a paste
  (`FR-CHECK-041`), unlinking a view (`FR-CHECK-045`), duplicating a page
  (`FR-CHECK-048`), and the seed. No writer stores a checklist block without a
  list, and no block reads the page's own `checklist` section.
- **A view names one block.** It is stored as
  `{ "id", "type": "view", "view": { "$ref": page, "block": blockId } }`, or
  `{ "id", "type": "view", "draft": true }` before a source is chosen. The
  target is any block of that page except another view: text, heading,
  checklist, table, or canvas. The field is `block`, not `section`, so it
  cannot be mistaken for the named section a reference annotation carries.
- **`type: "view"` always means another page's content, read-only.** Nothing
  decides from a list's `parent` whether a block is editable. A view is
  read-only for everyone (`FR-CHECK-046`, `FR-SECTION-080`).
- **A view is resolved live from its source page.** The client streams the
  source page's document read-only, keeps a local replica, and finds the
  target by id in its `page_blocks`:
  - text and heading: the section with that id in the source's `page-body`
    fragment (DR-0019), not the stale `page_blocks` value;
  - checklist: the entries of the block's list document;
  - table: the table block with that id;
  - canvas: the block's objects, with the source page's canvas list entries
    applied (DR-0031), and the objects' documents.
  A target that is gone, or a page the viewer cannot read, is reported in the
  view's place (`FR-SECTION-081`).
- **The source picker shows previews.** After a page is chosen, the picker
  lists that page's blocks in page order, except views, each with a preview of
  its content, read from the same replica (`FR-SECTION-078`).

## Consequences

- **Positive** — two checklists or two tables on one page are told apart
  everywhere: on the page, in views, and in the picker. A view can show any
  kind of content. Ownership is decided by block type alone, so the
  parent-guessing cache and lookup go away.
- **Negative** — a view of a text block, a heading, or a canvas reads the
  source's whole page document, and the picker reads it once more; a page full
  of views of large pages costs that many streams. A preview of checklist
  entries or table rows reads entry and row documents, so previews are capped.
- **Negative** — a view whose target is removed stays on the page and shows
  that its block is gone; it is not removed with its target.
- **Invariants** — a `view` never targets a `view` (`FR-SECTION-077`); every
  checklist block names a list of its own (`FR-CHECK-054`); a view writes
  nothing to its source (`FR-SECTION-080`); a block keeps its id when its page
  is cloned, so a duplicate's views still name the same blocks
  (`FR-CHECK-049`).
- **Follow-up** — the page's own `checklist` section and the linked-checklist
  state (`linkedChecklist.svelte.ts`) are no longer reached from a block and
  can be removed. A copied view keeps naming its source block; pasting a whole
  checklist block makes a new list, as pasting its entries already did.

## Alternatives considered

- **Keep `section` and store a block id in it** — rejected: every old reader
  would still compile and silently compare a block id with `"checklist"`, and
  the name clashes with a reference annotation's named section.
- **Keep pasted checklists as views of their list** — rejected: a list
  document has no block to name, and editability would still be guessed from
  the list's `parent`.
- **Keep one page-level list shared by every checklist block** — rejected:
  views by block id would show the same entries for every checklist of a page.
- **Render text views from `page_blocks`** — rejected: `page_blocks` is a seed
  and layout summary that is not rewritten on text edits (DR-0019).

## Code anchors

- `web/src/lib/models/types.ts` — `ChecklistBlockConfig`, `ViewBlockConfig`.
- `web/src/lib/app/viewSources.svelte.ts` — streams a source page and resolves
  a view's target.
- `web/src/lib/app/viewSource.svelte.ts`,
  `web/src/lib/components/table/ViewSourceEditorPanel.svelte` — the picker and
  its previews.
- `web/src/lib/app/checklistPaste.ts`, `web/src/lib/app/sectionCommands.svelte.ts`
  — every checklist block is made with its list.
- `web/src/lib/models/deepClone.ts` — a checklist block's list is cloned with
  the page; a view is not.
- `web/src/lib/models/demoWorkspace.ts` — the demo workspace's checklist
  blocks and views use these shapes (DR-0035 moved the seed to the client).
- `web/src/lib/components/page/PageSections.view.browser.test.ts` — views of
  every kind and the picker.
