# DR-0060: A document is blocks by id, their order, their fields, properties, and a register of what it depends on; entries, rows, and canvas objects are blocks of the page, not documents; no shape, no sections; the server edits no document

Status: accepted (2026-12-03); stages 1, 2, 3, and 4 are implemented (stage 3
amended 2026-12-07: plain `row` blocks only, cell values in `map:fields`
until DR-0068 package 6, legacy `block.table` tables reseeded and unread;
stage 4 implemented 2026-12-11: canvas objects as `canvas_object` — and
`checklist`/`table` for embedded checklist/table block objects — blocks inside
the page's `canvas` block, `canvas` block `height` in `map:fields`, plain
sibling block ID arrow endpoints, legacy `block.canvas` and
`map:canvas-objects` overlays unread and reseeded, superseding DR-0029 object
documents, DR-0031, and DR-0057 object-document storage);
stage 1 supersedes how DR-0009 stores the workspace index; the later stages
follow and will supersede the shape and sections of DR-0001 and DR-0002,
the server commands of DR-0056, and the `sections` subscription mode of
DR-0052; builds on DR-0058; its invariant that the server writes to no
document is amended by DR-0062 (the server writes one to run a scheduled
automation, as its author); what a block's field may hold and how a block is
read whole in stage 2 are amended by DR-0067; DR-0068 (proposed) would amend
stage 2 (an entry's `label` is no field; an entry is a plain block that
never points at a page, and no checklist lists documents) and the rule
that nothing derives an id from a name (a property's id is derived from
its page and name), and supersede stage 7

## Context

DR-0058 gave a document a grammar: a root's name starts with its kind, maps
and lists hold plain values, an object with identity is an entry of a flat
map by id, and order is a list of ids. A page's blocks follow it. The rest
of a document does not:

- **A document still has a shape and sections.** The server stores a shape
  (`map:shape`), checks every section value against it, and edits
  documents itself through two commands (`define_shape`, `set_section`).
  It never interprets a section value: it carries them. The browser knows
  what a document holds from its content type and from the type each block
  names, so the shape tells nobody anything, and the commands are the only
  reason the server writes to a document at all.
- **Whole collections are one value.** A checklist's entries are one array
  in a section, the workspace's folder tree one JSON string, a table's
  columns, row order, and cell links one block value, a list or dictionary
  property one value. Each is replaced whole, so two people who add an
  entry, rename a folder while another moves one, or rename a column while
  another adds a row, lose one of the two changes.
- **Every entry, row, and shape is a document.** A checklist entry, a table
  row, and a canvas object each have a document of their own, and a list
  and a canvas checklist one more. A page with a table of two thousand rows
  is two thousand documents: as many rows in the database, access checks,
  and subscriptions, each asked for by itself in a mode of its own
  (`sections`) that sends JSON values beside the CRDT. Adding a row is two
  writes to two documents, with every state in between to recover from.
  The specifications already tell these apart from what needs a document:
  a row or an entry the table or list made for itself belongs to it alone
  (DR-0023), as opposed to one that points at a page of its own.
- **The server cannot help with what does cross documents**, because
  nothing tells it what a document depends on.

The requirements are added, stage by stage, to
[`product.spec.md`](../specs/product.spec.md) and the feature specs named
under "Stages".

## Decision

### What every document holds

A document has these roots and, beyond rich text, no others the protocol
knows:

| Root | Holds |
| --- | --- |
| `map:properties` | The document's named values, one entry a name. |
| `map:blocks` | Its blocks by id. A block is a plain object with its `id` and a `type`; the type tells the browser what the block holds. |
| `map:parents` | For a block that lies inside another, the id of that block. A block with no entry is at the top. |
| `list:display-order` | The ids of the blocks that are shown, in order. Blocks of one parent are shown in the order their ids have in this one list. |
| `map:fields` | The values of a block that change by themselves, one entry a value, keyed by the block's id and the value's name (`<block>\|<name>`). |
| `map:references` | The documents this one depends on: the target's id, and how much of it a reader needs (`all` or `properties`). |
| `map:mentions` | The members this document tags: the member's id. |
| `text:<name>` | Rich text. |

- **No shape, no sections.** What was a section is a property or a set of
  blocks. The server stores no shape, checks no value against one, and has
  no command: only members' devices write to a document.
