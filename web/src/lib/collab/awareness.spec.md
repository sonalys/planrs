# Presence and Text Caret Specification

Status: implemented (2026-11-30)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the ephemeral presence, cursor, and selection state that collaborators
exchange while viewing a page, including how touch input decides whether a
gesture is a text activation or a scroll.

Implemented by: `awareness.ts`, `selectionReport.ts`, `caretActivation.ts`,
`textSelectionState.ts`, `textSelection.ts`, `web/src/lib/app/page/presence.ts`,
`web/src/lib/app/page/pageDocument.svelte.ts`,
`web/src/lib/app/page/pageCollaboration.svelte.ts`, and
`web/src/lib/components/editor/RichTextEditor.svelte`. Related specs:
[`product.spec.md`](../../../../docs/specs/product.spec.md) (`FR-COLLAB`) and
[`0004-collaboration-transport.md`](../../../../docs/design/0004-collaboration-transport.md),
[`0021-unified-selection-block.md`](../../../../docs/design/0021-unified-selection-block.md),
[`0036-awareness-removed-on-close.md`](../../../../docs/design/0036-awareness-removed-on-close.md).

## Context

Presence answers "who is viewing this page?" and cursor/selection awareness
answers "where are they reading or writing?". Both travel through the same
ephemeral Yjs awareness protocol, are relayed to every subscriber including
read-only readers, and never grant write access (`FR-COLLAB-006`). Awareness is
not document content: it is discarded when a client disconnects or times out.

Touch input complicates the distinction. A swipe that starts on an editor can
receive focus and place a caret before the browser decides to scroll, which
would show other people an editing caret that the reader never asked for. Once
a caret or selection *is* deliberate, leaving the editor, blurring it, or
pausing should not erase it while the same person is still on the page.

## Actors

- **Member** — a signed-in collaborator who may read or write the page.
- **Read-only subscriber** — a reader without write access, including a public
  link visitor; may publish presence and carets but not content.
- **Collaborator** — another client that renders the member's presence and
  caret/selection.

## Definitions

- **Presence** — the user identity, color, and coarse focus marker in an
  awareness state.
- **Selection report** — the single ordered `selection` awareness field for a
  client, containing one **selection part** per content block touched by one
  continuous caret or selection.
- **Selection part** — one block's slice of the selection, identified by a
  stable block key and carrying either block-relative offsets with context or a
  block-owned payload that the block decodes itself.
- **Opaque part** — a selection part for an inline reference or mention. It has
  no text, offset, or label; it is either absent or fully selected.
- **Text activation** — a deliberate tap, native text-selection gesture, mouse
  press, or keyboard interaction that places or changes a caret.
- **Sticky selection** — a published caret or selection that remains in the
  local awareness state after the editor loses focus or the writer is idle.

## Functional requirements

### Presence

- **FR-PRESENCE-001** The system shall relay awareness to every subscriber of a
  document, including read-only subscribers, and shall exclude the local client
  from its own presence list.
- **FR-PRESENCE-002** Presence entries shall be deduplicated by member (by
  user id, or by name for a client without one, such as a guest) and limited
  to the eight most relevant users, sorted by name.
- **FR-PRESENCE-018** Each client shall publish its member's id and shown
  name (`FR-PROFILE-060`) in its presence, and presence avatars shall show the
  picture the member directory has for that id, never an address a peer
  publishes, falling back to the name's first letter on the member's colour
  when there is none or it fails to load (`FR-PROFILE-061`).

### Text awareness

- **FR-PRESENCE-003** Each content block shall publish its caret or selection
  slice in the client's selection report, including a caret or selection inside
  an opaque checklist label or table cell, and readers shall resolve the same
  block part onto their locally rendered text.
- **FR-PRESENCE-004** When a touch or pen pointer starts a gesture, the system
  shall withhold focus, caret, and selection awareness until the gesture ends
  as a tap without movement, expands a native text selection, or is followed by
  keyboard input.
