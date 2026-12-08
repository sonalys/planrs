# Properties and Typed Values Specification

Status: implemented (2026-12-05)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the typed property model used by page properties, table columns, and
table cells, including how a boolean value is chosen, stored, displayed, and
edited, and how a list or a dictionary value is edited.

Implemented by: `web/src/lib/models/page/properties.ts`,
`web/src/lib/components/properties/PageProperties.svelte`,
`PropertyValueEditor.svelte`, `ListValueEditor.svelte`,
`DictValueEditor.svelte`, `web/src/lib/models/page/compoundValues.ts`,
`PropertyValueDisplay.svelte`, `ReferenceValuePicker.svelte`,
`ReferencePicker.svelte`, `web/src/lib/components/forms/ColorPicker.svelte`,
`ColorField.svelte`, `web/src/lib/models/page/colorSpace.ts`, the arrow-key
stops of the table in `web/src/lib/navigation/pageHeaderFocus.ts` and
`moveFromPageHeader` in `pageSectionFocus.ts`, the
`.page-properties` and colour property rules in `web/src/app.css`,
`web/src/lib/components/table/TableColumnEditorPanel.svelte`,
`web/src/lib/table/tableCells.ts`, and the table
cell components `PageTableCell.svelte` and `PageViewTableCell.svelte` in
`web/src/lib/components/app/`. Page property state and CRDT persistence:
`web/src/lib/app/page/pageProperties.svelte.ts` and
`web/src/lib/app/page/pagePropertyStore.ts`. Link values: `web/src/lib/models/page/link.ts`,
`web/src/lib/components/media/LinkPreviewCard.svelte`, and
`web/src/lib/app/page/linkPreviews.ts`.

Related specs: [product.spec.md](../../../../../docs/specs/product.spec.md)
(`FR-DOC`), [TableBlock.spec.md](../../components/table/TableBlock.spec.md)
(`FR-TABLE`), [LinkBlock.spec.md](../../components/media/LinkBlock.spec.md)
(`FR-LINK`), [link_previews.spec.md](../../../../../src/controller/link_previews.spec.md)
(`FR-UNFURL`), [DR-0002](../../../../../docs/design/0002-crdt-document-model.md)
for how typed properties persist in the CRDT document model, and
[DR-0047](../../../../../docs/design/0047-link-previews.md) for link previews.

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
- **FR-PROP-013** For scalar types, the new-property row shall not show a
  separate add control; a writer adds the property by leaving the row or
  pressing Enter. Compound types (`list` and `dict`) offer an explicit **Add**
  control (`FR-PROP-107`).

- **FR-PROP-014** While a writer is choosing a reference for the new-property
  row, the system shall not add the property; it shall add it with the chosen
  reference once the writer leaves the row.
- **FR-PROP-015** When a writer presses Escape in an edited property value, the
  system shall close the row and keep the stored value.
- **FR-PROP-016** When a writer presses Escape in an edited property name, the
  system shall close the row and keep the stored name.
- **FR-PROP-017** When a writer commits or leaves an edited property value that
  is not valid for its type, the system shall keep the row open, mark the field
  invalid, show the reason beside it, and leave the stored value unchanged; it
  shall not move focus back into the field when the writer leaves it.
- **FR-PROP-018** A property name too long for the name column shall be cut
  short with an ellipsis without displacing the type and value columns, and
  its full text shall be available as the name's tooltip.
- **FR-PROP-019** When a writer opens the reference picker of a property value,
  the system shall move focus to the picker's search field.
- **FR-PROP-020** When Enter saves or Escape cancels an edited property row,
  the system shall move focus to that row's edit control.
- **FR-PROP-021** When a writer dismisses the delete confirmation of a
  property, focus shall return to that row's delete control; when the writer
  confirms it, focus shall move to the new-property name field.
- **FR-PROP-022** When the reference picker of a property value closes while it
  holds focus, the system shall return focus to the control that opened it.
- **FR-PROP-023** When a writer presses Enter in a dictionary's new-key field
  or activates its add control, the system shall add the entry, keep the row
  open, and move focus to the new entry's value field.
- **FR-PROP-024** When a writer presses Enter in a list item of an edited page
  property, the system shall save the item and keep focus in it.
- **FR-PROP-025** When a writer changes a property's type or a list's item
  type, the system shall apply the new type, replacing a value that cannot be
  read as that type with the new type's empty value.
- **FR-PROP-028** When Enter adds a property from the new-property row, the
  system shall move focus to the new-property name field.
- **FR-PROP-029** When a writer presses Enter on the boolean checkbox of the
  new-property row, the system shall add the property.
- **FR-PROP-032** When the new-property draft cannot be added, the system shall
  mark the field at fault invalid and show the reason beside it.
- **FR-PROP-033** When a writer names a property `title` or another name the
  page keeps for itself, the system shall reject it as a reserved name.
- **FR-PROP-034** When a writer leaves an edited property value without
  changing its text, the system shall not write the property.
- **FR-PROP-056** While a field of the page properties table has keyboard
  focus, including a name or value text field, a type or user select, a
  boolean checkbox, a reference value trigger, and a colour picker button,
  the system shall mark that field with a visible focus indicator.
- **FR-PROP-105** When a writer presses Escape while a `<Select>` dropdown
  inside an editing property row is open, the system shall dismiss only the
  select dropdown and shall keep the property row open; pressing Escape once
  the dropdown is closed shall close the row as in `FR-PROP-015`.
- **FR-PROP-106** When a dictionary property holds a nested dictionary or list
  value, the system shall display the nested dictionary entries recursively
  and nested list items as formatted chips rather than coerced object or
  comma-joined text.
- **FR-PROP-107** When the new-property row's type is `list` or `dict`, the
  system shall render an explicit **Add** button in the value cell so a writer
  can create the property directly (focusing the name field if the name is
  blank); for scalar types, the new-property value field shall show a
  type-appropriate placeholder; and when an inline validation error
  (`FR-PROP-032`) already describes a new-property draft problem on the row,
  the system shall not also emit a duplicate error toast.
- **FR-PROP-108** When a reference value picker is hosted inside a list item
  chip that already provides a chip remove control, the system shall omit the
  inner clear-reference control so each chip exposes a single remove control.
- **FR-PROP-109** When the non-modal color picker popover (`ColorField`) opens,
  the system shall not dim the page behind it, shall keep the color-area thumb
  clear of edge clipping at every coordinate including `(0%, 100%)`, and shall
  use consistent US English labels and validation text (`Color`, `no color`,
  `Close color picker`, `Enter a color as #rrggbb`).
