# Touch Drag Specification

Status: implemented (2026-12-03)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the shared drag layer that translates touch and pen input into the
native HTML5 drag handlers used by page sections, checklist entries, table rows,
and table headers, and the floating preview shown for every drag that opts in.

Implemented by: `touchDrag.ts`, installed once by `startApp` in
`web/src/lib/app/boot.ts`. Drag sources opt
in with `data-touch-drag="immediate"` or `data-touch-drag="hold"`; drop targets
opt in with `data-drop-proxy`. The preview is rendered by `dragPreview.ts` and
chosen by `dragImage.ts`.

Related specs: [`TableBlock.spec.md`](../components/table/TableBlock.spec.md)
(`FR-TABLE`) and [`Sidebar.spec.md`](../components/navigation/Sidebar.spec.md)
(`FR-SIDEBAR`).

## Context

Native HTML5 dragging is driven by a mouse and does not work on touchscreens.
Rows, headers, and sections therefore expose a synthetic drag path. Dedicated
grips start immediately, while surfaces that also contain selectable text,
editors, or row controls start only after a long press, so a swipe still
scrolls and a tap still reaches the control.

Every non-mouse pointer shares the same synthetic path, so a pen on a touch
surface behaves like a finger and can also use the visible grips. A mouse keeps
the browser's native drag and must never receive a synthetic one.

## Actors

- **Touch user** — interacts with a finger on a coarse-pointer device; the
  long-press gesture is available.
- **Pen user** — interacts with a stylus; the long-press gesture is available
  and it can also use the visible grips.
- **Mouse user** — interacts with a mouse and the browser's native drag.

## Definitions

- **Hold drag source** — an element with `data-touch-drag="hold"`.
- **Immediate drag source** — an element with `data-touch-drag="immediate"`.
- **Ignored control** — an element inside a hold drag source matching `a` or
  `[data-touch-drag-ignore]`.
- **Drag preview** — the cloned surface rendered in a fixed overlay under the
  pointer for the duration of a drag.
- **Grab point** — the point of the dragged surface that was under the pointer
  when the drag started.

## Functional requirements

### Starting a drag

- **FR-DRAG-001** When a touch or pen pointer presses a hold drag source and
  stays within the movement threshold until the hold interval elapses, the
  system shall arm the source and start a drag once the pointer then moves past
  the drag threshold.
- **FR-DRAG-002** When a touch or pen pointer moves past the movement threshold
  before the hold interval elapses, the system shall cancel the pending drag so
  the gesture scrolls or taps normally.
- **FR-DRAG-003** A pen pointer shall arm and start a hold drag under the same
  conditions as a touch pointer.
- **FR-DRAG-004** When a pen pointer presses an immediate drag source, the
  system shall start the drag without waiting for the hold interval.
- **FR-DRAG-005** A mouse pointer shall use the browser's native drag; a drag
  source that opts into `data-mouse-drag-fallback` shall instead start the
  synthetic path, so a handle placed in a table's scroll gutter, and a column
  header that is a button, still drag.
- **FR-DRAG-006** When a touch pointer presses an immediate drag source, the
  system shall start the drag without waiting for the hold interval.
- **FR-DRAG-007** A press on an ignored control inside a hold drag source shall
  not start a drag.

### While dragging

- **FR-DRAG-008** While a synthetic drag is active, the system shall dispatch
  `dragstart`, `dragover`, `drop`, and `dragend` events so the existing HTML5
  handlers render feedback and persist the move.
- **FR-DRAG-009** While a synthetic drag rests near the top or bottom edge of
  its scroll container, the system shall auto-scroll the container.
- **FR-DRAG-010** After a completed synthetic drag, the system shall suppress
  the click that follows the gesture.
- **FR-DRAG-011** A synthetic drag shall not target the grip itself or its
  descendants; an ancestor that contains the grip shall remain a valid drop
  target so a table row can receive its own row-handle drag.
- **FR-DRAG-012** While a synthetic drag is active, the system shall render a
  preview of the dragged surface that follows the pointer.
