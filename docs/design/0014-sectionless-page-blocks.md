# DR-0014: Sectionless page body as one ordered block array

Status: accepted (2026-11-29); how the blocks are stored is superseded by
DR-0058 (2026-12-03): a map by id and an order list instead of one array,
which did not resolve concurrent changes of one block to one value

Supersedes DR-0002's page-layout decision and DR-0013's implementation choice.
The page-root prototype from DR-0013 is retained behind its test harness but is
not enabled for live collaborative pages.

## Context

Pages used a `page_sections` map keyed by section id plus a separate
`page_section_order` array. The split kept content edits independent from
reordering, but it also kept a section concept in every layer: CRDT commands,
snapshots, drag arrangement, draft sections, arrow navigation, and per-kind
insert/remove handlers. A page is really an ordered list of values, and the
server never needs to interpret a text block, checklist reference, table
configuration, or view link.

## Decision

- A page body is one CRDT array, `page_blocks`, of opaque JSON object values.
  The array order is the visible order; there is no block id map and no order
  index to keep in sync.
- Block kinds remain a client concern. `text`, `heading`, `checklist`, `table`,
  and `view` values live side by side in the same array. The server validates
  only that entries are objects.
- The CRDT API exposes whole-array seeding plus element insert, replace, and
  remove by index. There is no section move command and no section-order graph.
- The product no longer exposes a section arrangement mode. Blocks render in
  array order and can be dragged by a per-block grip without entering a mode.
- Pasting copied checklist entries creates a new checklist block backed by its
  own checklist document, so several independent checklist blocks can share a
  page. Direct checklist blocks still use the page-level list.
- The page keeps a small undo/redo stack for opaque operations: checklist
  toggles, block moves, block deletes, and checklist-block creation. Text
  editors keep their own ProseMirror history.
- Legacy page data is not migrated. The database is recreated from seed data,
  which writes `page_blocks` directly.
- Checklist entries, table rows/cells, and view sources keep their existing
  ownership. A checklist's contents live in referenced documents, so replacing
  or moving its block value cannot overwrite a concurrent check on an entry.

## Consequences

- **Positive** — page layout is one value with one source of order; snapshots
  and the WASM boundary do not carry a section map or an order array; the
  reorder UI and its CRDT commands are gone.
- **Positive** — a block replace touches only that array element. Editing a
  checklist entry remains an update to the entry document, so a concurrent
  block edit cannot lose the check.
- **Negative** — a concurrent replace of the same block or two concurrent
  moves are last-writer-wins at the array level. The prototype accepts this;
  block identity is preserved inside the value, but the array does not offer a
  move primitive.
- **Positive** — each opaque block can be dragged, deleted from a trailing
  caret, and restored through the page history without a section mode.
- **Negative** — text and heading collaboration still uses per-run Yjs
  fragments in live pages. Pulling all authored text into one page fragment
  needs the page-root work described in DR-0013, which remains a prototype.
- **Invariant** — structural document metadata (`content_type`, `folder`,
  `parent`) stays outside the CRDT.

## Alternatives considered

- **Keep the map plus order array and only delete the reorder UI** — rejected:
  it leaves two CRDT roots and a section id concept for no product benefit.
- **One page fragment holding text and atom widgets** — the DR-0013 prototype.
  Rejected for this change because live collaboration needs a single-fragment
  seed and selection model, and enabling it against the current per-run
  fragments caused destructive sync races on reload.
- **Store block content in a nested Y.Map/Y.Array** — rejected for the POC:
  atomic JSON block values keep the server and WASM boundary opaque, at the
  cost of whole-block last-writer-wins.

## Code anchors

- `src/crdt.rs` — `PAGE_BLOCKS_ROOT`, `CrdtSnapshot::blocks`, block commands.
- `src/seed.rs` — seed bodies written through `set_page_blocks`.
- `web/src/lib/models/types.ts` — `Snapshot.blocks`.
- `web/src/lib/api/documentSockets.ts` — template block writer.
- `web/src/lib/app/pageSections.svelte.ts` — block persistence, no arrangement entry point.
- `web/src/lib/components/page/PageSections.svelte` — ordered block rendering,
  grips, trailing carets, and per-block checklist items.
- `web/src/lib/editor/virtualSections.ts` — rail, caret, dropzone, and widget
  hosts for text and heading nodes.
- `web/src/lib/api/crdtConflict.test.ts`, `tests/crdt_conflicts.rs` — block
  conflict evidence.
