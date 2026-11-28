# Workspace Index Ordering Specification

Status: implemented (2026-11-28)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the persisted ordering fields in the workspace-index document: folder
array order and optional manual page order.

Implemented by: `indexTree.ts`; consumed by `folders.ts`.

Related specs: [Sidebar.spec.md](../components/navigation/Sidebar.spec.md)
(drag/reorder behavior), [product.spec.md](../../../../docs/specs/product.spec.md)
(`FR-DOC`), and DR-0009.

## Data model

```ts
interface IndexNode {
  name: string
  icon?: string
  filter: Record<string, string>
  order?: DocumentId[]
  children?: IndexNode[]
}
```

- Folder order is the array order of `nodes` and each node's `children`.
- Page order is the optional `order` array on the folder node whose filter
  matches those pages.

## Functional requirements

- **FR-INDEX-001** The parser shall accept an optional `order` array on any
  folder node.
- **FR-INDEX-002** Every `order` entry shall be a valid document UUID; the
  parser shall reject non-document values.
- **FR-INDEX-003** A node without `order` shall behave exactly as before manual
  ordering existed.
- **FR-INDEX-004** The tree-structure signature shall include folder order,
  child order, and page `order`, so an order-only edit triggers tree
  re-resolution.
- **FR-INDEX-005** The index document shall persist folder order through the
  existing `tree` section; no new document or property is required.
- **FR-INDEX-006** Page resolution shall sort pages present in the node's
  `order` by their array index.
- **FR-INDEX-007** Pages absent from `order` shall be appended after listed
  pages, sorted by descending `updated_at`.
- **FR-INDEX-008** Stale page ids in `order` shall be ignored when those pages
  are not visible in the folder.
- **FR-INDEX-009** Renaming a folder shall not change its page or folder order.
- **FR-INDEX-010** Moving a folder shall preserve the internal order of its
  pages and children.

## Acceptance criteria

- `web/src/lib/models/indexTree.test.ts` covers order parsing, invalid entries,
  and structure-change detection.
- `web/src/lib/models/folders.test.ts` covers listed-before-unlisted ordering.

## Out of scope

- Drag gestures and selection: [Sidebar.spec.md](../components/navigation/Sidebar.spec.md).
- Document properties and CRDT content: product spec (`FR-DOC`).

## Open questions

- Should stale page ids be pruned eagerly when a page is purged, or only when
  the folder is next reordered? DR-0009 records the current lazy behavior.
