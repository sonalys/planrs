# Table Block Specification

Status: implemented (2026-12-07)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: local table blocks stored as `column` and plain `row` blocks inside the
page document (DR-0060 stage 3), dragging and reordering rows in a local table
block, focusing a cell and editing it inline, the editor surface that gives a
narrow cell room to be edited, column widths remembered on the device, the
column header and its menu of column actions, changing a column's type
synchronously across rows, and preserving reference targets in `reference`
table cells and linked table views.

Implemented by: `TableBlock.svelte`, `LocalTableView.svelte`,
`TableColumnEditorPanel.svelte`, `web/src/lib/models/page/tableView.ts`, and the
table block store, row drag, cell editing, and column handlers in
`web/src/lib/app/` (`blockTables.svelte.ts`, `tableRows.svelte.ts`,
`tableCells.svelte.ts`, `tableColumns.svelte.ts`). `cellEditorSurface.ts` sizes and places the
open cell editor, and `cellEditSaves.svelte.ts` orders the saves made from it.
`ColumnResizer.svelte`, `columnResize.svelte.ts`, and
`columnWidths.ts` resize columns and remember their widths, for local tables
and, through `ViewTableBlock.svelte`, for linked table views.
`TableColumnMenu.svelte` is the menu a column header opens; the header itself
is
`web/src/lib/components/app/PageTableColumnHeader.svelte`; the cell is
`PageTableCell.svelte`. `virtualSections.ts` mounts the
block inside the page editor. `ViewTableCell.svelte` supplies the focusable
cell wrapper for linked table views. `PropertyValueDisplay.svelte` supplies the
cell links that participate in the drag; `tableCells.ts` handles typed cell
paste.
`deepClone.ts` clones pages and canvas table objects with their `column` and
`row` blocks (with zero row documents).
`tableColumns.svelte.ts` (`saveTableColumn`) applies a synchronous column type
change across `row` block fields in one atomic page update
(`FR-COLLAB-084`, `FR-TABLE-105`;
[DR-0043](../../../../../docs/design/0043-column-type-change.md), amended by
[DR-0060](../../../../../docs/design/0060-document-schema.md) stage 3).

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`, `FR-COLLAB`, `FR-COLLAB-080`–`084`, `NFR-RELIABILITY-042`) and
[DR-0060](../../../../../docs/design/0060-document-schema.md) (stage 3:
tables as `column` and plain `row` blocks of the page) and
[DR-0067](../../../../../docs/design/0067-blocks-are-read-tolerantly.md).

## Context

A local table stores its columns as `column` blocks (`name`, `columnType`) and
its rows as plain `row` blocks (cell values in block fields keyed by column id)
inside its `table` block in the page document (DR-0060 stage 3). A writer
reorders rows by dragging the row handle in the gutter, or on touch by holding
the row. Cells of a `reference` column hold `{ type: "reference", value: {
$ref, section?, property? } }` values directly and render a reference link
subject to access (`FR-TABLE-006`), URL cells show a URL, and every other cell
shows its typed value as its column type does. Those anchors must not replace
the row as the browser's native drag source, otherwise the preview and the drop
feedback follow the link instead of the row. Cell text stays a normal text
surface: a mouse press that starts there must select text rather than start a
row drag.

A page may contain more than one local table, or both a local table and a view
of one; drag feedback and cell focus therefore stay scoped to the table block
where the interaction started.

Column widths are a preference of the device, not part of the page: they are
kept in the browser's local storage per table block, by the product owner's
decision, so one member's layout never changes what another member sees and a
reader can arrange a table they cannot edit.

## Actors

- **Writer** — a member with write access to the page; may drag and reorder
  rows.
- **Reader** — a member without write access; sees the table but cannot start a
  row drag.

## Definitions

- **Column block** — a block (`type: "column"`) inside a `table` block whose
  fields declare the column's `name` and `columnType` (`FR-COLLAB-080`).
- **Row block** — a plain block (`type: "row"`) inside a `table` block holding
  typed cell values in its block fields keyed by column id (`FR-COLLAB-081`).
- **Row drag** — a native HTML5 drag whose source is the table row and whose
  payload is marked as an internal move.
- **Drop placeholder** — the empty row rendered before or after a target row to
  show where the dragged row will land.
- **Row document** *(historical, retired by DR-0060 stage 3)* — the separate
  document tables previously created per row
  ([DR-0023](../../../../../docs/design/0023-part-ownership.md)); left unread
  and untouched under `FR-TABLE-106`.
- **Unlinked column** *(historical, retired by DR-0060 stage 3)* — a column
  whose rows were unlinked under withdrawn `FR-TABLE-074`
  ([DR-0043](../../../../../docs/design/0043-column-type-change.md)).

## Functional requirements

### Row drag

- **FR-TABLE-001** When a writer starts dragging a table row from its gutter
  handle, the system shall drag the row itself rather than a link or button
  inside it, and shall show the row as the drag preview that follows the
  pointer.
- **FR-TABLE-002** While a row is dragged, the system shall show drag and drop
  feedback only in the table that contains the dragged row and only while the
  pointer is vertically inside that table; outside it the system shall not offer
  a drop target or show a text drop cursor, and dropping there shall leave the
  row order unchanged.
- **FR-TABLE-004** The table row shall not be a browser-native drag source, so a
  mouse press that starts on a cell selects its text; a native row drag shall
  start from the gutter handle.

### Scope

- **FR-TABLE-003** A reader shall not be able to start a row drag or reorder
  rows.

### References

- **FR-TABLE-005** When a writer pastes a document reference into a reference
  column, the system shall keep its document, section, and property target.
- **FR-TABLE-006** When a table or linked table view displays a cell whose
  value is a document reference, the system shall link to the value's target
  subject to the reader's access to that target.
- **FR-TABLE-007** When a linked table view's source table gains or loses a row,
  the system shall render the source's current row list without a reload.
- **FR-TABLE-008** When a writer presses a table cell in a writable page, the
  system shall keep focus in that cell and shall not move the page editor's
  caret, so a following press can start inline editing.
- **FR-TABLE-009** When a reader or writer presses a table cell in a linked
  table view, the system shall focus that cell and shall not move the page
  editor's caret.
- **FR-TABLE-010** While a linked table view cell is focused, the system shall
  follow a reference or URL link inside it on the next press; the press that
  first focuses the cell shall not follow it.
- **FR-TABLE-092** While a local table cell that displays a reference or URL
  link already holds focus, an unmodified pointer click on the link shall
  follow the link, while clicking the cell background or pressing Enter,
  Space, or F2 shall open the cell editor; the first click on an unfocused
  cell shall focus the cell without following the link.
- **FR-TABLE-058** A linked table view shall present its source's rows and
  cells read-only to every user, including a writer of the source: it shall
  offer no cell editor, no column menu, and no control that adds, removes, or
  reorders rows or columns. Changing which source the view shows belongs to
  `FR-SECTION-054`.
- **FR-TABLE-011** When a table row is taller than one cell's content, the
  system shall let that cell fill the row height so the blank part of the cell
  still accepts a press.

### Cell editing and display

- **FR-TABLE-012** When a writer commits the first cell edit of a newly added
  row, the system shall close the cell editor, show the saved value, and keep
  the table responding to further input.
- **FR-TABLE-013** When a cell editor opens, the system shall place keyboard
  focus in its field, with the caret after any existing text, including when
  opening it first creates the row's page.
  *Its clause on creating a row's page is withdrawn with DR-0060 stage 3
  (`FR-TABLE-100`, `FR-TABLE-104`): rows are plain blocks of the page.*
- **FR-TABLE-014** When a writer edits the title cell of a row, the system shall
  start the editor from the stored title, which is empty for an untitled row,
  so the placeholder label is never saved as part of the title.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): rows are plain blocks with
  no row-document `title` property; every cell edits its own stored value
  (`FR-TABLE-028`).*
- **FR-TABLE-015** When a writer presses Escape in a cell editor, the system
  shall close the editor without saving the draft and return focus to the cell.
- **FR-TABLE-016** When a writer commits a cell draft that is not valid for the
  cell's value type, the system shall keep the editor open with the reason
  shown next to the field and shall leave the stored value unchanged.
- **FR-TABLE-017** When a writer commits a cell edit with Enter, the system
  shall close the editor and return focus to that cell.
- **FR-TABLE-018** When a writer presses Tab or Shift+Tab in a cell editor, the
  system shall save the draft and focus the next or previous cell in reading
  order without opening it; from the last or first cell of the table, Tab shall
  move focus out of the table.
- **FR-TABLE-019** When a writer activates a boolean cell with Enter or Space,
  the system shall toggle its value without opening an editor.
- **FR-TABLE-028** When a cell holds no value, including an unset reference,
  user, numeric, text, list, or dictionary value, the system shall show the
  same empty placeholder. A writer's cell that must be linked before it takes
  a value is marked instead (`FR-TABLE-082`).
  *Its clause on cells that must be linked before taking a value is withdrawn
  with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-082`).*
