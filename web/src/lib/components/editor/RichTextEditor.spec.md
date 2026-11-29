# Rich text flow editing Specification

Status: implemented (2026-11-29)

Scope: Backspace deletion of an empty page text section inside the shared flow
editor, and the single floating formatting toolbar shared by the rich text
editors on a page. This spec covers only those behaviors; the rest of the editor
content contract remains the `FR-EDITOR` gap.

Implemented by: `RichTextEditor.svelte`, `richTextBubbleMenus.ts`,
`PageSections.svelte`, `App.svelte`.
Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md),
[`product.spec.md`](../../../../../docs/specs/product.spec.md).

## Context

Neighboring text and heading sections render in one flow editor whose virtual
section nodes are isolated, so Backspace cannot merge across a boundary. The
page still needs a way to drop an empty text section from the keyboard: the
writer presses Backspace at the start of the empty section and continues in the
section above. See the page layout requirement `FR-DOC-003` and the section
arrangement spec for the surrounding page model.

## Actors

- **Writer** — a member with write access to the page; may delete empty text
  sections from the keyboard.
- **Reader** — a member without write access; Backspace does not delete
  sections.

## Definitions

- **Text section** — a `page_sections` entry with type `text`, rendered as a
  virtual section node inside the flow editor.
- **Empty text section** — a text section whose serialized HTML has no visible
  text, images, or horizontal rules.
- **Section above** — the page section immediately preceding the current one in
  page section order.

## Functional requirements

### Empty section deletion

- **FR-EDITOR-001** When the caret is at the start of an empty text section and
  the writer presses Backspace, the system shall remove that section and place
  the caret at the end of the section above it.
- **FR-EDITOR-002** When the caret is at the start of a non-empty text section
  and the writer presses Backspace, the system shall keep the section and its
  content in place instead of merging across the section boundary.
- **FR-EDITOR-003** When the empty text section is the first section of the
  page and the writer presses Backspace, the system shall keep the section in
  place because it has no section above it.

### Selection formatting toolbar

- **FR-EDITOR-004** When a rich text editor shows its floating formatting
  toolbar for a text selection, the system shall hide any other rich text
  editor's floating formatting toolbar on the same page, so at most one such
  toolbar is visible at a time.
- **FR-EDITOR-005** When a user presses the pointer outside the editor that
  owns the visible floating formatting toolbar and outside that toolbar, the
  system shall hide the toolbar.
- **FR-EDITOR-006** When a text selection crosses out of an editor into a
  neighboring section or checklist label, the system shall place that editor's
  floating formatting toolbar above the top of the whole selection instead of
  at the end that stays inside the editor.

## Non-functional requirements

None beyond the page write gate already owned by `FR-ACCESS`.

## Out of scope

- Backspace inside headings, checklists, tables, and views.
- Section content editing in general, slash commands, references, and rich
  text behavior other than the selection formatting toolbar; these remain the
  wider `FR-EDITOR` gap.
- Section removal from arrange mode, owned by
  [`PageSections.spec.md`](../page/PageSections.spec.md).

## Acceptance criteria

- `FR-EDITOR-001` — `RichTextEditor.flow.browser.test.ts` covers the editor
  callback and virtual node pruning; `PageSections.flow.browser.test.ts` covers
  the real section handler, focus moving above, and the removed section DOM.
- `FR-EDITOR-002` — `RichTextEditor.flow.browser.test.ts` presses Backspace at
  a non-empty section start and asserts the section survives.
- `FR-EDITOR-003` — `PageSections.flow.browser.test.ts` presses Backspace in
  the page's first empty text section and asserts it stays in place.
- `FR-EDITOR-004` — `ChecklistBlock.toolbar.browser.test.ts` selects text in two
  checklist labels while focus stays outside each editor and asserts at most one
  floating toolbar is attached to the page.
- `FR-EDITOR-005` — `ChecklistBlock.toolbar.browser.test.ts` shows a label
  toolbar, presses a control outside the checklist, and asserts no floating
  toolbar remains attached to the page.
- `FR-EDITOR-006` — `RichTextEditor.browser.test.ts` grows a selection from one
  editor into the editor above it and asserts the visible toolbar sits above
  the whole selection instead of at the bottom editor.

## Open questions

None.