- **FR-PROP-110** The property reference value picker shall list all matching
  documents without silently truncating at 8 items, shall preserve the Stage 1
  search query when returning from Stage 2 via Back or Escape, and shall keep
  its search input's focus indicator unclipped inside the picker.
- **FR-PROP-111** On narrow viewports (`<= 560px`), the page properties table
  shall keep the type column wide enough that the type text and `<Select>`
  chevron do not collide, and shall wrap list chips and truncate overflowing
  single-line values with an ellipsis rather than clipping chips mid-word; on
  all viewports, keyboard focus on a property row (`FR-PROP-074`) shall render
  an unbroken outline across the full row including its trailing action cell.

### Arrow keys in the page properties table

The rows of the expanded page properties table sit between the page title
and the page's first block, and the arrow keys move through them as they
move through the page's lines (`FR-SECTION-108`, `FR-SECTION-109`). For a
writer, the new-property row is the table's last row, which the arrow keys
reach in its name field. While the table is collapsed, the arrow keys pass
over it.

- **FR-PROP-072** When a member presses ArrowDown or ArrowUp without a
  modifier while a property row of the expanded page properties table or
  that row's edit control has focus, the system shall move keyboard focus to
  the next or the previous row of the table.
- **FR-PROP-078** When the arrow keys move focus to a row of the page
  properties table, the system shall bring that row fully into view, below
  the top bar that lies over the page.
- **FR-PROP-073** When a member presses ArrowUp on the first row of the page
  properties table, the system shall move focus to the page title, and when
  a member presses ArrowDown on its last row, to the page's first block.
- **FR-PROP-074** While a property row itself has keyboard focus, the system
  shall mark the whole row with a visible focus indicator.
- **FR-PROP-075** When a writer presses Enter while a property row itself has
  keyboard focus, the system shall open that row for editing with focus in
  its value, as a press on the value does.
- **FR-PROP-076** While a property row is open for editing, ArrowUp and
  ArrowDown in its name, type, and value fields shall keep the behavior those
  fields have and shall not move focus to another row.
- **FR-PROP-077** When a member presses ArrowUp or ArrowDown without a
  modifier in the name field or a text value field of the new-property row
  with no text selected, or on its boolean checkbox, the system shall move
  focus to the row above or to the page's first block, as from any other
  row; the type select, a date field, and the colour and reference controls
  of that row shall keep their own arrow keys.
- **FR-PROP-079** While a property row is open for editing, a press on the
  blank space of that row shall keep it open.

### List and dictionary editing

These requirements describe a proof of concept that replaces the stacked
one-field-per-line editors; see the open questions.

- **FR-PROP-035** A list whose items are text, numbers, dates, URLs, or
  coordinates shall be edited as a wrapping row of item fields, each sized to
  its text, followed by one field for the next item.
- **FR-PROP-036** When a writer presses Enter in the next-item field or
  activates the add control with a draft in it, the system shall append the
  draft as an item and keep focus in the emptied next-item field; a draft that
  is not valid for the item type shall stay in the field, marked invalid, with
  the reason shown.
- **FR-PROP-037** When a writer pastes text of several lines into the
  next-item field, the system shall append one item per non-blank line, and
  shall append nothing and show the reason when a line is not valid for the
  item type.
- **FR-PROP-038** When a writer leaves the next-item field with a draft in it,
  the system shall append the draft as an item.
- **FR-PROP-039** When a writer clears a list item's text and commits or leaves
  it, or presses Backspace in an item that is already empty, the system shall
  remove that item and keep focus in the list.
- **FR-PROP-040** When a writer presses Backspace in the empty next-item field,
  or the Left or Right arrow at the matching end of an item field's text, the
  system shall move focus to the neighboring item field without changing any
  item.
- **FR-PROP-041** When a writer presses Alt with the Left or Right arrow in a
  list item, the system shall move that item one position and keep focus on
  it; where those keys move the caret by a word, it shall move the item only
  once the caret is at that end of the item's text.
- **FR-PROP-047** When a writer presses Enter in the empty next-item field of
  a list or the empty new-key field of a dictionary, the system shall finish
  editing the value as Enter does in a text value.
- **FR-PROP-042** A dictionary shall be edited as one row per entry holding its
  key, its value type, and its value, with the value moving below the key when
  the row is too narrow for both.
- **FR-PROP-043** When a writer changes an entry's key and commits or leaves
  it, the system shall rename the entry once, keeping its value and its
  position; a blank key, one that another entry already uses, or one a
  dictionary cannot hold shall leave the entry unchanged, mark the field
  invalid, and show the reason.
- **FR-PROP-044** When a writer presses Enter in the value field of a
  dictionary entry, the system shall save the value and move focus to the
  new-key field.
- **FR-PROP-045** When a writer pastes several `key: value` lines into the
  new-key field, the system shall add one text entry per line, and shall add
  nothing and show the reason when a key is blank, repeated, or already used.
- **FR-PROP-046** When a writer changes the value type of a dictionary entry,
  the system shall apply the new type, keeping a value that can be read as
  that type and otherwise starting from the type's empty value.

### Stored values (proposed, DR-0068)

These requirements are proposed. When they are accepted, `FR-PROP-001`
stores a list's item type in the property and its items one by one
(`FR-COLLAB-047`), the Context and the typed-value definition say so, and
`FR-PROP-043`'s rename is the one `FR-PROP-082` describes.

- **FR-PROP-080** (proposed, DR-0068) When two people add, change, or
  remove different items of one list or dictionary value at the same time,
  the system shall keep every one of those changes once each device has the
  other's.
- **FR-PROP-081** (proposed, DR-0068) When a writer moves a list item, the
  system shall change only the item's place, so a change another person
  makes to that item at the same time stays.
- **FR-PROP-082** (proposed, DR-0068) When a writer renames a dictionary
  key, the system shall write the entry under the new key, at the old
  key's place and with its value, and remove the old key, in one update.
- **FR-PROP-083** (proposed, DR-0068) When a writer saves a list or
  dictionary value from the property editor, the system shall write only
  the items that changed, and nothing when none did.
- **FR-PROP-084** (proposed, DR-0068) A list or dictionary value shall read
  as its whole value, in its order, wherever it is shown or read (the
  properties table, table cells, views, references, automations, the page
  listing), the same as a value stored whole.
- **FR-PROP-085** Withdrawn (2026-12-04), before acceptance: no list or dictionary is stored whole
  under a property id (DR-0068 (e)).