- **FR-TABLE-094** Empty `list`, `dict`, and unset `integer` or `float` table
  cells shall render the same empty placeholder (`—`) as empty scalar cells,
  and new or cleared numeric cells shall store an unset (`null`) value rather
  than `0` so converting an untouched numeric column to text does not store
  `"0"`.
- **FR-TABLE-029** When a writer edits a cell that is the column's own link to
  the row page, the system shall offer the editor of the column's current type,
  starting from the stored value read as that type, so a value entered before
  the column type was changed is saved in the new type the next time the cell
  is edited.
  *Amended with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-104`): applies to
  the row block's cell field for that column rather than a row-page link.*
- **FR-TABLE-030** While such a cell holds a value that cannot be read as the
  column's current type, the system shall mark the cell and say why, and shall
  leave the stored value as it is until the writer replaces it.
  *Amended with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-104`): applies to
  the row block's cell field for that column.*

### Cell editor surface

- **FR-TABLE-033** When a cell editor opens, the system shall show it as a
  raised surface over the cell that is at least as wide as the cell and at
  least wide enough to edit the cell's value type, even when the column is
  narrower, without changing the table's column widths or row heights.
- **FR-TABLE-095** When a cell editor surface widens beyond a narrow wrapped
  cell, the system shall cap its minimum height to a compact floor rather than
  forcing the widened surface to inherit the narrow cell's wrapped height,
  while still growing to fit its content (`FR-TABLE-034`).
- **FR-TABLE-034** The cell editor surface shall grow to show all of its
  content, including every item of a list and every entry of a dictionary,
  shall stay inside the visible viewport, and shall scroll its own content
  when that content is taller than the viewport allows.
- **FR-TABLE-035** While a cell editor is open and the page or the table
  scrolls, the system shall keep the editor surface on its cell for as long as
  the cell is in view.
- **FR-TABLE-039** When a writer turns the wheel over an open cell editor
  surface that has nothing left to scroll in that direction, the system shall
  scroll the page or the table as it would over the cell.
- **FR-TABLE-036** When a writer presses a part of the cell editor surface
  that is not a control, the system shall keep the editor open.
- **FR-TABLE-037** When the editor of a list or dictionary cell opens, the
  system shall place keyboard focus in the field that adds the next item or
  entry of that value, so typing adds one and changes nothing already stored.

- **FR-TABLE-040** When the content of a cell wraps onto more lines than the
  row has room for, the system shall grow the row to show all of it, so no
  cell's content overlaps the rows below.
- **FR-TABLE-047** When a writer makes several edits in an open cell editor
  faster than they can be stored, the system shall apply each edit to the
  result of the one before it and store them in the order they were made, so
  no edit is lost.
- **FR-TABLE-038** When a table cell shows a dictionary value, the system
  shall show each entry as its key followed by its value, wrapping at the
  cell's width, so a narrow column never breaks a value into one character
  per line.

### Rows and columns

- **FR-TABLE-020** When a writer adds a column to a table that already has
  rows, the system shall let the writer type into that column's cell on every
  existing row without first linking the cell by hand.
  *Amended with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-104`): cell values
  live directly on each `row` block keyed by column id; no cell links to a
  row document.*
- **FR-TABLE-021** When a writer saves a column whose name would store its
  values in the same place as another column of the table, including `Name`
  and `Title`, which both show the row title, the system shall keep the column
  dialog open, show the reason on the name field, and leave the table
  unchanged.
  *Amended with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-104`): cell values
  are keyed by column id rather than a row-document property name, so `Name`
  and `Title` no longer collide on a row document's `title` property.*
- **FR-TABLE-022** When a writer presses Enter in the column name field, the
  system shall save the column as the dialog's save button does.
- **FR-TABLE-023** While a page is writable, the system shall show an
  `Add row` control below the last row of a local table that adds a row and
  focuses its first cell.
- **FR-TABLE-096** The local table `Add row` control shall display a visible
  `+ Add row` label, and activating it while a trailing blank draft row
  already exists shall focus and open inline editing on that row's first cell.
- **FR-TABLE-024** When a writer moves a row or a column with the keyboard, the
  system shall keep focus on the control the key was pressed on, at its new
  position.
- **FR-TABLE-025** When a writer saves the column dialog, the system shall move
  focus to that column's header control.
- **FR-TABLE-031** The row reorder grip shall not be a Tab stop; keyboard
  reordering stays available from a focused cell (FR-TABLE-024). A column has
  no reorder grip (FR-TABLE-054).
- **FR-TABLE-032** While a linked cell of a `reference` column is being edited,
  its `Change linked property` control shall be a Tab stop after the cell's own
  fields; it shall not be shown or focusable while the cell is not being
  edited. Other columns have no such control (`FR-TABLE-065`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): rows are plain blocks with
  no row-document cell links; `reference` column cells edit their reference
  value directly through the reference value editor (`FR-TABLE-005`,
  `FR-TABLE-006`).*
- **FR-TABLE-026** When a table's columns do not fit the block's width, the
  system shall keep every column at least wide enough for a short word, keep
  the row tools column at its full width, and let the table scroll sideways
  inside the block.
- **FR-TABLE-085** A local table shall span the full width of the page column
  it sits in, lined up with the text around it, and its `Add row` control
  shall be as wide as the table; a linked table view shall span the same
  width less the bar that marks it as a view.
- **FR-TABLE-086** The row drag handle shall sit in a gutter outside the
  table's right edge, in the page margin and clear of the trailing block caret,
  so it takes no width from the table's columns.
- **FR-TABLE-097** When a local table overflows its block width horizontally,
  the scroll container shall align flush with the `Add row` control below it,
  expose keyboard scrolling (`tabindex="0"`, `role="region"`), and show subtle
  left and right scroll edge indicators whenever columns extend off-screen.
- **FR-TABLE-098** The cell link setup panel shall label its page picker
  `Page` above `Property`, column deletion controls and confirmation shall use
  consistent `Delete column` wording, Tab or Shift+Tab from a list cell editor
  shall advance directly to the cell's link action (when shown) or adjacent
  cell, and read-only or redacted table cells shall not display a clickable
  text-editing cursor.
  *Its cell link setup panel (`Page` above `Property`) and cell link action
  clauses are withdrawn with DR-0060 stage 3 (`FR-TABLE-104`: plain `row`
  blocks retire `TableCellSetupPanel`); `Delete column` wording, single-step
  Tab/Shift+Tab from a list cell editor to the adjacent cell, and the
  non-clickable cursor on read-only cells remain active.*
- **FR-TABLE-099** When a local table has more than 30 rows, rows past the
  initial 30-row fold that are neither focused, being edited, dragged, nor drop
  placeholders shall defer off-screen layout and paint with a remembered
  intrinsic block size (falling back to layout and style containment where
  deferred rendering is unsupported), while leaving the first 30 rows and
  sequential keyboard reachability unaffected.

### Row documents

*Superseded by DR-0060 stage 3 (`FR-TABLE-100`–`109`): table rows are plain
`row` blocks inside their `table` block in the page document, with no separate
row documents and no rows pointing at page documents. `FR-TABLE-006` still
governs `reference`-typed cells.*

