# DR-0034: Arrow ends name a connection point; arrows turn at right angles

Status: accepted (2026-12-01)

Supersedes the part of DR-0030 that draws each end where the line from the
middle of the object meets its outline. The rest of DR-0030 stands.

## Context

An arrow pulled out of the dot beside a side or corner of a shape
(`FR-CANVAS-096`) started wherever the line from the shape's middle towards
the other end met the outline, so the dot the writer chose made no
difference. Writers drawing diagrams expect an arrow to leave from the point
they pulled it out of, to turn at right angles instead of running diagonally,
and to catch on a point of the shape it is dropped on (`FR-CANVAS-097`–
`FR-CANVAS-099`, `FR-CANVAS-102`). DR-0030's rule still has to hold: moving
one box must not write the arrows attached to it.

## Decision

- Each shape has eight connection points, named after the compass: `n`, `e`,
  `s`, `w` at the top, right, bottom, and left of its outline, and `ne`,
  `se`, `sw`, `nw` between them (the corners of a rectangle or text, the
  middles of a diamond's sides, and the points of an ellipse halfway round).
  They are computed from the object's position, size, and shape.
- An arrow's document may name the point at each end in `start_anchor` and
  `end_anchor`, stored as `string` values holding one of those names. A
  missing or unknown value means the end is attached to the object without a
  point; the side whose route costs least (below) is then chosen each time
  the arrow is drawn. Arrows made before this record therefore keep drawing.
- Points are named, never stored as coordinates, so an end follows its object
  through moves and resizes without a write.
- The line is still computed when drawn and never stored. It is made of
  horizontal and vertical stretches: from each end it leaves straight out of
  the side its point is on (a corner point may leave along either of its two
  sides), passes through the dots in order, and arrives at the other end
  straight into its side. The route is the cheapest of a fixed set of
  shapes — a straight line, an L, a Z through a middle channel, and a U
  around both objects — scored by length, a cost per turn, and a large cost
  for leaving into the object, turning back on itself, or crossing either of
  the arrow's two objects; a route with nothing to draw costs more than any
  other, so an arrow can always be seen and selected. Other objects of the
  canvas are not obstacles.
- Every arrow is drawn this way; there is no straight-line arrow style.
- While an end is dragged, it catches on the nearest connection point within
  16 screen pixels of the pointer; the reach is in screen pixels so it feels
  the same at every zoom.

## Consequences

- **Positive** — the dot a writer pulls from decides where the arrow starts,
  and moving or resizing a shape redraws its arrows with no writes.
- **Positive** — arrows without a point (older ones, or ends dropped in the
  middle of a shape) still draw, choosing their sides as the objects move.
- **Negative** — every existing arrow changes from a diagonal line to right
  angles the first time it is drawn after this change.
- **Negative** — routes only avoid the arrow's own two objects; an arrow may
  still cross a third object, and overlapping objects can leave no clean
  route, in which case the least bad candidate is drawn.
- **Negative** — dots stay absolute positions (DR-0030), so a dot can pull a
  route out of its way after one end has moved far.
- **Invariants** — an end is never stored as a position (DR-0030); a missing
  anchor never stops an arrow from drawing (`FR-CANVAS-097`); a drag writes
  once, when it ends (`NFR-CANVAS-001`).

## Alternatives considered

- **Anchors stored as fractions of the object's box** — rejected: any point
  would be allowed, but nothing says which way the line should leave, and a
  fraction of the box is not on the outline of an ellipse or a diamond.
- **Storing the computed route** — rejected for the reason DR-0030 rejects
  stored ends: moving one box would write every arrow attached to it.
- **A grid search that routes around every object** — rejected for now: it
  runs for every arrow on every frame of a drag, and the fixed set of
  candidates already gives clean routes between two objects.
- **A straight and an elbow arrow style** — rejected for now: one more
  property and control for a choice writers have not asked for.

## Code anchors

- `web/src/lib/models/canvas.ts` — `CANVAS_ANCHORS`, `anchorPoint`,
  `arrowRoute`, `arrowPath`, `routeArrow`, `nearestAnchor`.
- `web/src/lib/app/canvas.svelte.ts` — `storedValues` and
  `applyCanvasChanges` write `start`, `end`, `start_anchor`, `end_anchor`.
- `web/src/lib/components/canvas/CanvasBlock.svelte` — connector dots, the
  arrow and end gestures, connection points shown while dragging.
- `web/src/lib/models/canvas.test.ts`,
  `web/src/lib/components/canvas/CanvasBlock.test.ts` — evidence.