- **A block is shown when the list names it and the map holds it.** It
  lies where `map:parents` says and is shown at the first place its id has
  in `list:display-order`; a block the list does not name is not shown.
  So adding, removing, changing, moving, and reordering are separate
  writes that merge: a change to a block and a move of it both stay, two
  people adding blocks both succeed, and a block one person removed while
  another changed it, or moved it, stays removed. (One the other both
  changed and moved comes back as that person left it: they wrote the
  block and its place anew, which is what adding it is.) A reader shows at the top a block
  whose parent is gone, and one whose parents close a loop (two people
  moved two blocks into each other).
- **A document is changed by the core.** Every change to a document is an
  operation of the shared core, called through WASM in the browser, that
  makes the change in one transaction and returns the update: adding
  blocks with where they lie, moving them, removing a block with what is
  inside it, changing a block's fields, placing ids in a list. The rules
  that keep a document sound (nothing moves into itself, nothing is
  written to a block that is gone) are the core's, the same for the
  browser, the device's offline copy, scripts, and the server's tests.
  TypeScript decides what to do and never edits the CRDT itself, with one
  exception: the rich-text editor writes its own transactions to the
  JavaScript copy its binding needs, and a change of blocks that has to be
  one step of the editor's history with the text is made there with it.
- **Ids are generated.** A block's id is random, also for what a new
  workspace is seeded with; nothing derives an id from a name or a place.
  What is seeded is written in the write that creates its document, so two
  devices cannot each seed it. (The workspace's root folder keeps the one
  fixed id the access model names it by.)
