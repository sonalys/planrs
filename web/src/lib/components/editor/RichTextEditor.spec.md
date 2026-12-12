# Rich text flow editing Specification

Status: implemented (2026-12-08)

Scope: the page's single rich-text root (`text:body`), Backspace deletion of
an empty page text section inside it, deleting or typing over a selection that
spans page sections, the single floating formatting toolbar shared by the rich
text editors on a page, and the editor as an adapter of planrs's rich-text
format (DR-0068: stored names, write-time constraint repair, and paste
handling). Opaque section widgets stay outside the page document's content;
their own behavior is specified by `FR-CHECK`, `FR-TABLE`, and `FR-SECTION`.
This spec covers only those behaviors; the rest of the editor content contract
remains the `FR-EDITOR` gap.

Implemented by: `RichTextEditor.svelte`, `LinkHoverPopup.svelte`,
`AlignmentMenu.svelte`, `SlashCommandMenu.svelte`, `MentionPicker.svelte`,
`flowSync.ts`, `editorClipboard.ts`, `pickerTriggers.ts`,
`editorCollaboration.ts`, `editorReferences.ts`, `editorBubbleMenu.ts`,
`richTextBubbleMenus.ts`, `textAlign.ts` (paragraph and heading alignment,
DR-0049), `virtualSections.ts` (`virtualSectionNodes.ts`,
`virtualSectionRange.ts`), `formatExtensions.ts`, `formatConstraints.ts`,
`formatWriteCheck.ts`, `storedNames.ts`, `PageSections.svelte`,
`web/src/lib/app/page/pageSections.svelte.ts`, `PageBody.svelte`.
Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md),
[`product.spec.md`](../../../../../docs/specs/product.spec.md).

## Context

A live page renders one rich-text root bound to its `body` (`text:body`) Yjs fragment
(DR-0015, DR-0019, DR-0068). Its top-level nodes are the page sections in order. Text and
heading nodes are isolated, so Backspace cannot merge across a boundary.
Checklist, table, and view nodes are opaque atoms: the document holds their
identity and kind, while their content and editors stay in the section. The page
still needs a way to drop an empty text section from the keyboard: the writer
presses Backspace at the start of the empty section and continues in the section
above. See the page layout requirement `FR-DOC-003` and the section spec for the
surrounding page model.

## Actors

- **Writer** — a member with write access to the page; may delete empty text
  sections from the keyboard.
- **Reader** — a member without write access; Backspace does not delete
  sections.

## Definitions

- **Text section** — a fragment-backed page section with type `text`, rendered
  as a virtual section node inside the page root.
- **Opaque section** — a checklist, table, or view block, rendered as an atom
  node whose NodeView hosts the section's own editor.
- **Empty text section** — a text section that has no visible text or
  horizontal rules (checked on rendered HTML via `isRichTextEmpty` until
  package 9 moves emptiness checks to the stored tree).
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

### Replacing a selection that spans sections

A spanning selection is a text selection that starts inside one text or heading
section and ends inside a later one.

- **FR-EDITOR-023** When a writer presses Backspace or Delete over a spanning
  selection, the system shall delete the selected end of the first section and
  the selected start of the last section.
- **FR-EDITOR-024** When a writer types text over a spanning selection, the
  system shall delete the selected content and insert the typed text in the
  first section at the start of the selection.
- **FR-EDITOR-025** When a spanning selection that a writer deletes or types
  over wholly covers text or heading sections between its first and last
  section, the system shall remove those sections from the page.
- **FR-EDITOR-026** When the system replaces a spanning selection, it shall
  keep the first and the last section as two separate sections with their
  identities unchanged.
- **FR-EDITOR-027** When a writer types over a selection that covers an opaque
  widget section, the system shall leave the page content and the selection
  unchanged. Backspace and Delete over such a selection remove the covered
  blocks as `FR-SECTION-058` specifies.
- **FR-EDITOR-028** When a writer uses the undo shortcut directly after
  replacing a spanning selection, the system shall restore the deleted text and
  every section that replacement removed.
- **FR-EDITOR-029** When the system replaces a spanning selection, it shall
  place one collapsed caret at the start of the selection, after any typed
  text.
- **FR-EDITOR-040** When a writer cuts a spanning selection, the system shall
  put the selected content on the clipboard as a copy would and shall replace
  the selection as `FR-EDITOR-023`, `FR-EDITOR-025`, `FR-EDITOR-026`,
  `FR-EDITOR-028`, and `FR-EDITOR-029` specify for Delete.
- **FR-EDITOR-030** When a user clicks in the text of an editor that does not
  have focus, the system shall place the caret at the clicked position in every
  supported browser.
