# DR-0025: Copy, cut, and paste are commands with one clipboard format

Status: accepted (2026-12-01); the paste trigger is amended by DR-0027; the
one-format rule is amended by DR-0045 for a copy of a lone image block

Supersedes DR-0024.

## Context

The page takes its clipboard behavior from three places: the page itself for
a selection that crosses blocks, a checklist for a selection across its
entries, and the editor that holds the caret (`FR-SECTION-057`–
`FR-SECTION-059`, `FR-CHECK-003`, `FR-CHECK-040`, `FR-EDITOR-040`). Each used
to listen for the browser's `copy`, `cut`, and `paste` events and to put its
own formats (`application/x-planrs-*`) on the event's clipboard.

DR-0024 kept that design working where a browser withholds those events
(Firefox with `dom.event.clipboardevents.enabled` off, `FR-SECTION-064`) by
waiting, from a timer, for an event that did not come and then dispatching a
substitute. That made the outcome depend on timing, kept two ways of carrying
the formats, and left the handlers written against browser events.

Measured in Firefox 161, with the setting on and off, and in Chromium 158:

- a page may answer the copy and cut shortcuts itself and write plain text
  and HTML with the asynchronous Clipboard API, without a prompt;
- an attribute in that HTML survives every path: the clipboard event, the
  asynchronous write, and the asynchronous read;
- custom formats do not: Firefox does not return them from the asynchronous
  clipboard, and Chromium does not put them on a paste event;
- `beforeinput` announces the browser's own cut and paste of editable text
  (`deleteByCut`, `insertFromPaste`) and can call them off, whether or not
  clipboard events are delivered;
- reading the clipboard asynchronously needs a permission in Chromium, and in
  Firefox a confirmation for content another site or program copied; a paste
  event needs neither.

## Decision

`web/src/lib/editor/clipboardCommands.ts` runs copy, cut, and paste as
commands.

- **Owners.** The page, each checklist, and each editor register as a
  clipboard owner for their element. A command asks the owners around the
  selection: those that may take a selection before the editor inside it
  (`outer`: the page, then the checklist), outermost first, then the
  innermost editor (`target`). The first that answers `true` has handled it;
  when none does, the browser's own behavior stands. An owner reads and
  writes a `ClipboardContent` and never sees a browser event.
- **What starts a command.** Each trigger is decided by what the browser
  offers, never by timing:
  - the copy and cut shortcuts, when the clipboard can be written
    (`ClipboardItem` and `navigator.clipboard.write`): the command runs in
    the key handler, after every other handler and only if none took the key,
    and its content is written asynchronously;
  - the `copy`, `cut`, and `paste` events, where they are delivered: the
    browser's menus, the paste shortcut, and the shortcuts when the clipboard
    cannot be written;
  - `beforeinput` `deleteByCut`, for a cut the browser makes on its own;
  - `beforeinput` `insertFromPaste` in a browser that has not delivered a
    paste event: its own insertion is called off, the clipboard is read
    asynchronously, and the owners paste what was read.
- **One format on the clipboard.** Plain text, and HTML. The app's own
  formats travel in a `data-planrs-clipboard` attribute of an empty element in
  front of the HTML, and are unpacked into the `ClipboardContent` on the way
  in. Owners keep naming their formats; only this module knows how they
  travel.
- **Paste into an editor** goes through ProseMirror's own `pasteHTML` and
  `pasteText`, so the schema's parser and `handlePaste` run as for a paste
  the editor received itself.

## Consequences

- **Positive** — the same code handles a command however it starts, in every
  browser. Nothing waits on a timer and no browser event is fabricated.
- **Positive** — copy, cut, and paste work without clipboard events: the
  shortcuts always, and cut and paste from the browser's menu for editable
  text.
- **Positive** — the app's formats survive a clipboard that only keeps HTML.
- **Negative** — a copy started from the browser's own menu while clipboard
  events are withheld gives the page no signal; it stays the browser's copy of
  the rendered text.
- **Negative** — in such a browser a paste is read asynchronously, so Firefox
  asks the reader to confirm content that another site or program copied.
- **Negative** — a shortcut's content reaches the clipboard a moment after the
  key is handled. A cut removes its selection at once; if the write is
  refused, the removal is undone with undo, not with paste.
- **Invariants** — an owner that answers `false` has changed nothing. Content
  read from the clipboard is untrusted whatever carried it and goes through
  the same sanitizing (`FR-SECTION-063`); only `application/x-planrs-*`
  formats are packed or unpacked. A copy made before this record still
  pastes: formats found directly on a paste event are read too.
- **Follow-up** — table cells have their own key handling for copy, cut, and
  paste (`web/src/lib/utils/clipboard.ts`) and are not owners yet.

## Alternatives considered

- **Keep DR-0024** — a timer decides whether an event was withheld, and a
  fabricated event drives the handlers.
- **Answer the paste shortcut directly as well** — every paste would read the
  clipboard asynchronously, which needs a permission prompt in Chromium.
- **Custom clipboard formats only** — they do not survive the asynchronous
  clipboard in Firefox or reach a paste event in Chromium.

## Code anchors

- `web/src/lib/editor/clipboardCommands.ts` — owners, triggers, and the
  format on the clipboard.
- `web/src/lib/components/page/PageSections.svelte` (`copyPageSelection`),
  `web/src/lib/components/page/ChecklistBlock.svelte`
  (`copyChecklistSelection`, `cutChecklistSelection`), and
  `web/src/lib/components/editor/RichTextEditor.svelte`
  (`copySelectionToClipboard`, `pasteFromClipboard`) — the owners.
- `web/src/lib/editor/clipboardCommands.test.ts` — the format.
- `web/src/lib/components/page/PageSections.structure.browser.test.ts` — the
  shortcuts and the `beforeinput` announcements on a whole page.
