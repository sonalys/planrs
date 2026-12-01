# DR-0027: A paste the browser makes on its own is caught in the document

Status: accepted (2026-12-01)

Amends the paste trigger of DR-0025; the rest of that record stands.

## Context

DR-0025 handles a paste in a browser that delivers no paste event (Firefox
with `dom.event.clipboardevents.enabled` off, `FR-SECTION-064`) by calling
the browser's own insertion off when `beforeinput` announces it, reading the
clipboard with the asynchronous Clipboard API, and giving that to the
clipboard owners.

That read is where it fails. Firefox answers it at once only for content the
same site put on the clipboard. For anything another program or site copied
it shows a "Paste" popup of its own and resolves the read only once the
reader chooses it; until then nothing is pasted. A paste started from the
browser's menu has no key press behind it either, so the read may be refused
outright.

Measured in Firefox 161 with the setting off:

- the `beforeinput` that announces the paste lists `text/plain` but returns
  no data for it, so the page cannot tell from the announcement what is
  being pasted or who copied it;
- if a handler of that `beforeinput` moves the selection into another
  editable element, the browser pastes there, for the paste shortcut and for
  the paste command a menu runs alike, and that element's `input` event
  follows in the same task;
- what lands there is the clipboard's HTML with its attributes, including
  the one that carries the app's own formats, or plain text; scripts and
  event handler attributes in it do not run.

## Decision

A paste the browser announces without having delivered a paste event is
caught (`catchPaste` in `web/src/lib/editor/clipboardCommands.ts`):

- When `beforeinput` `insertFromPaste` arrives for an element that has a
  clipboard owner with `paste`, the module adds an editable element outside
  the page's content, off screen and hidden from assistive technology, moves
  focus and the selection into it, and lets the browser's paste proceed. No
  other handler sees that `beforeinput`.
- On the catcher's `input` event, the module takes its HTML and text,
  removes it, restores focus and the selection, and runs the paste command
  with that content, as for a paste event.
- Focus events for the round trip are kept from every other listener. For
  the editor that holds the caret, focus never left.
- If the browser pastes nothing, a timer of the next task removes the
  catcher and restores focus. The timer only cleans up; it decides nothing.
- The clipboard is not read. `ClipboardAccess` no longer has `read`.

This is the technique ProseMirror itself falls back to where the clipboard
API is unusable (`capturePaste` in `prosemirror-view`).

## Consequences

- **Positive** — a paste works without a prompt and without a key press: the
  app's own blocks keep their structure, and content from elsewhere goes
  through the editor's paste handling (links, mentions, the schema's parser,
  `FR-SECTION-063`) like any other paste.
- **Positive** — paste from the browser's menus works the same way.
- **Negative** — for the length of one task, pasted HTML from elsewhere is
  in the live document, as it would be had the browser pasted it into the
  page text. The browser's own paste does not run scripts in it; an image in
  it may be requested.
- **Negative** — the caret's editor is not told about the focus round trip.
  A listener added for focus changes must tolerate that, or the catcher must
  let it through.
- **Invariants** — the catcher exists only between the announcement and the
  end of that task. Nothing is caught in a browser that has delivered a paste
  event, or for an element without a paste owner.

## Alternatives considered

- **Read the clipboard asynchronously** (DR-0025) — prompts for anything
  another program copied, and can be refused for a paste from a menu.
- **Recognise the app's own copy by the announced text and let the browser
  paste the rest in place** — the announcement carries no text in this
  browser.
- **Let the browser paste into the page text and repair the result** — the
  editor would parse the browser's rendering of blocks as plain markup, which
  is the fault `FR-SECTION-064` exists for.

## Code anchors

- `web/src/lib/editor/clipboardCommands.ts` — `handleBeforeInput`,
  `catchPaste`.
- `web/src/test/clipboard.ts` — `browserPastes`, the browser's side of a
  caught paste for tests.
- `web/src/lib/components/page/PageSections.structure.browser.test.ts` — a
  caught paste of the app's blocks, of text from elsewhere, and of nothing.