- **FR-TABLE-059** When a writer removes a row, the system shall delete the
  row document the table made for it.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-103`,
  `FR-TABLE-104`): a row is a block of the page with no document of its own.*
- **FR-TABLE-093** When a writer removes a local table row, the system shall
  record the removal in the page undo history so undoing from either page text
  or a focused table cell restores the row, its cell bindings, and its
  table-owned row document with all stored cell values intact, and redoing
  removes them again; pressing Ctrl/Cmd+Z or Ctrl/Cmd+Shift+Z on a focused
  table cell shall invoke page undo or redo.
  *Amended with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-103`): undoing a
  row removal restores the `row` block and its cell fields in one atomic page
  update with no separate row document; Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z on a
  focused table cell invoke page undo/redo.*
- **FR-TABLE-060** When a writer removes a row that points at a page of its
  own, or at a row document made for another table, the system shall remove
  only the row and leave that document in place.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): no table row points at a
  page document or another table's row document.*
- **FR-TABLE-061** When a page is duplicated, the system shall copy the row
  documents made for each of its tables, and a row that points at a page of
  its own or at another table's row document shall keep pointing at it.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-109`): a table's
  `column` and `row` blocks belong to the page document and copy with it.*
- **FR-TABLE-062** Withdrawn (2026-12-01): a cell that points at a page of its
  own no longer renders as a reference to that page whatever its column type;
  `FR-TABLE-063`, `FR-TABLE-064`, and `FR-TABLE-068` replace it.
- **FR-TABLE-063** A cell of a column whose type is not `reference` shall not
  render as a link to the page its value is read from.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): rows do not read values
  from separate row documents; only `reference`-typed cells hold and render
  document references (`FR-TABLE-006`).*
- **FR-TABLE-068** A title cell of a column whose type is not `reference`
  shall show the page title as text.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): rows do not point at page
  documents.*
- **FR-TABLE-064** A cell of a `reference` column whose value is read from a
  page of its own shall render as a reference to that page.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): replaced by `FR-TABLE-006`,
  under which a `reference` column's cell stores a reference value directly and
  links to its target subject to access.*
- **FR-TABLE-087** When the connection to the server closes and opens again,
  a table shall keep showing its rows' values and shall not redact them; it
  shall redact a row only when the server drops the row's document
  (`FR-SYNC-040`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-100`, `FR-TABLE-108`): table rows
  are blocks of the page and are never subscribed to or redacted separately
  from their page; `reference`-typed cells still redact or offline-mask their
  targets (`FR-TABLE-006`, `FR-ACCESS-012`).*

### Linking a cell

*Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`): rows are plain blocks holding
typed cell values directly in their fields, with no cell-linking panel or
row-document property bindings. `reference` columns store reference values
directly via `FR-TABLE-005` and `FR-TABLE-006`.*

- **FR-TABLE-065** While a writer edits a cell of a column whose type is not
  `reference` and that is not an unlinked column, the system shall not offer
  `Change linked property` or any other way to link that cell to another page
  or property. An unlinked column follows `FR-TABLE-075` and `FR-TABLE-076`.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`).*
- **FR-TABLE-066** When a writer links a cell of a `reference` column to a
  page or one of its properties, the system shall keep the column's type as
  `reference`.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`).*
- **FR-TABLE-067** When a writer opens a cell of a column whose type is not
  `reference` and that is not an unlinked column, and the cell is not yet
  linked to a property, the system shall
  link it to the row page's property that the column's other cells read, or
  that its name gives as for a new column (`FR-TABLE-020`), and shall then
  handle the cell as any linked cell.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`).*
- **FR-TABLE-069** When a writer opens such a cell and the column has no
  row-page property to link it to, the system shall say why and leave the
  table unchanged.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`).*

### Changing a column type

Product owner's decisions (2026-12-02, amended 2026-12-07 for DR-0060 stage 3):
with plain `row` blocks, a type change offers two choices (`Convert values`
and `Start empty`, no `Unlink rows`), values that cannot be converted become
empty, and the rewrite runs synchronously in one atomic page update and one
page history step (`FR-TABLE-105`).

- **FR-TABLE-070** When a writer changes the type of an existing column in the
  column dialog and at least one of the choices below has something to act on,
  the system shall ask what to do with the column's existing values, offering
  `Convert values`, `Start empty`, and `Unlink rows`, with the first available
  of them, in that order, chosen; it shall apply the choice when the column is
  saved. A new column and an unchanged type ask nothing.
  *Amended with DR-0060 stage 3 (`FR-TABLE-105`): offers `Convert values` and
  `Start empty` only; `Unlink rows` is withdrawn (`FR-TABLE-074`).*
- **FR-TABLE-071** When a writer saves a type change with `Convert values`, the
  system shall rewrite the value that each row document made for the table
  holds for the column as a value of the new type, and shall store the new
  type's empty value where the stored value cannot be read as the new type.
  *Amended with DR-0060 stage 3 (`FR-TABLE-105`): rewrites each `row` block's
  cell field synchronously in one atomic page update.*
- **FR-TABLE-072** The system shall not offer `Convert values` when values of
  the column's old type can never be read as the new type: a list or a
  dictionary to or from any other type, and a reference or a user to or from
  any other type.
- **FR-TABLE-073** When a writer saves a type change with `Start empty`, the
  system shall store the new type's empty value in the column's property of
  every row document made for the table whose cell is not linked to another
  page, adding the property where it is missing, and shall link that row's
  cell to it.
  *Amended with DR-0060 stage 3 (`FR-TABLE-105`): clears or resets the
  column's cell field across every `row` block synchronously in one atomic
  page update with no row-document linking.*
- **FR-TABLE-074** When a writer saves a type change with `Unlink rows`, the
  system shall remove the link of every cell of the column, make it an
  unlinked column, and leave every document's values as they are.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`): plain row
  blocks have no unlinked columns or per-cell document links.*
- **FR-TABLE-075** When a writer opens a cell of an unlinked column that is not
  linked, the system shall open the link panel, offering the row's own page
  first and a new property of the column's type, so the cell is linked before
  it takes a value, whatever the column type.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`).*
- **FR-TABLE-076** While a writer edits a linked cell of an unlinked column,
  the system shall offer `Change linked property`, as for a reference column
  (`FR-TABLE-032`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`).*
- **FR-TABLE-077** When a writer adds a row to a table, the system shall not
  link the new row's cell of an unlinked column.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`).*
- **FR-TABLE-078** When a writer saves `Start empty` on an unlinked column, the
  system shall make it a column like any other again, so later rows are linked
  to their own page (`FR-TABLE-020`, `FR-TABLE-067`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`).*
- **FR-TABLE-079** Converting or starting empty shall not write to a page of
  its own that a row points at, to another page a cell is linked to, or to a
  row's title; those cells keep reading their value as the new type
  (`FR-TABLE-029`, `FR-TABLE-030`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`): no row
  points at a page document or links cells to another page.*
- **FR-TABLE-080** When a choice has nothing to act on (no row document of the
  table holds or can hold the column's property, or no cell of the column is
  linked), the system shall show it unavailable with the reason beside it.
  *Amended with DR-0060 stage 3 (`FR-TABLE-105`): applies to `Convert values`
  and `Start empty` over the table's `row` blocks.*
- **FR-TABLE-081** When a row document cannot be rewritten, because the writer
  cannot write or read it or the write fails, the system shall leave it as it
  is, save the rest, and tell the writer how many rows were not rewritten. A
  document that turns out not to be made for the table is left alone and not
  counted (`FR-TABLE-079`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-105`): conversion rewrites all
  rows synchronously in one atomic page update.*
- **FR-TABLE-082** While a page is writable, a cell that must be linked by hand
  before it takes a value and is not linked (a cell of a reference column or
  of an unlinked column) shall show, without being edited, that it is not
  linked, in text and with a link icon, distinct from the empty placeholder.
  A reader sees the empty placeholder (`FR-TABLE-028`).
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`): no cell
  requires manual document linking before taking a value; empty cells of every
  column show the empty placeholder (`FR-TABLE-028`).*
