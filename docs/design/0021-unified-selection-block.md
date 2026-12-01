# DR-0021: One ordered selection block in awareness

Status: accepted (2026-11-30)

## Context

Awareness currently publishes one field per content block: `selection:<key>` for
DOM-held text and `cursor:<section>` for Yjs-rich-text editors. Each field
describes offsets inside one block, so a selection that starts in one block and
ends in another has no representation at all. Choosing one field also made the
report depend on document order in ways that drift when a block is inserted
before the selection.

References are inline atoms whose rendered label may come from a page the
receiver cannot read. Sending the selected text around a reference leaks that
label through the awareness relay (`FR-PRESENCE-007`).

Specs: [`awareness.spec.md`](../../web/src/lib/collab/awareness.spec.md)
(`FR-PRESENCE`), [`product.spec.md`](../../docs/specs/product.spec.md)
(`FR-COLLAB`).

## Decision

A client publishes exactly one `selection` field per awareness state. The field
is an ordered `SelectionReport` whose `parts` describe every block touched by
one continuous selection, from the selection start to its end.

- Every part carries a stable `block` identity: a section id, `checklist:<item>`,
  a table cell key, or another block key already used by focus and layout. The
  report never stores a page-wide offset, so inserting a block before the
  selection does not move it.
- A text part carries block-relative `anchor`/`head` offsets and the
  prefix/suffix context used to relocate the range inside that block. It may also
  carry an opaque block-owned `payload`. Collaborative editors publish their
  Yjs relative positions there; the receiving editor decodes the payload itself
  instead of relocating rendered offsets.
- An opaque part identifies an inline reference or mention as a binary unit.
  The part is present only when the selection intersects the reference, carries
  no text, offset, or label, and is treated as fully selected by readers. A
  boundary that lands inside a reference expands to the whole reference.
- Parts are ordered in document order. Each block resolves only the parts whose
  `block` matches, so the whole selection is reconstructed by adjacent blocks
  drawing their own slice.
- A new activation replaces the entire `selection` report. Presence and the
  coarse `focus`/`cellFocus` markers are separate fields and are unaffected.
- The app coalesces report building to one publish per animation frame and does
  not rebuild remote presence on local awareness updates. Both keep the heavy
  DOM reads and re-renders out of `selectionchange`, so a pointer drag across
  text, checklists, and views keeps its native range.

A small registry lets rich-text editors describe their own slice of the DOM
selection. The app is the only writer of the `selection` field: it asks
registered editors for parts, serializes plain holders itself, and publishes one
report. Editor caret rendering derives a Yjs cursor from the parts whose payload
is scoped to that editor.

## Consequences

- **Positive** — one transport field and one activation replaces the old
  per-block clearing logic; cross-block selections have a real representation;
  stable block identities stop earlier insertions from shifting the report;
  references never cross the relay as content; editors keep relative-position
  accuracy through a per-block payload.
- **Negative** — the app must walk the native selection and merge editor-owned
  parts with plain holders; every reader now consumes parts instead of a flat
  offset tuple; older clients that only read `selection:<key>` will not see
  selections from new clients (no compatibility layer is kept).
- **Invariants** — one `selection` field per client (`FR-PRESENCE-010`); parts
  are ordered and block-keyed (`FR-PRESENCE-011`); references are binary and
  text-free (`FR-PRESENCE-012`); the name label appears once on the first block
  (`FR-PRESENCE-014`); a new activation replaces the whole report
  (`FR-PRESENCE-006`); awareness stays ephemeral (`NFR-PRESENCE-001`).
- **Follow-up** — only the blocks that already publish selections participate.
  New block kinds must provide a serializer or a `data-selection-key` holder;
  the registry is the extension point.

## Alternatives considered

- **Keep per-block `selection:<key>` fields and add a separate cross-block
  summary** — rejected: two sources of truth for one gesture, plus duplicate
  clearing logic.
- **Publication offsets only** — rejected: plain blocks relocate acceptably with
  prefix/suffix context, but editors would lose Yjs relative-position accuracy.
- **Treat references as ordinary text** — rejected: leaks redacted labels through
  the awareness relay and makes a report depend on readable content.
- **Report a reference only when fully covered** — rejected for partial
  intersections: a boundary inside a reference would silently drop it. Binary
  presence is simpler to reconstruct and matches the opacity requirement.

## Code anchors

- `web/src/lib/collab/awareness.ts` — report types, normalization, and
  per-block collection.
- `web/src/lib/collab/selectionReport.ts` — registry and the app-level report
  builder for plain holders and references.
- `web/src/lib/collab/textSelectionState.ts` — native selection to block parts.
- `web/src/lib/app/presence.svelte.ts`, `web/src/lib/app/pageDocument.svelte.ts` — the single publisher and remote report state.
- `web/src/lib/components/editor/RichTextEditor.svelte` — editor serializer and
  selection-derived remote cursor decorations.
- `web/src/lib/components/editor/RemoteTextSelection.svelte`,
  `web/src/lib/collab/textSelection.ts`,
  `web/src/lib/components/page/ChecklistRowContent.svelte` — per-block readers.
- `web/src/lib/collab/awareness.test.ts`,
  `web/src/lib/collab/selectionReport.test.ts`,
  `web/src/lib/collab/textSelectionState.browser.test.ts`,
  `ChecklistBlock.awareness.browser.test.ts`,
  `RichTextEditor.caret.browser.test.ts` — evidence.
