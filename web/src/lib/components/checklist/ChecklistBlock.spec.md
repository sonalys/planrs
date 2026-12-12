# Checklist Block Specification

Status: implemented (2026-12-11)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: reading, selecting, copying, cutting, and pasting checklist entry labels;
adding, ticking, relabelling, indenting, reordering, and removing entries, and
how changes made at once by several people merge.

Implemented by: `ChecklistBlock.svelte` (`checklistDomPool.ts` for DOM slot pooling, row lifecycle, placeholders, and Tab / Alt+ArrowLeft / Alt+ArrowRight indentation; `checklistSelectionClipboard.ts` for the selection bridge, range intersection, and checklist copy/cut/paste; `web/src/lib/utils/reconcileChildren.ts`),
the selection handle exposed by
`RichTextEditor.svelte`, `checklistClipboard.ts`, `richTextSelection.ts`, the
checklist paste handler in `web/src/lib/app/page/checklistPaste.ts`,
`web/src/lib/app/page/checklistEntries.svelte.ts`, `web/src/lib/editor/entryLabelXml.ts`
(`entryLabelPayload`, `clipboardEntryNewBlocks`), the checklist store and its
writers in `web/src/lib/app/page/blockChecklists.svelte.ts`,
`web/src/lib/collab/entryLabels.svelte.ts` (`entryLabelReader`,
`writeEntryLabelContent`), `web/src/lib/collab/pageBlocks.ts` (`addPageBlocks`),
`web/src/lib/models/page/blockFields.ts` for how an entry block's fields are read,
and `deepClone.ts` for which entries a duplicated page copies.

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-ACCESS`), [DR-0002](../../../../../docs/design/README.md) for
the CRDT document model,
[DR-0060](../../../../../docs/design/0060-document-schema.md) for entries as
blocks of the page,
[DR-0023](../../../../../docs/design/0023-part-ownership.md) for
which checklist a document entry belongs to,
[DR-0054](../../../../../docs/design/0054-redaction-means-denial.md) for why
a lost connection does not redact an entry,
[DR-0067](../../../../../docs/design/0067-blocks-are-read-tolerantly.md) for
how an entry whose fields hold another type, and a block inside a checklist
that is no entry, are read, and
[PageSections.spec.md](../page/PageSections.spec.md) (`FR-SECTION-117`) for how a
view reads the entries of another page's checklist.

## Context

A checklist is a block of its page, and every entry is a block of that page
inside the checklist block (DR-0060): an `entry` with its label (rich text),
whether it is checked, and its indent, each stored as a field of its own, in
the order the page lists them. The page and all of its checklists are one
document, loaded and subscribed to once, and a change of an entry is one write
of the page, undone as one step of the page's history. Because the label, the
checked state, the indent, the entry itself, and its place are written
separately, two people who change one checklist at once keep both changes.
Writing an entry takes write access to the page.

An entry block holds its own values: no entry points at a page
(`FR-CHECK-091`), and one stored before that points at a page reads as a
plain entry, the page left unchanged (`FR-CHECK-092`). No entry is a
document of its own, so an entry is never redacted or missing on its own:
it is read with its page (`FR-CHECK-093`).

A checklist object of a canvas is a checklist of the same kind: a
`checklist` block of the page, carrying the object's id and lying inside
the canvas block, whose entries are entry blocks inside it
([`CanvasBlock.spec.md`](../canvas/CanvasBlock.spec.md), `FR-CANVAS-182`,
DR-0068 package 6a-1b).

Checklists stored before in a list document (a checklist block that names
one in `checklist.$ref`, made before DR-0060, and every canvas checklist
object made before package 6a-1b) are not read: such a checklist shows the
entry blocks inside it, none at first, and its list document and the
documents of its entries are left as they were (`FR-CHECK-090`, the reset of
DR-0068 (h)). A page's own `checklist` section, which a page made before
`FR-CHECK-054` may still hold, is shown by no block and read by nothing
(DR-0037).

A checklist can also be shown as a view of another page's checklist: a view is
a read-only presentation of that checklist for everyone, and its entries are
changed on the page that owns them.

Readers need native text selection across checklist labels. Writers need the
same gesture so they can select, copy, and cut a run of entries in one action.
A cut removes membership only for entries whose entire label was cut; a partial
cut edits the label text like any other rich text. A copied label is a value,
not a reference to the checklist entry page. References nested inside the label
remain references.

## Actors

- **Writer** — a member with write access to the page that holds the
  checklist; may select, copy, cut, and paste entries.
- **Reader** — a member without that write grant; may read and copy
  label text but cannot change entries. Everyone is a reader of a checklist
  view, whatever their access to its source.

## Definitions

- **Label value** — the rich text stored in the entry's label (its field).
  It is copied as text and formatting, not as a reference to the entry.
- **Entry block** — an entry: a block of the page inside its checklist block
  (DR-0060), the checklist block lying at the top of the page or, for a
  checklist object of a canvas, inside the canvas block.
- **List document** — a document that held a checklist's entries before
  DR-0060, each entry a document of its own (a document entry). Not read
  (`FR-CHECK-090`).
- **Nested reference** — a document reference or user mention inside a label
  value. It keeps its original target when copied or pasted.
- **Whole-label cut** — a cut whose selection covers all visible label content
  of an entry.

## Functional requirements

### Read-only behavior

- **FR-CHECK-001** When the checklist source, or a document entry's document,
  is not writable, the system shall disable that entry's checkbox and label
  editing instead of accepting the change and reporting a read-only error.
  *Its clause on a document entry's document is withdrawn with
  `FR-CHECK-089` (DR-0068): no entry has a document.*

### Selection and clipboard

- **FR-CHECK-002** In write mode, the system shall allow one native text
  selection to cross between checklist labels and neighboring text sections in
  either direction, while a click still places the caret for editing.
- **FR-CHECK-051** When a user presses Shift with an arrow key in a checklist
  entry, the system shall extend the selection by one character or one line
  and, at the edge of the entry, continue into the neighboring entry or text
  block instead of stopping; the opposite key shall shrink it the same way,
  and a selection shrunk to nothing shall leave the caret in the entry it
  started in. A reference or mention counts as one character, and a table is
  passed over.
- **FR-CHECK-052** When a user presses an arrow key without a modifier while
  a selection spans a checklist entry and another entry or text block, the
  system shall end the selection and place the caret at its start for
  ArrowLeft and ArrowUp and at its end for ArrowRight and ArrowDown, in the
  entry or text block that holds that position, ready for typing.
- **FR-CHECK-059** While a selection crosses entries of a checklist, during
  the pointer gesture and afterwards for as long as the selection lasts,
  including while a later press ends it, the system shall keep every row of
  that checklist at its height and shall not render extra blank lines in the
  rows.
- **FR-CHECK-060** When a writer presses the mouse beside the page content at
  the height of a checklist entry while a selection crosses entries of that
  checklist, the system shall end that selection and place the caret on the
  entry's line as for any press beside the content (`FR-SECTION-070`), ready
  for typing.
- **FR-CHECK-061** While a writer drags a checklist row by its grip with a
  mouse, the system shall not select text or change the selection, wherever
  the pointer moves; the press on the grip shall start only the reorder.
- **FR-CHECK-066** When a writer's drag of a checklist row ends, by a drop or
  by cancelling it, the system shall show no drop cursor in any entry or text
  block the pointer crossed during the drag; the only caret left is the one
  the reorder places in the moved entry.
- **FR-CHECK-003** When a user copies selected checklist labels, whether the
  selection covers whole entries or part of them, the system shall copy each
  selected label as a label value and shall keep nested references as
  references in that value.
- **FR-CHECK-004** When a user cuts a selection that covers an entry's whole
  label, the system shall remove that checklist entry; when the selection
  covers only part of a label, the system shall remove only the selected text
  and keep the entry.
- **FR-CHECK-005** When a user pastes a copied checklist selection into an
  entry, the system shall recreate one checklist entry per copied label after
  that entry and its indented descendants, using each copied label as the new
  entry's value.
- **FR-CHECK-006** When a user pastes a copied checklist selection into a typed
  table cell, the system shall paste a value: one label may contribute its
  nested reference or user to a typed column, while several labels become one
  multi-line text value.
- **FR-CHECK-007** When a user pastes a copied checklist selection into a text
  section, the system shall add the copied labels to the page as checklist
  entries and shall ensure the page renders a checklist block that contains
  them.
- **FR-CHECK-008** When a user presses on selected label text and moves the
  pointer with a mouse, the system shall keep the selection stable instead of
  starting a text drag or a checklist reorder; a reorder drag shall start only
  from the row's touch gesturing or the gutter grip.
- **FR-CHECK-009** When a checklist entry receives focus from a pointer press,
  the system shall not draw an accent outline around the entry.
- **FR-CHECK-010** When a pointer press starts in an entry's action area, the
  system shall let the press extend a text selection like the rest of the row;
  when the press ends without moving, the system shall run the action under the
  pointer.
- **FR-CHECK-011** When the writer undoes a checklist paste, the system shall
  remove the pasted entries and any empty block created solely for that paste
  without changing existing text or entries.
- **FR-CHECK-012** When a checklist label is mapped to a document reference,
  the system shall render and copy it as a reference to the original target,
  subject to access, and shall keep the mapped value out of inline text editing.
  *Withdrawn with `FR-CHECK-089` (DR-0068): only a document entry's label
  could be mapped to a property holding a reference; an entry block's label
  is rich text, whose nested references stay references (`FR-CHECK-003`).*
- **FR-CHECK-013** When a pointer press on a checklist label ends without
  crossing an editor boundary, the system shall keep that entry in place and
  place the caret in the label that was pressed.
- **FR-CHECK-014** A checklist shall render as one native Tiptap task list whose
  task items carry the entry reference and checked value; the label editor and
  row actions shall mount inside each task item's content instead of the
  checklist hand-rendering the list rows.
- **FR-CHECK-015** When a user starts a new checklist entry from an existing
  entry, the system shall place the entry's editor after that entry and its
  indented descendants, and at the end of the checklist when it starts without
  an anchor.
- **FR-CHECK-016** When another entry is added, removed, or reordered, the
  system shall keep the remaining entries' mounted label editors and their
  in-progress edits.
- **FR-CHECK-026** When a writer inserts a checklist block with a section
  command, the system shall open the block's first entry and place the caret in
  it.
- **FR-CHECK-027** When a writer presses Enter in a new entry that has text, the
  system shall add that entry, keep the caret in an empty new-entry row below
  it, and add entries in the order they were entered even when they are entered
  faster than they are saved.
- **FR-CHECK-028** When a writer presses Enter in an existing entry, the system
  shall open a new entry after it, move the caret there, and save any change the
  writer made to the existing entry's label.
- **FR-CHECK-056** When a writer presses Enter in a new entry that has text,
  the system shall show the new entry with its label in place at once, before
  the server has stored it, without a loading placeholder, and with the
  new-entry row below it (DR-0051): an entry block is a change of the page,
  shown as the page holds it.
  *Its clause on a document entry of a list document is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-057** When the server finally refuses a new entry or its place in
  the checklist, the system shall remove the entry from the checklist and
  tell the writer which entry could not be added; an entry the server has not
  answered yet shall stay on the device and be saved later, also after a
  reload. For an entry block, the refusal is that of the page's update, and
  the page and its checklist return to what the server holds (`FR-SYNC-037`).
- **FR-CHECK-058** When a writer marks or unmarks a checklist entry, the
  system shall show the entry's new state at once and keep every row of the
  checklist shown with its label, without a loading placeholder, while the
  change is saved; when the change cannot be written, the entry shall show
  its stored state again. An entry block stores the new state as its
  `checked` field in one update of the page.
- **FR-CHECK-062** *Withdrawn with `FR-CHECK-089` (DR-0068): it drew the
  values of document entries of a list document as they arrived; an entry
  block's values come with its page.*
- **FR-CHECK-063** *Withdrawn with `FR-CHECK-089` (DR-0068): it kept a
  document entry's values shown while the connection was down; an entry
  block shows its values from the page's copy on the device, whatever the
  connection (`FR-CHECK-093`).*
- **FR-CHECK-064** *Withdrawn with `FR-CHECK-089` (DR-0068): it showed a
  document entry its device held no copy of as not available offline or
  loading; an entry block is read with its page.*
- **FR-CHECK-065** *Withdrawn with `FR-CHECK-089` (DR-0068): it redacted a
  document entry its document was refused for. Its rule that an entry block
  is never redacted on its own is `FR-CHECK-093`.*
- **FR-CHECK-093** An entry block shall be shown, redacted, or not
  available offline only as its page is: the system shall never redact an
  entry block, or show it as loading or not available offline, on its own,
  whatever the connection.
- **FR-CHECK-055** When a writer presses Enter in the empty new-entry row at
  the end of a checklist block, after its last entry and that entry's
  indented entries, the system shall close the row and add an empty text
  block right below the checklist with the caret in it.
- **FR-CHECK-029** When a new-entry row is replaced or removed, the system
  shall ignore that row's later edit and blur reports instead of applying them
  to the row that replaced it.
- **FR-CHECK-030** When an entry is inserted, removed, or reordered, the system
  shall keep showing the labels of the entries whose position changed instead
  of a loading placeholder.
- **FR-CHECK-031** When a writer saves a label that did not change, the system
  shall not write the entry, reload the checklist, or add an undo step.
- **FR-CHECK-032** When a checklist reloads after one of its entries was saved,
  the system shall keep the rendered entries, the entry being typed, and
  keyboard focus in place while the reload runs.
- **FR-CHECK-033** When a writer or reader presses ArrowUp or ArrowDown in an
  entry of a checklist view, the system shall move the caret to the adjacent
  entry of that view, and out of the block from its first or last entry.
- **FR-CHECK-101** When a user presses ArrowLeft at the start of a checklist
  entry, the system shall move the caret to the end of the entry above, or
  from the first entry before the checklist (`FR-SECTION-089`); ArrowRight at
  the end of an entry shall move it to the start of the entry below, or from
  the last entry after the checklist (`FR-SECTION-010`). Where there is no
  caret before or after a block (a reader), the caret shall go to the end of
  the block above or the start of the block below instead.
- **FR-CHECK-102** In an entry whose label cannot be edited, such as an entry
  of a checklist view, the arrow keys shall move the caret through the label
  by character and by line as in an editable entry, and on to the
  neighboring entries and blocks (`FR-CHECK-033`, `FR-CHECK-101`), and shall
  never leave focus in the entry while the page scrolls instead.

### Indentation

- **FR-CHECK-017** When a user presses Tab on a writable checklist row, the
  system shall move that row and its indented descendants one level deeper
  under the preceding row, up to an indent depth of three; Shift+Tab shall
  move them one level out, and the depth shall persist with that checklist's entry order.
- **FR-CHECK-018** When a user drags or moves a row with the keyboard, the
  system shall move its indented descendants with it and shall clamp the moved
  subtree so no row is deeper than the row before it plus one.
- **FR-CHECK-019** When a user presses Tab or Shift+Tab while editing a new
  checklist entry, the system shall adjust that draft's level within the same
  limits, and the committed entry shall keep the chosen level.
- **FR-CHECK-103** When a writer presses `Alt+ArrowRight` on a writable
  checklist row or new-entry draft (without `Shift`, `Control`, or `Meta`),
  the system shall indent that entry and its indented descendants one level
  deeper under the preceding entry within the same depth limits as `Tab`
  (`FR-CHECK-017`, `FR-CHECK-019`, `FR-CHECK-094`), and `Alt+ArrowLeft` shall
  outdent them one level out; both shortcuts shall work from anywhere on a
  writable entry row (label editor, checkbox, row, or row action), shall
  prevent browser default navigation even at the minimum or maximum indent
  boundary, shall leave foreign placeholder rows (`FR-CHECK-074`) and
  read-only checklists or checklist views (`FR-CHECK-046`) unchanged, and
  shall record each committed indent change as one undoable step of the page's
  history (`FR-CHECK-069`).
- **FR-CHECK-104** The checklist row reorder drag handle shall expose its
  accessible name via `aria-label` without a browser-native `title` hover
  tooltip.
- **FR-CHECK-020** A checklist view shall render the mirrored entries (the
  entries of the list document the viewed checklist names, or the entry
  blocks inside the viewed checklist block, read from its page as
  `FR-SECTION-117` says) without reorder slots, drag grips, or row drag
  handling; reordering belongs to the checklist that owns the entries.
  *Its clause on the entries of a list document is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-021** When an entry is added, removed, relabelled, or toggled in a
  checklist source (the list document a viewed checklist names, or the
  viewed checklist block of its page, `FR-SECTION-117`), the system shall
  update every open view of that checklist and shall keep each unchanged
  view row attached to its entry.
  *Its clause on a list document is withdrawn with `FR-CHECK-089`
  (DR-0068).*
- **FR-CHECK-022** Withdrawn (2026-11-30): a checklist view no longer accepts
  new entries; `FR-CHECK-046` makes a view read-only.
- **FR-CHECK-047** When a user copies or cuts a selection that holds a
  checklist together with other page content and pastes it into page text, the
  system shall recreate that checklist as a checklist block at its place among
  the pasted blocks, with its entries, indentation, and checked states, and not
  as plain text, a list, or a quotation. The pasted entries shall be new entry
  blocks of the page inside that block, written with the pasted blocks, and
  the paste shall make no document.
- **FR-CHECK-046** A checklist view shall present its entries read-only to
  every user, including a writer of the view's source: the system shall not
  toggle, relabel, add, remove, indent, reorder, cut, or paste entries through
  the view, and shall still let the user select and copy the entries' text and
  open their references.
- **FR-CHECK-023** When a checklist entry stores its checked state in a
  document property, the system shall store it as a typed boolean property.
  *Withdrawn with `FR-CHECK-089` (DR-0068): no entry is a document; an entry
  block's `checked` is a field (`FR-CHECK-058`, `FR-CHECK-073`).*
- **FR-CHECK-024** When a writer toggles a checklist entry, the system shall
  replace a legacy bare boolean or any other value at the mapped checked
  property with a typed boolean.
  *Withdrawn with `FR-CHECK-089` (DR-0068), as `FR-CHECK-023`.*
- **FR-CHECK-025** The system shall read both a typed boolean and a legacy bare
  boolean checked property as the entry's checked state.
  *Withdrawn with `FR-CHECK-089` (DR-0068), as `FR-CHECK-023`.*
- **FR-CHECK-034** When a writer reorders a checklist row by dragging it or
  with the keyboard, the system shall undo and redo that reorder from the page
  history with the editor's usual keyboard shortcuts.
- **FR-CHECK-035** When a writer presses Backspace in a checklist entry that
  holds no text, the system shall remove that entry and place the caret at the
  end of the entry before it, or of the entry after it when it was the first.
- **FR-CHECK-036** When a user presses Tab or Shift+Tab on a checklist row's
  checkbox or one of its buttons, the system shall move focus to the next or
  previous control and shall not change the row's indentation.
- **FR-CHECK-037** When a writer presses Backspace in the empty new-entry row,
  the system shall close that row and place the caret at the end of the entry
  before it; when the checklist then has no entries, whether through
  this or through FR-CHECK-035, the system shall remove the checklist block and
  place the caret in the neighboring block.
- **FR-CHECK-038** The buttons of a checklist row shall be visible while one of
  them has keyboard focus, and the reorder grip shall not be a Tab stop.
- **FR-CHECK-039** When a writer adds a checklist entry, the system shall
  record it in the page history so undo removes that entry and redo puts it
  back.
- **FR-CHECK-040** When a user copies or cuts checklist entries, in whole or in
  part, the clipboard shall carry them in the app's own checklist format with
  each label's text, indentation, and checked state; pasting them shall create
  new entries, independent of the entries they came from: an entry taken whole
  is a full copy of that entry's data, and a partly selected entry holds
  exactly the selected text. A copied entry that names a page (copied
  before `FR-CHECK-091`) is pasted as a new entry with its copied label and
  checked state; the page it names is not read or changed.
- **FR-CHECK-041** A checklist created by pasting into the page text shall be
  presented and edited as a checklist of that page, not as a view of another
  page.
- **FR-CHECK-042** A writer shall be able to reorder the entries of a pasted
  checklist by dragging a row's grip and with the keyboard, with focus staying
  on the moved entry, and to undo and redo that reorder.
- **FR-CHECK-043** Pasting checklist entries into a checklist whose entries
  are documents (a list document's) shall copy all whole entries with one
  request to the server, whatever their number. Pasting checklist entries
  into a checklist of entry blocks shall add each pasted entry as a new
  entry block of the page after the receiving entry, with its copied label,
  checked state, and indentation, all in one write of the page, and shall
  make no document.
  *Its clause on a checklist whose entries are documents is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-045** Unlinking a checklist view shall make the view's block a
  checklist of the page holding a copy of every entry of the viewed
  checklist: a checklist stored in a list document by copying the list and
  all of its entries with one all-or-nothing request; a checklist of entry
  blocks by writing copies of its entries, with their labels, checked
  states, and indentation, as entry blocks of the page in one write of the
  page, making no document and leaving the viewed
  page unchanged.
  *Its clause on a checklist stored in a list document is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-044** When this session changes the entries of a checklist, the
  system shall show the change at once and shall not replace it with an
  older list read back from the server: a checklist stored in its own list
  document shows the list this session wrote, and a checklist of entry
  blocks shows its page as the device's copy holds it.
  *Its clause on a checklist stored in its own list document is withdrawn
  with `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-048** When a page is duplicated, the system shall copy every
  entry that was added to, pasted into, or copied with one of the page's
  checklists, so that changing an entry of the duplicate leaves the original
  unchanged: the entry blocks of a checklist come with the copy of the page,
  with their labels, checked states, and indentation, and an entry stored as
  a document of its own is cloned.
  *Its clause on an entry stored as a document of its own is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-049** When a page that holds a view of another page's checklist
  is duplicated, the duplicate's view shall show that same checklist, not a
  copy of it.