- **FR-TABLE-083** When a writer links a cell of an unlinked column that is not
  a reference column to a page without choosing one of its properties, the
  system shall leave the cell unlinked and ask for a property.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-104`, `FR-TABLE-105`).*
- **FR-TABLE-084** When a column's type changes again, the change is undone,
  or the column is removed while the row documents of a type change are still
  being rewritten, the system shall stop that rewrite, so the table as it is
  now decides the values; a change that could not be saved shall not stop
  it.
  *Withdrawn with DR-0060 stage 3 (`FR-TABLE-105`): conversion is synchronous
  in one atomic page update.*

### Column header and menu

- **FR-TABLE-049** When a writer presses a column header, or presses Space
  while it has focus, the system shall
  open a menu of that column's actions: edit its name and type, insert a
  column to its left or to its right, move it left or right, reset its width
  while it has one, reset all widths while any column has one, and delete it.
- **FR-TABLE-050** When the menu opens, the system shall move focus into it:
  to its first action when it was opened from the keyboard, and to the menu
  itself otherwise; the Up and Down arrows shall move through the actions and
  wrap at the ends, and Home and End shall move to the first and the last.
- **FR-TABLE-051** When a writer chooses an action from the menu, the system
  shall close the menu and perform the action; moving a column past the
  table's first or last position shall not be offered.
- **FR-TABLE-052** When a writer presses Escape in the menu or activates the
  header again, the system shall close it and return focus to the column
  header; pressing Tab, pressing outside the menu, starting to drag a column,
  or the column being removed by someone else shall close it as well.
- **FR-TABLE-057** When a writer cancels the column dialog, the system shall
  return focus to the control it was opened from; when a writer confirms
  deleting a column, the system shall move focus to the header of the column
  that takes its place.
- **FR-TABLE-053** When a writer presses a column header and drags it, or on
  touch holds it and then drags, the system shall move the column to where it
  is dropped and shall not open the menu.
- **FR-TABLE-054** A column header shall show no reorder grip and no control
  on its border for inserting a column; its right edge shall only resize the
  column.
- **FR-TABLE-111** A writable column header shall display only the column name
  and type with no ellipsis (`⋯`) menu indicator; activating the column header
  button shall remain the trigger for the column actions menu (`FR-TABLE-049`).
- **FR-TABLE-055** A reader's column header shall offer no menu.
- **FR-TABLE-090** When a writer presses Enter while a column header has
  focus, the system shall open the column dialog to edit that column's name
  and type, as the menu's edit action does, and shall not open the menu;
  cancelling or saving the dialog returns focus to the header
  (`FR-TABLE-025`, `FR-TABLE-057`).
- **FR-TABLE-056** When a writer chooses to reset all widths from a column
  menu, the system shall forget every remembered width of that table block,
  so the table sizes its own columns again.

### Column widths

- **FR-TABLE-041** When a reader or writer drags the right edge of a column
  header, the system shall make that column as wide as the pointer drags it,
  between 80 and 960 pixels, and shall leave the widths of the other columns
  as they were.
- **FR-TABLE-042** The system shall remember column widths on the device,
  separately for each local table block and each linked table view, and shall
  apply them when that block is shown again; it shall not store them in the
  page or send them to other members or devices.
- **FR-TABLE-043** When a reader or writer double-clicks the right edge of a
  column header, or presses Alt, Shift, and Home on one of its cells or its
  header, the system shall forget that column's width, so the column takes the
  room the other columns leave.
- **FR-TABLE-044** When a reader or writer presses Alt and Shift with the Left
  or Right arrow on a cell or a column header, the system shall narrow or
  widen that column by one step, remember the result, and announce the new
  width to assistive technology; in a text field and in an open cell editor
  the keys shall keep their own meaning.
- **FR-TABLE-045** While a column edge is being dragged, the system shall not
  start a column reorder, and shall end the drag when its column is removed.
- **FR-TABLE-048** When a reader or writer presses a column edge without
  dragging it, the system shall change no width and shall leave a table that
  sizes its own columns doing so.
- **FR-TABLE-046** When a column is narrower than what its cells hold, the
  system shall wrap the content inside the column, and cut a list item that
  is wider than the column short with an ellipsis, instead of widening the
  column or letting the content cover the next one.

### Keyboard navigation

- **FR-TABLE-027** When a reader or writer presses an arrow key on a cell of a
  local table or a linked table view, the system shall move focus to the
  adjacent cell of that same block, and from its first or last row to the
  neighboring page section, even when another block on the page shows the same
  rows; for a writer of a local table, ArrowUp on the first row goes to the
  column header instead (`FR-TABLE-088`).
- **FR-TABLE-088** When a writer presses ArrowUp without a modifier on a cell
  in the first row of a local table, the system shall move focus to that
  column's header. A reader's column header is no control (`FR-TABLE-055`),
  so for a reader the key leaves the block as `FR-TABLE-027` says.
- **FR-TABLE-089** While a column header of a local table has focus,
  ArrowDown without a modifier shall move focus to that column's cell in the
  first row, or out of the block below as from its last row when the table
  has no rows; ArrowUp shall move focus out of the block to the page section
  above; and ArrowLeft and ArrowRight shall move focus to the header of the
  column beside it, staying put at the first and the last column.
- **FR-TABLE-091** When an arrow key moves focus into a local table from
  above (ArrowDown from the block, the properties table, or the title above
  it, or ArrowRight or ArrowDown from the caret before the table), the system
  shall focus its first column's header for a writer and its first cell for a
  reader; from below it shall focus the last cell, or the last column's
  header when the table has no rows.

### Tables as page blocks (DR-0060 stage 3)

- **FR-TABLE-100** (DR-0060 stage 3) Each local table block of a page shall
  hold its columns as `column` blocks (`name` and `columnType` fields,
  `FR-COLLAB-080`) and its rows as plain `row` blocks (typed cell values in
  fields keyed by column id, `FR-COLLAB-081`) inside that `table` block in
  the page document, ordered by the page's display order and creating no
  separate row documents; adding a new table block (from the block menu or
  `/table`) shall insert the `table` block, its initial `Name` string column,
  and its initial empty row in one atomic page update and one step of the
  page's history.
- **FR-TABLE-101** (DR-0060 stage 3) When two people concurrently edit
  different cells of the same row, add or reorder rows, rename or retype a
  column, or add columns to one table, the system shall preserve every
  non-conflicting change once each device has the other's updates.
- **FR-TABLE-102** (DR-0060 stage 3) When one person removes a row or a
  column while another concurrently edits its cells or fields, the system
  shall keep the removed row or column removed on both devices; removing a
  column whose table remains shall remove that column's cell fields from
  every row of that table in the same update (`FR-COLLAB-083`), and undoing
  that removal shall restore the column and those cell values in one step.
- **FR-TABLE-103** (DR-0060 stage 3) When a writer adds, removes, or reorders
  a row or a column, edits a cell, converts or clears a column's type
  (`FR-TABLE-105`), or removes a table block from the page, the system shall
  record the mutation as one atomic page update and one step of the page's
  history, so undo and redo revert or reapply it (including restoring a
  removed table's columns, rows, and cell values) without reverting
  concurrent edits made by others.
- **FR-TABLE-104** (DR-0060 stage 3) Table rows shall be plain `row` blocks
  only: the system shall offer no way to point a table row at a page document
  or link a cell to another document's property through a row document; a
  `reference`-typed column shall store `{ type: "reference", value: { $ref,
  section?, property? } }` directly in each row's cell field and resolve,
  link, redact, or offline-mask its target subject to the reader's access
  (`FR-TABLE-005`, `FR-TABLE-006`, `FR-ACCESS-012`).
- **FR-TABLE-105** (DR-0060 stage 3) When a writer changes an existing
  column's type and chooses `Convert values` or `Start empty`
  (`FR-TABLE-070`–`073`), the system shall update the column's `columnType`
  and rewrite or clear every row's cell field for that column synchronously
  in one atomic page update (`FR-COLLAB-084`) and one step of the page's
  history, offering no `Unlink rows` choice.
- **FR-TABLE-106** (DR-0060 stage 3) When a page holds a legacy `table` block
  stored before DR-0060 stage 3 (carrying columns, rows, or cell links in
  `block.table`), the system shall not read `block.table` or subscribe to any
  legacy row documents; it shall read only the `column` and `row` blocks
  inside that `table` block (empty if none exist) and leave any legacy row
  documents untouched.
- **FR-TABLE-107** (DR-0060 stage 3, DR-0067) When a `table` block contains a
  child block that is neither a `column` nor a `row`, or a `column` or `row`
  block holds malformed or wrong-typed fields, the system shall ignore foreign
  child blocks without crashing or deleting them, treat missing or
  wrong-typed `column` `name` or `columnType` fields as empty/default, and
  render every valid column and row (`NFR-RELIABILITY-030`).
- **FR-TABLE-108** (DR-0060 stage 3) A table's rows and non-reference cells
  shall follow the access of the page holding the table and shall never be
  subscribed to or redacted separately from that page; only `reference`-typed
  cells shall resolve, redact, or mark their targets not available offline
  according to access to the referenced target (`FR-TABLE-006`,
  `FR-ACCESS-012`).
- **FR-TABLE-109** (DR-0060 stage 3) When a page holding a local table is
  duplicated or when a whole `table` block is copied and pasted, the system
  shall copy the table's columns, rows, and cell values as page blocks with
  zero row documents (sharing link-preview thumbnail blobs referenced by URL
  cells on page duplication, `FR-PROP-071`), so editing the copy leaves the
  original unchanged.
- **FR-TABLE-110** The table row reorder drag handle shall expose its accessible
  name via `aria-label` without a browser-native `title` hover tooltip.

## Out of scope

- The column type list, which belongs to `FR-PROP`.
- The rules that decide whether a value is valid for a type and the wording of
  the reason, which belong to `FR-PROP`; this spec only covers how a cell
  reacts. Cell value rendering and linked view behavior beyond
  reference-valued cells (`FR-TABLE-006`).
- Whether a referenced target whose page the device does not know is hidden as
  redacted or as not available offline, which belongs to `FR-ACCESS-007` and
  `FR-ACCESS-012` in
  [product.spec.md](../../../../../docs/specs/product.spec.md) (DR-0054).

## Acceptance criteria

- `FR-TABLE-087` — `tableData.svelte.test.ts`: a closed connection leaves
  every row shown and no denial remembered, and the server dropping one row's
  document redacts that row alone; verified in the running app by restarting
  the server under an open page with a 200-row table (DR-0053). The same
  file marks a row the device does not know while offline as not available
  offline instead of redacting it (`FR-ACCESS-012`, DR-0054).
- `FR-TABLE-001` — `TableBlock.test.ts` dispatches a drag from a nested
  draggable grip and proves the row handler receives it; `dragImage.test.ts`
  covers the preview helper with a table-row element, `dragPreview.test.ts`
  covers the table-wrapper clone, and `beginTableRowDrag` in `tableRows.svelte.ts`
  passes the dragged `<tr>`; `PropertyValueDisplay.test.ts` covers reference
  and URL links opting out of the native drag source.
- `FR-TABLE-002` — `PageSections.test.ts` renders two tables with the same row
  keys and proves only the drag owner renders the placeholder and the dragging
  row, `TableBlock.test.ts` covers drop forwarding and no-op drops, and
  `pageBlocks.browser.test.ts` proves the text drop cursor is hidden while an
  internal reorder drag is active.
- `FR-TABLE-003` — `TableBlock.test.ts` covers the read-only table having no
  drag sources or drop handlers.
- `FR-TABLE-004` — `TableBlock.test.ts` proves the row keeps its touch hold
  source but is not a browser-native drag source; the gutter grip in
  `PageTableRowActions.svelte` remains the native drag source.
- `FR-TABLE-005` — `tableCells.test.ts` covers a section or property reference
  pasted from HTML and from a typed value.
- `FR-TABLE-006` — `PropertyValueDisplay.test.ts` covers a reference-valued cell
  whose target differs from its source page, as used by local and linked tables.
- `FR-TABLE-007` — `LinkedTableView.test.ts` rerenders the view with a shorter
  source row list and asserts the removed row disappears; `tableData.svelte.ts` refreshes
  each view config from its source stream on every update.
- `FR-TABLE-008` — `PageSections.selection.browser.test.ts` presses inside a
  table widget and asserts the page selection bridge stays non-editable and the
  page editor is not focused; the live app presses a cell twice and enters
  inline editing.
- `FR-TABLE-009` — `ViewTableCell.browser.test.ts` presses a linked view cell
  while the page editor has focus and asserts the cell becomes the active
  element instead.
- `FR-TABLE-010` — `ViewTableCell.browser.test.ts` presses a reference link
  inside a linked view cell twice: the first press only focuses the cell and the
  second follows the reference.
- `FR-TABLE-058` — verified in the running app on the "All features" page as
  the workspace owner: the table view renders no column menu, add-column,
  add-row, row grip, or remove-row control and pressing a cell opens no editor,
  while the local table beside it has all of them. `PageSections.svelte` gives
  `LinkedTableView` display snippets only (`viewTableHeaderSnippet` and
  `viewTableCellSnippet` in `PageBody.svelte`, which render a read-only
  `PageTableColumnHeader.svelte` and `PageViewTableCell.svelte`).
- `FR-TABLE-011` — `ViewTableCell.browser.test.ts` renders a row with a short
  and a tall cell and asserts the short cell matches the row height and receives
  a hit at its bottom edge.
- `FR-TABLE-012` — `virtualSections.hosts.test.ts` creates section node views
  from inside an effect, runs that effect again, and asserts every mounted
  block still follows a state change that only it reads; `LocalTableView.test.ts`
  asserts a row keeps its element when the table is reordered; the live app
  types into the first cell of a new table, presses Enter, and edits again.
- `FR-TABLE-013` — `focusNavigation.browser.test.ts` mounts a cell editor and
  asserts its field is the active element with the caret after its text, and
  that a field without a caret is focused without an error; the live app
  clicks the first cell of a new row and types immediately.
- `FR-TABLE-014` — `tableCells.test.ts` covers the stored title of an untitled
  and a titled row; the live app types into an untitled row's title cell and
  the saved title is exactly the typed text.
- `FR-TABLE-015` — `PropertyValueEditor.test.ts` covers Escape putting the
  stored value back (`FR-PROP-015`); the live app types in a cell, presses
  Escape, and finds the old value, the editor closed, and the cell focused.
- `FR-TABLE-016` — `PropertyValueEditor.test.ts` covers the invalid draft and
  its reason (`FR-PROP-034`); the live app enters `high` in an integer cell,
  `tomorrow` in a date cell, and `example.com` in a URL cell, with Enter, Tab,
  and a click elsewhere, and the editor stays open with the reason each time.
- `FR-TABLE-017` — verified in the running app: Enter in a cell editor leaves
  the cell as the active element.
- `FR-TABLE-018` — `tableCells.test.ts` covers the reading-order target,
  including the row wrap and the table edges; the live app tabs out of a cell
  editor and finds the draft saved and the next cell focused.
- `FR-TABLE-019` — verified in the running app: Space and Enter on a boolean
  cell flip the checkbox, the cell shows a single checkbox, and no error is
  logged.
- `FR-TABLE-020` — `tableCells.test.ts` covers binding a row page to a column;
  the live app adds a column to a table with rows, opens its cell with Enter,
  and types a value without the linking popup appearing.
- `FR-TABLE-021` — `tableCells.test.ts` covers the conflicting-name lookup;
  `TableColumnEditorPanel.browser.test.ts` covers the reason shown on the name
  field; the live app tries ` Status ` and `Title` next to `Status` and `Name`.
- `FR-TABLE-022` — `TableColumnEditorPanel.browser.test.ts` presses Enter in
  the name field and asserts the save callback, and that an empty name does
  not save.
- `FR-TABLE-023` — `TableBlock.test.ts` covers the named control, its callback,
  and its absence on a read-only page; the live app clicks it and the new
  row's first cell has focus.
- `FR-TABLE-024` — verified in the running app: Alt+Up/Down on a cell and
  Alt+Left/Right on a cell keep that cell focused after the move, so repeating
  the key keeps moving in the same direction.
- `FR-TABLE-025` — verified in the running app: after adding or editing a
  column the active element is that column's header button.
- `FR-TABLE-031` — verified in the running app: tabbing through a local table
  visits the column header, `Add column`, each cell, the row's remove button,
  and `Add row`, and never a grip.
- `FR-TABLE-032` — verified in the running app: Tab from the text field of a
  reference column's cell focuses `Change linked property`, and Tab again
  focuses the next cell; a string cell's editor has no such control.
- `FR-TABLE-026` — `TableBlock.browser.test.ts` renders eight columns in a
  narrow block and asserts the column widths and the sideways scroll; the live
  app shows seven columns with a 44px tools column and a reachable
  `Add column` control.
- `FR-TABLE-085`, `FR-TABLE-086` — `TableBlock.browser.test.ts` lays a table
  out in a 600px column with a 40px margin beside it and asserts the table and
  `Add row` span the column and that nothing scrolls sideways; on a desktop
  pointer (the throwaway desktop config described in
  `docs/agents/frontend-browser-testing.md`) it also asserts the row grip sits
  past the table's right edge inside the margin, and on touch, where rows are
  held to drag, that no grip is shown. The running app (desktop pointer,
  demo content) measures the Release tracker table and `Add row` at the page
  column's 664–1328px with the grip at 1327–1353px in the margin, the All
  features table at the column's 656–1320px and its table view from its view
  bar to 1320px, and no sideways scroll of the table or the page.
- `FR-TABLE-027` — `focusNavigation.browser.test.ts` focuses a cell in the
  named block when two blocks contain the same cell key;
  `ViewTableCell.browser.test.ts` covers the arrow keys of a view cell; the
  live app arrows through the demo page's table view and local table, which
  share rows, and each stays in its own block and leaves at its edge.
- `FR-TABLE-033`, `FR-TABLE-034` — `cellEditorSurface.test.ts` covers the
  surface geometry: the minimum width per value type, a narrow cell, a cell at
  the right and bottom edges, and content taller than the viewport;
  `cellEditorSurface.browser.test.ts` opens an editor on a 120px cell inside a
  scrolling table in a 414px viewport and asserts the surface is wider than
  the cell, shows every list item, stays inside the viewport, and leaves the
  column width and row height unchanged; the live app edits a list cell and a
  dictionary cell of a narrow column.
- `FR-TABLE-035` — `cellEditorSurface.browser.test.ts` scrolls the table
  sideways and asserts the surface follows its cell.
- `FR-TABLE-039` — `cellEditorSurface.browser.test.ts` sends a wheel over the
  surface inside a scrolling page and asserts the page scrolled, and that a
  surface with content left to scroll keeps the wheel; the live app wheels
  over an open text cell editor and the page moves.
- `FR-TABLE-036` — verified in the running app: pressing the blank part of an
  open list cell editor leaves the editor open with its draft.
- `FR-TABLE-037` — `focusNavigation.browser.test.ts` mounts a list editor and
  a dictionary editor holding a nested list and asserts focus starts in the
  outer editor's next-item or new-key field; the live app opens a list cell
  and a dictionary cell and types straight away.
- `FR-TABLE-040` — `cellEditorSurface.browser.test.ts` shows a twelve-item
  list in a 120px cell and asserts the row is as tall as the list and that a
  short cell beside it still fills the row (`FR-TABLE-011`); run in Chromium
  by the suite and in Firefox with the throwaway config described in
  `docs/agents/frontend-browser-testing.md`, where the row used to stay one
  line tall.
- `FR-TABLE-047` — `cellEditSaves.test.ts` holds a save back and asserts the
  editor is offered its own latest value, that three quick edits build on each
  other with only the last stored, that a cell keeps its latest value while
  another cell is edited and saved, and that a failed save does not stop the
  next; the cell an edit is stored in is resolved when the edit is made
  (`tableCellSaveTarget` in `tableCells.svelte.ts`), not when its save runs; the live app types
  five list items into a cell without a pause and finds all five stored.
- `FR-TABLE-038` — `cellEditorSurface.browser.test.ts` shows a dictionary in a
  120px cell and asserts each value stays on one line and the cell stays a few
  lines tall; the live app shows the demo table's dictionary column.
- `FR-TABLE-049`–`FR-TABLE-052` — `TableColumnMenu.test.ts` covers the listed
  actions, the width actions appearing only while there is a width, focus on
  the first action for a keyboard open and on the menu for a pointer open, the
  arrow, Home, and End keys, each action being reported, the move actions
  being unavailable at the table's ends, and Escape, Tab, an outside press,
  and focus moving elsewhere asking to close. Closing the menu before an
  action runs, a second press on the header, and a drag closing it are wired
  in `tableColumns.svelte.ts` (`runTableColumnMenuAction`, `toggleTableColumnMenu`,
  `beginTableColumnDrag`) and verified in the running app, which opens the
  menu with the mouse and the keyboard and runs every action in Chromium and
  Firefox.
- `FR-TABLE-088` — `tableCells.svelte.test.ts` presses ArrowUp on a
  first-row cell and expects the column's header focused for a writer, and
  passed over for a reader.
- `FR-TABLE-089`, `FR-TABLE-090` — `tableColumns.svelte.test.ts` presses
  Enter on a header and expects the column dialog for that column with no
  menu (and nothing for a reader, and a held Enter not closing it), walks the
  header row with ArrowLeft and ArrowRight stopping at its ends, presses
  ArrowDown into the column's first cell with no menu, and leaves Shift and
  Ctrl with the arrows alone; the running app checks ArrowUp out of the
  block, Escape back onto the header, and Space and a press opening the menu
  (`FR-TABLE-049`).
- `FR-TABLE-091` — `pageSectionFocus.browser.test.ts` moves into a table
  block from above and below and expects the first header and the last cell,
  the first cell when the table shows no header control, and the last header
  when it has no rows; the running app walks down from the properties table
  onto the Release tracker table's first header.
- `FR-TABLE-057` — verified in the running app: Escape in the column dialog
  opened from the menu focuses the header, and a confirmed delete focuses the
  neighboring header.
- `FR-TABLE-053` — verified in the running app: a header is dragged onto
  another with the mouse in Chromium and Firefox and held then dragged on
  touch, and the column moves without the menu opening; `touchDrag.test.ts`
  and `touchDrag.browser.test.ts` cover the drag paths the header uses
  (`FR-DRAG-001`, `FR-DRAG-005`).
- `FR-TABLE-054`, `FR-TABLE-111` — `PageTableColumnHeader.test.ts` asserts a
  writable column header displays only the column name and type with no
  ellipsis (`⋯`) menu indicator while click/Space still opens the column menu
  and Enter opens the column dialog; `pageBlocks.browser.test.ts` lays out a
  header in an 80px column and asserts its name and type stay contained inside
  it; the live app finds no grip, no ellipsis indicator, and no insert control
  in a header and resizes from the edge.
- `FR-TABLE-055` — `TableBlock.test.ts` covers the read-only table having no
  drag sources; the live app, opened as a guest through the public link,
  shows headers that are plain text with no column menu trigger.
- `FR-TABLE-056` — `TableBlock.browser.test.ts` asks a resized table to reset
  one width and then all of them and asserts the stored widths and the
  automatic layout.
- `FR-TABLE-041` — `columnWidths.test.ts` covers the width limits and the
  table layout for no, some, and all remembered widths;
  `TableBlock.browser.test.ts` drags a column's edge wider and narrower and
  asserts its width and that the other columns keep theirs, for a writer and
  for a reader; the live app drags an edge with the mouse in Chromium and
  Firefox.
- `FR-TABLE-042` — `columnWidths.test.ts` covers the stored value per table,
  pruning of removed columns, and stored values that are not widths;
  `TableBlock.browser.test.ts` shows the same table again with its widths and
  another table without them; `LinkedTableView.test.ts` applies a view's
  remembered widths; `offline.test.ts` drops them with the workspace's other
  caches; the live app reloads the page and finds the widths kept.
- `FR-TABLE-043` — `columnWidths.test.ts` forgets a table with no widths left;
  `TableBlock.browser.test.ts` double-clicks an edge, and presses
  Alt+Shift+Home, and asserts the column's width is no longer stored.
- `FR-TABLE-044` — `TableBlock.browser.test.ts` presses Alt+Shift+Right on a
  header inside an editable page and asserts the wider column, the announced
  width, that Alt+Right is left alone, and that a text field keeps the keys;
  the live app presses the keys on a focused cell in Chromium and Firefox.
- `FR-TABLE-045` — `TableBlock.browser.test.ts` starts a native drag on a
  header while its edge is held and asserts it is cancelled, that the header
  drags again once the edge is released, and that removing the column under a
  held edge ends the drag.
- `FR-TABLE-048` — `TableBlock.browser.test.ts` presses an edge and releases it
  a pixel away and asserts nothing is stored and the table keeps sizing
  itself.
- `FR-TABLE-046` — verified in the running app: a column dragged narrower than
  its header and its values wraps both, keeps each list item on one line, and
  stays at the dragged width.
- `FR-TABLE-028` — `tableCells.test.ts` covers which values count as empty.
- `FR-TABLE-029` — `tableCells.test.ts` covers reading stored values as the
  column type and which cells follow the column; the live app changes a text
  column holding `12` to integer, opens the cell in a number field, and saves
  `13` as a number.
- `FR-TABLE-030` — `tableCells.test.ts` covers the values reported as a
  mismatch; the live app shows `abc` marked in an integer column with its
  reason, refuses `seven`, and clears the mark once `7` is saved.
- `FR-TABLE-059`, `FR-TABLE-060` — verified in the running app
  (`tableRowSource`, `documentParent`, and `removeTableRow` in `tableRows.svelte.ts`):
  a row filled in on a
  table makes a document placed under the page whose `source` is that table's
  block; removing the row moves that document to the trash, and removing a row
  that points at an existing page leaves the page in the sidebar.
- `FR-TABLE-061` — `deepClone.test.ts` clones the row document made for the
  table, leaves shared a page of its own, a row document made for another
  table, and one placed under another page, and plans nothing when a row of
  the page cannot be read.
- `FR-TABLE-063` — `tableCells.test.ts` gives no page link to a field or a
  title of a string, URL, integer, boolean, date, or list column read from a
  page of its own; `staleReferenceRedaction.test.ts` renders such a field in a
  string column as plain text with no link. `PageTableCell.svelte` and
  `PageViewTableCell.svelte` render `tableCellDisplayValueFrom`, and copying a
  cell copies that shown value. The live app shows the demo table's Status,
  Due, and Tags cells, read from pages of their own, without links.
  *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`.)*