- **FR-PRESENCE-005** After a caret or selection is published, the system shall
  keep it in the local awareness state while the writer remains on the page,
  including after the editor loses focus and while the writer is idle.
- **FR-PRESENCE-006** A new text activation shall replace the previously
  published selection report as one unit, leaving presence and the coarse focus
  markers unchanged.
- **FR-PRESENCE-007** A remote selection part whose selected text and
  surrounding context no longer exist in the local rendering shall not be
  drawn; a part that publishes block-relative offsets only shall be drawn at
  those offsets.
- **FR-PRESENCE-008** The presence control shall show an avatar for every
  collaborator that fits in the free space beside the page breadcrumb, and shall
  collapse only the remaining collaborators into a counter.
- **FR-PRESENCE-009** When an opaque widget editor owns a collaborative cursor,
  the system shall not also publish a page-level range for that editor, so
  readers draw one caret instead of two.
- **FR-PRESENCE-010** A client shall publish at most one selection report, and
  every part of that report shall identify its content block by a stable block
  key rather than by a page-wide position, so inserting a block before the
  selection does not move it.
- **FR-PRESENCE-011** Each selection part shall carry either block-relative
  offsets with prefix/suffix context or a block-owned payload that the owning
  block knows how to decode, so each block reconstructs its own highlight and
  adjacent ordered parts reconstruct the whole selection.
- **FR-PRESENCE-012** A selection part for an inline reference or mention shall
  be opaque: it shall carry no label, selected text, or offset, and it shall be
  either absent or fully selected. A selection boundary that falls inside a
  reference shall expand that reference to fully selected.
- **FR-PRESENCE-013** A selection whose start and end fall in different content
  blocks shall be reported as one selection report containing a part for every
  block in the range, including blocks fully covered by the selection and any
  opaque reference parts between them.
- **FR-PRESENCE-014** A selection report that touches several content blocks
  shall show the collaborator's name label at most once, on the first block in
  document order; every other touched block and every opaque reference part
  shall draw its highlight without a name, type, or "reference" tag. When one
  user has several connected clients, only that user's newest report shall be
  rendered.
- **FR-PRESENCE-015** While a native pointer selection crosses text, checklist,
  and view blocks, publishing awareness shall not change, collapse, or interrupt
  the native selection range.

### Leaving

- **FR-PRESENCE-016** When a client's connection to the server closes, or the
  client stops subscribing to a document, the system shall remove that
  client's presence from that document for every other subscriber at once,
  without waiting for the awareness timeout; a client that already publishes
  through another connection shall keep its presence.
- **FR-PRESENCE-017** When another client's presence is removed or times out,
  the system shall take it out of every view of the page at once: the
  presence list, carets and selections, focused blocks and cells, and canvas
  pointers and selections.

## Non-functional requirements

- **NFR-PRESENCE-001** Awareness shall remain an ephemeral relay: the server and
  client shall not persist caret or selection state as document content, and a
  disconnected or timed-out client shall disappear without a cleanup write.

## Out of scope

- Awareness frame framing and acknowledgement; owned by `FR-COLLAB` and the
  reserved WebSocket protocol spec (`FR-WS`).
- Editor content, formatting, and flow structure; owned by the reserved editor
  spec (`FR-EDITOR`).
- Table editing and cell bindings; owned by
  [`TableBlock.spec.md`](../components/table/TableBlock.spec.md) (`FR-TABLE`).

## Acceptance criteria

- `FR-PRESENCE-016` — `src/controller/tests.rs` closes and unsubscribes one
  connection and asserts the other receives a removal for its awareness
  client, and that a client that moved to a new connection is not removed;
  the unit tests in `src/controller/awareness.rs` cover malformed updates,
  removals passed on by other connections, and several documents;
  running app: closing a tab clears its avatar, pointer, and canvas
  selection in the other tab within a second.
- `FR-PRESENCE-017` — `awareness.test.ts` (`awarenessChangePlan`) redraws
  the page's presence when another client times out or a remote update
  arrives; running app: a tab whose connection is cut without a close
  disappears from the other tab once its awareness times out.