- **FR-PROP-087** Withdrawn (2026-12-04), before acceptance: with no value stored whole under a
  property id there is nothing to split (DR-0068 (e)).
- **FR-PROP-086** (proposed, DR-0068) A text property shall hold plain text:
  the system shall show a stored text value as its characters, markup
  included, and never parse it.

### Properties by id (DR-0068)

These requirements were accepted with DR-0068's package 6a-3c (2026-12-05),
except the two that read a reference by id (`FR-PROP-093`, `FR-PROP-096`),
which stay proposed until package 6a-4. They hold for documents of content
type `page` that hold no `source`. The requirements of this spec that name
a page's property by its name read it by its id and show its name: the
properties table renames, creates, edits, and removes a page's properties
by id (`FR-PROP-102`–`FR-PROP-104`).

- **FR-PROP-088** (DR-0068) When a writer renames a property, the
  system shall change only its name, so its value and its id stay, and a
  change another person makes to its value at the same time stays too.
  That the references to it follow it is `FR-PROP-093`, held for package
  6a-4.
- **FR-PROP-089** (DR-0068) When two people add a property of the
  same name to one page at the same time, the system shall keep one
  property once each device has the other's.
- **FR-PROP-090** (DR-0068) When a writer adds a property under a
  name that a property of the page, on the writer's device, was created
  with and has since been renamed from, the system shall add a new property
  and leave the renamed one unchanged.
- **FR-PROP-091** (DR-0068) The system shall keep a page's system
  keys (`title`, `folder`, `parent`, `content_type`, `source`, `path`)
  under their reserved names and never give them an id.
- **FR-PROP-092** (DR-0068) When a page is duplicated, the copy's
  properties shall keep the original's ids and names.
- **FR-PROP-093** (proposed, DR-0068, package 6a-4) A reference to a
  property, or to a value inside a dictionary property, shall follow the
  property through renames (`FR-PROP-088`).
- **FR-PROP-094** (DR-0068) Where properties are read by name
  (the page listing's properties column on the server, the offline GraphQL
  store), a name that several user properties of one page carry shall read
  as the one with the smallest claimed creation time, the others after it
  and ties by id, the same on every device.
- **FR-PROP-095** (DR-0068) A user property of a page stored
  under its name before properties had ids shall not be read.
- **FR-PROP-096** (proposed, DR-0068, package 6a-4) A reference to a
  property shall read as missing when the page holds no property read
  under its id, or the property's value holds nothing at the reference's
  path, also after a property of the removed one's name is added
  (`FR-PROP-098`).
- **FR-PROP-097** (DR-0068) A page's system keys shall read as
  they did before properties had ids.
- **FR-PROP-098** (DR-0068) When a writer adds a property under
  the name of a property removed from the page, the system shall add a new
  property, with an id of its own. That references to the removed one stay
  missing is `FR-PROP-096`, held for package 6a-4.
- **FR-PROP-099** (DR-0068) Where properties are read by name,
  a page's system keys shall keep their names, and a user property named
  like a system key shall be left out.
- **FR-PROP-100** (DR-0068) When a writer creates or renames a
  property, the system shall refuse an empty name, a reserved name, and a
  name a property of the page already shows.
- **FR-PROP-102** (DR-0068) The page properties table shall list a
  page's properties oldest first: by the time each was created, one with
  none after every one with one, and ties by id.
- **FR-PROP-103** (DR-0068) A property of a page whose name is empty shall
  be shown and named, on its row, its controls, and its delete
  confirmation, as "Unnamed property", never by its id, numbered from the
  second such property in the table's order ("Unnamed property 2"), and a
  writer shall be able to rename it; leaving its emptied name field
  unchanged shall leave it unnamed.
- **FR-PROP-104** (DR-0068) When a writer presses Enter in a field of the
  page properties table to confirm an input method's composition, the
  system shall neither add, save, nor rename a property.
- **FR-PROP-101** (DR-0068) The properties of a document that is part of
  a page (of content type `page` and holding a `source`: a table row, a
  canvas object), and of a document whose content type is not `page` (an
  entry page, a blob document), shall stay keyed by their names.

### Value validation

- **FR-PROP-026** A date value shall be accepted only when it is a `YYYY-MM-DD`
  date that exists on the calendar, on every surface that edits a date.
- **FR-PROP-030** A URL value that cannot be read as an `http` or `https`
  address shall be rejected with the application's own message on every
  surface that edits a URL. The address is the link's `href`
  (`FR-PROP-064`).
- **FR-PROP-031** An integer value outside the range that can be stored
  exactly shall be rejected instead of being saved as a different number.

### User display

- **FR-PROP-027** A user property with no user shall display the empty-value
  marker rather than a user mention.

### Colour values

- **FR-PROP-048** Every surface that offers property types shall include
  `color` in its type choices, including the page properties table, table
  column editor, table cell setup, and the list item type selector.
- **FR-PROP-049** A colour value shall be accepted when it is a hex colour
  written as `#rgb`, `#rgba`, `#rrggbb`, or `#rrggbbaa` in either case, the
  keyword `transparent`, or empty for no colour, and shall be stored in
  lowercase without surrounding space as
  `{ "type": "color", "value": "<string>" }`.
- **FR-PROP-050** A colour value that is not one of the accepted forms shall
  be rejected with the application's own message on every surface that edits
  a colour, and nothing shall be saved.
- **FR-PROP-051** A colour value shall display as a swatch of the colour
  followed by its text, with `transparent` shown as a checkerboard swatch; the
  swatch shall be hidden from assistive technology, an empty colour shall
  display the empty-value marker, and stored text that is not a colour shall
  display without a swatch.
- **FR-PROP-052** When a writer edits a colour in the page properties table
  or a dictionary value, the system shall show the colour as a circle, with
  `transparent` as a checkerboard and no colour as an empty ring, followed by
  a colour picker button whose name includes the stored colour; a reader
  shall see the button disabled.
- **FR-PROP-053** When a writer picks a custom colour by dragging in the
  colour picker's colour area or hue slider, or in a native colour control
  where the picker shows one, the system shall save the colour once, when the
  pointer is released, and not while it is still moving; a key that moves the
  colour area or the hue slider shall save once, when it is let go.
- **FR-PROP-054** When a writer types a colour in the colour picker's hex
  field and presses Enter or leaves the field, the system shall save an
  accepted colour once, save no colour for empty text, and keep text that is
  not a colour in the field, marked invalid with the reason shown, without
  saving it; Escape shall put the stored colour back.
- **FR-PROP-055** The colours of a list shall be typed as text items, each
  held to the same accepted forms as a colour property.