- `FR-TABLE-068` — `tableCells.test.ts` shows a title cell outside a reference
  column as its title text (`tableCellDisplayValue`), empty for an untitled
  page; `cellSetup.svelte.test.ts` takes that title from the document list
  until the table has loaded the page, then from the page. The live app turns
  the demo table's Title column into a string column and its cells show plain
  titles. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`;
  `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-064` — `tableCells.test.ts` collects the documents made for a
  table and leaves pages of their own out, and `tableCellReferenceDisplay`
  renders a reference column's field from a page of its own as a reference to
  that page; `cellSetup.svelte.test.ts` keeps a reference column's title cell
  a page reference; `staleReferenceRedaction.test.ts` shows the link once the
  page is confirmed readable. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`,
  replaced by `FR-TABLE-006`; `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-065` — `tableCells.test.ts` treats only `reference` as a linkable
  column type; `cellSetup.svelte.test.ts` opens the link panel for a reference
  column only and refuses a link once the column is no longer a reference
  column. `PageTableCell.svelte` shows `Change linked property` only in a
  reference column; the live app finds it in the Title (reference) cell's
  editor and not in the Status (string) cell's. *(Withdrawn with DR-0060
  stage 3, `FR-TABLE-103`; `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-066` — `cellSetup.svelte.test.ts` links a reference column's cell
  to a text property of another page and the saved table keeps the column a
  reference column. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`;
  `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-067` — `cellSetup.svelte.test.ts` presses Enter on an unlinked
  string cell: the saved table links it to the row page's `Status` property
  without opening the link panel and the cell editor opens; a renamed column
  links to the property its other rows read. *(Withdrawn with DR-0060 stage 3,
  `FR-TABLE-103`; `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-069` — `cellSetup.svelte.test.ts` presses Enter on an unlinked
  cell of a column named `source`: a warning says why and nothing is saved.
  *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`; `cellSetup.svelte.test.ts`
  retired.)*