- **FR-CHECK-053** When a user presses the mouse on an entry's checkbox, or
  on the label around it that is as tall as the row, the system shall leave
  the selection where it was, whether or not the pointer moves before it
  lifts.
- **FR-CHECK-050** When a page whose checklist of a list document names a
  document entry placed under another page is duplicated, the duplicate's
  list shall name that same document, and that document shall not be
  copied.
  *Its clause on an entry block that points at a page is withdrawn with
  `FR-CHECK-091` (DR-0068): such a stored entry comes with the copy of the
  page and reads as a plain entry there too (`FR-CHECK-092`).*
  *The rest is withdrawn with `FR-CHECK-089` (DR-0068): a list document is
  not read (`FR-CHECK-090`), and a duplicate copies the checklist block as
  it holds it.*
- **FR-CHECK-054** Each checklist block of a page shall hold its own entries:
  when a writer adds a checklist with the block menu or a slash command,
  pastes one, or unlinks a view of one, the system shall give that block
  entries of its own (entry blocks inside it, `FR-CHECK-070`, also for a
  pasted checklist and for an unlinked view of a checklist of entry blocks;
  or, for an unlinked view of a checklist stored in a list document, a list
  document of its own), and an entry
  added to, changed in, or removed from one checklist block shall not appear
  in or disappear from another block of the same page.
  *Its clause on a list document of its own is withdrawn with
  `FR-CHECK-089` (DR-0068).*