- **FR-DRAG-013** While a native mouse drag of a surface that opts in is
  active, the system shall render the same preview and shall replace the
  browser's own drag image.
- **FR-DRAG-014** The preview shall keep the grab point under the pointer, also
  when the grab point lies outside the dragged surface's box.
- **FR-DRAG-015** When the dragged surface is taller than the preview limit,
  the system shall clip it around the grab point and keep that point visible.
- **FR-DRAG-016** When a touch or pen pointer presses an immediate drag source
  nested inside an editable ancestor, the system shall start the drag instead
  of treating that ancestor as an interactive control.
- **FR-DRAG-017** While an internal checklist or table-row drag is active, the
  system shall choose its drop slot from the pointer's height alone; moving the
  pointer left or right outside the source block shall not cancel or redirect
  the drop.
- **FR-DRAG-018** When a user presses Escape while a synthetic drag is
  active, the system shall cancel the drag as the browser cancels its native
  drag: the drag shall end without a drop, so nothing moves, the preview and
  drop feedback shall go away, the button still held shall not resume it, and
  the key shall not also reach the page.

## Out of scope

- Which elements are draggable and which members may drag them; those rules are
  owned by `FR-TABLE`, `FR-SIDEBAR`, and the editor gap.
- Which surface each drag previews; page sections and table rows choose their
  own surface (`FR-SECTION`, `FR-TABLE`).
- Keyboard reordering.

## Acceptance criteria

- `FR-DRAG-001`, `FR-DRAG-002`, `FR-DRAG-003`, `FR-DRAG-004`, `FR-DRAG-005`,
  `FR-DRAG-006`, `FR-DRAG-007`, `FR-DRAG-009`, `FR-DRAG-010`, and
  `FR-DRAG-011` — `touchDrag.test.ts`.
- `FR-DRAG-005` — `touchDrag.test.ts` covers the native mouse path;
  `touchDrag.browser.test.ts` covers the explicit `data-mouse-drag-fallback`
  grip. Table row and checklist grips opt into that fallback, and so does a
  table column header, whose mouse drag is verified in the running app
  (`FR-TABLE-053`).
- `FR-DRAG-008` — `touchDrag.test.ts` and `touchDrag.browser.test.ts`; the
  browser suite replays pointer events as real drag events.
- `FR-DRAG-016` — `touchDrag.browser.test.ts` starts a grip nested inside a
  `contenteditable` page flow.
- `FR-DRAG-017` — the live app drags a checklist row and a table row sideways
  into the page gutter and verifies the drop still lands at the pointer height;
  `arrange.test.ts` covers the y-only row/slot target helpers.
- `FR-DRAG-011` — `touchDrag.browser.test.ts` drops a row grip on the row
  ancestor that contains it.
- `FR-DRAG-018` — `touchDrag.browser.test.ts` starts a mouse drag from a
  `data-mouse-drag-fallback` grip, presses Escape, and asserts `dragend`
  without `drop`, no preview, a prevented key that no element below the
  window receives, and no drop after the button lifts; Escape with no drag
  stays the page's (`onKeyDown` in `touchDrag.ts`). Verified in Chromium and
  Firefox against the running app: Escape while dragging a checklist row by
  its grip leaves the order unchanged after the button lifts.
- `FR-DRAG-012` — `dragPreview.test.ts` covers the floating clone, its pointer
  anchor, movement, removal, and table-row wrapper; `beginChecklistDrag` in
  `checklistReorder.svelte.ts` passes the dragged `.check-row` as the surface; `touchDrag.test.ts`
  and `touchDrag.browser.test.ts` cover the preview lifecycle during a drag.
- `FR-DRAG-013` — `dragImage.test.ts` proves a native drag renders the overlay
  and replaces the browser image with a transparent node.
- `FR-DRAG-014` — `dragPreview.test.ts` covers a grab point outside the source
  box.
- `FR-DRAG-015` — `dragPreview.test.ts` covers a surface taller than the
  preview limit.