- **FR-EDITOR-031** When a user clicks in the page text while the caret is in a
  checklist label, table cell, or another nested editor, the system shall move
  the caret to the clicked position.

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
  floating formatting toolbar above the top of the whole selection, regardless
  of drag direction or proximity to the top of the viewport.
- **FR-EDITOR-011** When the selected content contains no non-whitespace text,
  the system shall not show the floating formatting toolbar.
- **FR-EDITOR-012** When a text selection contains a reference or mention, the
  system shall show the floating formatting toolbar and apply formatting marks
  only to the selected text, leaving the reference or mention unchanged.
- **FR-EDITOR-013** When a writer double-clicks a word in a page text block, the
  system shall leave word selection to the browser, so the word is selected
  instead of being replaced by a collapsed caret.
- **FR-EDITOR-014** When a writer selects text in a page text block, the
  floating formatting toolbar shall offer Heading 1, Heading 2, and Heading 3,
  and applying one shall format that block as the chosen heading level.
- **FR-EDITOR-015** When a writer applies or removes a heading in a page text
  block and then refreshes the page, the system shall show the same heading
  state after the refresh.
- **FR-EDITOR-043** When a writer copies or cuts a heading in page text, or a
  part of one, and pastes it into page text outside a heading, the system
  shall make a heading of the same level that holds only what was copied: in
  place of the line that holds the caret when that line is empty, otherwise
  at the caret, between the text before it and the text after it.
- **FR-EDITOR-044** When a writer pastes a copied heading, or a part of one,
  into a heading, the system shall add the copied text to that heading at
  the caret and shall not make another heading.
- **FR-EDITOR-042** When the system fills a page's collaborative body from its
  stored blocks on first open, that fill shall not be an undo step: the undo
  shortcut on a page that was just opened shall leave its content in place.
- **FR-EDITOR-045** When a writer selects text in page text, the floating
  formatting toolbar shall offer a text alignment button that expands a menu
  of **Align left**, **Align center**, and **Align right**, drawn as the
  canvas text alignment choices are, with the alignment of the selection's
  first paragraph or heading shown pressed and on the button itself.
  Choosing one shall align every paragraph and heading the selection touches
  as one undo step and close the alignment menu; **Align left** removes the
  alignment, as left is where text starts. Both the text alignment and text
  color popovers shall open above the floating toolbar when viewport space
  allows so they do not obscure the selected text below it.
- **FR-EDITOR-046** When a page holds aligned paragraphs or headings, the
  system shall keep their alignment in the page's collaborative body and
  show it to every reader, after a refresh, and in a view of that text
  block (DR-0049).
- **FR-EDITOR-047** When a writer copies aligned text in page text and pastes
  it into page text, the pasted paragraphs and headings shall keep their
  alignment; a pasted `text-align` other than left, centre, or right shall
  be dropped.
- **FR-EDITOR-048** When a document holds rich text the editor's schema
  cannot represent, the editor shall leave the document unchanged, stop
  accepting edits to that text, report nothing of it as its content (on a
  change, on losing focus, or through its history), and tell the member to
  reload to update the app; the page that holds the text shall accept no
  write until it is opened again (DR-0058).
- **FR-EDITOR-041** While the Shift key is held, the system shall not show the
  floating formatting toolbar, whether the selection is extended with the arrow
  keys or with a click, and shall hide a toolbar that is already visible; when
  Shift is released over a selection that still has text, the system shall show
  the toolbar.
- **FR-EDITOR-066** Every stateful formatting toggle button in the floating
  formatting toolbar (**Bold**, **Italic**, **Underline**, **Strikethrough**,
  **Inline code**, **Heading 1**–**3**, **Bullet list**, **Numbered list**,
  **Quote**, and **Code block**) shall expose its active state via
  `aria-pressed`.
- **FR-EDITOR-067** While a rich text editor is read-only, the system shall
  omit its floating formatting toolbar and edit-only pickers and popups from
  the DOM while preserving rich-text rendering, collaborative sync, text
  selection, and reference, mention, and link navigation; when that editor
  becomes writable, the system shall mount its formatting toolbar and editing
  controls cleanly.
- **FR-EDITOR-068** For a writable compact or inline-only rich text editor,
  the system shall defer mounting its floating formatting toolbar until the
  editor receives focus or owns an active selection gesture or cross-editor
  selection, and shall unmount that toolbar once focus and selection leave it.
- **FR-EDITOR-071** In the floating rich-text selection formatting toolbar, the
  **Undo** and **Redo** buttons (and their preceding separator) shall be omitted
  while neither undo nor redo is available (`!canUndo() && !canRedo()`).

### Inline references, mentions, links, and slash commands

