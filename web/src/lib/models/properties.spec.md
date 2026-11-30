# Properties and Typed Values Specification

Status: implemented (2026-11-30)

Registry: [`docs/specs/README.md`](../../../../docs/specs/README.md).

Scope: the typed property model used by page properties, table columns, and
table cells, including how a boolean value is chosen, stored, displayed, and
edited.

Implemented by: `web/src/lib/models/properties.ts`,
`web/src/lib/components/page/PageProperties.svelte`,
`PropertyValueEditor.svelte`, `PropertyValueDisplay.svelte`,
`web/src/lib/components/table/TableColumnEditorPanel.svelte`,
`TableCellSetupPanel.svelte`, `web/src/lib/table/tableCells.ts`, and the table
cell snippets in `web/src/App.svelte`.

Related specs: [product.spec.md](../../../../docs/specs/product.spec.md)
(`FR-DOC`), [TableBlock.spec.md](../components/table/TableBlock.spec.md)
(`FR-TABLE`), and [DR-0002](../../../../docs/design/0002-crdt-document-model.md)
for how typed properties persist in the CRDT document model.

## Context

A page property is a JSON value stored in the document's `properties` map. A
typed value is an object with a `type` and its `value`; lists also carry one
shared `item_type`. The page properties table, table column editors, and table
cell editors all read property types from the same model so a value chosen in one
place renders and edits the same way elsewhere.

Booleans are stored as real JSON booleans rather than strings. Displaying them as
checkboxes keeps the value compact in the page properties table and in table
cells, and lets a writer change the value in one gesture.

## Actors

- **Writer** — a member with write access to the page or the linked document;
  may change property types and toggle boolean values.
- **Reader** — a member without write access; sees the same values but cannot
  change them.

## Definitions

- **Typed value** — `{ "type": "<type>", "value": <value> }`, plus
  `"item_type"` for a list.
- **Boolean type** — the property type stored as `"type": "boolean"` with a
  `true` or `false` value.

## Functional requirements

### Typed property model

- **FR-PROP-001** Each typed property value shall store its type and value in
  the document's property map, and a list shall store one shared item type for
  all of its items.
- **FR-PROP-002** Every surface that offers property types shall include
  `boolean` in its type choices, including the page properties table, table
  column editor, table cell setup, and the list item type selector.

### Boolean display and editing

- **FR-PROP-003** A boolean property value shall display as a checkbox whose
  checked state matches the stored value, in the page properties table and in
  single table cells.
- **FR-PROP-004** When a writer toggles a boolean checkbox in the page
  properties table or a table cell, the system shall store the opposite boolean
  value without opening the text value editor.
- **FR-PROP-005** A reader shall see the same boolean checkbox state with the
  checkbox disabled.
- **FR-PROP-006** A boolean inside a list or dictionary shall also display as a
  checkbox, and that nested checkbox shall not be the control that rewrites the
  enclosing list or dictionary from the display.
- **FR-PROP-007** Changing a property to the boolean type shall start with an
  unchecked value, and adding an unchecked boolean item to a list shall use
  `false`.

### Copy and paste

- **FR-PROP-008** Copying a boolean value shall produce `true` or `false` text,
  and pasting that text into a boolean column shall restore a boolean value
  rather than a string.

### Reference pickers

- **FR-PROP-009** When arrow-key navigation moves the active option in a
  reference picker, the system shall scroll that option into view.
- **FR-PROP-010** The reference picker shall list the page being edited together
  with its reference targets, so a writer can reference a property on that page.

### Page property editing

- **FR-PROP-011** When a writer leaves the new-property row after entering a
  name, the system shall add that property with the selected type and the
  drafted value, and shall not add anything when the name is blank.
- **FR-PROP-012** When a writer leaves an edited property value field, the
  system shall persist the edited value.
- **FR-PROP-013** The new-property row shall not show a separate add control;
  a writer adds the property by leaving the row or pressing Enter.

## Out of scope

- Table row ordering and drag gestures, owned by
  [`TableBlock.spec.md`](../components/table/TableBlock.spec.md) (`FR-TABLE`).
- Reference resolution and access redaction, owned by
  [product.spec.md](../../../../docs/specs/product.spec.md) (`FR-ACCESS`).
- Rich text content inside pages.

## Acceptance criteria

- `FR-PROP-001`–`FR-PROP-002` — `properties.test.ts` asserts `boolean` is
  offered in the shared type options; `tableCells.test.ts` proves a new table
  row binds a boolean column to an unchecked typed property.
- `FR-PROP-003`–`FR-PROP-005` — `PropertyValueDisplay.test.ts` renders checked,
  unchecked, writable, disabled, and linked boolean values;
  `PropertyValueEditor.test.ts` proves the editor toggle emits the opposite
  boolean.
- `FR-PROP-006` — `PropertyValueDisplay.test.ts` keeps list boolean checkboxes
  disabled; `PropertyValueEditor.test.ts` edits boolean list items.
- `FR-PROP-007` — `PropertyValueEditor.test.ts` changes a string property to
  boolean and expects `{ "type": "boolean", "value": false }`;
  `tableCells.test.ts` covers the unchecked default in a new row.
- `FR-PROP-008` — `tableCells.test.ts` covers boolean selection and clipboard
  text and pasting `true`/`false` into a boolean column.
- `FR-PROP-009` — `ReferencePicker.test.ts` moves the active row with
  `activeIndex` and asserts the active option is scrolled into view.
- `FR-PROP-010` — `RichTextEditor.test.ts` opens the reference picker and finds
  a boolean property row in the chosen page's target table; the running app
  lists the current page in the same picker.
- `FR-PROP-011` — `PageBlocks.test.ts` fires a focus loss from the draft row
  with a name and expects the add callback once, and no callback for a blank
  draft.
- `FR-PROP-012` — `PropertyValueEditor.test.ts` blurs a changed value and
  expects the editor to emit the committed value.
- `FR-PROP-013` — `PageBlocks.test.ts` asserts the draft row has no `Add`
  button and that Enter on the name adds the property.

## Open questions

- None.
