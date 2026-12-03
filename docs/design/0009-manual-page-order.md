# DR-0009: Manual page order in the workspace index

Status: accepted (2026-11-28); where the order is stored is superseded by
DR-0060 (2026-12-03): a list of page ids of the index document, not an
`order` array on each folder node of one JSON tree

## Context

Folder order was already the array order of the workspace-index tree, but page
order was re-derived from `updated_at` every time the sidebar resolved. Users
could not keep a deliberate page order.

The behavior requirements are `FR-INDEX-001`–`FR-INDEX-010` and
`FR-SIDEBAR-030`–`FR-SIDEBAR-044`.

## Decision

- A folder node in the workspace index may carry `order: DocumentId[]`.
- Pages listed in `order` render in that order. Pages not listed follow in
  descending `updated_at` order.
- The tree-structure signature includes `order`, so order-only edits trigger a
  sidebar re-resolution.
- Folder reordering continues to use the `nodes`/`children` array order.

## Consequences

- **Positive** — page order is durable, backward compatible with existing index
  documents, and moves with its folder.
- **Negative** — the index document grows with the number of manually ordered
  pages; stale ids must be ignored; new pages append after ordered pages.
- **Invariants** — folder keys remain UUID paths; page ordering never changes
  folder membership; renaming or moving a folder preserves its internal order.
- **Follow-up** — prune stale ids when a page is permanently deleted if the
  index grows too large.

## Alternatives considered

- **Store an order property on each page document** — writes CRDT/property data
  for every reorder and couples order to a document rather than a folder.
- **Keep sorting by `updated_at`** — simplest, but cannot express manual order.
- **Use a separate global order map** — adds a second persistence format and
  loses order when folders move.

## Code anchors

- `web/src/lib/models/indexTree.ts` — `IndexNode.order`, parsing, structure key.
- `web/src/lib/models/folders.ts` — page sort.
- `web/src/lib/components/navigation/Sidebar.svelte`, `web/src/lib/app/sidebarDrag.svelte.ts` — drag/drop
  ordering.