- **FR-CHECK-067** When two people add, tick, relabel, indent, or reorder
  entries of one checklist of entry blocks at the same time, the system shall
  keep every one of those changes once each device has the other's: the
  entries both added, a tick and a new label of one entry, and the indent and
  new place of another.
- **FR-CHECK-068** When one person removes an entry of a checklist of entry
  blocks while another ticks, relabels, indents, or moves it, the system shall
  keep the entry removed on both devices; an undo of the removal by the
  person who removed it puts the entry back as it was.
- **FR-CHECK-069** When a writer adds, removes, ticks, relabels, indents, or
  reorders an entry block, or points it at a page, the system shall record
  that change as one step of the page's history, which undo takes back and
  redo makes again, leaving what others changed meanwhile as they left it.
  *Its clause on pointing an entry at a page is withdrawn with
  `FR-CHECK-091` (DR-0068).*
- **FR-CHECK-070** When a writer adds a checklist with the block menu or a
  slash command, the system shall add the checklist block alone, and every
  entry added to it shall be a block of the page inside that block, written
  with the page, with no document of its own; an entry that points at a page
  is the only entry with a document, that page.
  *Its clause on an entry that points at a page is withdrawn with
  `FR-CHECK-091` (DR-0068): no entry block has a document.*
- **FR-CHECK-071** When a user copies or cuts a whole entry that points at a
  page and pastes it into a checklist or into page text, the pasted entry
  shall point at that same page, and the system shall not copy the page.
  *Withdrawn with `FR-CHECK-091` (DR-0068): no entry points at a page; a
  copied entry that names one is pasted as `FR-CHECK-040` says.*
- **FR-CHECK-072** When a writer stops an entry block pointing at a page from
  the entry's editor, the system shall keep the label and checked state the
  entry showed when the writer did so as the entry's own values, the label
  being that text as it reads (a page's title of `x <y> & z` reads so in the
  entry, never as markup), in one write of the page and one step of its
  history, shall leave the page it pointed at unchanged, and shall offer that
  action only while the entry points at a page.
  *Withdrawn with `FR-CHECK-091` (DR-0068): no entry points at a page, and
  one stored before reads as a plain entry (`FR-CHECK-092`).*
- **FR-CHECK-073** When a field of an entry block holds a value of another
  type than its own, or is missing, the system shall show the entry with
  that field's zero value (not ticked, no label, not indented) and leave the
  stored value as it is; ticking the entry or editing its label stores that
  field with its own type, and writes no other field.
- **FR-CHECK-074** When a block inside a checklist block is no entry, the
  system shall show it as a row of its own that names its type and offers to
  remove it, keep it in its place among the entries, move it with the rows
  around it, give it no indent and no part in indenting the entries around
  it (an entry after it is indented against the entry before it), and never
  delete it unless a writer removes it.
- **FR-CHECK-075** When a row of a checklist block cannot be drawn, the system
  shall show in its place a row naming its type that offers to remove it,
  draw every other row of the checklist, and log the error once.
- **FR-CHECK-076** When one action of a writer changes several entries of a
  checklist of entry blocks (a paste of several entries, a move of an entry
  with the ones indented under it, a removal of several), the system shall
  write the change as one update of the page, so an automation that watches
  the checklist runs once for it.
- **FR-CHECK-077** When a writer pastes entries that point at pages into a
  checklist stored in a list document, the system shall leave out each entry
  whose page the list already names or an earlier pasted entry names.
  *Withdrawn with `FR-CHECK-091` (DR-0068): only an entry that pointed at a
  page was copied naming one, and a copied entry that names a page is
  pasted as a new entry from its label (`FR-CHECK-040`).*
