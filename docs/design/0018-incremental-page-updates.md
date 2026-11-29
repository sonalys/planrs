# DR-0018: One page Y.Doc with coalesced incremental updates

Status: accepted (2026-11-29)

Refines DR-0015's migration: the page body is a Yjs document, not a sequence of
whole-block JSON replacements. The per-run fragment layout remains during the
migration, but text and heading edits already live in CRDT fragments inside one
Y.Doc and are no longer mirrored back into `page_blocks`.

## Context

`page_blocks` began as one opaque value per block. That gave the server a cheap
ordered summary, but it also made a text edit a whole-block rewrite: the editor
debounced the serialized HTML and called `set_page_block`, which removes and
inserts the complete JSON string (`src/crdt.rs`). A pause or blur therefore
rewrote the entire text/heading value, and a concurrent edit to the same block
was last-writer-wins. Meanwhile the same text was already being synchronized as
a Yjs fragment, so the JSON write was redundant as well as destructive.

The transport also flushed every 40 ms. That bounds latency, but it is a fixed
timer rather than a keystroke batch: a normal typist can still produce one frame,
one update-log row, and one offline-cache entry per keystroke.

## Decision

- A page has one `Y.Doc`. Its `properties` map and all authored-content
  fragments live in that document, so text, headings, awareness, and properties
  share one CRDT state vector and one offline cache entry.
- Authored text and headings are owned by Yjs content fragments. While a page is
  collaborative, the client does not rewrite the text/heading block value on
  change or on blur. `page_blocks` is a seed and an ordered layout summary; it is
  not the live text store.
- Structural writes (insert, remove, reorder, heading level, opaque widget
  metadata) remain ordinary CRDT commands for now. They are not on the keystroke
  path.
- Outbound document updates are coalesced per socket by
  `web/src/lib/collab/updateBatcher.ts`:
  - the debounce restarts on each pushed update (150 ms by default);
  - a continuous burst is flushed at a maximum wait (800 ms by default);
  - updates are merged with `Y.mergeUpdates` before `sendUpdate`, so one flush
    produces one acknowledgement key, one offline-cache entry, and one update
    log row;
  - a merge failure falls back to forwarding each buffered update;
  - the batcher flushes immediately when the editor loses focus, the document
    becomes hidden or unloads, or collaboration is torn down.
- The server remains opaque. It stores the Yjs state and update log; it does not
  interpret page content or the fragment layout.

## Consequences

- **Positive** — a keystroke is an incremental CRDT operation, not a
  whole-block replacement. Two writers in one paragraph merge instead of one
  overwriting the other's block value.
- **Positive** — a burst of typing is persisted as one merged update per flush
  window, reducing frames, acknowledgement entries, update-log rows, and offline
  writes.
- **Positive** — text survives a reload through the Yjs fragment even when the
  `page_blocks` value is stale or absent.
- **Negative** — `page_blocks` text/heading values can drift from the live
  fragment until the seed/summary is projected from the page document. Consumers
  must prefer the fragment for authored content.
- **Negative** — the remaining per-run fragments still split selection, undo,
  and awareness. Consolidating them into one `page-body` fragment is the
  DR-0015 follow-up, not part of this decision.
- **Invariant** — no text/heading edit or blur may call `set_page_block` with
  the serialized block value (`FR-DOC-003`, `FR-DOC-010`).
- **Invariant** — local edits render immediately; batching delays transport and
  persistence only, never the local Y.Doc (`FR-COLLAB-012`).
- **Invariant** — offline replay and acknowledgements keep per-update ordering;
  a merged batch is cached as one pending update (`FR-COLLAB-013`,
  `FR-SYNC-008`).
- **Follow-up** — make one `page-body` fragment authoritative (DR-0015 steps
  1-2), project the page summary from it, and remove the per-run flow editor.

## Alternatives considered

- **Keep the 40 ms fixed flush** — simpler, but it does not batch a normal
  typing cadence and still produces many small log rows.
- **Persist the block value only on blur** — removes per-pause rewrites but keeps
  a whole-block last-writer-wins at every blur.
- **Treat the page as one opaque JSON block** — rejected: every keystroke would
  replace the entire page and concurrent edits would lose whole pages.
- **Batch in the WebSocket hub instead of the client** — the hub sees binary
  frames but not document identity and origin semantics; batching there would
  merge unrelated documents and delay awareness.
- **Use `Y.encodeStateAsUpdate` diffs instead of merging incremental updates** —
  correct but recomputes the whole document delta; `Y.mergeUpdates` preserves
  the small incremental updates.

## Code anchors

- `web/src/lib/collab/updateBatcher.ts` — debounce, max wait, merge, fallback.
- `web/src/App.svelte` — per-socket batchers, flush boundaries, remote-origin
  gate, and the text/heading persistence guard.
- `web/src/lib/components/page/PageSections.svelte` — flow drafts and the
  callbacks that no longer persist text/heading values while collaborating.
- `src/crdt.rs` — `page_blocks` remains the seed/summary root; fragment updates
  are stored opaquely.
- `web/src/lib/collab/updateBatcher.test.ts` — coalescing, burst, max-wait,
  immediate flush, fallback, and dispose evidence.