- **One place owns a piece of data.** A list, a table, or a block is
  written where it lives. Anywhere else shows it through a view, and a
  view never writes: there is no second document that links to a list and
  edits it as its own. (The linked checklist, a page whose own list was
  another page's, is removed with the sections that held it.)
- **A block is replaced whole; its fields are not.** What a block is (its
  type, what it points at) is one value. What two people change at the
  same time without meaning to undo each other (a cell of a row, the tick
  of an entry, where a shape is and what colour it has) is a field of the
  block: an entry of `map:fields` of its own, so each is the last value
  written to it and none replaces another. Removing a block removes its
  fields; a field left behind by a block that is gone is not read.

### What each kind of document does with it

- **A page holds what it owns.** Its body is blocks, as today (`text`,
  `heading`, `checklist`, `table`, `view`, `canvas`, `image`, `link`). What
  a block of the page is made of is blocks inside that block, in the same
  document: there is no document for a list, a table, an entry, a row, or
  a shape. A page and all of it is one document, loaded and subscribed to
  once, and a change to it is one write.
- **Checklist.** Every entry is a block of its own inside the checklist
  block (`entry`), with the schema of a checklist entry: `checked`, a
  truth value, and `label`, its text; its `indent` beside them. Adding,
  removing, indenting, reordering, ticking, and relabelling entries merge.
- **Table.** Every row is a block of its own inside the table block
  (`row`), and so is every column (`column`: its `name` and its `type`);
  `list:display-order` orders each among its own kind. The columns are the
  table's header, and the header is the schema of its rows: a row has one
  value for each column, named by the column's id and of the column's
  type. Adding a row, renaming a column, reordering either, and changing
  two cells of one row merge.
- **A block says which block owns it.** A block read from the core
  carries `parent`, the id of the block it lies inside: an entry names its
  checklist, a row and a column their table, an object its canvas. It is
  the entry of `map:parents`, so it is there for every block that has an
  owner and changes when the block is moved, without the block being
  rewritten.
- **A block is read whole and stored field by field.** The browser reads
  and writes an entry as `{ id, type, parent, checked, label, indent }`
  and a row as its id, its table, and its values by column. The core stores each of those values
  as a field of the block (`map:fields`), so that ticking an entry while
  someone relabels it, or filling two cells of one row at once, keeps
  both; how a block is stored is the core's concern alone.
- **Canvas.** An object is a block inside the canvas block (its kind);
  where it is, its size, and how it is drawn are fields, one each, so
  moving a shape and recolouring it both stay. Objects stack in the order
  the list gives them. An object that holds a table or a checklist holds
  its rows and entries as blocks inside it.
- **A row or an entry may point at a page.** One that shows a page of its
  own (its cells or its label and tick read from that page's properties)
  names that page instead of holding values. That page keeps its identity,
  its access, and its place in the workspace; it is the one case where an
  entry or a row has a document.
- **No document is part of another.** Today a list, an entry, a row, and a
  shape are documents that name the page they belong to (`parent`) and the
  block of it they were made for (`source`), and take their access from
  that page (DR-0023). Once they are blocks, nothing sets either: a
  document is a page, the workspace index, or a blob, placed by its folder
  alone. `parent`, `source`, access inherited from a parent, and the
  deletion of a page's parts with it are then removed.
- **Workspace index.** A folder is a block (`folder`: name, icon, filter);
  where it lies is its entry in `map:parents`; folders of one parent are
  ordered by `list:display-order`. The manual order of pages is a list of
  page ids (`list:page-order`), read the same way. Renaming a folder,
  moving it, deleting it, adding one, and reordering pages are writes to
  different entries: none undoes another.
- **List and dictionary properties.** The property names a block
  (`list` or `dict`); its items are blocks inside that block (an item's
  value, and for a dictionary its key), ordered by `list:display-order`.
  Two people adding items both succeed.

### What the server does with the register

- **A document says what it depends on.** Whoever writes a block or a
  property that names another document also writes that document's id to
  `map:references`, with `all` when a reader needs the whole document (the
  page a view shows a block of) and `properties` when it needs its
  properties (a page a row or an entry points at, a referenced value).
  What a page is made of is in the page, so the register names only what
  lies in another document. The key is the
  target's id, so two people registering one target leave one entry.
  A structural write reconciles the register with what the document names.
- **A document says whom it tags.** Whoever writes a mention of a member,
  in text or as a property's value, also writes that member's id to
  `map:mentions`, and a structural write reconciles it with what the
  document holds, as for references. The server knows from a stored update
  that the register changed and reads who was added, without reading the
  document's text: what it does with that (telling the member, listing
  where a member is tagged) is for later, and needs no change to
  documents then.
- **A subscription may follow it.** A subscription that asks to follow is
  answered with the document and, for every document its register names
  that the member may read, that document too (and, for `all`, what that
  one's register names), each as a subscription of its own, within a limit
  on how many. When an update adds to a followed register, the server sends
  and subscribes the new target; when the register lets go of one, the
  server lets go of it. The browser may name what it already holds of each,
  as it does for one document (DR-0058).
- **One controller knows who needs a document.** The server keeps, for
  every document somebody is subscribed to, the sessions that need its
  updates, its register as last stored, and the sessions that follow that
  register. A stored update is handed to its document's subscribers with
  one lookup, with no task for each subscription. Whether an update
  changed the register is known when it is stored, and what was added and
  what was let go is worked out once, for every follower. What stays the
  session's own is what differs from one member to the next: whether it may
  read a target, the first state of a target it is newly given, and how
  many documents it follows name each target, so that a target is let go
  when the last of them lets go of it. A subscription the browser asked for
  itself is never let go this way.
- **What a followed document depends on stays in memory with it.** While
  somebody follows a document, the server keeps the documents its register
  names in its document cache, loaded with the document in one read and not
  evicted before it: everyone who opens the page needs them, so they are
  encoded once and handed to each. A target is let go of when no followed
  document names it any more. The cache's limit then counts what is held
  for followed documents, by size, so a page that names thousands of rows
  cannot hold more than its share.
- **`sections` becomes `properties`.** A subscription that needs a
  document's properties, and not its state, gets them as one value.

### Stage 3 amendments (2026-12-07)

User-confirmed amendments when implementing stage 3 (tables as page blocks,
`FR-COLLAB-080`–`084`, `NFR-RELIABILITY-042`, `FR-TABLE-100`–`109`,
`FR-CANVAS-181`, `FR-CANVAS-219`–`223`, `FR-SEED-024`, `FR-SECTION-133`,
`FR-AUTO-223`–`228`):

- **Plain `row` blocks only.** Amending the "A row or an entry may point at
  a page" clause above (mirroring DR-0068 package 6a-1a for checklist
  entries): no table row points at a page document, and no table creates row
  documents. A `reference`-typed column stores
  `{ type: "reference", value: { $ref, section?, property? } }` directly in
  each row's cell field and links, redacts, or offline-masks its target
  subject to access (`FR-TABLE-006`, `FR-TABLE-104`).
- **Cells in `map:fields` keyed `<rowId>|<colId>` for now.** Cell values
  are stored as typed property values `{ type, value, item_type? }` directly
  in `map:fields` (single source of truth; extra keys in a `row` block's
  record are ignored, and retyping a `row` block drops all of its fields in
  the same write, `FR-COLLAB-081`–`082`). Splitting compound list/dictionary
  cells into DR-0068's `map:cells` + `list:cell-order` remains for DR-0068
  package 6.
- **`column` block fields avoid `type`.** Because every block record
  reserves `id`, `type`, and `parent` (`FR-COLLAB-041`), a `column` block
  declares `name` and `columnType` as string fields in `map:fields` (never
  `type`, `FR-COLLAB-080`). Removing a `column` block whose parent table
  remains atomically deletes `<siblingRowId>|<colId>` from every sibling
  `row` block of that table (`FR-COLLAB-083`). Multi-block field writes
  (`set_blocks_fields`) validate and apply all edits across rows in one
  atomic update (`FR-COLLAB-084`), powering synchronous column type
  conversion (`FR-TABLE-105`) and single-step column-delete undo.
- **Legacy `block.table` tables reseeded and left unread.** Matching
  DR-0068's treatment of legacy list-document checklists, `block.table`
  configs stored before stage 3 are not read and legacy row documents are
  neither subscribed to nor modified (`FR-TABLE-106`); new and seeded tables
  create zero row documents (`FR-SEED-024`).
- **Native table automations, column triggers, and column projection.**
  Own-page tables resolve directly in the page CRDT with no `tables` sidecar,
  run inside the write and on server schedules, support `.added`/`.removed`,
  typed cell writes/clearing/list-appending, `#Table.<Column>.changed`
  triggers with header dot-completion, and `List<Record>.<field>` column
  projection and aggregations with automatic formula watching
  (`FR-AUTO-223`–`228`; see DR-0066, DR-0071, DR-0074).

### Stage 4 amendments (2026-12-11)

Implemented details when landing stage 4 (canvas objects as page blocks,
`FR-COLLAB-085`–`087`, `FR-CANVAS-234`–`239`, `FR-SEED-026`):

- **`canvas_object` blocks plus `checklist`/`table` container blocks.** Shapes,
  text, arrows, and non-container block objects (`image`, `link`, `view`,
  `list`, `dict`) are stored as `{ id, type: "canvas_object" }` blocks with
  `parent = canvasId` and all canvas fields stored exclusively in `map:fields`
  (single source of truth; extra keys in `map:blocks` ignored, and retyping
  drops all existing fields, `FR-COLLAB-086`). Embedded checklist and table
  block objects keep `type: "checklist"` and `type: "table"` with
  `parent = canvasId` so automations and existing checklist/table readers
  continue finding them directly, while routing the 25 canvas object fields
  solely through `map:fields` (`FR-COLLAB-087`).
- **`canvas` block `height` field; `map:canvas-objects` retired.** A `canvas`
  block stores `{ id, type: "canvas" }` in `map:blocks` and its optional
  `height` integer exclusively in `map:fields` (`FR-COLLAB-085`,
  `FR-CANVAS-235`). Stacking order is `list:display-order` among children of
  `canvasId`. `map:canvas-objects` (`canvasObjects.ts`, DR-0031) is retired.
- **Plain sibling block IDs for arrow endpoints.** Arrow `start` and `end`
  store plain block ID strings rather than `{ $ref }` objects so offline link
  prefetching (`offlineLinks.ts`) never mistakes sibling canvas blocks for
  external documents (`FR-CANVAS-236`).
- **Page-owned blobs and external-only subscriptions.** Canvas link previews
  and uploaded/previewed blobs reference the page document rather than object
  IDs, and `documentBlobs.ts` scans `snapshot.inside` (`FR-CANVAS-237`).
  `tableData` subscribes only to external pages referenced by linked canvas
  properties (`FR-CANVAS-238`).
- **Legacy canvas payloads reseeded and left unread.** Matching stage 3 and
  DR-0068, legacy `block.canvas` (`{ objects, height }`) payloads,
  `map:canvas-objects` overlays, and legacy canvas object documents are left
  unread with no migration or read fallback (`FR-CANVAS-235`); new canvases,
  copies, pastes, duplicates, and seeded demo workspaces create zero canvas
  object documents (`FR-CANVAS-234`, `FR-CANVAS-239`, `FR-SEED-026`).

## Consequences

- **Positive** — One way to hold a collection, in every kind of document,
  that merges concurrent changes. A page is one document however many
  rows, entries, and shapes it has: one load, one subscription, one access
  check, and one write for a change. The server reads two roots
  (`map:properties` for the listing, `map:references` to follow) and
  checks the grammar and its limits; it stores no shape and writes to no
  document. A page with its lists, tables, and their entries is one request.
- **Negative** — Every reader has to tolerate what merging leaves: an id
  listed twice, a listed id with no block, a block left in the map
  unlisted, a parent that is gone or loops. A register can lag behind the document (a block that names a
  target somebody just unregistered), so a reader still subscribes by
  itself to what a document names and the register lacks. Typed checks of a
  section's value are gone from the server; the browser validates what it
  reads. A row, an entry, or a shape the page made has no trash and no
  history of its own: removing one is an edit of the page, undone as one.
  Everyone who reads a page receives all of it, a large table included.
  Stored documents are not converted.
- **Invariants** — A block is shown once. A block's content, its place, and
  its order change independently. The register's key is the target's id.
  The server writes to no document.
- **Follow-up** — Content types of their own for lists, tables, rows, and
  canvas objects, which are pages told apart by their parent today.

## Stages

Each stage is merged by itself and leaves the product working.

1. Roots `map:blocks`, `list:display-order`, and `map:parents`, blocks
   written by id, the register in the core; the workspace index as blocks.
2. `map:fields`; checklist entries as blocks of the page.
3. Table rows, columns, and cells as blocks of the page.
4. Canvas objects as blocks of the page.
5. `parent`, `source`, and what the server does for a document's parts
   (access through the parent, their deletion with it) removed; DR-0023
   superseded.
6. Shape, sections, and the server's commands removed; `sections`
   subscriptions become `properties`; wire version 3.
7. List and dictionary properties as blocks (DR-0068, proposed, would
   store their items by path in shared roots instead).
8. The registers of references and of mentions, followed subscriptions,
   the controller, and what stays cached.

## Alternatives considered

- **Sections kept as entries of `map:properties`** — the smallest change,
  and it keeps every whole-value collection as it is.
- **A register keyed by an id of its own** — two people registering one
  target at once would leave two entries; the target's id as the key
  cannot.
- **An order list for every parent** — a move would be a removal from one
  list and an insertion into another, which two people can leave half
  done, and every parent would be a root. One list orders all siblings.
- **Fractional order keys in each block** — no list at all, at the cost of
  a key generator in two languages and a move that rewrites the block.
- **Entries, rows, and shapes as documents, each named by a block** — what
  the product did, and the first form of this record. It keeps a trash and
  a history for each, at the cost of a document, an access check, and a
  subscription for each, and of every addition being two writes. What
  needs an identity and access of its own is a page a row or an entry
  points at, which stays.
- **A list and a table as a document of their own, named by a block of the
  page** — one document for each instead of one for each entry, but still
  a second document to load, follow, and keep in step with its page.

## Code anchors

- Stage 1: `src/crdt.rs` (`set_block`, `add_block`, `remove_block`,
  `move_block`, `set_block_parent`, `shown_block_parents`, `place_in_list`,
  `references`, `set_reference`, `mentions`, `set_mention`); `web/src/lib/models/indexTree.ts`
  (`readIndexTree`, `pageOrderPlacement`),
  `web/src/lib/collab/indexDocument.ts`,
  `web/src/lib/app/workspaceIndex.svelte.ts` (`writeIndex`).
- Stage 2 (core): `src/crdt.rs` (`FIELDS_ROOT`, `set_block_fields`,
  `block`, `blocks_inside`, `remove_block_trees`, `shown_blocks`, the
  snapshot's `inside`, the fields' limits in the structural check);
  `src/update_skim.rs`; `web/src/lib/collab/pageBlocks.ts`
  (`removePageBlockTrees`, `shownBlockParents`, the four roots of
  `pageBlockTypes`); `web/src/lib/collab/indexDocument.ts`
  (`shownBlocksOf`, `indexTreeOfSnapshot`); `web/src/lib/api/wasm.ts`
  (`readBlock`, `readBlocksInside`, `setBlockFields`).
- Stage 2 (checklists): `web/src/lib/app/blockChecklists.svelte.ts`
  (`entryChecklistSource`, `entryChecklists`, `writeEntryChecklist`,
  `setChecklistEntryFields`, `setChecklistEntryPage`, `rememberEntryBlock`,
  `watchEntryPages`); `web/src/lib/models/checklistView.ts`
  (`checklistEntryItems`, `checklistEntryAnnotation`, `checklistEntryPages`);
  `web/src/lib/models/checklist.ts` (`entryBlock` of a row,
  `ENTRY_BLOCK_MAPPING`, `checklistEntryPage`);
  `web/src/lib/app/pageDocument.svelte.ts` (`writePageBlocks`, and
  `changesPageBlocks` watching the four roots);
  `web/src/lib/collab/pageBlocks.ts` (`addPageBlocks`, and
  `setPageReference` and `registerEntryPages`, the register written beside
  entries the editor adds);
  `web/src/lib/app/checklistEntries.svelte.ts` (`makeEntryBlock`),
  `checklistItems.svelte.ts`, `checklistEntryEditor.svelte.ts`
  (`unpointChecklistEntryEditor`), `checklistPaste.ts` (`newChecklistBlock`,
  `pasteEntryBlocks`, `pasteChecklistSection`, `unlinkEntryChecklist`);
  `blockChecklists.svelte.ts` (`unpointChecklistEntry`);
  `web/src/lib/editor/checklistClipboard.ts` (`clipboardEntryBlocks`,
  `newChecklistEntryBlocks`, the `page` of a copied entry) and
  `web/src/lib/editor/pageClipboard.ts` (`pageSectionsFromClipboard`
  returning the blocks inside the pasted ones); the views of a checklist of
  entry blocks in `web/src/lib/app/viewSources.svelte.ts`
  (`viewSourceBlocksInside`) and `web/src/lib/collab/blocksInside.ts`.
- Stage 2 (DR-0037 follow-up done): the page's own `checklist` section and the
  linked-checklist state are gone (`linkedChecklist.svelte.ts` removed); a
  new checklist block always holds entry blocks (`newChecklistBlock` in
  `checklistPaste.ts`), and only checklist blocks and views read entries.
  A bare `{ type: 'checklist' }` block whose entries sat in the page's
  `sections.checklist` shows empty: stored data may be pruned in the proof
  of concept, and there is no migration or read fallback.
- Stage 2 (amended by DR-0067): a field of a block may hold any plain value
  within the document's limits; a known field of another type reads as its
  zero value, each name of a block read whole has one source, and a write
  that changes a block's type removes its old type's declared fields.
- Stage 3 (core & automations): `src/crdt.rs` (`block_fields("column")`
  declaring `name` and `columnType`, `record_names("column" | "row")`,
  dynamic `row` cell routing in `stored_page_block`/`patch_block`/`whole_block`,
  `row` retype field removal, atomic sibling-row `<rowId>|<colId>` cleanup in
  `remove_in` when removing a `column`, `set_blocks_fields` and WASM
  `setBlocksFields`, native `table`/`row`/`column` lookup and typed cell
  writes in `automation_lookup`/`page_list_members`/`misnamed_block`/
  `write_automation_properties`, 100×10 mixed-type table scale and growth
  tests); `web/src/lib/api/wasm.ts` (`setBlocksFields`, `BlockFieldsUpdate`);
  `crates/planrs-automation/src/` (native own-page table resolution,
  `Automation::location_label`, typed row cell writes/clearing/append,
  `#Table.<Column>.changed` header completion, `List<Record>.<field>` column
  projection, `__column`, formula auto-watching, completions); `src/expression.rs`.
- Stage 3 (web): `web/src/lib/collab/pageBlocks.ts` (column/row fields in
  `map:fields`, retype cleanup, atomic sibling-row cell cleanup in
  `removePageBlockTrees`), `web/src/lib/collab/blocksInside.ts` (JS↔WASM
  `column`/`row` reading), `web/src/lib/models/tableView.ts` (`isColumnBlock`,
  `isRowBlock`, `normalizeColumn`, `normalizeRow`, `tableFromBlocks`,
  `newTableBlocks`, `tableConfigToBlocks`, `tableInsideCellValues`),
  `web/src/lib/models/blockFields.ts` (dropping legacy `block.table`),
  `web/src/lib/models/canvasBlock.ts` (`readCanvasBlock`, `canvasTableCopy`),
  `web/src/lib/models/deepClone.ts` (re-keying canvas table blocks, zero row
  docs; retired `tableClone.ts`), `web/src/lib/models/demoWorkspace.ts`
  (seeding `column` and plain `row` blocks with zero row docs),
  `web/src/lib/app/blockTables.svelte.ts` (live table state from
  `snapshot.inside` and `viewSourceBlocksInside`, atomic mutations via
  `writePageBlocksOutcome` and `setBlocksFields`, single-step `pushPageHistory`
  undo/redo), `web/src/lib/app/{tableData,tableRows,tableCells,tableColumns,sectionCommands,pageSections,references,offline,duplicate,canvas,canvasBlocks,canvasSections}.svelte.ts`
  (retired `cellSetup.svelte.ts`, `TableCellSetupPanel.svelte`,
  `PageTableCellSetup.svelte`), `web/src/lib/components/view/{viewPreviews.ts,ViewBlockPreview.svelte}`
  (synchronous `loadTablePreview` from `inside`),
  `web/src/lib/editor/pageClipboard.ts`,
  `web/src/lib/components/canvas/embeds/{CanvasTableEmbed,CanvasViewEmbed}.svelte`,
  and `web/src/lib/app/{automationValues.svelte.ts,automationHandles.ts,automations.svelte.ts,automationRunner.ts}`,
  `web/src/lib/models/automations.ts`,
  `web/src/lib/components/automations/{expressionValues.ts,ValueTreePicker.svelte,flow/AutomationFlowEditor.svelte}`
  (retired `tablesFor`/`withTables`/`keyedByColumn` and `automationTableValues`).
- Stage 4 (core & web): `crates/planrs-crdt/src/blocks.rs`
  (`CANVAS_OBJECT_FIELDS`, `CANVAS_HEIGHT_FIELD`, `record_names("canvas_object")`,
  `map:fields` routing, single-source reading, and retype cleanup for `canvas`,
  `canvas_object`, and canvas-hosted `checklist`/`table` blocks) and
  `crates/planrs-crdt/src/tests/canvas.rs`; `web/src/lib/models/ids.ts`
  (`CanvasObjectId`); `web/src/lib/collab/{pageBlocks,blocksInside}.ts`
  (JS↔WASM parity for `canvas`, `canvas_object`, and `checklist`/`table`
  canvas fields; retired `canvasObjects.ts`);
  `web/src/lib/models/page/blockFields.ts` (ignoring legacy `block.canvas`,
  reading `height`),
  `web/src/lib/models/canvas/{canvasTypes,canvasValues,canvasBlock,canvas}.ts`
  (`isCanvasObjectBlock`, plain string arrow refs, `CanvasObjectId`, retired
  `canvasOrders`/`ordersForMove`), `web/src/lib/collab/deepClone.ts` (single-page clone with
  zero part documents), `web/src/lib/editor/{pageClipboard,pageBlockClipboard}.ts`
  (in-page canvas clipboard format with fresh remapped block/arrow/nested IDs),
  `web/src/lib/api/documentBlobs.ts` (`snapshot.inside` blob scanning),
  `web/src/lib/app/canvas/{canvas.svelte,canvasBlocks,canvasMediaObjects,canvasLinks.svelte,canvasSections.svelte,canvasViewObjects.svelte,canvasViewport}.ts`
  (atomic CRDT block reads/writes/undo, external-only linked-property
  subscriptions, page-owned link preview requests),
  `web/src/lib/app/page/{pageDocument.svelte,pageCollaboration.svelte,pageSections.svelte,pageSectionMutations,viewSources.svelte,viewPreviews,blockChecklists.svelte,blockTables.svelte,tableData.svelte,presence,sectionCommands.svelte,imageUpload.svelte}.ts`,
  `web/src/lib/components/app/{PageCanvas,ViewCanvas,PageBody}.svelte`,
  `web/src/lib/components/app/canvas/{CanvasChecklistEmbed,CanvasTableEmbed}.svelte`,
  `web/src/lib/components/app/view/ViewBlockPreview.svelte`,
  `web/src/lib/app/workspace/{duplicate,demoWorkspace/pages}.ts` (seeding
  gallery canvas objects as `canvas_object` blocks with zero part documents).
- Later stages: to be filled in as each lands.