- **FR-EDITOR-060** When a user makes an unmodified single click (without a
  pointer drag across a selection) on an inline document reference or user
  mention in an editable or read-only editor, the system shall navigate to that
  reference or user profile; a pointer drag across text that includes a
  reference or mention shall keep the selection and shall not navigate.
- **FR-EDITOR-061** The `@` mention picker shall open only while the editor has
  focus, shall stay dismissed after Escape until the writer moves out of the
  dismissed trigger token or starts a new `@` trigger, and shall stack below
  active block setup panels such as the view source picker.
- **FR-EDITOR-062** The `#` reference picker shall format list, dictionary, and
  nested reference property values as human-readable text without raw JSON or
  document UUIDs, shall list non-empty text and heading sections of modern
  `text:body` documents alongside legacy sections, shall update the active row on
  pointer hover only after actual pointer movement, and shall show no focus
  outline on programmatic focus.
- **FR-EDITOR-063** The inline link hover popup shall display a truncated
  preview of the link URL alongside **Copy link**, **Edit link**, and
  **Remove link** actions (and layout choices when the link can become a card),
  and the inline link editor panel shall disable **Apply** and show inline
  validation feedback when the URL is empty or invalid.
- **FR-EDITOR-064** The `/` slash command menu shall show a concise description
  for each command, offer rich-text formatting commands (**Heading 1**–**3**,
  **Bullet list**, **Numbered list**, **Quote**, and **Code block**) where the
  editor supports them, keep its placement above or below the caret stable while
  filtering, and close without swallowing Enter when no commands match.
- **FR-EDITOR-065** An inline redacted document reference shall render
  `[Redacted]` as real text in the DOM rather than hiding text with
  `font-size: 0` and CSS generated content, while preserving redaction styling
  and copy behavior.
- **FR-EDITOR-072** The `#` reference picker and inline reference lifecycle
  shall keep the picker open when focus moves into `.reference-picker-search`
  (or `.mention-picker-search`) within the editor root, handle `ArrowDown`,
  `ArrowUp`, `Enter`, and `Escape` from `.reference-picker-search` without
  submitting an enclosing `<form>` (ignoring `Enter` while Stage 2 target
  details are loading), allow scrolling past 8 documents in Stage 1, open `#`
  triggers after opening punctuation (`(`, `[`, `{`, `"`, `'`) in addition to
  start-of-line and whitespace, allow editing an existing `#` reference to
  switch via **Back** to a different document, resolve and stream live updates
  for modern `text:body` heading and text block section references without
  issuing invalid shaped `get_section` commands, preserve literal `<...>`
  characters in plain-text property reference labels, trigger on-demand
  metadata hydration (`DR-0011`) for unknown readable targets and redact
  server-refused targets, and navigate to `title` references without expanding
  Page Properties.
- **FR-EDITOR-073** When an opaque page block mounts inside a flow editor's
  non-editable widget frame (`.page-section-widget-frame`), clicking
  non-focusable chrome inside the widget frame (such as space near comment
  reaction buttons or map card header controls) shall not focus the enclosing
  page flow editor (`[data-flow-editor]`) or paint a stray text caret inside
  the widget frame, while keeping the widget frame out of the Tab order,
  preserving native text selection and copying inside the widget, preserving
  focus and native text carets on nested editable controls (`<input>`,
  `<textarea>`, `[contenteditable="true"]`, and block start/end carets), and
  preserving focusable block surfaces and keyboard navigation.

### Page body collaboration

- **FR-EDITOR-016** While a page is collaborative, the page editor shall bind
  its document to the single `body` (`text:body`) fragment and shall not create a
  separate fragment for each text or heading section.
- **FR-EDITOR-017** While the editor is bound to a Yjs fragment, the system
  shall not replace the whole editor document from page-summary values; a
  structure update shall insert, remove, or reorder sections while preserving
  the content of every section that already exists, including on a page that
  already has exactly one section. A structure change that arrives from the
  remote Yjs document shall be applied rather than filtered as a local edit.
- **FR-EDITOR-018** When rich text contains a link whose target is not an
  allowed protocol or a relative URL, the system shall render it without an
  href and shall not open it when clicked.
- **FR-EDITOR-019** When a collaborative page contains opaque widget sections,
  the system shall seed the `body` (`text:body`) fragment with the editor's schema so text
  and widget sections are both stored.

### Opaque sections in the page root

- **FR-EDITOR-007** When a keystroke's target is inside a nested section editor,
  the system shall leave that event to the nested editor and shall not also
  handle it in the page root.
- **FR-EDITOR-008** When the page root serializes its document, the system shall
  report each opaque section by its identity and kind in page order, and shall
  not include that section's content.
- **FR-EDITOR-009** When the caret moves past an opaque section boundary, the
  system shall hand focus to that section's own editor instead of placing a
  page-document caret inside it.