- **FR-PROP-057** When a writer chooses the colour type in the new-property
  row, the system shall offer the same colour circle and picker button for
  the drafted value, and shall add the property with the colour chosen in it.
- **FR-PROP-058** When Enter in the hex field of the new-property row's
  colour popup saves a colour, the system shall add the property as Enter
  does in a text value field.
- **FR-PROP-059** When a writer presses the colour picker button, the system
  shall open a popup beside it holding the preset swatches, including a
  `transparent` choice, that each save their colour when pressed and show
  which one is the stored colour; a colour area of saturation and brightness
  with a hue slider; and the hex field.
- **FR-PROP-060** When the colour popup opens, the system shall move focus to
  its hex field with the text selected, or on a touch screen to the stored
  colour's swatch.
- **FR-PROP-061** When a writer presses a preset swatch, or presses Enter in
  the hex field with a colour, the system shall save the colour, close the
  popup, and return focus to the colour picker button; where Enter also
  finishes the edit around the field, as in a property row (`FR-PROP-020`)
  or the new-property row (`FR-PROP-028`), focus shall go where that edit
  puts it.
- **FR-PROP-062** When a writer presses Escape while the colour popup is
  open, wherever focus is in the colour field, the system shall close the
  popup without saving text left in its hex field, and shall not also close
  the property row, table cell editor, or canvas panel around it; a press
  outside the popup shall close it too, and closing it in any way shall drop
  text in the hex field that is not a colour, keeping the stored colour.
- **FR-PROP-063** When a writer edits a colour in a table cell editor or the
  canvas value editor, which are already raised panels, the system shall show
  the whole colour picker in that editor without a circle and popup; a table
  cell editor shall start with focus in its hex field.

### Link values

- **FR-PROP-064** A `url` value shall be stored as
  `{ "type": "url", "value": <link> }`, where the link is
  `{ "href", "display"?, "preview"? }` (DR-0047): `href` is an absolute `http`
  or `https` URL, `display` is `compact` (the default) or `preview`, and
  `preview` is `{ "title", "description"?, "site"?, "image"?: { "blob" } }`.
  An empty `url` value shall be `null`. A list or dictionary item of type
  `url` shall hold the same link object. A stored value of any other shape
  shall display and edit as an empty value.
- **FR-PROP-065** A compact link shall display as a link whose text is the
  preview's title when there is one and the `href` otherwise, opening the
  `href` in a new tab without a referrer or an opener.
- **FR-PROP-066** A link whose display is `preview` and that has a preview
  shall display, in the page properties table and in table cells, as the same
  card as a link block (`FR-LINK-010`–`FR-LINK-013`), in the side layout
  (`FR-LINK-016`, `FR-LINK-019`); without a preview it shall display as a
  compact link.
- **FR-PROP-067** When a writer edits a `url` value in the page properties
  table or a table cell editor, the editor shall offer a **Show preview**
  toggle that reports whether it is on and switches the stored `display`
  between `compact` and `preview` without changing the `href` or the preview.
- **FR-PROP-068** When a writer saves a `url` value of a page property or a
  table cell whose `href` is new, the system shall store it without a preview
  at once, then ask for its preview with the document holding the value as
  `document` (`FR-UNFURL-001`), and store the answered preview only while the
  stored value still has that `href`. Without a connection, or when the server
  answers anything but `200`, the value shall stay without a preview and no
  error shall be shown. Saving an unchanged `href` shall keep the stored
  preview. When the value has moved to another name by then (a rename), the
  answer shall be dropped and the value stays without a preview.
- **FR-PROP-069** List and dictionary items of type `url` shall not ask for
  previews and shall display as compact links.
- **FR-PROP-070** Copying a `url` value shall copy its `href` as text and a
  link to it as HTML; pasting a `url` value copied from planrs into a table
  cell shall keep its display and preview. When the pasted preview has an
  image and the cell's document is another document, that document shall be
  added as a referrer of the image's blob (`FR-BLOB-015`).
- **FR-PROP-071** After a page is duplicated, each copied document shall be
  added as a referrer of the thumbnail blob of every `url` value and `url`
  list item in its properties (`FR-BLOB-015`), with the same warning as images
  when that fails (`FR-IMAGE-023`).

## Out of scope

- Table row ordering and drag gestures, owned by
  [`TableBlock.spec.md`](../../components/table/TableBlock.spec.md) (`FR-TABLE`).
- Reference resolution and access redaction, owned by
  [product.spec.md](../../../../../docs/specs/product.spec.md) (`FR-ACCESS`),
  including a reference value whose target is not available offline, which
  shows as such and not as redacted (`FR-ACCESS-012`, DR-0054).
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
- `FR-PROP-014` — `PageBlocks.test.ts` loses focus to nowhere inside the draft
  row and chooses a reference through the picker, expecting no add until the
  row is left and then one add carrying the chosen reference.
- `FR-PROP-015`, `FR-PROP-034` — `PropertyValueEditor.test.ts` presses Escape
  on a changed value and blurs an unchanged one, expecting no emitted value;
  `PageBlocks.test.ts` closes an edited row with Escape and finds the old value.
- `FR-PROP-016` — `PageBlocks.test.ts` presses Escape on a changed name and
  expects the following focus loss to rename to the unchanged name.
- `FR-PROP-017` — `PropertyValueEditor.test.ts` commits `abc` to an integer and
  expects the alert, `aria-invalid`, and no emitted value; `PageBlocks.test.ts`
  leaves the row and expects it still open with the message, the draft, and
  focus left where the writer put it.
- `FR-PROP-018` — `PageBlocks.test.ts` asserts the name's `title`;
  `propertyTable.browser.test.ts` lays out a 120-character name and expects the
  name cell to clip it while the value cell stays inside the table.
- `FR-PROP-019`, `FR-PROP-021`, `FR-PROP-022` — checked in the running app:
  opening the picker focuses its search field, closing it focuses its trigger,
  and the delete confirmation returns focus to the delete control or moves it
  to the new-property name field.
- `FR-PROP-020` — `PropertyValueEditor.test.ts` expects one emitted value and
  the done callback on Enter; `PageBlocks.test.ts` expects focus on the row's
  edit button after Enter and after Escape.
- `FR-PROP-023`, `FR-PROP-024` — `PropertyValueEditor.test.ts` adds a
  dictionary entry with Enter and with the add control and follows focus to the
  new value field, and saves a list item on Enter with focus kept in it.
