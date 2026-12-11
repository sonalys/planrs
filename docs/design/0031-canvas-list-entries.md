# DR-0031: A canvas lists its objects in entries of the page document

Status: superseded (2026-12-11) by
[DR-0060](0060-document-schema.md) stage 4 (`map:canvas-objects` is retired
and unread; canvas objects are blocks inside the `canvas` block ordered by
`list:display-order`, and canvas height is the `canvas` block's `height` field
in `map:fields`)

Supersedes the first decision of DR-0029 (the canvas block stores
`{ objects, height }`). The rest of DR-0029 stands.

## Context

DR-0029 kept the ordered list of a canvas's objects, and its height, inside
the canvas block. A page block is one JSON value in the `page_blocks` array,
and replacing it deletes the element and inserts a new one (DR-0014). Two
people who each added a shape at the same time therefore each replaced the
block: the array kept both replacements, so the page showed two canvases with
the same id, each missing the other's shape. The same happened for a removal,
a restack, or a height change made while someone else changed the list, and
for any change made offline (`FR-CANVAS-120`).

The values of an object were never affected: they are properties of the
object's own document, each merged on its own.

## Decision

- The page document gets one more root, the map `canvas_objects`. For each
  object a canvas lists it holds an entry `<block id>|<object id>` whose value
  is the object's place in the stacking order, a number, or `null` once the
  object has been taken off. `<block id>|#height` holds the height.
- The canvas block is written once, when the canvas is made (empty, or with
  the list a seed, a paste, or a duplicate gives it), and never again. What a
  canvas lists is that starting list, each object at the place of its index,
  as changed by the entries. Objects are ordered by place, then by id.
- Adding puts the new object above the highest place. Removing sets `null`
  and never deletes the entry, so a starting list cannot bring the object
  back. Restacking writes new places only for the objects that were moved,
  between the places of their new neighbours.
- The server and the WASM core are unchanged. They already carry roots they
  do not interpret (the rich-text fragments), and they keep this one the same
  way.
- A duplicated page gets, for each of its canvases, an entry for the copy of
  every copied object in the original's place and `null` for the original.

## Consequences

- **Positive** — adds, removes, restacks, and the height are merged per
  object: nothing two people do to different objects can undo the other, on
  line or after working offline.
- **Positive** — the block is never replaced, so the duplicated-canvas
  outcome of a concurrent replace cannot happen.
- **Negative** — the list is in two places, the block and the map; every
  reader has to merge them (`canvasOrders`), and the block alone no longer
  says what a canvas shows.
- **Negative** — entries are never deleted, so the map grows with every
  object a canvas has ever listed.
- **Negative** — places are floating-point numbers halved on each insert
  between two neighbours; after some fifty restacks into the same gap two
  objects can get the same place and fall back to the order of their ids.
- **Negative** — a removal and a restack of the same object at the same time
  keep one of the two; if the restack is kept the object is listed again while
  its document is in the trash.
- **Invariants** — a canvas block is not rewritten after it is made; an entry
  is only ever set, never deleted; only moved objects are written by a restack
  (`FR-CANVAS-120`).

## Alternatives considered

- **A nested array inside the block** — rejected: block values are opaque
  JSON for the server and the WASM boundary (DR-0014), and two replicas
  creating the nested type at once would still lose one.
- **Deriving the list from the documents placed under the page** — rejected:
  it needs a query by `parent` and `source` that readers of a shared page
  cannot make, and it cannot list a document that is not a part.
- **Keeping the list in the block and repairing duplicates on read** —
  rejected: the losing replica's change is still lost.

## Code anchors

- `web/src/lib/collab/canvasObjects.ts` — the root, reading, writing.
- `web/src/lib/models/canvas.ts` — `canvasOrders`, `ordersForMove`.
- `web/src/lib/app/pageSections.svelte.ts` — `pageSections` merges the two.
- `web/src/lib/app/canvas.svelte.ts` — `saveCanvasList`.
- `web/src/lib/models/deepClone.ts` — entries of a duplicated page.
- `web/src/lib/collab/canvasObjects.test.ts` — two replicas converge.
