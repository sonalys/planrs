# DR-0024: The clipboard works without clipboard events

Status: superseded by DR-0025 (2026-12-01)

## Context

Every clipboard behavior of the page editor hangs on the `copy`, `cut`, and
`paste` events: copying and pasting whole blocks (`FR-SECTION-057`–
`FR-SECTION-059`), cutting across blocks (`FR-SECTION-058`, `FR-EDITOR-040`),
checklist entries (`FR-CHECK-003`, `FR-CHECK-040`), and the sanitizing of what
is pasted (`FR-SECTION-063`). The handlers read and write the event's
`clipboardData`, including formats of the app's own
(`application/x-planrs-*`).

A browser can be set to withhold those events. Firefox does with
`dom.event.clipboardevents.enabled` turned off, a setting privacy guides
recommend. The shortcuts then run the browser's own editing, which knows
nothing of blocks:

- a cut across blocks does nothing, because the selection is not in one
  editable field;
- a copied checklist is pasted as the browser's rendering of its markup, a
  quoted bullet list;
- a cut inside the page text removes text behind the editor's back, so the
  app neither removes the blocks it covered nor records an undo step.

The page cannot read the setting, and nothing tells it that an event was
withheld.

## Decision

`web/src/lib/editor/clipboardFallback.ts` delivers the event the browser
withheld. The handlers stay as they are and stay the only place that decides
what a copy, a cut, or a paste means.

- **Detecting a withheld event.** A browser that delivers a clipboard event
  does so while it handles the key or the command, before any timer runs. The
  module records each delivered event. After a copy or cut shortcut it looks,
  from a timer, whether the event came. For editable text the browser also
  announces its own cut and paste with `beforeinput` (`deleteByCut`,
  `insertFromPaste`); one that arrives without its clipboard event shows the
  same thing, before the browser has changed the page.
- **Delivering it.** The module dispatches a `ClipboardEvent` of that type at
  the element the browser would have used, the start of the selection, with a
  `DataTransfer` of its own. When a handler takes the event, the module
  cancels the browser's own edit.
- **Moving the data.** Copy and cut write the `DataTransfer` to the system
  clipboard with the asynchronous Clipboard API; paste reads it from there.
  That API carries plain text and HTML only, so the app's own formats travel
  in a `data-planrs-clipboard` attribute of an empty element in front of the
  HTML, and are taken out again on paste.
- **Scope.** Only selections inside an editor or the page take this path.
  Plain fields keep the browser's editing, which is correct there.

The module is installed once, by `App.svelte`. It does nothing in a browser
that delivers the events.

## Consequences

- **Positive** — the shortcuts behave the same whether or not the browser
  delivers clipboard events, with no second implementation of copy, cut, or
  paste.
- **Positive** — a paste or a cut of editable text started from the browser's
  menu is covered as well, since `beforeinput` announces it.
- **Negative** — a copy started from the browser's menu gives no signal and
  stays the browser's own; it carries the rendered text, not the blocks.
- **Negative** — reading the clipboard is asynchronous. Firefox asks the
  reader to confirm a paste of content another site or program copied.
- **Invariants** — handlers must not require `event.isTrusted`, and must take
  everything from `event.clipboardData`. Content unpacked from the attribute
  is as untrusted as any clipboard content and goes through the same
  sanitizing (`FR-SECTION-063`); only `application/x-planrs-*` formats are
  packed or unpacked.
- **Follow-up** — the browser test suite cannot turn the Firefox setting off.
  The module is tested with shortcut and `beforeinput` events that no
  clipboard event follows, and verified by hand in Firefox with the setting
  off (see `FR-SECTION-064`).

## Alternatives considered

- **Tell the reader to change the setting** — leaves the editor silently
  wrong for anyone who has it off, and they cannot tell why.
- **A second copy, cut, and paste implementation on key events** — two code
  paths to keep in step for every clipboard feature.
- **Embed the formats in the HTML for every browser** — unnecessary where
  custom formats travel in the event, and it would put the payload on the
  clipboard twice.

## Code anchors

- `web/src/lib/editor/clipboardFallback.ts` — detection, the dispatched
  event, and the packed formats.
- `web/src/App.svelte` — installs it for the app.
- `web/src/lib/editor/clipboardFallback.test.ts` — packing and unpacking.
- `web/src/lib/components/page/PageSections.structure.browser.test.ts` — a
  whole-page cut and paste with no clipboard event delivered.