- `FR-PROP-035`–`FR-PROP-041`, `FR-PROP-047` — `compoundValues.test.ts` covers splitting
  pasted lines, parsing them as the item type, and moving an item;
  `ListValueEditor.test.ts` adds an item with Enter and with the add control,
  keeps an invalid draft with its reason, pastes three lines, appends the draft
  when the field is left, removes a cleared item and an empty item on
  Backspace (once, with focus kept in the list, also when the save takes a
  round trip), moves focus with Backspace and the arrows, reorders with
  Alt+arrow (leaving the keys to move by a word where they do), keeps the
  reason of a refused item while another is saved, and reports done on Enter
  in the empty field; `ListValueEditor.browser.test.ts` lays the items out in a 300px
  container and expects them to wrap inside it, each field sized to its text.
- `FR-PROP-042`–`FR-PROP-046` — `compoundValues.test.ts` covers renaming a key
  in place, the key problems (own entries only, and the prototype name),
  reading `key: value` lines, and converting a value to another type;
  `DictValueEditor.test.ts` renames an entry with Tab and, once, with Enter,
  refuses a blank and a duplicate key, moves focus to the new-key field on
  Enter in a value, reports done on Enter in the empty new-key field
  (`FR-PROP-047`), pastes `key: value` lines, and changes an entry's type;
  `DictValueEditor.browser.test.ts` expects the value beside its key in a wide
  container and below it in a 280px one.
- `FR-PROP-025` — `PropertyValueEditor.test.ts` changes a list of `7` and
  `alpha` to integers and expects `7` and the integer default; the property
  type change in `pageProperties.svelte.ts` (`propertyValueFor`) is checked in the running
  app.
- `FR-PROP-026`, `FR-PROP-030`, `FR-PROP-031` — `properties.test.ts` covers the
  shared parser; `PropertyValueEditor.test.ts` expects the same messages in the
  editor.
- `FR-PROP-027` — `PropertyValueDisplay.test.ts` renders a user property with
  no user and expects the empty marker and no mention button.
- `FR-PROP-028`, `FR-PROP-029` — `PageBlocks.test.ts` adds with Enter from the
  value field and from the boolean checkbox and expects focus in the name
  field.
- `FR-PROP-032`, `FR-PROP-033` — `properties.test.ts` covers
  `newPropertyProblem`; `PageBlocks.test.ts` expects `aria-invalid` and the
  described message on the name and value fields.
- `FR-PROP-048` — `properties.test.ts` asserts `color` is offered in the
  shared type options and the list item type options and that a new table
  cell of a colour column starts empty; `PropertyValueEditor.test.ts` changes
  a string property to `color`.
- `FR-PROP-049`, `FR-PROP-050` — `properties.test.ts` covers `isColorValue`,
  `normalizeColor`, the shared parser, and `newPropertyProblem`;
  `PropertyValueEditor.test.ts` expects the same message in the editor.
- `FR-PROP-051` — `PropertyValueDisplay.test.ts` expects an `aria-hidden`
  swatch before the text for a hex colour, `transparent`, and list items, and
  no swatch for an empty value or text that is not a colour.
- `FR-PROP-052` — `ColorField.browser.test.ts` expects a circle of the
  colour with an `aria-hidden` swatch, a button named with the colour, an
  empty ring for no colour, and a disabled button for a reader;
  `PropertyValueEditor.test.ts` expects the button rather than the picker and
  disables it read-only.
- `FR-PROP-053` — `colorSpace.test.ts` covers reading and writing hex and the
  HSV conversions; `ColorPicker.test.ts` moves the colour area with the
  arrow, paging, Home, and End keys and saves once on key release, saves the
  hue on `change` and not on `input`, saves a hue moved by a held key once on
  release, keeps a stored alpha and a grey's hue, and still saves the native
  control once it settles; `ColorField.browser.test.ts` drags in the colour
  area and expects one save, on release.
- `FR-PROP-054` — `ColorPicker.test.ts` types valid, empty, and invalid hex
  text; `ColorField.browser.test.ts` keeps `red` in the open popup with the
  reason as its description; `PropertyValueEditor.test.ts` does the same for
  the picker shown in place.
- `FR-PROP-056` — `propertyTable.browser.test.ts` focuses the name field and
  tabs to the type select and expects a solid ring that leaves the border
  alone; the boolean checkbox, the reference trigger, and the colour button
  were checked in the running app.
- `FR-PROP-072`–`FR-PROP-076` — `propertyTable.browser.test.ts` renders the
  title, the table, and a first block, and with real keys walks from the
  title through each row and the new-property name field into the block and
  back to the title, expects a row to be no Tab stop and to show a solid
  focus ring, opens a focused row with Enter with focus in its value, keeps
  ArrowUp and ArrowDown in that value, closes it with Escape and moves on
  from its edit control, and takes a reader from the last property row
  (Enter opens nothing) into the block; `pageSectionFocus.browser.test.ts`
  walks the stops in `pageHeaderStops` (`pageHeaderFocus.ts`) both ways.
- `FR-PROP-077` — `propertyTable.browser.test.ts` presses ArrowUp and
  ArrowDown in the new-property row's text value field and boolean checkbox
  and expects the last property row and the first block, keeps them while
  text is selected in the value, and keeps them in the type select and a
  date value field.
- `FR-PROP-075` — `propertyTable.browser.test.ts` also expects the row to
  name Enter as its shortcut (`aria-keyshortcuts`) and Ctrl+Enter to open
  nothing.
- `FR-PROP-078` — `scroll-margin-top` on the rows and the title in `app.css`;
  verified in the running app (Chromium): ArrowUp from a heading at the top
  of the page view brings each row in below the 44px top bar.
- `FR-PROP-079` — `propertyTable.browser.test.ts` presses the padding of an
  open row's type cell and expects focus to stay in the row, which
  `handlePropertyRowFocusOut` (`pageProperties.svelte.ts`) takes as staying.
- `FR-PROP-057`, `FR-PROP-058` — `propertyTable.browser.test.ts` chooses
  `color` in the new-property row, opens the popup, enters `#1971C2`, and
  expects the property added as `#1971c2` with focus in the name field;
  `PageBlocks.test.ts` expects a refused drafted colour to describe the
  colour button (`FR-PROP-032`).
