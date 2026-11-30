# Presence and Text Caret Specification

Status: implemented (2026-11-30)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the ephemeral presence, cursor, and selection state that collaborators
exchange while viewing a page, including how touch input decides whether a
gesture is a text activation or a scroll.

Implemented by: `awareness.ts`, `caretActivation.ts`, `textSelectionState.ts`,
`textSelection.ts`, `App.svelte`, and
`web/src/lib/components/editor/RichTextEditor.svelte`. Related specs:
[`product.spec.md`](../../../../docs/specs/product.spec.md) (`FR-COLLAB`) and
[`0004-collaboration-transport.md`](../../../../docs/design/0004-collaboration-transport.md).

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
- **Text awareness field** — a `cursor:<section>` or `selection:<key>` field
  that describes a caret or a selected range.
- **Text activation** — a deliberate tap, native text-selection gesture, mouse
  press, or keyboard interaction that places or changes a caret.
- **Sticky selection** — a published caret or selection that remains in the
  local awareness state after the editor loses focus or the writer is idle.

## Functional requirements

### Presence

- **FR-PRESENCE-001** The system shall relay awareness to every subscriber of a
  document, including read-only subscribers, and shall exclude the local client
  from its own presence list.
- **FR-PRESENCE-002** Presence entries shall be deduplicated by username and
  limited to the eight most relevant users, sorted by name.

### Text awareness

- **FR-PRESENCE-003** Each text editor shall publish its caret or selection
  under a section-specific awareness field, including a caret or selection
  inside an opaque checklist label or table cell, and readers shall resolve the
  same field onto their locally rendered text.
- **FR-PRESENCE-004** When a touch or pen pointer starts a gesture, the system
  shall withhold focus, caret, and selection awareness until the gesture ends
  as a tap without movement, expands a native text selection, or is followed by
  keyboard input.
- **FR-PRESENCE-005** After a caret or selection is published, the system shall
  keep it in the local awareness state while the writer remains on the page,
  including after the editor loses focus and while the writer is idle.
- **FR-PRESENCE-006** A new text activation shall replace the previously
  published caret or selection by clearing the other text awareness fields for
  that client.
- **FR-PRESENCE-007** A remote selection whose selected text and surrounding
  context no longer exist in the local rendering shall not be drawn; a range
  that publishes offsets only shall be drawn at those offsets.
- **FR-PRESENCE-008** The presence control shall show an avatar for every
  collaborator that fits in the free space beside the page breadcrumb, and shall
  collapse only the remaining collaborators into a counter.
- **FR-PRESENCE-009** When an opaque widget editor owns a collaborative cursor,
  the system shall not also publish a page-level range for that editor, so
  readers draw one caret instead of two.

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

- `FR-PRESENCE-001`–`FR-PRESENCE-002` — `awareness.test.ts` covers local-client
  exclusion, name deduplication, ordering, and the eight-user limit.
- `FR-PRESENCE-003`, `FR-PRESENCE-007` — `awareness.test.ts` covers
  normalization, context-aware relocation, offset-only ranges, and stale-range
  rejection; `textSelectionState.browser.test.ts` covers carets and selections
  inside an opaque widget frame, including offset-only payloads;
  `ChecklistBlock.awareness.browser.test.ts` covers a reader selecting a plain
  label, a live range drawn on a readable label, and no range on a redacted
  label; `socket.test.ts` covers relay to read-only subscribers.
- `FR-PRESENCE-004` — `caretActivation.test.ts` covers touch, pen, mouse, tap,
  scroll, native selection after a cancelled pointer, and keyboard activation in
  a text target; `RichTextEditor.caret.browser.test.ts` proves a scrolling swipe
  publishes no caret.
- `FR-PRESENCE-005` — `RichTextEditor.caret.browser.test.ts` proves a tapped
  caret moves with the selection, survives awareness renewal, and stays after
  editor blur.
- `FR-PRESENCE-006` — `awareness.test.ts` covers
  `clearOtherTextAwarenessFields`.
- `FR-PRESENCE-008` — `PresenceAvatars.browser.test.ts` gives the control a
  wide and a narrow slot beside a breadcrumb and asserts the counter appears
  only for avatars that do not fit.
- `FR-PRESENCE-009` — `textSelectionState.browser.test.ts` leaves a widget
  holder with a live editable rich-text root to its `cursor:<section>` field.

## Open questions

- None.
