# DR-0023: A part is owned by its `parent` and names its block in `source`

Status: accepted (2026-11-30); partly superseded by DR-0034 (2026-12-01),
which stores a pasted or unlinked checklist as a `checklist` block naming its
list rather than as a `view` of it.

## Context

Some documents exist only as parts of another: a checklist entry, the list of
a checklist pasted into a page, and the document made for a table row. Several
features must tell such a part from a page of its own that a checklist entry
or a table row merely points at: page duplication (`FR-DOC-011`), the
presentation of a pasted checklist (`FR-CHECK-041`), unlinking a view
(`FR-CHECK-045`), removing a table row (`FR-TABLE-059`), and how a table cell
renders (`FR-TABLE-062`).

Three boolean properties in the document content used to answer that:
`checklist_created` on an entry, `checklist_list_created` on a list, and
`table_created` on a row. A boolean says that *some* checklist or table made
the document, never which one, so:

- a page holding a view of another page's pasted checklist duplicated that
  checklist as if it were its own, because the list carried the marker;
- removing a row deleted its document whichever table had made it;
- each feature added another reserved name among the user's properties;
- ownership was recorded twice, since every part is also created with a
  `parent` (DR-0002), and the two could disagree.

Since pasting, unlinking, and duplicating all clone (`FR-CHECK-040`,
`FR-CHECK-045`, `FR-DOC-011`), a part belongs to exactly one checklist or
table, and a view shows that same checklist or table rather than a copy.

## Decision

Two facts name the owner of a part, each recorded once.

- **`parent`** (structural, DR-0002) is the document the part is placed under.
  Every writer that creates or clones a part states it.
- **`source`** (document content) is the id of the block of that parent the
  part was made for. It is written when a block has no document of its own
  and a page can hold several of them: a table row names its table block.

A document is a part of block *B* of document *D* when its `parent` is *D* and
its `source` is *B*.

- A checklist is a document: the page for the page's own checklist, a list
  document for a pasted one. `parent` alone names it, so an entry and a list
  carry no `source`.
- A view block names a list and owns nothing. Its list is a part of the page
  only when that page is the list's `parent`.
- A table is stored inside its page, so its rows share the page as `parent`
  and `source` tells the tables apart.
- A page of its own has no `source`.

`source` holds the block id and not the page. A clone copies content, so a
page id stored there would name the original until every clone path rewrote
it. A block keeps its id when its page is cloned, so the rows of a duplicated
page name the right table of their new `parent` without being rewritten.

`checklist_created`, `checklist_list_created`, and `table_created` are
removed: nothing writes, reads, hides, or reserves them. Documents made before
this record are not migrated; such data is pruned rather than carried forward.

## Consequences

- **Positive** — one owner by construction; one reserved name instead of one
  per feature; a row made for one table is never deleted or copied on behalf
  of another; duplication no longer reads every entry's content to classify
  it.
- **Negative** — `source` is a reserved property name, so a user cannot name
  a property or a table column `source`. Classifying a part needs its
  summary for `parent`, which is not in the document content. A writer that
  places a part under the wrong document, or leaves a stale `source`, makes
  it a link without any error. A part that cannot be classified or read fails
  the whole duplication instead of staying shared.
- **Invariants** — every writer that creates or clones a part places it under
  the document that receives it (`FR-CHECK-048`); a view of another page's
  checklist and an entry re-pointed at another page are links and are never
  cloned
  (`FR-CHECK-049`, `FR-CHECK-050`); a row is deleted or copied with a table
  only when it is a part of that table (`FR-TABLE-059`–`FR-TABLE-061`).
- **Follow-up** — no writer on `main` gives an existing table a new block
  id. One that does, such as pasting a copied table, has to write the new id
  as the `source` of the rows it clones, which a whole-page clone never needs.
  A part referenced from a block processed before the one that owns it, or
  only from a cell of a table that owns none of its rows, keeps pointing at
  the original in a duplicate.

## Alternatives considered

- **Keep the markers** — rejected: they cannot name the owner, which is the
  only question asked of them.
- **`source` as a full reference to the owning page and block** — rejected:
  it repeats `parent`, and a clone carries its original's value until
  rewritten.
- **`parent` alone for table rows** — rejected: a page can hold several
  tables, and a row of one must not be removed or copied as a row of another.
- **A structural `source` beside `parent`** — rejected: it changes the server,
  the WASM core, and the protocol for a fact that never needs a server-side
  check.
- **Clone every entry of a copied list without checking** — rejected: an entry
  can still be pointed at another page from the entry editor, and
  `FR-DOC-011` keeps such a page shared.

## Code anchors

- `web/src/lib/models/properties.ts` — `partSource`, `INTERNAL_PROPERTY_KEYS`.
- `web/src/lib/models/deepClone.ts` — `planDeepClone` recognises parts by
  `parentOf` and, for rows, `partSource`.
- `web/src/lib/models/deepClone.test.ts` — parts are cloned; links, a view of
  another page's list, and a row made for another table stay shared.
- `web/src/lib/app/pageSections.svelte.ts`, `web/src/lib/app/checklistEntries.svelte.ts`, `web/src/lib/app/checklistPaste.ts`, `web/src/lib/app/duplicate.ts` — `ownsChecklistView`, `createChecklistEntry`,
  `pasteChecklist`, `createChecklistSourceDocument`, `unlinkChecklistBlock`,
  `duplicatePage`, `createTableRowDocument`, `tableRowSource`,
  `documentParent`, `removeTableRow`.
- `web/src/lib/table/tableCells.ts` — `tableOwnedPageIds`.
- `src/seed.rs` — `create_checklist_item`.