- `FR-PROP-059`–`FR-PROP-062` — `ColorField.browser.test.ts` opens the popup
  and finds the presets, `transparent`, the colour area, the hue slider, and
  the hex field focused with its text selected (the stored swatch on a touch
  screen); saves a preset and a typed colour, each closing the popup with
  focus back on the button, as the close button does; closes on Escape,
  saving nothing and keeping the key from the element around it, also with
  focus on the button, and on a press outside; and places the popup by
  script, with focus in the hex field, where CSS cannot tether it;
  `propertyTable.browser.test.ts` enters a colour in a property row's popup
  and expects the row closed with focus on its edit control (`FR-PROP-061`).
- `FR-PROP-063` — `PropertyValueEditor.test.ts` shows the expanded picker in
  place with `colorInline`; `CanvasBlock.test.ts` finds the hex field in the
  canvas value editor; `focusNavigation.browser.test.ts` starts a cell editor
  in the hex field past the hue slider; `cellEditorSurface.test.ts` gives a
  colour cell a wider editor.
- `FR-PROP-055` — `properties.test.ts` parses colour list items;
  `PropertyValueEditor.test.ts` expects text fields for a list of colours.
- `FR-PROP-064` — `link.test.ts` validates link values and previews;
  `properties.test.ts` parses a URL into `{ href }`, an empty URL into `null`,
  edits a link as its `href` and any other shape as empty, and reads list
  items; `compoundValues.test.ts` converts to and from `url`;
  `tableCells.test.ts` pastes text as a link, reads an HTML link only for a
  `url` column, and shows a value that is not a link as empty;
  `PropertyValueDisplay.test.ts` shows such a value as the empty marker;
  `PropertyValueEditor.test.ts` saves an emptied link as `null`;
  `demoWorkspace.test.ts` seeds every `url` value as a link with an absolute
  `href`.
- `FR-PROP-065`, `FR-PROP-066`, `FR-PROP-069` — `PropertyValueDisplay.test.ts`
  renders a compact link with and without a title, a preview card, a preview
  display without a preview, the loading card, compact links where cards do
  not fit, and compact list and dictionary items. How a card fits a property
  row and a narrow table cell is checked in the running app.
- `FR-PROP-067` — `PropertyValueEditor.test.ts` presses **Show preview** and
  expects the same `href` and preview with the other display, `aria-pressed`
  to follow it, the toggle only where it is asked for and disabled for a
  reader, and a display chosen before a link is entered.
- `FR-PROP-068` — `linkPreviews.test.ts` stores an answered preview only while
  the value is still a link with that `href`, keeps the value without a
  preview when the server has none, offline, or the write fails, and keeps
  the loading state until the preview is stored; `properties.test.ts` and
  `PropertyValueEditor.test.ts` keep the stored preview for the same `href`;
  `pageProperties.svelte.test.ts` and `tableCells.svelte.test.ts` ask for a
  preview after saving a new `href` and store it, ask for nothing after
  saving the same `href`, and store nothing once the value holds another
  `href`; `pageProperties.svelte.test.ts` also asks for nothing after a
  rename and stores the preview after the writer has left the page.
- `FR-PROP-071` — `linkPreviews.test.ts` lists the thumbnails of `url`
  values and `url` list items and nothing else; `duplicate.ts` shares them
  with each copy, checked in the running app.
- `FR-PROP-070` — `tableCells.test.ts` and `properties.test.ts` copy a link's
  `href` as text and a link named by its title as HTML, and paste a copied
  link with its display and preview; `tableCells.svelte.test.ts` pastes a
  copied link into a cell, adds the row's page as a referrer of its image,
  and asks for no new preview; `linkPreviews.test.ts` adds each reference once
  and reports one that fails.
- `FR-PROP-080`–`FR-PROP-084`, `FR-PROP-086` (proposed, DR-0068) — tests to come with the
  record's package 6: in `crates/planrs-crdt/src/lib.rs`, two copies that add, change, and
  remove different items of one list and of one dictionary, and that move
  an item while the other changes it, hold every change once merged
  (`FR-PROP-080`–`081`); a key renamed in one update at its place
  (`FR-PROP-082`); `get_properties` composing the same value as
  before (`FR-PROP-084`); `pageProperties.svelte.test.ts`,
  `ListValueEditor.test.ts`, and `DictValueEditor.test.ts`: saving an
  unchanged value makes no update and changing one item writes that item
  (`FR-PROP-083`); `PropertyValueDisplay.test.ts` shows a text value
  holding `<b>x</b>` as those characters (`FR-PROP-086`).
- `FR-PROP-088`–`FR-PROP-092`, `FR-PROP-094`, `FR-PROP-095`,
  `FR-PROP-097`–`FR-PROP-101` (DR-0068, accepted with package 6a-3c) — in
  [`crates/planrs-crdt/src/property_ids/tests.rs`](../../../../../crates/planrs-crdt/src/property_ids/tests.rs):
  `a_rename_writes_only_its_names_entry_and_keeps_created` (`FR-PROP-088`),
  `concurrent_creates_of_one_name_merge_in_client_order` (`FR-PROP-089`),
  `a_create_under_a_renamed_propertys_first_name_makes_another_property`
  (`FR-PROP-090`), `only_a_property_both_roots_hold_under_its_id_is_read`
  (`FR-PROP-091`, `FR-PROP-095`, `FR-PROP-097`),
  `the_projection_maps_a_name_to_its_oldest_property` and
  `the_listing_is_oldest_first` (`FR-PROP-094`),
  `a_create_after_a_removal_makes_a_new_property` (`FR-PROP-098`),
  `a_property_named_like_a_system_key_is_left_out_of_the_projection`
  (`FR-PROP-099`), `a_create_and_a_rename_refuse_an_empty_a_reserved_and_a_shown_name`
  and `a_name_is_trimmed_of_white_space_and_the_byte_order_mark_and_never_normalized`
  (`FR-PROP-100`); in
  [`crates/planrs-crdt/tests/conflicts.rs`](../../../../../crates/planrs-crdt/tests/conflicts.rs):
  `a_rename_and_a_concurrent_value_edit_both_stay` (`FR-PROP-088`),
  `two_devices_creating_one_name_at_once_hold_one_property` (`FR-PROP-089`),
  `a_rename_onto_a_name_another_device_creates_keeps_both_properties`
  (`FR-PROP-094`), `a_value_written_for_a_removed_property_never_lands_in_its_successor`
  (`FR-PROP-098`), and `a_declared_table_row_stays_by_name_across_devices`
  (`FR-PROP-101`); the server's listing and loads by id in
  `crates/planrs-wasm/src/workspace_core/tests.rs`
  (`a_page_read_by_id_holds_the_projection_in_its_row_as_the_server_lists_it`,
  `a_page_is_declared_from_its_row_and_its_row_holds_the_projection`),
  `src/adapters/memory/tests.rs`
  (`a_page_read_by_id_lists_the_projection_as_postgres_does`), and the
  PostgreSQL suites (`a_page_read_by_id_lists_the_projection_of_its_properties`
  in `tests/postgres_repository.rs` (`tests/postgres_repository/documents_cache.rs`), the batch's copy keeping ids in
  `tests/postgres_document_batch.rs`) (`FR-PROP-092`, `FR-PROP-094`,
  `FR-PROP-101`); the reset in
  `the_reset_leaves_a_pages_listing_only_its_system_keys`
  (`tests/postgres_repository.rs`: a page's listing keeps its system keys,
  a table row's and a note's their names; `FR-PROP-095`, `FR-PROP-101`);
  and the properties table in `pageProperties.svelte.test.ts` ("the
  properties of a page read by id": a create under its derived id, oldest
  first; a rename keeping the id and the value (`FR-PROP-088`); a name the
  page shows refused on a rename and a create with "That property already
  exists." (`FR-PROP-100`); a value saved by id; a removal, after which a
  create of the name makes a new id (`FR-PROP-098`); two tabs creating one
  name holding one property (`FR-PROP-089`); an entry with no name shown by
  its id and renamed).
