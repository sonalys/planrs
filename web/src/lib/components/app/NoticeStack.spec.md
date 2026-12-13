# Notice Stack Specification

Status: implemented (2026-12-07)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the short messages the app shows in the bottom right corner of the
window after an action finishes, fails, or needs attention (for example
"Duplicated 1 page." or "Could not copy the cell value."), the startup error,
and the standing update prompt when a newer frontend build is deployed. It
covers where they appear, how several messages stack, how each one looks and
moves, how long it stays, how it is dismissed, and how it reaches assistive
technology. What each feature reports stays in that feature's spec.

Implemented by: `web/src/lib/app/core/notices.svelte.ts` (the queue, its timers,
and the announcements), `web/src/lib/app/core/appUpdate.svelte.ts` (build-update
detection and reload handoff), `web/src/lib/components/app/NoticeStack.svelte`,
the `alert-triangle`, `alert-circle`, `refresh`, and `ring` icons in `icons.ts`,
`.notice-*` in `web/src/styles/notices.css`, `App.svelte` (mounts the stack),
`web/public/sw.js`, `web/vite.config.ts`, `pageDocument.svelte.ts` (clears
timed notices on page change), and `boot.ts` (clears notices on teardown and
starts update watching).

Related specs: [accessibility.spec.md](../common/accessibility.spec.md) (modal dialogs
and focus return).

## Context

Features report through `showNotice`, `showWarning`, and `showError`, and by
assigning `noticesState.editorError`, which also reads the newest such error
back. Before this spec the app kept one slot per kind: a second message
replaced the first, and the panel was a tinted strip unlike the app's menus
and popovers.

## Actors

- **Member** — sees, hovers, and dismisses notices.
- **Keyboard user** — reaches the notices with Tab and dismisses them.
- **Assistive technology user** — hears each notice when it appears.

## Definitions

- **Notice** — one message in the stack, with a tone: success, warning, or
  error.
- **Startup error** — the error shown when the app could not start, for
  example when its WASM core failed to load.
- **Notice stack** — the one place, in the bottom right corner of the window,
  where every notice is shown.

## Functional requirements

### Stacking

- **FR-NOTICE-001** When a feature reports a message, the system shall show it
  as a notice of its own at the bottom of the notice stack, below the notices
  already shown, without replacing any of them.
- **FR-NOTICE-002** The system shall show at most four notices at once besides
  the startup error. When another notice arrives, the system shall first
  remove the oldest one.
- **FR-NOTICE-003** When a message arrives with the same text and tone as a
  notice still shown, the system shall move that notice to the bottom of the
  stack, show how many times it was reported, and restart its timer, instead of
  adding a second notice.

### Look and motion

- **FR-NOTICE-004** The system shall draw each notice on the same raised surface
  as the app's menus and popovers: the page background, a one-pixel border in
  the border colour, rounded corners, and the shared shadow, with the message
  in the body text colour.
- **FR-NOTICE-005** The system shall mark a notice's tone with an icon of a
  different shape per tone (a check for success, a triangle for a warning, a
  circle for an error) drawn in the tone's colour, and shall give the tone in
  text to assistive technology, so the tone never depends on colour alone.
- **FR-NOTICE-006** The system shall wrap a long message inside its notice and
  shall not cut it off; on a narrow window a notice shall span the window
  width less a margin on each side.
- **FR-NOTICE-007** The system shall draw the notice stack above the page and
  its floating toolbars.
- **FR-NOTICE-008** When a notice appears, the system shall pop it in with a CSS
  transition: it fades in while it rises into place from slightly smaller.
  When a notice leaves, the system shall fade it out while it sinks and
  shrinks. Where the browser can animate to a content height, the stack shall
  also open and close the room for the notice smoothly, so the other notices
  slide instead of jumping. When the member asks for reduced motion, the
  system shall only fade.

### Timing and dismissal

- **FR-NOTICE-009** The system shall dismiss every notice except the startup
  error 5 seconds after it was shown, each on a timer of its own.
- **FR-NOTICE-010** The system shall give every notice a Dismiss button that
  removes that notice only.
- **FR-NOTICE-011** While the pointer is over the notice stack or keyboard
  focus (focus the browser shows a focus ring for) is inside it, the system
  shall pause every notice's timer, and when both have left, resume each timer
  with the time it had left. Focus a pointer click left on a Dismiss button
  shall not keep the timers paused.
- **FR-NOTICE-012** When the member opens another page, the system shall remove
  every notice except the startup error.
- **FR-NOTICE-013** While a notice has a timer, the system shall show the time
  it has left as a ring around its Dismiss button that empties as the time
  runs out, starts full again when the timer restarts, and stands still while
  the timers are paused.
- **FR-NOTICE-014** The system shall keep the startup error until the member
  dismisses it.

### Build update prompt

- **FR-NOTICE-020** When a newer frontend build is available, the system shall
  show a standing update notice ("A new version of planrs is available.") with
  an "Update" action button beside its Dismiss button, without a countdown
  timer or ring, announced politely without moving focus, and kept across page
  navigation until the member updates or dismisses it.
