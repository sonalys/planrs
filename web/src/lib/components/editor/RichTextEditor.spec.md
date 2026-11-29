# Rich text flow editing Specification

Status: implemented (2026-11-29)

Scope: Backspace deletion of an empty page text section inside the shared flow
editor. This spec covers only that keyboard behavior; the rest of the editor
content contract remains the `FR-EDITOR` gap.

Implemented by: `RichTextEditor.svelte`, `PageSections.svelte`, `App.svelte`.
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

## Non-functional requirements

None beyond the page write gate already owned by `FR-ACCESS`.

## Out of scope

- Backspace inside headings, checklists, tables, and views.
- Section content editing in general, slash commands, references, and rich
  text behavior; these remain the wider `FR-EDITOR` gap.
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

## Open questions

None.