- `FR-PROP-102`–`FR-PROP-104` (DR-0068 6a-3c) — `pageProperties.svelte.test.ts`
  ("the properties of a page read by id": properties created in turn listed
  oldest first, `FR-PROP-102`; an entry with no name, its name field
  empty, left unnamed when left empty, its removal asked without its id,
  then renamed, `FR-PROP-103`); `PageBlocks.test.ts` ("labels a property
  with no name without its id" and "numbers the properties with no name so
  their controls differ", `FR-PROP-103`; "leaves an Enter that
  confirms a composition to the input method": the new name, value, and
  checkbox and the rename ignore an Enter with `isComposing` or key code
  229, `FR-PROP-104`); the core's order in `the_listing_is_oldest_first`
  (`crates/planrs-crdt/src/property_ids/tests.rs`, `FR-PROP-102`).
- `FR-PROP-093`, `FR-PROP-096` (proposed, DR-0068) — tests to come with
  package 6a-4: a reference by id and path read through a rename
  (`FR-PROP-093`) and read as missing after a removal and at a key the
  value lacks (`FR-PROP-096`).
  Package 6a-2 landed the core these rest on, which nothing calls until
  the flip (6a-3), so the requirements stay proposed:
  `crates/planrs-crdt/src/property_ids.rs` (`create_property`, `rename_property`,
  `set_property_value`, `remove_property_by_id`, `properties_by_id`,
  `project_by_name`, `trim_property_name`, `derived_property_id`;
  `SYSTEM_PROPERTY_KEYS`), exported through `crates/planrs-wasm/src/crdt.rs`
  without a TypeScript wrapper. Its tests, in
  `crates/planrs-crdt/src/property_ids/tests.rs`:
  `a_rename_writes_only_its_names_entry_and_keeps_created` (`FR-PROP-088`),
  `concurrent_creates_of_one_name_merge_in_client_order` (`FR-PROP-089`),
  `a_create_under_a_renamed_propertys_first_name_makes_another_property`
  (`FR-PROP-090`), `only_a_property_both_roots_hold_under_its_id_is_read`
  (a system key and a property stored by name before not read as user
  properties; `FR-PROP-091`, `FR-PROP-095`, `FR-PROP-097`),
  `the_projection_maps_a_name_to_its_oldest_property` and
  `the_listing_is_oldest_first` (`FR-PROP-094`),
  `a_create_after_a_removal_makes_a_new_property` (`FR-PROP-098`),
  `a_create_meeting_a_concurrent_removal_follows_client_order` (a create
  by a device that had not seen the removal: `FR-PROP-089`, `FR-PROP-098`),
  `a_property_named_like_a_system_key_is_left_out_of_the_projection`
  (`FR-PROP-099`), and
  `a_create_and_a_rename_refuse_an_empty_a_reserved_and_a_shown_name`
  (`FR-PROP-100`); in `crates/planrs-crdt/tests/conflicts.rs`, across two devices:
  `a_rename_and_a_concurrent_value_edit_both_stay` (`FR-PROP-088`),
  `two_devices_creating_one_name_at_once_hold_one_property`
  (`FR-PROP-089`), `a_rename_onto_a_name_another_device_creates_keeps_both_properties`
  (`FR-PROP-094`), and
  `a_value_written_for_a_removed_property_never_lands_in_its_successor`
  (`FR-PROP-098`).
  Package 6a-3a landed the core's page mode, dark until a loader declares
  a page (6a-3b, 6a-3c), so the requirements stay proposed. A document is
  read by id once `declare_page` names it a page and while its `source` is
  no non-empty string (`reads_properties_by_id` in
  `crates/planrs-crdt/src/property_ids.rs`); `get_properties`, the `properties` section,
  and the snapshot then read the projection, the snapshot also listing
  `properties_by_id`; `set_property` and `remove_property` accept only
  `PAGE_KEYS_BY_NAME` (`title`, `source`, `path`) and refuse a user
  property by name (`PropertyById`); `write_automation_properties`
  resolves a name to its oldest id (`plan_write_by_id`, `write_by_id`);
  the local changes are told by name from the projection
  (`property_view`, `changed_names` in `crates/planrs-crdt/src/automations.rs`). The browser reaches
  it through `declarePage`, `createProperty`, `renameProperty`,
  `setPropertyValue`, `removePropertyById`, `propertiesById`,
  `projectPropertiesByName`, `trimPropertyName`, and `derivedPropertyId`
  in `web/src/lib/api/wasm.ts`. Its tests, in
  `crates/planrs-crdt/src/property_ids/tests.rs`:
  `a_declared_page_reads_its_properties_through_the_projection` (a
  property stored by name before not read, the system keys read as
  before, a table row and an undeclared document by name: `FR-PROP-095`,
  `FR-PROP-097`, `FR-PROP-101`),
  `a_page_read_by_id_refuses_a_user_property_written_by_name`
  (`FR-PROP-091`), `a_declared_page_tells_its_changes_by_name` (a rename,
  a removal, and a name moving to an older property: `FR-PROP-088`,
  `FR-PROP-094`),
  `an_automation_on_a_declared_page_follows_renames_and_removals_by_name`
  and `an_automation_write_on_a_declared_page_resolves_a_name_to_its_oldest_id`
  (`FR-PROP-094`, `FR-PROP-098`),
  `a_removal_then_a_value_of_one_name_in_one_run_lands_where_the_removal_left_it`
  (`FR-PROP-094`, `FR-PROP-098`),
  `an_automation_write_trims_a_system_key_as_a_propertys_name_is_trimmed`
  (`FR-PROP-091`), and
  `a_declared_page_keeps_its_view_only_when_recording_and_through_a_refused_update`
  (the changes told before the declaration dropped); in
  `crates/planrs-crdt/tests/conflicts.rs`:
  `declared_pages_read_a_rename_and_a_concurrent_value_edit_by_name`
  (`FR-PROP-088`, `FR-PROP-097`),
  `automations_creating_one_name_on_two_declared_devices_hold_one_property`
  (`FR-PROP-089`), `an_automation_write_and_a_concurrent_rename_both_stay`
  (`FR-PROP-088`), and `a_declared_table_row_stays_by_name_across_devices`
  (`FR-PROP-101`); in `crates/planrs-wasm/src/workspace_core/tests.rs`:
  `a_page_is_declared_from_its_row_and_its_row_holds_the_projection`
  (behind `pages_by_id`, off until 6a-3c: `FR-PROP-094`, `FR-PROP-101`);
  in `web/src/lib/api/propertiesById.test.ts`, the wrappers through WASM
  (`FR-PROP-088`, `FR-PROP-091`, `FR-PROP-094`, `FR-PROP-098`,
  `FR-PROP-100`).
  Package 6a-3b landed the adapters, dark behind `PAGES_BY_ID` (off until
  6a-3c), so the requirements stay proposed. The server declares a page's
  document from its row's content type when it loads it
  (`stored_document` in `src/adapters/postgres/rows.rs`, `declared` in
  `src/adapters/memory/documents.rs`, through `declare_from_row` in
  `crates/planrs-crdt/src/property_ids.rs`), a `LoadedDocument` rebuilt from its state
  is declared as its copy was (`src/ports/repository/documents.rs`), and a batch
  declares a page it creates or copies from the properties it is created
  with (`plan_batch_document` in `src/services/planning.rs`); `WorkspaceCore` starts from the same
  constant. Every browser writer of a page's property by name goes
  through `writePageProperty` and `removePageProperty` in
  `web/src/lib/api/pagePropertyWrites.ts`: by name until the page is
  declared (`readsPropertiesById`), by id after, the name resolving to
  its oldest property. A new table row writes `source` before `title`
  (`tableRows.svelte.ts`). Its tests, with the constant turned on for one
  repository or core: in `tests/postgres_repository.rs`,
  `a_page_read_by_id_lists_the_projection_of_its_properties` (a rename
  moves the listing key, a removal drops it, the oldest is listed, a
  table row by name: `FR-PROP-088`, `FR-PROP-094`, `FR-PROP-101`); in
  `tests/postgres_document_batch.rs`,
  `a_batch_lists_a_page_read_by_id_as_its_projection` (a copy keeps its
  ids: `FR-PROP-092`, `FR-PROP-094`); for parity,
  `a_page_read_by_id_holds_the_projection_in_its_row_as_the_server_lists_it`
  in `crates/planrs-wasm/src/workspace_core/tests.rs` and
  `a_page_read_by_id_lists_the_projection_as_postgres_does` in
  `src/adapters/memory/tests.rs`; in
  `web/src/lib/api/pagePropertyWrites.test.ts`, the helper by name and by
  id, a name removed and written again, and a new table row writing
  `source` before an integer-like column (`FR-PROP-091`, `FR-PROP-094`,
  `FR-PROP-098`, `FR-PROP-101`). After its review: a content type changed
  by REST or by an import declares the document again
  (`a_content_type_changed_while_cached_declares_the_document_again` in
  `tests/postgres_repository.rs`,
  `an_import_that_changes_a_content_type_declares_the_document_again` in
  `crates/planrs-wasm/src/workspace_core/tests.rs`); documents loaded at once after a restart are
  declared from their rows
  (`documents_loaded_at_once_after_a_restart_are_declared_from_their_rows`);
  a loaded document is declared as its copy was
  (`a_loaded_document_is_declared_as_its_copy_was` in
  `src/ports/repository/documents.rs`); and the demo writes a page by id when pages
  are read by id (`pagesById`, `demoWorkspace.test.ts`).