- `FR-TABLE-070` — `tableCells.test.ts` covers when the choices are asked
  for, their order, and the first available one being chosen
  (`tableColumnTypeChangeChoices`, `tableColumnTypeChangeChosen`);
  `tableColumns.svelte.test.ts` asks only once the type of an existing column
  changes; `TableColumnEditorPanel.browser.test.ts` renders the
  `Existing values` group with its three radios and reports the pick. The
  running app is checked as listed under `FR-TABLE-071`, `FR-TABLE-073`, and
  `FR-TABLE-074`.
- `FR-TABLE-071` — `tableCells.test.ts` covers the converted and emptied
  values (`tableColumnConvertedValue`) and which rows are rewritten;
  `tableColumns.svelte.test.ts` saves a text column holding `12` and `abc` as
  integer and finds `12` and `null` stored (`FR-TABLE-094`). The running app
  does the same with a table on a page.
- `FR-TABLE-072` — `tableCells.test.ts` covers the type pairs that convert and
  those that never do (`tableColumnTypeConvertible`) and the reason shown.
- `FR-TABLE-073` — `tableCells.test.ts` links every row document of the table
  and leaves other cells, and leaves a row not confirmed yet to be linked after
  its rewrite; `tableColumns.svelte.test.ts` stores the empty value in a row
  that had the property and in one that did not, and links a row not read yet
  only once its document turns out to be the table's.