- **FR-CHECK-078** When a writer removes, indents, moves, or stops pointing an
  entry block that points at a page the writer may read but not change, the
  system shall allow it when the writer may change the open page; ticking the
  entry or editing its label needs the writer to be able to change the page
  it points at.
  *Withdrawn with `FR-CHECK-091` (DR-0068): no entry points at a page.*

### Labels stored as rich text (DR-0068)

Accepted with DR-0068 package 5 step 5d-2, but `FR-CHECK-083`, which
package 4 accepts; `FR-CHECK-081` and `FR-CHECK-084` are withdrawn (legacy
data is reseeded). With them an entry's `label` is no field of its block: `FR-CHECK-067` merges two relabels of one entry by
their edits, and `FR-CHECK-073` no longer reads a label of another type from a
field (a label with no stored text reads as empty). `FR-CHECK-069` records a
relabel as the steps of the label's own editor, taken as the label is typed
(`FR-CHECK-087`), in the page's undo order; once the entry is removed and
that removal undone, those steps take nothing back, and the label stays as
it was when removed (DR-0068, settled by its spike).

- **FR-CHECK-079** (DR-0068) An entry's label shall be stored
  once, as rich text in the page's labels root under the entry's id.
- **FR-CHECK-087** (DR-0068) When a writer edits an entry's
  label, the system shall write each edit as it is typed, and nothing when
  the label loses focus.
- **FR-CHECK-088** (DR-0068) When two people edit different words
  of one entry's label at the same time, the system shall keep both edits
  once each device has the other's.
- **FR-CHECK-080** (DR-0068) When a writer removes an entry, the
  system shall remove its label in the same update and the same step of the
  page's history, and an undo of the removal shall bring both back. (The
  spike in DR-0068 settled that the labels root joins the page's history,
  so the fallback of leaving the label unread and sweeping it later is not
  taken.)