- `FR-PRESENCE-001`–`FR-PRESENCE-002` — `awareness.test.ts` covers local-client
  exclusion, deduplication by user id and by name for guests, ordering, and the
  eight-user limit.
- `FR-PRESENCE-018` — `awareness.test.ts` takes the picture from the
  directory by id, ignores one a peer publishes, and drops a non-web one; `PresenceAvatars.test.ts` renders it
  and falls back to the letter; `RemoteTextSelection.test.ts` labels a remote
  selection with the shown name published in presence.
- `FR-PRESENCE-003`, `FR-PRESENCE-007` — `awareness.test.ts` covers report
  normalization, context-aware relocation, offset-only ranges, stale-range
  rejection, and per-block grouping; `textSelectionState.browser.test.ts`
  covers carets and selections inside an opaque widget frame, including
  offset-only payloads; `ChecklistBlock.awareness.browser.test.ts` covers a
  reader selecting a plain label and a live range drawn on a readable label
  (an entry is never redacted on its own, `FR-CHECK-093`); `socket.test.ts` covers relay to read-only
  subscribers.
- `FR-PRESENCE-004` — `caretActivation.test.ts` covers touch, pen, mouse, tap,
  scroll, native selection after a cancelled pointer, and keyboard activation in
  a text target; `RichTextEditor.caret.browser.test.ts` proves a scrolling swipe
  publishes no caret.
- `FR-PRESENCE-005` — `RichTextEditor.caret.browser.test.ts` proves a tapped
  caret moves with the selection, survives awareness renewal, and stays after
  editor blur.
- `FR-PRESENCE-006` — `awareness.test.ts` covers replacing a report as one unit
  and keeping presence and focus fields.
- `FR-PRESENCE-008` — `PresenceAvatars.browser.test.ts` gives the control a
  wide and a narrow slot beside a breadcrumb and asserts the counter appears
  only for avatars that do not fit.
- `FR-PRESENCE-009` — `textSelectionState.browser.test.ts` leaves a widget
  holder with a live editable rich-text root to that editor's serializer.
- `FR-PRESENCE-010`, `FR-PRESENCE-011` — `selectionReport.test.ts` proves the
  registry, block ordering, and cross-block composition;
  `textSelectionState.browser.test.ts` builds a report keyed by block for text
  sections and checklist holders, proves that inserting a block before the
  selection does not change its part key or offsets, and proves readers
  resolve each block independently; `RichTextEditor.caret.browser.test.ts`
  proves an editor part carries its block-owned relative-position payload.
- `FR-PRESENCE-012` — `selectionReport.test.ts` covers a selection crossing a
  document reference and asserts no label or text reaches the opaque part;
  `textSelectionState.browser.test.ts` covers a boundary inside a reference and
  expands it to fully selected; `ChecklistBlock.awareness.browser.test.ts`
  covers a readable and a redacted label.
- `FR-PRESENCE-013` — `selectionReport.test.ts` and
  `textSelectionState.browser.test.ts` cover a selection that starts in a text
  section, crosses a checklist label, and ends in a later text section,
  asserting one report with ordered parts for every touched block.
- `FR-PRESENCE-014` — `awareness.test.ts` marks only the first block of a
  grouped report as topmost and keeps only the newest report for a user with
  several clients; `RemoteTextSelection.test.ts` and
  `ChecklistBlock.test.ts` draw a non-topmost highlight without a name label,
  `RemoteTextSelection.test.ts` never renders a text tag for an opaque
  reference, `ViewTableCell.browser.test.ts` tints a reference-only remote
  selection without a tag, and the editor cursor only creates its label when
  its block is topmost.
- `FR-PRESENCE-015` — `PageSections.selection.browser.test.ts` builds a report
  on every pointer-move sample of a text-to-checklist drag while asserting the
  native selection keeps growing; `selectionReport.test.ts` keeps a cross-block
  bridge range when a table-cell input still holds focus. A two-client app
  check drags from text into a view-table cell and verifies the range ends
  inside that cell instead of selecting the whole table.

## Open questions

- None.