- `FR-TABLE-074` — `tableCells.test.ts` drops every link of the column and
  keeps the others; `tableColumns.svelte.test.ts` finds the column unlinked,
  no document written, and the flag kept when the column is renamed later;
  `pageClipboard.test.ts` keeps the flag through copy and paste. *(Withdrawn
  with DR-0060 stage 3, `FR-TABLE-103`, `FR-TABLE-104`.)*
- `FR-TABLE-075` — `cellSetup.svelte.test.ts` presses Enter on a cell of an
  unlinked integer column: the link panel opens on the row's page, nothing is
  linked for the writer, a new property is offered as an integer, and linking
  keeps the column unlinked. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`,
  `FR-TABLE-104`; `cellSetup.svelte.test.ts` retired.)*
- `FR-TABLE-076` — `tableCells.test.ts` covers which columns are linked by
  hand (`tableColumnLinksByHand`), which `PageTableCell.svelte` uses for
  `Change linked property`; the running app shows the control in an unlinked
  column's linked cell. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-103`,
  `FR-TABLE-104`.)*
- `FR-TABLE-077` — `tableCells.test.ts` leaves a new row's cell of an unlinked
  column unlinked (`tableRowBinding`). *(Withdrawn with DR-0060 stage 3,
  `FR-TABLE-103`, `FR-TABLE-104`.)*
- `FR-TABLE-078` — `tableCells.test.ts` drops the flag on `Start empty` and
  keeps it on `Convert values`. *(Withdrawn with DR-0060 stage 3,
  `FR-TABLE-103`, `FR-TABLE-104`.)*
- `FR-TABLE-079` — `tableCells.test.ts` leaves pages of their own, cells
  reading another page, and title columns out of the rewrite;
  `tableColumns.svelte.test.ts` writes nothing to a document whose own
  `source` no longer names the table. *(Withdrawn with DR-0060 stage 3,
  `FR-TABLE-103`, `FR-TABLE-104`.)*
- `FR-TABLE-080` — `tableCells.test.ts` covers each reason;
  `TableColumnEditorPanel.browser.test.ts` renders an unavailable choice as a
  disabled radio described by its reason.