- **FR-CHECK-081** (DR-0068) When an entry's label is still stored
  as HTML in a field of its block, the system shall show that field's
  characters literally, markup included, and the label's first edit shall
  store the label as rich text and remove the field in one update.
  *Withdrawn: legacy data is reseeded (DR-0068, "Settled with package 5
  step 5d-2").*
- **FR-CHECK-082** (DR-0068) When another person removes an entry
  while a writer is editing its label, the system shall remove the row and
  close its label editor, and shall write nothing to the removed label.
- **FR-CHECK-083** (proposed, DR-0068) When an entry's label holds content
  the format does not list, the system shall show that label read-only as
  its plain text, write nothing to it, keep the page and its other labels
  editable, and offer a writer to repair that label.
- **FR-CHECK-084** (DR-0068) When a page holds entries whose
  labels were stored in a root of their own, the system shall open the page
  with no reload notice and never bind those roots.
  *Withdrawn: legacy data is reseeded (DR-0068, "Settled with package 5
  step 5d-2").*
- **FR-CHECK-085** (DR-0068) When a writer adds an entry, the
  system shall create its label in the same update, never on its first
  typing.
- **FR-CHECK-086** (DR-0068) When two labels carry one entry's id,
  the system shall show the first in the labels root as the entry's label,
  and a label editor bound to another shall rebind to it.
- **FR-CHECK-099** (DR-0068) When an entry's row has no label to
  bind (a view of another page's checklist, a page whose document is not
  open, or an entry with no label in the labels root), the system shall
  show the label's plain text read-only, so nothing typed there is dropped.
- **FR-CHECK-100** (DR-0068) When a writer, a script, or an
  automation writes an entry's `label` as a field of its block, the system
  shall write it as plain text over the entry's label, storing no field;
  `null` shall write an empty label, and a value that is no text shall
  change nothing.

### Entries are plain blocks (DR-0068)

Linking a page from an entry is removed by DR-0068's package 6a-1a, which
accepts `FR-CHECK-091` and `FR-CHECK-092`. With them `FR-CHECK-071`,
`FR-CHECK-072`, `FR-CHECK-077`, and `FR-CHECK-078` are withdrawn,
`FR-CHECK-062`–`065` keep only document entries of list documents,
`FR-CHECK-050` keeps only list documents, `FR-CHECK-069`–`070` lose their
clauses on an entry that points at a page, `FR-SECTION-117` loses its
clause on such an entry ([PageSections.spec.md](../page/PageSections.spec.md)), the
automation requirements that
read such entries lose those clauses (`FR-AUTO-040`, `FR-AUTO-041`,
`FR-AUTO-044`, `FR-AUTO-083`; `FR-AUTO-088` is withdrawn, marked in
[`automations.spec.md`](../../../../../crates/planrs-automation/automations.spec.md)),
and `FR-COLLAB-040`–`041` lose their clauses on an entry's `page`
([product.spec.md](../../../../../docs/specs/product.spec.md)).

Keeping a checklist in a list document is removed by package 6a-1b, which
accepts `FR-CHECK-089` and `FR-CHECK-090`: the user decided that a canvas's
checklist objects, the last checklists made in a list document, hold entry
blocks too (`FR-CANVAS-182`). With them `FR-CHECK-062`–`065` and
`FR-CHECK-023`–`025` are withdrawn, `FR-CHECK-065`'s rule that an entry
block is never redacted on its own moving to `FR-CHECK-093`; `FR-CHECK-050`
is withdrawn; `FR-CHECK-001`, `FR-CHECK-020`–`021`, `FR-CHECK-043`–`045`,
`FR-CHECK-048`, `FR-CHECK-054`, and `FR-CHECK-056` lose their clauses on a
list document or a document entry; the Definitions keep a list document
only as what `FR-CHECK-090` leaves unread; and `FR-AUTO-040`, `FR-AUTO-042`, and `FR-AUTO-044` lose
their clauses on a list of other documents
([`automations.spec.md`](../../../../../crates/planrs-automation/automations.spec.md)).
A checklist stored in a list document before is reset, not converted
(DR-0068 (h)).

- **FR-CHECK-089** (DR-0068) The system shall offer no way to keep a
  checklist in a list document: a checklist block, a pasted or unlinked
  checklist, and a checklist object of a canvas hold entry blocks.
- **FR-CHECK-090** (DR-0068) When a page holds a checklist of a list
  document stored before (a checklist block or a canvas checklist object
  that names one), the system shall not read its list or its document
  entries, shall show the entry blocks inside the checklist (none at
  first), and shall leave the list document and the entries' documents
  unchanged.
- **FR-CHECK-091** (DR-0068) The system shall offer no way to point a
  checklist entry at a page: an entry block holds its own tick and label.
- **FR-CHECK-092** (DR-0068) When a page holds an entry block stored before
  `FR-CHECK-091` that points at a page, the system shall read it as a plain
  entry, with its own tick and label where it holds them and empty where it
  does not, and shall leave the page it pointed at unchanged.

### Subtree reorder, selection bridge, and mobile affordances

- **FR-CHECK-094** When a writer reorders a checklist entry with
  `Alt+ArrowUp` or `Alt+ArrowDown`, the system shall move the entry together
  with its indented descendants across the neighboring sibling subtree without
  flattening child indentation, and during pointer drag reorder shall not
  highlight drop slots inside the dragged entry's own subtree; rapid
  consecutive `Tab` or `Shift+Tab` presses shall apply every valid indent step
  without dropping steps.
- **FR-CHECK-095** Closing a checklist's cross-entry selection bridge shall
  remove transient `contenteditable` attributes from the list and rows instead
  of stamping `contenteditable="false"`, shall keep focus inside the checklist
  while a multi-entry selection remains active instead of blurring to
  `document.body`, and shall close the bridge automatically when a new pointer
  press starts or the selection collapses into a single label so subsequent
  `Shift+Arrow` steps and whole-label `Ctrl+X` cuts work reliably.
- **FR-CHECK-096** While a standalone reorderable checklist block is writable,
  has at least one entry, and has no open draft row, the system shall show a
  `+ Add item` control below the list that opens a new top-level draft entry
  at the end.
- **FR-CHECK-097** On coarse-pointer or non-hover devices, each writable
  checklist row's remove control shall remain visibly discoverable and sized
  as a touch target (`>= 36px`).
- **FR-CHECK-098** When a checklist contains more than forty entries, the
  system shall defer off-screen layout and paint work only for entries beyond
  the fortieth while leaving the first forty entries uncontained, suspending
  deferred rendering during focus, hover, drag reordering, and cross-entry
  selection, and keeping off-screen entries reachable through sequential
  keyboard navigation.

## Out of scope

- The layout of the row controls.
- Checklist access rules, which belong to `FR-ACCESS`.
- Cross-page section selection outside the checklist block.

## Acceptance criteria

- `FR-CHECK-001` — `ChecklistBlock.test.ts` proves a read-only entry and a
  read-only checklist source both disable the checkbox and label editing.
- `FR-CHECK-002` — `ChecklistBlock.clipboard.browser.test.ts` drags one
  selection across two labels and proves a native click still types into the
  label; `PageSections.selection.browser.test.ts` starts in a text section and
  expands the same selection into the checklist below it, and starts in a
  checklist label and expands it into a later text section.
- `FR-CHECK-003` — `ChecklistBlock.clipboard.browser.test.ts` copies a whole
  label, a partial label, and a label with a nested reference, then inspects the
  checklist clipboard payload.
- `FR-CHECK-004` — `ChecklistBlock.clipboard.browser.test.ts` cuts across a
  whole label and part of the next label, and separately cuts part of one
  label.
- `FR-CHECK-005` — `ChecklistBlock.clipboard.browser.test.ts` pastes a checklist
  payload into a label and proves the paste handler receives one entry per
  copied label. The `checklistPaste.ts` handler creates the new entries and inserts
  them after the receiving row.
- `FR-CHECK-006` — `tableCells.test.ts` covers one and several copied labels
  pasted into string and typed table columns, including a nested reference.
- `FR-CHECK-007` — `PageSections.selection.browser.test.ts` pastes a checklist
  payload into a text section and proves the app receives the target section and
  one entry per copied label.
- `FR-CHECK-008` — `ChecklistBlock.test.ts` dispatches a drag from the label
  editor and proves the browser drag is cancelled and no reorder starts, while
  the grip and touch row still start one.
- `FR-CHECK-009` — `ChecklistBlock.focus.browser.test.ts` focuses an entry's
  row and asserts the row has no outline.
- `FR-CHECK-010` — `ChecklistBlock.test.ts` clicks over the hidden edit and
  remove actions and proves each action runs, while a click after a pointer
  move does not.
- `FR-CHECK-011` — `checklistClipboard.test.ts` covers insertion after the
  receiving entry and removal by entry ID; the checklist paste command in
  `checklistPaste.ts` uses those helpers so undo removes only pasted entries.
  `checklistPaste.test.ts` undoes a paste into a checklist of entry blocks
  (only the pasted entries go) and a paste into the page text that made a
  checklist block (the block goes with its entries, and redo brings both
  back; `pasteChecklistSection`).
- `FR-CHECK-012` — withdrawn with `FR-CHECK-089`; its `checklist.test.ts`
  and `ChecklistBlock.clipboard.browser.test.ts` cases went with the mapped
  labels they covered.
- `FR-CHECK-013` — `PageSections.selection.browser.test.ts` clicks a label in
  the single page root, asserts the row's top edge does not move, and types into
  that label.
- `FR-CHECK-014` — `ChecklistBlock.test.ts` asserts the rendered list is a
  Tiptap `taskList`, each row is a `taskItem`, and `data-checked` follows the
  item's done value.
- `FR-CHECK-015` — `ChecklistBlock.test.ts` starts a draft after a middle
  entry and asserts its row appears between the surrounding entries, starts one
  after an entry with an indented child and asserts it follows the whole
  subtree, and starts one without an anchor and asserts it appears last.
- `FR-CHECK-016` — `ChecklistBlock.test.ts` adds and removes an entry and
  asserts the other rows keep the same mounted label editors.
- `FR-CHECK-017` — `ChecklistBlock.test.ts` dispatches Tab and Shift+Tab on a
  focused label and asserts the indent direction handed to the page;
  `checklistIndent.test.ts` covers the level cap and subtree shift.
- `FR-CHECK-018` — `checklistIndent.test.ts` moves a subtree, clamps it to the
  destination level, and rejects dropping a row inside its own descendants.
- `FR-CHECK-019` — `ChecklistBlock.test.ts` presses Tab on a mounted draft row
  and asserts the draft indentation callback, and presses Tab at the limit to
  assert it is clamped; the live app shows the draft row shifting and the
  committed entry retaining its depth.
- `FR-CHECK-020` — `ChecklistBlock.test.ts` renders a non-reorderable view and
  asserts no drop slots or reorder grips, and that Alt+ArrowUp and
  Alt+ArrowDown on its row report no reorder;
  `PageSections.view.browser.test.ts` renders the view block in the real page
  flow and confirms the same. `checklistEntryBlockViews.test.ts` builds the
  rows of a view of a checklist of entry blocks from the viewed page and
  finds that nothing is written through it.
- `FR-CHECK-021` — `checklistView.test.ts` rebuilds a view after an entry is
  inserted above it and after a different entry is removed, asserting current
  order, redaction, and stable target keys; `ChecklistBlock.test.ts` keeps the
  same mounted label editors when another entry is added or removed.
  `blockChecklists.svelte.ts` listens to the source section and each item page so an open view follows the
  source without a reload. `checklistEntryBlockViews.test.ts` changes an
  entry's label and tick on the viewed page and finds the view's row
  changed, with no reload (`viewSourceBlocksInside`, `FR-SECTION-117`).
- `FR-CHECK-051` — `selectionStops.test.ts` walks a selection focus backward
  and forward over text blocks and labels, asserting the order, that a table is
  skipped, that an emoji of several code points and a reference each count as
  one character, and that the page's ends stop it.
  `PageSections.selection.browser.test.ts` holds Shift in a checklist entry
  and presses real arrow keys: up through the entry above into the page text
  and back down, and right and down past the last entry into the text after
  the checklist, then back until the caret is in the entry again
  (`extendSelectionWithKeyboard` in `PageSections.svelte`). Verified in the
  running app on the "All features" page, including a paragraph that wraps.
- `FR-CHECK-052` — `PageSections.selection.browser.test.ts` selects from a
  checklist entry up into the page text with Shift+ArrowUp, releases Shift,
  presses ArrowRight or ArrowLeft, and asserts one caret, the focused editor,
  and that a typed character lands at the end of the entry or in front of the
  selected page text (`collapseCrossEditorSelection` in `PageSections.svelte`).
- `FR-CHECK-059` — `widgetFrameWhitespace.browser.test.ts` makes a checklist,
  its list, and its rows editable inside a non-editable page frame under
  Tiptap's whitespace rules, as `openSelectionBridge` in
  `checklistSelectionClipboard.ts` does, and asserts every row keeps its height while
  the label keeps its own whitespace (the `.check-row > *` rule in
  `app.css`). `PageSections.selection.browser.test.ts` drags from the first
  entry into the second, then presses and lifts in the left margin, and
  asserts no row's height changes at any step. Verified in the running app on
  the "Launch checklist" page: rows used to grow from 26px to 48px after that
  press.
- `FR-CHECK-060` — the same `PageSections.selection.browser.test.ts` gesture
  asserts that the press leaves one caret in the second entry, which has
  focus, and that a typed character lands at the start of its label (the
  `PLACE_CARET_EVENT` listener in `ChecklistBlock.svelte` closes the
  checklist's selection bridge before the label takes the caret).
- `FR-CHECK-061` — `PageSections.selection.browser.test.ts` presses a row's
  grip with a mouse pointer and moves it over the next entry's label, and
  asserts no text is selected and the checklist does not become editable
  (the grip check in `activateSelectionBridge` in `checklistSelectionClipboard.ts`).
  Verified in Chromium and Firefox against the running app: dragging a grip
  across every entry and out into the left margin selects nothing, where it
  used to select the labels it passed.
- `FR-CHECK-066` — `RichTextEditor.browser.test.ts` ("drop cursor after a
  reorder drag") sends a reorder drag's `dragover` past the end of two
  labels' text, as the synthetic mouse drag does, with no `dragleave`, and
  asserts both drop cursors are gone the moment the drag ends
  (`clearTextDropCursors` in `endInternalDrag`, `internalDrag.ts`, which every
  reorder drag calls; table row, column, and block drags get the same
  cleanup). Verified in Chromium against the running app: dragging the last
  entry's grip left across the labels and up to the first slot used to leave
  a 1px caret in the labels the pointer crossed for up to five seconds after
  the drop, and now leaves none.
- `FR-CHECK-047` — `PageSections.structure.browser.test.ts` cuts the whole
  "All features" structure and pastes it: the page's checklist comes back as an
  editable checklist block after the same paragraph with its three entries and
  their checked states, and the page text holds no `blockquote` and no plain
  list. `checklistSelectionClipboard.ts` answers the page's copy with its entries
  (`handlePageCopy`); the page writes them under `FR-SECTION-057`.
  `pageClipboard.test.ts` rebuilds a copied checklist as a checklist block
  naming no list, with new entry blocks inside it holding the copied labels,
  checked states, and indents (`pageSectionsFromClipboard`,
  `newChecklistEntryBlocks` in `checklistClipboard.ts`); the page editor adds
  them in the transaction that adds the block (`insertPageSections` in
  `RichTextEditor.svelte`, `addPageBlocks` in `pageBlocks.ts`), so one undo
  takes all of it back.
- `FR-CHECK-046` — `PageSections.view.browser.test.ts` renders a view for a
  writer of the page and the source and asserts disabled checkboxes,
  non-editable labels, no edit or remove action, that a real press on the
  checkbox and typing into the label change nothing, and that label text can
  still be selected; the same file renders a checklist the page owns
  (`FR-CHECK-041`) and asserts it stays editable. `ChecklistBlock.test.ts`
  asserts a read-only entry offers no edit or remove action. `isReadOnlyView`
  in `pageSections.svelte.ts` refuses every checklist write that names a view section.
  Verified in the running app on the "All features" page as the workspace
  owner: the view's checkboxes are disabled and its labels are not editable,
  while the page's checklist block stays editable.
- `FR-CHECK-023`–`FR-CHECK-025` — withdrawn with `FR-CHECK-089`; their
  tests went with the document entries' helpers they covered.
- `FR-CHECK-026` — verified in the running app: `/checklist` on a new page
  leaves the caret in the first entry row; `insertBuiltInBlockAfter` in
  `sectionCommands.svelte.ts` opens it.
- `FR-CHECK-027` — `ChecklistBlock.test.ts` presses Enter in a draft with text
  and asserts the row is emptied and still focused, and moves the row after
  the entry it just made once that entry is in the list (the row's anchor is
  part of what the block draws); `checklistEntries.test.ts` keeps the row
  for the next entry. The running app enters five entries without pausing
  and shows them in entry order after a reload, and four fast entries in
  order with the empty row after the last (`queueChecklistEntry` in
  `checklistEntries.svelte.ts`, `renderSignature` in `checklistDomPool.ts`).
- `FR-CHECK-056` — `checklistEntries.test.ts` presses Enter in a block's
  new-entry row with no server and finds the entry in the block's rows at
  once, after the entry the row followed, with its label and not loading,
  the row moved on to it, the entry's document queued for creation as a
  part of the list with its title and checked state, and the list write
  requiring it (`makeBlockChecklistEntry` in `checklistEntries.svelte.ts`,
  `writeBlockChecklist` and `seedBlockChecklistEntry` in
  `blockChecklists.svelte.ts`, DR-0051). Running-app check (Chromium): five
  entries typed without pausing each show in the frame Enter is pressed,
  with no placeholder row, in entry order, and are still there after a
  reload. `checklistEntryBlocks.test.ts` ("shows the entries the page
  holds…") presses Enter twice in a checklist of entry blocks and finds both
  entries in the page at once, loaded, in order, with the row's indent, each
  one update of the page.
- `FR-CHECK-057` — `checklistEntries.test.ts` refuses the list write and
  finds a notice naming the entry; the rollback itself is
  `FR-SYNC-037`/`FR-SYNC-038` in `socket.test.ts` and `replicas.test.ts`.
  Running-app check: entries typed with the server stopped stay on screen
  and are saved once it is back, also across a reload (`FR-SYNC-035`).
- `FR-CHECK-062`–`FR-CHECK-065` — withdrawn with `FR-CHECK-089`; their
  tests went with the code they covered (document entries' subscriptions,
  reads, and offline and redaction marks in `blockChecklists.svelte.ts`).
- `FR-CHECK-058` — `checklistEntries.test.ts` marks an entry while its write
  is held open and finds it marked at once with every row still shown, and
  still so once the write and the entry's reread are done; a write that
  fails shows the entry unmarked again (`toggleChecklist` in
  `checklistItems.svelte.ts`, `setBlockChecklistEntryValue` and the in-place
  `refreshBlockChecklist` in `blockChecklists.svelte.ts`). Restoring the old
  reload, which emptied the block's values, fails the first test.
  Running-app check (Chromium): marking an entry in a 31-entry checklist
  shows no placeholder in any frame. `checklistEntryBlocks.test.ts` ("ticks
  and relabels an entry as its fields") ticks an entry block and finds the
  row and the page's `checked` field changed at once.
- `FR-CHECK-055` — `checklistEntries.test.ts` presses Enter in the empty row
  after a block's last entry (also when that entry has indented entries) and
  asserts the row closes and a text block is asked for after the checklist,
  and that a row between entries only closes; the list is the block's own
  (`handleChecklistDraftEnter`). Running-app check (Chromium): Enter on the
  empty row after the last entry adds an empty text block below the
  checklist with the caret in it, and typing lands there.
- `FR-CHECK-028` — `ChecklistBlock.test.ts` presses Enter in an entry and
  asserts its label keeps focus when the page opens the next entry; the running
  app edits a label, presses Enter, and finds the edit saved and the caret in
  the new row.
- `FR-CHECK-029` — `ChecklistBlock.test.ts` asserts a draft row reports its own
  key with its blur; `commitChecklistDraft` and `setChecklistDraftLabel` in
  `checklistEntries.svelte.ts` drop reports whose key is not the current draft's.
- `FR-CHECK-030` — `referenceState.test.ts` finds a re-keyed entry by what it
  points at and skips redacted and unmoved entries; the running app inserts an
  entry mid-list and shows no loading placeholder on the rows below it.
- `FR-CHECK-031` — verified in the running app: Enter in an untouched plain-text
  label adds no undo step and starts no reload (`writeChecklistLabel` compares
  the value it would store).
- `FR-CHECK-032` — `web/src/lib/utils/reconcileChildren.test.ts` inserts a row without detaching
  the rows that stay and keeps focus on a focused row; `loadBlockChecklist` in
  `blockChecklists.svelte.ts` keeps resolved entries rendered during a reload.
- `FR-CHECK-033` — verified in the running app on the "All features" page:
  ArrowDown and ArrowUp walk every entry of the checklist view and leave it at
  either end (`focusAdjacentChecklistEntry` in `checklistEntries.svelte.ts` navigates the items
  of the section the key came from).
- `FR-CHECK-034` — the live app drags a row's grip to the top slot, and moves a
  row with Alt+ArrowUp from its label, then uses `Ctrl+Z`/`Ctrl+Shift+Z` in
  Chromium and Firefox; `checklistReorder.svelte.ts`, `pageHistory.ts` records both orders through
  `recordChecklistReorder` and `pushPageHistory`.
- `FR-CHECK-035` — `ChecklistBlock.test.ts` presses Backspace in an empty entry
  and expects the callback with that entry, and in an entry with text and
  expects none; verified in the running app in Chromium and Firefox: the entry
  goes and the caret lands at the end of the entry above
  (`backspaceEmptyChecklistEntry` in `checklistEntries.svelte.ts`).
- `FR-CHECK-036` — `ChecklistBlock.test.ts` dispatches Tab on a row's checkbox
  and expects no indent callback and the default action left alone.
- `FR-CHECK-037` — `ChecklistBlock.test.ts` presses Backspace in the empty
  new-entry row and expects the callback; verified in the running app in
  Chromium and Firefox: with entries the row closes and the caret lands in the
  last entry, and with none the block is removed and the caret lands at the end
  of the paragraph above (`removeEmptyChecklistBlock` in `checklistEntries.svelte.ts`).
- `FR-CHECK-038` — `ChecklistBlock.test.ts` asserts the grip's `tabindex`; the
  focus-visible opacity rule in `app.css` was verified in the running app by
  tabbing to "Edit entry" and "Remove checklist item".
- `FR-CHECK-039` — verified in the running app: repeated undo removes the
  entries of a new checklist one by one and redo restores them
  (`createChecklistEntry` in `checklistEntries.svelte.ts`);
  `checklistEntryBlocks.test.ts` undoes and redoes an added entry block.
- `FR-CHECK-040` — `checklistClipboard.test.ts` round-trips the checked state;
  the live app copies a checked entry and the first three letters of the next
  and pastes them into the page text: a new checklist holds a checked `Two`
  and `Thr`, and editing and toggling them leaves the source entries unchanged
  after a reload.
- `FR-CHECK-041` — verified in the running app: the pasted block has the
  `Checklist` label, no view bar, and no source control, before and after a
  reload. A pasted checklist is stored as a `checklist` block holding its
  entries as blocks inside it (DR-0060; `pasteChecklistSection` in
  `checklistPaste.ts`, `pageSectionsFromClipboard` in `pageClipboard.ts`), so
  it is told from a view by its block type alone (`isReadOnlyView` in
  `pageSections.svelte.ts`); `checklistPaste.test.ts` pastes entries into the
  page text and finds the new block after the caret block with its entry
  blocks, written as one update of the page with no document.
- `FR-CHECK-042` — verified in the running app on a pasted four-entry
  checklist: Alt+ArrowUp twice moves the entry two places and typing continues
  in it; dragging the first row's grip below the third moves it, `Ctrl+Z`
  moves it back, and the order survives a reload (`reorderBlockChecklist` in
  `checklistReorder.svelte.ts`).
- `FR-CHECK-043` — `workspaceSocket.test.ts` asserts one request carrying one
  aliased clone per source; the live app pastes four whole entries with one
  `CreateDocument` (the list) and one `CloneDocuments` mutation.
  `checklistPaste.test.ts` ("pasting entries into a checklist of entry
  blocks") pastes into a checklist of entry blocks and finds new entry
  blocks after the receiving entry, with their labels, checked states, and
  indents, sent as one update of the page with no document batch, and one
  undo taking away only them (`pasteEntryBlocks` in `checklistPaste.ts`,
  `clipboardEntryBlocks` in `checklistClipboard.ts`).
- `FR-CHECK-045` — verified in the running app on the "All features" page:
  unlinking the checklist view from its source picker sends one
  `ApplyDocumentBatch`, the block reads as an editable checklist with no source
  control, and one undo makes it a view again (`unlinkChecklistBlock` in
  `checklistPaste.ts`). `checklistPaste.test.ts` ("unlinking a view of a
  checklist of entry blocks") unlinks a view of a checklist of entry blocks
  and finds the block a checklist holding copies of the viewed entries under
  new ids, sent as one update
  with no document batch, made a view again by one undo and a checklist again
  by redo (`unlinkEntryChecklist`).
- `FR-CHECK-044` — verified in the running app: six of six pastes followed by
  a keyboard reorder kept every row rendered; before, a read that ran ahead of
  the save emptied the block (`blockChecklistRevisions` and
  `applyBlockChecklistAnnotations` in `blockChecklists.svelte.ts`). A
  checklist of entry blocks is read from the page's copy on the device
  (`entryChecklists` in `blockChecklists.svelte.ts`), which every write
  changes before it is sent; `checklistEntryBlocks.test.ts` reads each
  change back from the rows right after it.
- `FR-CHECK-048` — `deepClone.test.ts` clones the entries placed under the
  page and under its pasted list, once each however many blocks show the
  list; a page whose checklist holds entry blocks is planned as the page
  alone, and its copy holds the same entries with their fields ("copies a
  checklist of entry blocks with the page"), since the server clones the
  page's whole state.
  An entry is placed under the checklist that receives it by
  `createChecklistEntry` in `checklistEntries.svelte.ts` and by
  `pasteChecklist` and `unlinkChecklistBlock` in `checklistPaste.ts`; the demo
  planner writes each seeded entry as an entry block inside its own checklist
  block (the planner's functions `checklistBlock` and `entryBlock` in
  `web/src/lib/app/workspace/demoWorkspace.ts`, FR-CHECK-070); verified in the
  running app: duplicating a page with a
  checklist and an unlinked one sends one `ApplyDocumentBatch` holding the
  page, the list, and every entry, and unticking an entry of the copy leaves
  the original ticked.
- `FR-CHECK-049` — `deepClone.test.ts` duplicates a page that holds a view of
  a checklist pasted into another page and asserts the view still names that
  list and none of its entries are cloned; verified in the running app:
  duplicating the "All features" page leaves its view on the "Read-only
  checklist" page and clones none of that page's entries.
- `FR-CHECK-053` — `PageSections.selection.browser.test.ts` places the caret
  in a paragraph, presses the top edge of an entry's checkbox label, moves
  two pixels, and lifts, asserting the selection is still in the paragraph
  and not in the label or the row. Verified in Firefox 161 against the
  running app: presses on that label with and without a two-pixel move tick
  the checkbox and leave the selection alone, where a press that moved used
  to leave it in front of the checkbox (the `mousedown` listener in
  `ChecklistBlock.svelte`).
- `FR-CHECK-050` — withdrawn with `FR-CHECK-089`; its test went with the
  list paths of `deepClone.ts`.
- `FR-CHECK-054` — `checklistPaste.test.ts` makes two checklist blocks with
  `newChecklistBlock` and asserts each is a block of its own with no list
  (`FR-CHECK-070`), also on a page whose own `checklist` section holds
  entries, with no document made;
  `pageClipboard.test.ts` pastes one copied checklist block twice and gets
  two different blocks whose entries share no id; `deepClone.test.ts`
  duplicates a page and asserts its
  checklist block names the cloned list; `PageSections.view.browser.test.ts`
  keeps a checklist block with a list of its own editable. Verified in the
  running app: two `/checklist` blocks on one page keep their own entries
  (DR-0037).
- `FR-CHECK-067` — `checklistEntryBlocks.test.ts` ("entries changed on two
  devices at once"): two WASM copies of one page, each changed through the
  app's own writers (`toggleChecklist`, `setChecklistEntryFields`,
  `indentChecklistItem`, the Alt+Arrow reorder, `setChecklistList`, Enter in
  the new-entry row), exchange their updates and end with the same entries,
  holding the tick, the new label, the indent, the new place, and the
  entries both added. The list writers' changes become changes of the
  entries they name in `writeEntryChecklist` (`blockChecklists.svelte.ts`).
- `FR-CHECK-068` — `checklistEntryBlocks.test.ts` removes an entry on one
  copy while the other ticks, relabels, and moves it, and finds it removed on
  both after the exchange.
- `FR-CHECK-069` — `checklistEntryBlocks.test.ts` ("the page history of
  entries") undoes and redoes an added entry, a tick and a label, the
  removal of a ticked and indented entry (back whole, in its place), a
  reorder, and an indent, each one step of the page's history
  (`pushPageHistory`).
- `FR-CHECK-070` — `checklistPaste.test.ts` and `checklistEntryBlocks.test.ts`
  make a new checklist as the block alone with no document batch, and add its
  entries as blocks of the page inside it with no document of their own
  (`newChecklistBlock` in `checklistPaste.ts`, `makeEntryBlock` in
  `checklistEntries.svelte.ts`). `pageBlocks.test.ts` adds entries with their
  places and fields in one transaction of the editor's copy, as the core
  reads them, and takes them back with the editor's undo (`addPageBlocks` in
  `pageBlocks.ts`).
- `FR-CHECK-071`, `FR-CHECK-072` — withdrawn with `FR-CHECK-091`; their
  tests went with the code they covered.
- `FR-CHECK-073` — `checklistView.test.ts` ("shows an entry field of another
  type as its zero value"); `blockFields.test.ts` reads entries whose fields
  hold arbitrary values (a seeded generator, `web/src/test/arbitraryJson.ts`)
  without throwing (`normalizeEntry`); `checklistEntryBlocks.test.ts` ("an
  entry whose fields hold another type") ticks and relabels such an entry and
  finds each field stored with its own type and no other field written.
- `FR-CHECK-074` — `checklistView.test.ts` ("keeps a block that is no entry as
  a placeholder row in its place"): the row names its type, has no label,
  tick, or indent, points at nothing, and stays among the list's rows
  (`checklistEntryItems`, `checklistEntryAnnotation`);
  `checklistIndent.test.ts` indents and moves entries around such a row
  against the entry before it; `checklistEntryBlocks.test.ts` removes such a
  row and an undo puts it back; `automationRunner.test.ts` counts it as no
  member of its list. `ChecklistBlock.resilience.browser.test.ts` draws it as
  a placeholder with Remove.
- `FR-CHECK-075` — `ChecklistBlock.resilience.browser.test.ts` draws a row
  that fails as a placeholder naming its type, with Remove, draws the other
  rows, and logs the error once.
- `FR-CHECK-076` — `checklistEntryBlocks.test.ts` ("one action is one update
  of the page") pastes several entries and moves an entry with the ones under
  it, each as one update of the page, and an automation watching the
  checklist runs once for each (`writeEntryChecklist` in
  `blockChecklists.svelte.ts`).
- `FR-CHECK-077`, `FR-CHECK-078` — withdrawn with `FR-CHECK-091`; their
  tests went with the code they covered.
- `FR-CHECK-081`, `FR-CHECK-084` — withdrawn (legacy data is reseeded,
  DR-0068 package 5 step 5d-2).
- `FR-CHECK-083` (proposed, DR-0068) — tests to come with the record's
  package 4: `ChecklistBlock.resilience.browser.test.ts` (a label holding an
  unknown element shows read-only as its text, the next label still takes
  typing, and Repair makes it editable). Package 5 step 5d-2 already keeps
  such a label from blocking the page (`ChecklistBlock.labels.test.ts`, "blocks
  only a label the editor cannot represent, never the page").
- `FR-CHECK-079`–`FR-CHECK-080`, `FR-CHECK-082`, `FR-CHECK-085`–`FR-CHECK-088`,
  `FR-CHECK-099`–`FR-CHECK-100` (DR-0068, accepted with package 5 step
  5d-2): `crates/planrs-crdt/src/labels.rs` (`crates/planrs-crdt/src/tests/labels.rs`) reads an entry's label only from `text:labels`
  (`a_label_is_read_from_the_labels_root_only`, `FR-CHECK-079`,
  `FR-CHECK-086`), adds an entry with its label in the same update
  (`an_added_entry_holds_its_label_in_the_same_update`,
  `an_entry_added_with_a_label_writes_it_over_the_named_text`,
  `FR-CHECK-085`), removes a label with its entry and puts it back with its
  rich text (`removing_an_entry_removes_its_label_in_the_same_update`,
  `an_entry_put_back_takes_its_label_s_rich_text`, `FR-CHECK-080`), ensures a
  label doc and drops old fields when retyping a block
  (`retyping_a_block_to_entry_without_label_ensures_its_label_doc`,
  `FR-CHECK-099`, `retyping_a_block_drops_its_old_fields`, `FR-COLLAB-042`), and
  routes `set_blocks_fields` entry labels over the label while keeping table
  row label columns in fields
  (`a_label_written_as_a_field_is_written_over_the_label`,
  `set_blocks_fields_routes_entry_labels_to_root_and_row_label_columns_to_fields`,
  `FR-CHECK-100`);
  `checklistEntryBlocks.test.ts` ("labels in text:labels": one step takes an
  entry and its label and its undo puts both back, `FR-CHECK-080`; "undoes and
  redoes an added entry" restores formatted rich text in `text:labels`,
  `FR-CHECK-085`; an entry whose fields hold another type keeps its label,
  `FR-CHECK-100`); `pageBlocks.test.ts` ("writes formatted NewPageBlock.label
  into text:labels, ensures an empty label doc, and drops the label on retype",
  `FR-CHECK-085`, `FR-CHECK-080`, `FR-CHECK-099`); `checklistPaste.test.ts`
  and `checklistPaste.undo.browser.test.ts` (pasting entries into a checklist,
  pasting a checklist into page text, and unlinking a view preserve formatted
  labels in `text:labels` across undo and redo, `FR-CHECK-080`, `FR-CHECK-085`);
  `ChecklistBlock.labels.test.ts` (a row binds its label's `doc`, writes
  typing there and nothing on blur, `FR-CHECK-079`, `FR-CHECK-087`; a
  removal unmounts the editor, which writes nothing, `FR-CHECK-082`; the
  first of two labels is shown and a new first rebinds, `FR-CHECK-086`; a
  row with nothing to bind is read-only plain text, `FR-CHECK-099`);
  `ChecklistBlock.focus.browser.test.ts` (typing written before any blur;
  a label removed while typed in), `ChecklistBlock.clipboard.browser.test.ts`
  (a cut across entries trims a bound label in `text:labels`, `FR-CHECK-087`),
  `RichTextEditor.labels.test.ts` (an editor whose label was removed takes
  nothing more, `BoundUnitGuard`, `FR-CHECK-082`), `RichTextEditor.roots.collab.test.ts`
  (`holdLabelsInPageHistory` keeps `text:labels` in the page's history and
  skips typing inside labels; `removePageBlockTrees` removes entries' labels
  in cross-section deletions, `FR-CHECK-080`), `canvas.svelte.test.ts`
  (duplicating or removing a checklist object keeps formatted entry labels in
  `text:labels` across undo and redo, `FR-CHECK-080`), `deepClone.test.ts`
  (cloning a page's canvas checklist object copies formatted entry labels into
  `text:labels`, `FR-CHECK-085`), and `entryLabels.test.ts` (two people's edits
  of different words of one label both kept, `FR-CHECK-088`).
- `FR-CHECK-089` — `canvasBlocks.svelte.test.ts` adds a checklist object
  whose value names no list and makes no document; `ChecklistBlock.test.ts`
  offers no "Edit entry" on any row; `checklistPaste.test.ts` makes every
  checklist block, pasted, unlinked, or from a command, a checklist of entry
  blocks (`FR-CHECK-070`).
- `FR-CHECK-090` — `checklistEntryBlocks.test.ts` ("a checklist of a list
  document stored before") shows the entry blocks inside a checklist block
  that names a list document, none at first, adds an entry inside it, and
  makes no document; `canvasBlock.test.ts` reads a canvas checklist object
  stored naming a list as `{ type: 'checklist' }`;
  `canvasSections.svelte.test.ts` reads no list such an object names, and
  `checklistEntryBlocks.test.ts` ("a canvas checklist object") shows its
  entry blocks.
- `FR-CHECK-093` — `checklistEntryBlocks.test.ts` shows an entry block's
  values from the page's copy, whatever the connection;
  `ChecklistBlock.test.ts` ("never marks an entry redacted, whatever its
  label reads") draws a label that reads `[Redacted]` as its text, with no
  redacted mark or title; no code marks an entry redacted, loading, or not
  available offline (`checklistEntryItems` in `checklistView.ts`,
  `ChecklistRowContent.svelte`).
- `FR-CHECK-091` — `ChecklistBlock.test.ts` ("offers no edit for any
  entry", "removes a row, and offers no entry editor") draws every row with
  Remove and no "Edit entry" (`ChecklistRowContent.svelte`); the entry
  editor and its panel are deleted with package 6a-1b, so nothing can point
  an entry at a page.
- `FR-CHECK-092` — in `crates/planrs-crdt/src/tests/blocks.rs` (`crates/planrs-crdt/src/blocks.rs`), `an_entrys_page_is_never_read` reads
  a stored `page`, in an entry's record (whatever it holds) or as a field,
  in none of `block`, `blocks_inside`, and the entries an automation reads,
  and the entry with its own tick and label or empty;
  `an_entry_that_pointed_at_a_page_runs_inside_the_write` runs an
  automation over a checklist holding one inside the write, and on a
  schedule, writing this page only. On the web,
  `checklistEntryBlocks.test.ts` ("an entry stored pointing at a page")
  shows it as a plain row with its own values and ticks it as a field of
  its block, the page it pointed at neither read nor written;
  `checklistClipboard.test.ts` and `checklistPaste.test.ts` paste a copied
  entry that names a page as a new entry with its label and tick, into a
  checklist of entry blocks and into a list document, naming no page.
  `checklistEntryBlockViews.test.ts` shows one in a view as a plain row and
  opens no subscription to its page; `viewSources.test.ts` reads it
  without its `page` from a page's JavaScript copy (`wholeBlock` in
  `blocksInside.ts`); `viewPreviews.test.ts` previews it with its own label
  and tick; `deepClone.test.ts` duplicates a page holding one as the page
  alone, the copy reading it as a plain entry and naming no page;
  `automationRunner.test.ts` ("writes each entry in the page and names it
  by its place") ticks one in the page on the device, the page it pointed
  at unwritten, and `automationValues.svelte.test.ts` offers its fields as
  its block's.
- `FR-CHECK-094` — `checklistReorder.svelte.test.ts` moves nested subtrees
  down and up with `moveChecklistSubtreeByOffset` and `Alt+ArrowDown` /
  `Alt+ArrowUp` without flattening children, verifies `checklistDropAt`
  rejects slots inside the dragged parent's own subtree, and verifies rapid
  consecutive `indentChecklistItem` calls before state refreshes outdent all
  3 steps cleanly; `ChecklistBlock.test.ts` verifies rapid consecutive
  `Shift+Tab` presses call `onIndent` for every valid step.
- `FR-CHECK-095` — `ChecklistBlock.clipboard.browser.test.ts` drags across
  two entries, verifies closing the bridge removes `contenteditable` from the
  list and rows (never leaving `contenteditable="false"`), keeps focus off
  `document.body` while the multi-entry selection stands, and verifies clicking
  an entry followed by `Ctrl+A` + `Ctrl+X` removes the entry cleanly.
- `FR-CHECK-096` — `ChecklistBlock.test.ts` renders a writable populated
  checklist without a draft and verifies `+ Add item` is shown and invokes
  `onEnterItem` for a top-level entry after the last item, and is hidden while
  a draft is open, when read-only, or in a non-reorderable view.
- `FR-CHECK-097` — `web/src/styles/checklist.css` keeps `.check-row .row-action`
  visible (`opacity: 0.7`, `36px × 36px`, `pointer-events: auto`) under
  `@media (hover: none), (pointer: coarse)`.
- `FR-CHECK-098` — `ChecklistBlock.test.ts` renders 45 entries and asserts
  `.check-row-deferred` applies only to entries 41–45 (never 1–40);
  `ChecklistBlock.focus.browser.test.ts` verifies rows 1–40 keep
  `content-visibility: visible`, rows 41+ apply `content-visibility: auto`
  with `contain-intrinsic-block-size: auto 28px`, sequential keyboard
  navigation crosses into deferred rows and clears containment on
  `:focus-within`, and `web/src/styles/checklist.css` provides the
  `@supports not (content-visibility: auto)` `contain: layout style` fallback.
- `FR-CHECK-101` — `PageSections.arrowKeys.browser.test.ts` presses ArrowLeft
  at the start of an entry and ArrowRight back, ArrowRight at the end of the
  last entry, and ArrowLeft at the start of the first, and asserts each
  landing (`characterNavigation` in `RichTextEditor.svelte` / `flowSync.ts`,
  `axis` in `focusAdjacentChecklistEntry`).
- `FR-CHECK-102` — `PageSections.arrowKeys.browser.test.ts` walks a checklist
  view's entries with ArrowDown into the text below, moves a character with
  ArrowRight, from one entry's start to the end of the entry above with
  ArrowLeft, and before the view from the first entry; and walks a checklist
  view and a checklist with the same keys and asserts the same places
  (`FR-SECTION-139`, `readOnlyCaret.ts`).
- `FR-CHECK-103` — `ChecklistBlock.test.ts` dispatches `Alt+ArrowRight` and
  `Alt+ArrowLeft` from a focused label, checkbox, row button, draft row,
  rapid consecutive presses, clamped boundaries (verifying `defaultPrevented`
  so browser history navigation is suppressed), foreign placeholder rows,
  read-only items, and non-reorderable views (`checklistDomPool.ts`);
  `ChecklistBlock.focus.browser.test.ts` verifies `Alt+ArrowRight` /
  `Alt+ArrowLeft` indent/outdent in a real browser while keeping focus and
  suppressing default navigation; verified in the running app with page undo
  and redo (`Ctrl+Z` / `Ctrl+Shift+Z`).
- `FR-CHECK-104` — `ChecklistBlock.test.ts` verifies that the checklist row
  reorder drag handle keeps its `aria-label` and renders without a `title`
  attribute.