- **FR-NOTICE-021** In production builds, the system shall detect a newer
  frontend build through a waiting service worker, a newer version in
  `/sw-assets.json` (checked when the tab becomes visible, when the browser
  reconnects, periodically while visible, or on a Vite chunk preload error
  while online; offline preload errors shall remain unprevented so lazy-route
  error handling can recover, `FR-SYNC-047`), shall activate any waiting
  service worker and reload once when the member activates **Update**, and
  shall keep the notice dismissed for that build version until an even newer
  build arrives.

### Assistive technology

- **FR-NOTICE-015** The system shall keep every notice inside one region named
  "Notifications".
- **FR-NOTICE-016** When a notice is shown or reported again, the system shall
  announce its message once to assistive technology, without the Dismiss
  button's name, and shall announce errors ahead of other speech.
- **FR-NOTICE-017** The system shall not move focus when a notice is shown.
- **FR-NOTICE-018** When the notice that holds focus leaves, whether it was
  dismissed, its time ran out, a newer notice pushed it out, or it was cleared,
  the system shall move focus to the Dismiss button of the notice that takes
  its place, or, when no notice is left, back to where focus was before it
  entered the stack, if that element is still on the page. When a repeat moves
  the notice that holds focus, the system shall keep focus on it.
- **FR-NOTICE-019** When a feature says a status that is not a notice (for
  example an expression field's problems once the writer leaves it), the
  system shall announce it politely through the same announcement as
  FR-NOTICE-016, show no notice for it, and, when the feature withdraws it
  while it is still the last one announced, remove it so it is not found
  later reading the page.

## Out of scope

- The wording of each message and when a feature reports it; each feature's
  spec owns that.
- Notices raised while a modal dialog is open stay behind that dialog until it
  closes; the dialog's behavior is in
  [accessibility.spec.md](../common/accessibility.spec.md).
- A history of dismissed notices.
- Announcing a notice raised while a modal dialog is open in a browser without
  `ariaNotify`: the live regions behind the dialog are inert until it closes.

## Acceptance criteria

- `FR-NOTICE-001`–`FR-NOTICE-003`, `FR-NOTICE-009`–`FR-NOTICE-012`,
  `FR-NOTICE-016`, `FR-NOTICE-019` — `web/src/lib/app/core/notices.test.ts` covers stacking order,
  the four-notice limit, repeats, the 5-second timers (errors assigned to
  `editorError` included), the exit before removal, pausing and resuming with
  the time left, clearing on page change, and the announcements (`ariaNotify`
  and the live-region fallback, errors with high priority).
- `FR-NOTICE-001`, `FR-NOTICE-003`, `FR-NOTICE-005`, `FR-NOTICE-010`,
  `FR-NOTICE-011`, `FR-NOTICE-013`–`FR-NOTICE-018`, `FR-NOTICE-020` —
  `web/src/lib/components/app/NoticeStack.test.ts` covers the named region,
  one list item per notice in order, the tone text, the repeat count, a ring on
  every notice but standing notices (the startup error and build update prompt)
  that restarts with the timer and is marked paused while the timers are,
  Dismiss removing one notice and clearing the startup error through its
  binding, the standing update notice's "Update" action and survival across
  page-navigation clears, holding timers on hover (until the pointer leaves the
  window) and keyboard focus, the live-region fallback, focus staying put when
  a notice appears, and focus moving to the next notice or back after a
  dismissal, after the limit pushes out the focused notice, and after
  `editorError` is cleared.
- `FR-NOTICE-021` — `web/src/lib/app/core/appUpdate.svelte.test.ts` covers waiting
  service worker detection, `/sw-assets.json` version checks (on visibility
  with throttling, online reconnect, periodic polling, and online vs. offline
  `vite:preloadError`), activating a waiting service worker via `SKIP_WAITING`
  with single-reload guard and fallback timeout, and per-version dismissal that
  re-surfaces only when a newer build version arrives.
  `web/src/lib/api/swAssets.test.ts` covers service worker waiting behavior,
  staged shell preservation until activation, `SKIP_WAITING` handling, manifest
  filtering, pre-compression eligibility, and stale `/assets/*` cache pruning on
  activate.
- `FR-NOTICE-004`, `FR-NOTICE-006`–`FR-NOTICE-008`, `FR-NOTICE-013` —
  `web/src/lib/components/app/NoticeStack.browser.test.ts` renders the stack
  in a real browser and checks the bottom right corner, the surface against
  the app's popover tokens, distinct tone icons and colours, wrapping at 320
  pixels wide, the top layer,
  the entry and exit transitions with and without reduced motion, the ring
  emptying and standing still while paused, focus kept on a notice a repeat
  moves, and a pointer click on Dismiss not keeping the timers paused.
- Running app: report a duplicate, a warning, and two errors in a row, and see
  them stack, repeat, pause with their rings on hover, and leave one by one.