- `FR-TABLE-081` — `tableColumns.svelte.test.ts` fails one write and finds the
  other rows rewritten and a warning counting only that row, not a document
  that is not the table's, and tries a row whose document had not been read
  yet. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-104`.)*
- `FR-TABLE-082` — `tableCells.test.ts` covers which cells must be linked first
  (`tableCellNeedsLink`), which `PageTableCell.svelte` marks `Not linked` with
  the link icon for a writer; the running app shows the mark on an unlinked
  column's cells and keeps `—` on the empty cells of other columns. *(Withdrawn
  with DR-0060 stage 3, `FR-TABLE-103`, `FR-TABLE-104`.)*
- `FR-TABLE-083` — `cellSetup.svelte.test.ts` refuses to link an unlinked
  integer column's cell to the page alone and still links a reference
  column's cell to it; `TableCellSetupPanel.svelte` labels the action
  `Link property` for such a cell. *(Withdrawn with DR-0060 stage 3,
  `FR-TABLE-103`, `FR-TABLE-104`; `cellSetup.svelte.test.ts` and
  `TableCellSetupPanel.svelte` retired.)*
- `FR-TABLE-084` — `tableColumns.svelte.test.ts` holds a row document back
  while a second type change is saved, while the change is undone, while the
  column is removed, and while a second change fails to save, and finds only
  the later change written, nothing written, nothing written, and the first
  change written. *(Withdrawn with DR-0060 stage 3, `FR-TABLE-105`.)*
- `FR-TABLE-092` — `tableCells.svelte.test.ts` clicks a reference link in an
  unfocused local table cell (focuses the cell and suppresses navigation),
  then clicks the link again while focused (allows navigation without opening
  the cell editor), and verifies `F2` opens inline editing.
- `FR-TABLE-093` — `tableRows.svelte.test.ts` removes a row block, records a
  page history step, undoes to restore the row block and all stored cell
  fields in one page update (amended under DR-0060 stage 3, `FR-TABLE-103`:
  no separate row document), and redoes to remove it again;
  `tableCells.svelte.test.ts` verifies `Ctrl+Z` / `Ctrl+Shift+Z` on a focused
  table cell invokes page undo/redo.
- `FR-TABLE-094` — `tableCells.test.ts` verifies empty `list` and `dict`
  report `tableCellDisplayEmpty === true`, new `integer`/`float` cells store
  `null`, and converting an untouched `integer` cell to `string` yields `""`
  instead of `"0"`; `tableColumns.svelte.test.ts` (`FR-TABLE-105`) verifies
  `Start empty` clears the cell field (absent/`undefined`) and unconvertible
  `Convert values` stores `{ type: 'integer', value: null }`.
- `FR-TABLE-095` — `cellEditorSurface.test.ts` verifies a widened surface over
  a narrow tall wrapped cell (`80×246`) caps `minHeight` to a compact floor
  (`40`) while keeping full cell height when the surface does not widen.
- `FR-TABLE-096` — `TableBlock.test.ts` asserts `.table-add-row` displays
  `+ Add row`; `tableRows.svelte.test.ts` verifies `addTableRow` opens inline
  editing on an existing trailing blank draft row.
- `FR-TABLE-097` — `TableBlock.browser.test.ts` mounts an overflowing wide
  table and verifies `.data-table-wrap` receives `.is-scrollable`,
  `role="region"`, `tabindex="0"`, aligns flush with `.table-add-row`, and
  toggles `.can-scroll-right` / `.can-scroll-left` as the table scrolls.
- `FR-TABLE-098` — `TableColumnEditorPanel.browser.test.ts` and
  `tableColumns.svelte.test.ts` verify consistent `Delete column` /
  `Delete column?` wording; `tableCells.svelte.test.ts` verifies `Tab` and
  `Shift+Tab` in a `.list-editor` cell editor advance in one step;
  `tableCells.test.ts` verifies `glueLeadingIcon` keeps leading emojis
  (including ZWJ sequences, regional flags, skin-tone modifiers, variation
  selectors, and keycaps via `splitTitleEmoji`, DR-0101) joined to the first
  word; `TableBlock.browser.test.ts` checks zero `derived_inert`
  warnings during cell and column editing *(its `TableCellSetupPanel` `Page`
  label and cell link action clauses are withdrawn with DR-0060 stage 3,
  `FR-TABLE-104`)*.
- `FR-TABLE-099` — `TableBlock.browser.test.ts` mounts a 40-row table in
  Chromium and verifies the first 30 rows stay `content-visibility: visible`,
  unfocused rows from row 31 onward apply `content-visibility: auto` and
  `contain-intrinsic-block-size: auto 34px`, focusing or editing a below-the-fold
  row restores `content-visibility: visible` with sequential keyboard
  reachability intact, and the `@supports not (content-visibility: auto)`
  fallback defines `contain: layout style`.
- `FR-TABLE-100`–`FR-TABLE-109` (DR-0060 stage 3) — Stage A core CRDT tests in
  `crates/planrs-crdt/src/tests/tables.rs` (`table_column_blocks_declare_name_and_column_type_and_merge_concurrent_edits`,
  `table_row_blocks_keep_cells_solely_in_fields`,
  `retyping_a_row_block_drops_all_existing_fields`,
  `removing_a_column_block_cleans_sibling_row_cells_and_mentions_atomically`,
  `set_blocks_fields_updates_multiple_blocks_atomically_and_rejects_invalid_writes`,
  `hundred_by_ten_mixed_type_table_scales_with_proportional_updates_and_bounded_growth`;
  `FR-COLLAB-080`–`084`, `NFR-RELIABILITY-042`) and Stage B web tests in
  `web/src/lib/app/page/tableBlocks.test.ts`:
  - `FR-TABLE-100`: `stores columns and plain rows inside the table block with zero row documents and inserts new tables atomically` (plus `tableData.svelte.test.ts`, `tableCells.svelte.test.ts`);
  - `FR-TABLE-101`: `merges concurrent cell, row, and column edits across two devices`;
  - `FR-TABLE-102`: `keeps deleted rows and columns deleted under concurrent edits, cleans sibling row cells atomically, and restores both on undo`;
  - `FR-TABLE-103`: `records one page history step per table mutation and restores a removed table subtree without reverting concurrent edits` (plus `tableRows.svelte.test.ts`);
  - `FR-TABLE-104`, `FR-TABLE-108`: `stores reference cells directly on plain row blocks without creating row documents or per-row redaction` (plus `staleReferenceRedaction.test.ts`, `tableData.svelte.test.ts`);
  - `FR-TABLE-105`: `converts or clears a column synchronously in one atomic page update with single-step undo and no Unlink choice` (plus `tableColumns.svelte.test.ts`, `TableColumnEditorPanel.browser.test.ts`);
  - `FR-TABLE-106`: `leaves legacy block.table unread and creates only child column/row blocks` (plus `blockFields.test.ts`, `deepClone.test.ts`);
  - `FR-TABLE-107`: `ignores foreign child blocks without deleting them and tolerates malformed column/row fields` (plus `blockFields.test.ts`);
  - `FR-TABLE-109`: `copies and pastes a whole table as independent plain blocks with remapped IDs and zero row documents` (plus `pageClipboard.test.ts`, `deepClone.test.ts`, `PageSections.paste.browser.test.ts`, `PageSections.structure.browser.test.ts`);
  - `NFR-RELIABILITY-042`: `reads and edits a 100x10 mixed-type table with proportional single-cell updates and atomic column cleanup`;
  - `FR-TABLE-110`: `PageTableRowActions.svelte` keeps the row drag handle's
    `aria-label` without a native `title` attribute (verified in
    `PageTableRowActions.test.ts`).
  - JS↔WASM CRDT parity in `blocksInside.test.ts` and `pageBlocks.test.ts`, plus Chromium browser verification in `TableBlock.browser.test.ts`, `TableColumnEditorPanel.browser.test.ts`, `ViewTableCell.browser.test.ts`, and `focusNavigation.browser.test.ts`.
