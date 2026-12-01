# DR-0026: The editor's replica writes page structure; one transaction and one undo step per action

Status: accepted (2026-12-01)

Builds on DR-0014, DR-0018, and DR-0019, and takes up the follow-up DR-0019
left open: "a later change must make structural edits page document
transactions".

## Context

A page is one CRDT document. Its text is the `page-body` fragment; its block
list is the `page_blocks` array; the page's own checklist is the `checklist`
value of `sections`. A tab holds two replicas of that document: a JavaScript
one the editor is bound to, and a WASM one the app reads its snapshot from.

Text was written by the JavaScript replica and the block list by the WASM
one. The two cannot share a transaction, so an action that changes both was a
chain of separate writes: a cut across blocks trimmed text in one update,
removed each covered block in another, and dropped the editor's nodes for
them outside any history. Undo had to be stitched back together from the
editor's history, a stack of closures in the app, and several one-shot slots
that the next key press cleared. Restoring a removed text block rebuilt it
from saved HTML, not from the node that was removed. The WASM replica's
writes also never reached the JavaScript replica, so that one held a stale
block list.

A prototype confirmed the alternative: one transaction on the JavaScript
replica that changes the fragment, `page_blocks`, and `sections.checklist`
produces one update, the WASM replica accepts it, one step of a Yjs
`UndoManager` over those three restores all of them with the same blocks, and
a block a collaborator added in between is kept.

## Decision

- **One writer for structure.** The app changes `page_blocks` through the
  JavaScript replica (`web/src/lib/collab/pageBlocks.ts`). That replica's
  update listener passes every local change to the WASM replica and to the
  server, as it already did for text. A structural change is flushed to the
  server at once, together with any text queued before it.
- **Replicas stay equal.** A write the WASM replica still makes to the open
  page (section values, properties) is also applied to the JavaScript replica,
  as an update from elsewhere.
- **One step per action.** An action that changes text and structure makes
  its changes back to back, with nothing running in between: the editor's
  transaction for the text and the section nodes, then a transaction for the
  block list. They leave as one update and are one step of the history. (A
  single enclosing transaction would make the editor binding rebuild the
  editor from the fragment after every such action.)
- **One undo manager for the page document.** The page editor's Yjs undo
  manager covers `page_blocks` as well as the fragment. An action recorded
  there is undone and redone as one step, by inverse operations that leave
  other writers' changes alone; the block that comes back is the block that
  was removed.
- **Changes in other documents** (an entry's label or checked state, a pasted
  list's entries, a table row) cannot be part of that transaction. They are
  recorded as data, the inverse operations to apply, attached to the step of
  the action they belong to.

## Consequences

- **Positive** — an action is one update on the wire and one step to undo and
  to redo, with nothing to coordinate.
- **Positive** — undo restores the block that was removed, not a copy built
  from saved HTML, and keeps what collaborators did meanwhile.
- **Positive** — the reconciliation between `page_blocks` and the editor's
  nodes has nothing to repair after a local action.
- **Negative** — the block list has two encoders (Rust and TypeScript) that
  must agree; `pageBlocks.test.ts` holds them to it.
- **Negative** — typing in a checklist label stays in that label's own
  history, because the label lives in another document.
- **Invariants** — only the JavaScript replica writes `page_blocks`. Both
  replicas hold the same state after every local write. Text edits and
  structural edits reach the server in the order they were made.
- **Follow-up** — the migration is incremental. Done: `page_blocks` writes,
  the mirroring of WASM writes, and two recorded actions: removing what a
  deletion or cut across blocks covers, and pasting blocks. Still on the app's
  closure stack and its one-shot slots: adding, removing, and re-binding a
  single block; slash commands; a paste of checklist entries; and everything
  kept in other documents (entries, labels, checked state), which also needs
  `sections.checklist` written through the JavaScript replica. Table edits
  have no undo yet.

## Alternatives considered

- **Keep two writers and coordinate undo in the app** — the present state: an
  action is several steps held together by timing.
- **Move the data of every block into the editor's nodes** (DR-0015) — the
  larger change this prepares; it also changes how blocks render.
- **Write text through the WASM replica too** — the editor binding
  (`y-prosemirror`) is JavaScript.

## Code anchors

- `web/src/lib/collab/pageBlocks.ts` — the block list in the page document.
- `web/src/lib/app/pageSections.svelte.ts`, `web/src/lib/app/pageDocument.svelte.ts` — `applyPageSectionUpdate`, `sendPageUpdate`, and the
  update listener in `createCollaboration`.
- `web/src/lib/components/editor/RichTextEditor.svelte` —
  `applyCrossSectionDeletion` and `insertPageSections`, the recorded actions.
- `web/src/lib/collab/pageBlocks.test.ts` — both replicas agree after every
  operation, whichever made it.
- `web/src/lib/components/page/PageSections.structure.browser.test.ts` — a
  whole page removed, pasted, undone, and redone on a page document.
