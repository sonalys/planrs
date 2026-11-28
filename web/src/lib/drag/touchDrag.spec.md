# Touch Drag Specification

Status: implemented (2026-11-28)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the shared drag layer that translates touch and pen input into the
native HTML5 drag handlers used by page sections, checklist entries, table rows,
and table headers, and the floating preview shown for every drag that opts in.

Implemented by: `touchDrag.ts`, installed once by `App.svelte`. Drag sources opt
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
- **FR-DRAG-005** A mouse pointer shall not start a synthetic drag.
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
- **FR-DRAG-011** A synthetic drag shall not drop onto the drag source itself.
- **FR-DRAG-012** While a synthetic drag is active, the system shall render a
  preview of the dragged surface that follows the pointer.
- **FR-DRAG-013** While a native mouse drag of a surface that opts in is
  active, the system shall render the same preview and shall replace the
  browser's own drag image.
- **FR-DRAG-014** The preview shall keep the grab point under the pointer, also
  when the grab point lies outside the dragged surface's box.
- **FR-DRAG-015** When the dragged surface is taller than the preview limit,
  the system shall clip it around the grab point and keep that point visible.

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
- `FR-DRAG-008` — `touchDrag.test.ts` and `touchDrag.browser.test.ts`; the
  browser suite replays pointer events as real drag events.
- `FR-DRAG-012` — `dragPreview.test.ts` covers the floating clone, its pointer
  anchor, movement, removal, and table-row wrapper; `beginChecklistDrag` in
  `App.svelte` passes the dragged `.check-row` as the surface; `touchDrag.test.ts`
  and `touchDrag.browser.test.ts` cover the preview lifecycle during a drag.
- `FR-DRAG-013` — `dragImage.test.ts` proves a native drag renders the overlay
  and replaces the browser image with a transparent node.
- `FR-DRAG-014` — `dragPreview.test.ts` covers a grab point outside the source
  box.
- `FR-DRAG-015` — `dragPreview.test.ts` covers a surface taller than the
  preview limit.