- `FR-PROP-105` — `Select.browser.test.ts` opens a `<Select>` inside a
  keydown container, presses Escape once to dismiss only the dropdown without
  propagating, and presses Escape again while closed so it propagates;
  `propertyTable.browser.test.ts` verifies the same inside an editing property
  row.
- `FR-PROP-106` — `PropertyValueDisplay.test.ts` renders nested dictionaries
  and nested lists inside a dictionary and asserts recursive key-value display
  and chip rendering without `[object Object]` or comma-joined text.
- `FR-PROP-107` — `PageBlocks.test.ts` verifies the **Add** button for `list`
  and `dict` new-property rows, type-specific placeholders for scalar types,
  and `pageProperties.svelte.test.ts` / `PageBlocks.test.ts` verify inline
  draft validation suppresses duplicate error toasts.
- `FR-PROP-108` — `ListValueEditor.test.ts` renders a reference list and
  asserts each chip exposes only its chip remove button without a duplicate
  clear-reference button.
- `FR-PROP-109` — `ColorField.browser.test.ts` verifies the popover backdrop
  is transparent, the color-area thumb at `(0%, 100%)` stays inside the popup
  bounds, and US English labels/messages (`Color`, `no color`,
  `Close color picker`, `Enter a color as #rrggbb`); `properties.test.ts` and
  `PropertyValueEditor.test.ts` assert the US English validation text.
- `FR-PROP-110` — `ReferenceValuePicker.test.ts` renders more than 8 matching
  documents without truncation, preserves the search query on Back and Escape
  from Stage 2, and `propertyTable.browser.test.ts` checks `.reference-picker-search`
  box sizing and inset focus ring inside `.page-properties`.
- `FR-PROP-111` — `propertyTable.browser.test.ts` verifies narrow-viewport
  (`390×844`) type column width/chevron clearance, wrapped/ellipsized
  reference chips, and static trailing action cell positioning so `tr:focus-visible`
  renders without an inner seam.

## Open questions

- The list and dictionary editing requirements (`FR-PROP-035`–`FR-PROP-047`)
  are a proof of concept awaiting the product owner's review. Still open:
  whether commas should also split typed or pasted list items, whether items
  should be reorderable by dragging, and whether pasted dictionary values
  should have their type inferred instead of being stored as text.
