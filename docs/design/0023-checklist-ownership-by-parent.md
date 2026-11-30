# DR-0023: A checklist part is owned by its `parent`, not by a marker

Status: accepted (2026-11-30)

## Context

A checklist entry is a document, and a checklist pasted into a page is a list
document holding its entries. Three things need to know whether such a document
is a part of the list or page in front of them, or only something it points at:
page duplication (`FR-DOC-011`), the presentation of a pasted checklist
(`FR-CHECK-041`), and unlinking a view (`FR-CHECK-045`).

Two boolean properties in the document content used to answer that:
`checklist_created` on an entry and `checklist_list_created` on a list. They
date from when one entry could sit in several checklists. A boolean says that
*some* checklist made the document, never which one, so:

- a page holding a view of another page's pasted checklist duplicated that
  checklist as if it were its own, because the list carried the marker;
- the markers lived among user properties and had to be hidden and reserved;
- ownership was recorded twice, since every part is also created with a
  `parent` (DR-0002), and the two could disagree.

Since pasting, unlinking, and duplicating all clone (`FR-CHECK-040`,
`FR-CHECK-045`, `FR-DOC-011`), an entry belongs to exactly one checklist and a
view shows that same checklist rather than a copy.

## Decision

The `parent` of a document is the single record of what it is a part of.

- An entry is a part of the checklist whose document is its `parent`: the page
  for the page's own checklist, the list document for a pasted one.
- A list is a part of the page that is its `parent`.
- A view block names a list and owns nothing. Its list is a part of the page
  only when that page is the list's `parent`.
- A copy is a clone placed under the copy of its container.

`checklist_created` and `checklist_list_created` are removed: nothing writes,
reads, hides, or reserves them. Documents made before this record are not
migrated; such data is pruned rather than carried forward.

## Consequences

- **Positive** — one owner by construction, since a document has one
  `parent`; no marker to keep in step with it; duplication no longer reads
  every entry's content to classify it.
- **Negative** — classifying a part needs its summary, which is not in the
  document content. Duplication asks for the summary of each entry it does not
  already hold.
- **Negative** — nothing in a part's content says what it is, so a writer that
  places a part under the wrong document makes it a link without any error.
  A part that cannot be classified or read fails the whole duplication
  instead of staying shared.
- **Invariants** — every writer that creates or clones a checklist part places
  it under the list or page that receives it (`FR-CHECK-048`); a view of
  another page's checklist and an entry re-pointed at another page are links
  and are never cloned (`FR-CHECK-049`, `FR-CHECK-050`).
- **Follow-up** — table rows still use the `table_created` marker. A table can
  hold rows that are existing pages, and three readers classify a row from its
  content alone (cell rendering, the unfiltered folder listing, row deletion);
  moving them to `parent` is a separate change.

## Alternatives considered

- **Keep the markers** — rejected: they cannot name the owner, which is the
  only question asked of them.
- **An explicit `owner` property in the content** — rejected: it would repeat
  `parent`, and a clone would carry its source's owner until rewritten.
- **Clone every entry of a copied list without checking** — rejected: an entry
  can still be pointed at another page from the entry editor, and
  `FR-DOC-011` keeps such a page shared.

## Code anchors

- `web/src/lib/models/deepClone.ts` — `planDeepClone` recognises checklist
  parts by `parentOf`.
- `web/src/lib/models/deepClone.test.ts` — parts are cloned, links and a view
  of another page's list stay shared.
- `web/src/App.svelte` — `ownsChecklistView`, `createChecklistEntry`,
  `pasteChecklist`, `createChecklistSourceDocument`, `unlinkChecklistBlock`,
  `duplicatePage`.
- `web/src/lib/models/properties.ts` — `INTERNAL_PROPERTY_KEYS` no longer
  lists a checklist marker.
- `src/seed.rs` — `create_checklist_item`.