- **FR-EDITOR-010** When the editor receives a content refresh from outside the
  editor, the system shall keep that refresh out of the writer's undo history.
- **FR-EDITOR-021** When a content refresh reaches a focused editor that is not
  collaboratively bound, and the writer has changed its content since it took
  focus, the system shall keep the writer's content and report it when the
  editor loses focus.
- **FR-EDITOR-022** When a writer presses Enter in a single-line editor, the
  system shall let the owner keep focus in the editor, with its content kept or
  emptied, instead of always blurring it.
- **FR-EDITOR-020** When a writer presses blank page chrome between page
  sections, the system shall place one collapsed caret in the nearest text or
  heading section at the pointer column, and shall not move it into an opaque
  widget or a farther section.

### The editor as an adapter of the stored format (DR-0068)

`FR-EDITOR-052`–`FR-EDITOR-056`, `FR-EDITOR-059`, `FR-EDITOR-069`, and
`FR-EDITOR-070` are accepted with DR-0068 package 5 step 5d-2: `FR-EDITOR-016`
binds the page editor to `text:body` and `FR-EDITOR-046` keeps alignment as the
format's `align`. `FR-EDITOR-057` (package 8) and `FR-EDITOR-058` (package 4)
remain proposed; when they are accepted, `FR-EDITOR-042` and `FR-EDITOR-019`
are retired (nothing fills a body from stored blocks; the core writes a new
block's place in the body), `FR-EDITOR-048`'s page-wide block (no write until
reopened, a reload asked for) is replaced by the containment of `FR-EDITOR-058`
and `FR-CHECK-083`, and when package 9 removes the HTML helpers, the definition
of an empty text section reads the stored tree instead of rendered HTML.

- **FR-EDITOR-052** (DR-0068) The editor shall write rich text
  exactly in the stored format: loading each frozen fixture into the editor
  shall store that fixture's stored tree, and binding the editor to a
  stored tree shall write nothing and show the fixture's content.
- **FR-EDITOR-053** (DR-0068) In a list item, Enter shall split
  the item at the caret into two items (in an empty item, take it out of
  the list), Tab shall nest the item under the item before it, Shift+Tab
  shall move a nested item out one level, and Backspace at the start of the
  item shall turn its first paragraph into a paragraph outside the list.
- **FR-EDITOR-054** (DR-0068) When a writer undoes a change that
  added a paragraph, and that paragraph holds text when the undo runs, the
  system shall keep the paragraph and its text.
- **FR-EDITOR-055** (DR-0068) A link shall be stored with its
  address and title only; how it opens and what it tells the site it opens
  shall be supplied when it is drawn, never stored.
- **FR-EDITOR-056** (DR-0068) When a writer colours text, aligns a
  paragraph or heading, or sets a heading's level, the system shall store
  it as the format's `color` mark, `align` attribute, or the heading
  element's `level`, and show it to every reader and after a refresh.
- **FR-EDITOR-057** (proposed, DR-0068) The editor shall never fill a
  page's body from the page's stored blocks, nor write a claim to do so;
  opening a page whose body is empty shows it empty.
- **FR-EDITOR-058** (proposed, DR-0068) When a section of a page's body
  holds content the format does not list, on opening or when a change
  brings it, the system shall show the page's text read-only as the core
  reads it, write nothing to it, keep the page's other blocks editable,
  and offer a writer to repair that section, after which the text is
  editable again without a reload.
- **FR-EDITOR-059** (DR-0068) Every change the editor makes to
  rich text (a command, an input rule, a paste, typing) shall leave the
  stored tree in the canonical form of the format, as the core's validator
  checks it.
- **FR-EDITOR-069** (DR-0068) When a writer transaction would store a node
  attribute or mark value outside the rich-text format's constraints, or when
  an inserted mention or reference label carries characters XML forbids, the
  system shall strip forbidden characters and repair or drop the out-of-range
  value in the same transaction and log the misfit in the app so the document
  remains writable, while throwing on the offending transaction under test
  setups.
- **FR-EDITOR-070** (DR-0068) When a writer pastes a plain-text numbered or
  alphabetic list (without an HTML override), an ordered list styled with CSS
  `list-style-type`, or code copied with VS Code `vscode-editor-data`, the
  editor shall build the pasted nodes and attributes under the rich-text
  format's names (`ol` with `start` and `type`, and `pre` with `lang`) within
  format constraints, leaving incompatible contexts (code blocks, heading
  sections, and cross-section selections) unchanged.

## Non-functional requirements

None beyond the page write gate already owned by `FR-ACCESS`.

## Out of scope

- Backspace inside headings, checklists, tables, and views.
- Section content editing in general, slash commands, references, and rich
  text behavior other than the selection formatting toolbar; these remain the
  wider `FR-EDITOR` gap.
- Section removal from arrange mode, owned by
  [`PageSections.spec.md`](../page/PageSections.spec.md).
- Enter, paste, drop, and composition input over a spanning selection, and
  any replacement of a selection that is not a text selection (such as select
  all); these still leave the page unchanged.
- Redo of the section removal in `FR-EDITOR-025` in an editor that is not
  bound to a page document: redo reapplies the text deletion only. On a page,
  the removal is one step that redo repeats (`FR-SECTION-065`).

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
- `FR-EDITOR-006` — `richTextSelection.test.ts` rejects boxes above the
  selection's start caret; `RichTextEditor.browser.test.ts` grows a selection
  from one editor into the editor above it and asserts the visible toolbar sits
  above the whole selection. `PageSections.selection.browser.test.ts` covers an
  upward drag from a checklist into page text near the top of the viewport and
  an upward multi-entry checklist selection.
- `FR-EDITOR-011` — `ChecklistBlock.toolbar.browser.test.ts` double-clicks the
  empty tail of a checklist label and asserts no floating toolbar is attached.
- `FR-EDITOR-012` — `PageSections.selection.browser.test.ts` selects a
  checklist label containing a reference, applies bold, and asserts the text is
  marked while the reference keeps its target and no mark.
- `FR-EDITOR-013` — `PageSections.selection.browser.test.ts` presses inside one
  page text editor and asserts the page selection bridge stays non-editable; a
  manual Firefox run double-clicks a word in page text and reads the selected
  word from `window.getSelection()`.
- `FR-EDITOR-014` — `RichTextEditor.browser.test.ts` selects text in a flow
  section, presses Heading 1 in the floating toolbar, and asserts the section
  becomes an `h1`.
- `FR-EDITOR-015` — `PageSections.flow.browser.test.ts` applies a heading in a
  collaborative page and asserts the section save receives the `<h1>` value;
  `RichTextEditor.flow.collab.test.ts` loads a stored `<h1>` text section; a
  manual Firefox run applies Heading 1, refreshes, and still sees the `h1`.
- `FR-EDITOR-043` — `virtualSections.test.ts` asserts `sliceWithinSection`
  gives a whole heading, one word of it, and a heading reached from the end
  of the block above or left at the start of the block below as a closed
  heading, leaves part of a paragraph or a list as open content of its
  block, and that the heading pasted inside a paragraph stands between its
  two parts. `RichTextEditor.flow.browser.test.ts` copies one word of a
  heading and pastes it on an empty line, asserting an `h2` with only that
  word, and pastes the whole heading inside a paragraph, asserting
  paragraph, heading, paragraph. Verified in the running app in Chromium and
  in Firefox 161 with `dom.event.clipboardevents.enabled` off: a heading
  selected by triple click, one word of it, and a heading dragged over from
  the end of the block above, each pasted on an empty line, at the end of a
  paragraph, and inside one; copies of part of a paragraph and of list items
  paste as before (`sliceWithinSection` in `virtualSectionRange.ts`,
  re-exported by `virtualSections.ts`).
- `FR-EDITOR-044` — `virtualSections.test.ts` pastes the copied part of a
  heading at the end of a heading and asserts one heading with both texts;
  `RichTextEditor.flow.browser.test.ts` does the same through the editor
  (`sliceAt` in `richTextClipboard.ts`).
- `FR-EDITOR-042` — `RichTextEditor.flow.collab.test.ts` seeds a collaborative
  page from its section values, presses the undo shortcut, and asserts the
  text and the `text:body` fragment are still there. Verified in the running
  app: on a seeded page opened for the first time, `Ctrl+Z` leaves all
  fourteen blocks; before, it emptied the page.
- `FR-EDITOR-045` — `RichTextEditor.browser.test.ts` selects across two of
  three paragraphs, opens the toolbar's **Text alignment** menu, finds
  **Align left** pressed, chooses **Align center**, finds the menu closed and
  exactly the two paragraphs centered, re-opens the menu to find **Align
  center** pressed and drawn on the button, checks alignment/color popovers
  open above the toolbar, and undoes both with one undo; `textAlign.test.ts`
  aligns a heading, a paragraph, and a list paragraph with one command, removes
  it with left, reports the first block's alignment, and reads a selection
  after the last block as left.
- `FR-EDITOR-046` — `textAlign.test.ts` reads and writes the `text-align`
  style of paragraphs and headings, and keeps it when a paragraph becomes a
  heading and back. Running-app check: a centred paragraph
  stays centred after a reload.
- `FR-EDITOR-047` — `textAlign.test.ts` keeps centre and right through the
  paste sanitizer and drops `justify` and other styles.
- `FR-EDITOR-048` — `RichTextEditor.schema.collab.test.ts` mounts the
  editor on a document holding an element and a mark its schema lacks: no
  update is made, the text is unchanged, the editor is not editable, its
  owner is told once, losing focus and undo report and write nothing, and
  the notice and the marker beside the editor are shown; a document the
  schema knows mounts editable with neither.
- `FR-EDITOR-041` — `RichTextEditor.browser.test.ts` holds Shift and extends a
  selection with the arrow keys and with a click, asserting no toolbar is shown
  until Shift is released, and presses Shift over a visible toolbar, asserting
  it hides and returns on release (`bubbleShiftDown` in `editorBubbleMenu.ts`).
- `FR-EDITOR-060` — `RichTextEditor.browser.test.ts` clicks an inline document
  reference and a user mention inside an editable flow editor (including when
  ProseMirror creates an atom `NodeSelection` before `click`) and asserts each
  navigates, while dragging a text selection across them does not navigate.
- `FR-EDITOR-061` — `RichTextEditor.test.ts` and `RichTextEditor.browser.test.ts`
  press Escape in the `@` mention picker and assert it stays closed without
  re-opening on unfocused or subsequent selection updates; `editor.css` sets
  `.mention-picker` and `.reference-picker` to `var(--z-menu)` below
  `.view-source-picker` (`var(--z-drawer)`).
- `FR-EDITOR-062` — `references.test.ts` asserts `referenceDisplayValue`
  formats lists, dictionaries, and references cleanly without raw JSON or
  UUIDs; `references.svelte.test.ts` asserts `loadReferenceTarget` includes
  modern `text:body` text/heading sections; `ReferencePicker.test.ts` asserts
  stationary hover does not hijack the active row until pointer movement occurs.
- `FR-EDITOR-063` — `LinkBlock.browser.test.ts` and `RichTextEditor.browser.test.ts`
  assert the inline link hover popup displays the link URL, **Edit link** opens
  the pre-filled link editor, **Remove link** removes the link mark while
  keeping its text, and **Apply** is disabled with inline feedback on empty or
  invalid URLs.
- `FR-EDITOR-064` — `sectionCommands.test.ts` and `RichTextEditor.test.ts` /
  `RichTextEditor.browser.test.ts` assert slash command descriptions, rich-text
  formatting commands, stable menu placement while filtering, and Enter closing
  an empty slash menu without swallowing the newline.
- `FR-EDITOR-065` — `RichTextEditor.test.ts` asserts redacted inline references
  render `[Redacted]` directly in `.document-reference-label` DOM text without
  CSS generated content (`editor.css` removes `font-size: 0` and `::after`).
- `FR-EDITOR-066` — `RichTextEditor.browser.test.ts` asserts all 12 stateful
  formatting toggle buttons expose `aria-pressed="true"` / `"false"`.
- `FR-EDITOR-067` — `RichTextEditor.test.ts` mounts a read-only editor and
  asserts zero `.rich-text-toolbar` elements while preserving rendering and
  reference/link navigation, then transitions `readOnly` from `true` to
  `false` and asserts `.rich-text-toolbar` mounts cleanly and formatting
  commands work; `ChecklistBlock.test.ts` asserts a 30-item read-only checklist
  mounts zero `.rich-text-toolbar` elements.
- `FR-EDITOR-068` — `ChecklistBlock.test.ts` asserts a 30-item writable
  checklist mounts zero `.rich-text-toolbar` elements at rest, mounts one when
  an entry is focused, and unmounts it once focus leaves;
  `ChecklistBlock.toolbar.browser.test.ts`, `RichTextEditor.browser.test.ts`,
  and `PageSections.selection.browser.test.ts` verify single-entry and
  cross-editor selection toolbars mount and position cleanly without flicker.
- `FR-EDITOR-071` — `RichTextEditor.test.ts` asserts the floating selection
  formatting toolbar omits its **Undo** and **Redo** buttons (and separator)
  when neither undo nor redo is available, and shows them once an edit creates
  undo history.
- `FR-EDITOR-072` — `RichTextEditor.test.ts`, `CommentsBlock.browser.test.ts`,
  `references.svelte.test.ts`, and `routing.svelte.test.ts` verify search-input
  focus retention and keyboard navigation (`ArrowDown`/`Enter`/`Escape` without
  form submission, native `<button>` `Enter` activation on **Back** and focused
  options, IME composition safety, and ignoring `Enter` while Stage 2 loads),
  browsing beyond 8 documents in Stage 1, opening `#` after opening punctuation,
  switching documents via **Back** when editing an existing reference, resolving
  and live-streaming modern `text:body` section references without `get_section`
  errors while redacting unreadable/offline nested references (`FR-ACCESS-013`),
  preserving `<...>` in plain-text property labels, hydrating unknown targets on
  demand (`DR-0011`), redacting server-refused targets and retrying on
  resync, and navigating to `title` references without opening Page Properties.
- `FR-EDITOR-073` — `PageSections.selection.browser.test.ts` clicks
  non-focusable chrome inside opaque `.page-section-widget-frame` blocks
  (comment footer bar and map card header), asserts focus does not land on
  `[data-flow-editor]`, frames stay out of Tab order (`tabIndex === -1`),
  computed `caretColor` is transparent on non-editable widget chrome while
  remaining restored on nested editable composers and block-end carets, and
  native text selection inside the widget continues to work.
- `FR-EDITOR-016` — the live app opens a page, exposes one `[data-flow-editor]`,
  and its `text:body` fragment carries the typed content across reload.
- `FR-EDITOR-017` — the live app types into a collaborative page, reloads, and
  asserts the text survives; the structure guard keeps the bound fragment from
  being replaced with page-summary values. `RichTextEditor.flow.collab.test.ts`
  inserts a second section into a page that already has one section and asserts
  both the rendered document and the Yjs fragment gain it.
- `FR-EDITOR-018` — `RichTextEditor.test.ts` loads a `javascript:` link and
  asserts the rendered editor has no unsafe href while keeping its text.
- `FR-EDITOR-019` — `RichTextEditor.flow.collab.test.ts` renders a collaborative
  page with a text section and a checklist widget and asserts the `text:body`
  fragment contains both.
- `FR-EDITOR-007` — `PageSections.navigation.browser.test.ts` presses
  ArrowDown inside a checklist label and asserts focus moves exactly one
  checklist entry, not the page section twice.
- `FR-EDITOR-008` — `virtualSections.test.ts` builds a document with checklist
  and table widgets and asserts serialization keeps their order and kind with
  empty content.
- `FR-EDITOR-009` — `PageSections.navigation.browser.test.ts` walks the caret
  across a checklist boundary in both directions and asserts the caret lands in
  the checklist labels and the neighboring flow sections.
- `FR-EDITOR-010` — `RichTextEditor.test.ts` types, applies an external value
  refresh, and checks that undo removes the typing without reverting the
  refreshed content.
- `FR-EDITOR-021` — `RichTextEditor.test.ts` types, re-delivers the stored
  value while focused, blurs, and asserts the typed content is reported and
  kept; a second case asserts an unedited editor still takes the refresh.
- `FR-EDITOR-022` — `ChecklistBlock.test.ts` returns `'clear'` from a draft row
  and `'keep'` from an entry row and asserts focus and content in each case.
- `FR-EDITOR-020` — `PageSections.navigation.browser.test.ts` presses blank
  space between a heading and a checklist and asserts the caret stays in the
  heading instead of entering the widget or jumping to the next heading;
  `RichTextEditor.flow.browser.test.ts` keeps the same caret for a gap between
  two flow sections.
- `FR-EDITOR-023`, `FR-EDITOR-024`, `FR-EDITOR-026`, `FR-EDITOR-029` —
  `virtualSections.test.ts` applies `replaceAcrossSections` across a text and a
  heading section and asserts the trimmed content, the unchanged section ids,
  the caret position, and that the section guard accepts the transaction;
  `PageSections.crossSection.browser.test.ts` drags a real selection across two
  text sections and types over it or presses Backspace. The live app repeats
  both, plus Delete and a backward selection, in Chromium and Firefox.
- `FR-EDITOR-025` — `virtualSections.test.ts` asserts the covered section is
  reported and left in the transaction; `PageSections.crossSection.browser.test.ts`
  presses Delete across a covered heading and asserts the app is asked to
  remove it with its current value. `pageSections.svelte.ts` removes it through
  `removeCoveredSections` and `removeSection`.
- `FR-EDITOR-027` — `virtualSections.test.ts` asserts `replaceAcrossSections`
  declines a range over a checklist widget and leaves the transaction
  unchanged; the live app types over a text–view–text selection with no
  change.
- `FR-EDITOR-028` — `virtualSections.test.ts` inverts the steps back to the
  original document; `PageSections.crossSection.browser.test.ts` presses
  `Ctrl+Z` and asserts both sections regain their text and the app's restore
  callback runs for the covered heading.
- `FR-EDITOR-030` — verified in the running app with real clicks in Firefox
  and Chromium: a click in the middle of an unfocused checklist label leaves
  the caret at the clicked offset 400 ms later (`adoptNativeSelection` in
  `flowSync.ts`). Firefox is not part of the checked-in browser
  suite.
- `FR-EDITOR-031` — verified in the running app with real clicks in Firefox
  and Chromium: from a focused checklist label, a click in a heading and in a
  paragraph of the page text lands at the clicked offset
  (`adjustSelectionFromDOM` in `RichTextEditor.svelte`).
- `FR-EDITOR-040` — `PageSections.crossSection.browser.test.ts` presses
  `Ctrl+X` over a selection across two text sections and asserts the clipboard
  text, the trimmed sections, the caret, and that `Ctrl+Z` restores both; the
  running app repeats it, also across a covered heading and backwards, in
  Chromium and Firefox.
- `FR-EDITOR-058` (proposed, DR-0068) — tests to come with the record's
  package 4: `RichTextEditor.browser.test.ts` (a body section holding an
  unknown element, on opening and arriving from a peer, makes the text
  read-only with nothing written, a checklist beside it stays editable, and
  Repair makes the text editable without a reload).
- `FR-EDITOR-052`–`FR-EDITOR-056`, `FR-EDITOR-059` (DR-0068, accepted with
  package 5 step 5d-2): `formatConformance.test.ts` loads every canonical
  value fixture of `fixtures/rich-text/v1/` from its ProseMirror JSON and
  stores exactly its `.stored.json`, and binds an editor to each stored tree,
  which writes nothing and shows the fixture (`FR-EDITOR-052`); splits,
  nests, lifts, and leaves a list item with its keys (`FR-EDITOR-053`);
  keeps a paragraph a peer typed into through the undo of its adding
  (`FR-EDITOR-054`); stores a link with only `href` and `title`, drawn with
  `target` and `rel` (`FR-EDITOR-055`); stores a colour as `color`, an
  alignment as `align`, and a level on the `h` (`FR-EDITOR-056`); and finds
  the tree canonical after every command, an input rule, a paste, and a
  remote re-sync (`FR-EDITOR-059`). Every editor transaction of both test
  suites is checked against the format's constraints, a misfit throwing
  (`formatWriteCheck.ts`, `test/setup.ts`, `test/browser-setup.ts`).
  `linkAddress.test.ts` draws no stored link to a script's address live.
- `FR-EDITOR-069` (DR-0068, accepted with package 5 step 5d-2) —
  `formatWriteCheck.ts` and `formatConstraints.ts` keep constraint checking
  lenient on Yjs reads (`strictAttributes`) and enforce format constraints on
  every local writer transaction: `web/src/test/setup.ts` and
  `web/src/test/browser-setup.ts` enable `refuseFormatMisfitsForTests(true)` so
  both Vitest suites throw on any misfit write, while the app repairs
  out-of-range attributes/marks in the same transaction (`repairTransaction`)
  and logs via `console.error`; `formatSchema.test.ts` verifies both app repair
  (clamping `h.level` and `ol.start`, resetting invalid `ol.type` and `align`,
  dropping invalid `color` marks, stripping forbidden XML chars from `link` and
  `mention`, removing `mention` with empty `user`, and clamping the `9007199254740992.`
  list input rule) and test-mode throwing; `RichTextEditor.test.ts` verifies
  inserting a `@` mention or `#` reference strips forbidden XML characters from
  its stored `label` attribute (`withoutForbidden`).
- `FR-EDITOR-070` (DR-0068, accepted with package 5 step 5d-2) —
  `formatExtensions.ts` (`FormatOrderedList`, `FormatCodeBlock`) and
  `formatPaste.test.ts` verify pasting plain-text numeric, alphabetic
  (including ambiguous single letters such as `c. one\nd. two`, `i./j.`, `C./D.`,
  `cd./ce.`), Roman (`i./ii.`, `II./III.`), parenthesis, and CRLF/CR lists builds
  canonical `ol` nodes with `start`/`type` (preserving `paste`/`uiEvent` meta,
  stripping forbidden XML chars, leaving non-sequential/HTML-backed pastes,
  code blocks, heading sections, and cross-section selections unchanged),
  pasting HTML lists reads CSS `list-style-type` into `ol.type`, and pasting
  VS Code `vscode-editor-data` builds `pre` with `lang` (leaving code blocks
  and heading sections unchanged).
- `FR-EDITOR-057` (proposed, DR-0068) — tests to come with the record's
  package 8:
  `PageSections.flow.browser.test.ts` (an empty body opens empty and no
  claim is written) (`FR-EDITOR-057`).

## Open questions

- Should a spanning selection that covers an opaque widget section delete the
  widget, skip it, or stay unchanged? Decided 2026-11-30 for Backspace,
  Delete, and cut: the covered block is removed and the next undo restores it
  (`FR-SECTION-058`). Typing over such a selection still changes nothing
  (`FR-EDITOR-027`).
