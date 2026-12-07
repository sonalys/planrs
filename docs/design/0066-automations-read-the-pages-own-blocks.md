# DR-0066: Automations read and write the page's own blocks: an entry of the page is a field of a block and a checklist of the page a list of its blocks, both inside the page's own update; a list fires on what it reads and on the entries it gets and loses, by the device's own changes

Status: accepted (2026-12-04); proof of concept, built in steps (the crate
first, then the core and the device). Amends DR-0063 (a slot is a property
of another document; a schedule reads no block) and DR-0065 (a list's
members are documents of their own; gaining and losing an entry is a
follow-up). DR-0070 (proposed) would amend it: a checklist of the page, an
entry, and their fields are written in place as chips of their ids, not
named. DR-0071 (accepted 2026-12-05) amends "What fires it": a rule's header
events (`.changed`, `.<field>.changed`, `.added`, `.removed`) start it, a
field's event also on a table's rows added and removed, and the entries a
change added, removed, and edited are `added`, `removed`, and `edited` of
the value. Amended by DR-0060 stage 3 (2026-12-07): extends own-page block
automations to `table`, `column`, and `row` blocks (`FR-AUTO-223`–`228`),
with typed cell property values, cell clearing (`()`), list-cell appending,
in-write and scheduled table runs, and `.added`/`.removed` on tables.

## Context

DR-0060 stage 2 makes a checklist's entries blocks of the page: each is an
`entry` block inside the checklist block, its tick, label, and indent
fields of its block (`map:fields`), or it points at a page
(`page: { $ref, label, done }`) whose properties hold them. Automations
were written for the shape before:

- **A slot names a property of a document** (DR-0063): an entry's tick was
  the entry document's property, so an automation that used one ran beside
  the write, on the device, one update a document. An entry of the page now
  has no document.
- **A list's members are documents** (DR-0065): the device looked them up
  and ran the automation beside the write; a schedule could not use one.
- **Gaining or losing an entry was not a trigger** (DR-0065, follow-up):
  only the device that changes a checklist's members may run one, and the
  core told its own changes from others' for property writes alone.

The behavior is specified in
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-010`, `FR-AUTO-041`, `FR-AUTO-042`, `FR-AUTO-044`, `FR-AUTO-079`,
`FR-AUTO-081`–`FR-AUTO-090`).

## Decision

### What an automation names

- **A slot may be a field of a block of the page.** `{ "name": "checked",
  "block": "e1", "type": "boolean" }`: `block` is a block of the
  automation's own document and `name` its field. It names no `document`
  and no `path` (a field holds no dictionary an automation goes into), and
  no name a block read whole holds besides its fields (`id`, `type`,
  `parent`, `page`); each is refused when the automation is written
  (`FR-AUTO-089`). An entry of the page as one variable is an object of two
  such slots.
- **A list may be of the page's blocks.** `{ "kind": "list", "block": "c1",
  "in_page": true, "fields": { "checked": { "name": "checked" }, … } }`:
  its members are the `entry` blocks inside `c1`, in display order, found
  when it runs. A member that is an entry of the page has each field as
  that field of its block; a member that points at a page has `checked` as
  that page's `done` property and `label` as its `label` property (`done`
  and `title` when the entry does not say), a value of another document.
  A member is told by where its values are, not by its place.
- **Where a value is** (`Location`): a property (`document`: none for the
  page's own), a field of a block (`block`), or the property or field in
  every member of a list (`list`, which DR-0065 called `block`). A list's
  own place, with no property, is what it holds: a trigger watches it get
  and lose members, and no write reaches it.
- **A view is a pointer, never a variable.** It only points at a block of
  another page: the page's values offered hold none, and a run whose list
  or entry names a block that is not the page's own checklist or entry (a
  view among them) fails with why, reading and writing nothing through it
  (`FR-AUTO-090`).
- **An entry's label is read and written as text.** It is stored as rich
  text (HTML); a run, inside the write or on the device, reads it as the
  plain text it shows (tags dropped, references unescaped, a mention as
  its text), so its formatting alone is no change, and a write stores the
  plain text escaped, in place of the formatting; the text it already
  shows writes nothing (`FR-AUTO-040`).

### Where it runs

- An automation that uses only the page (its properties, its blocks'
  fields, a checklist of the page whose entries are all the page's) runs
  inside the change that fires it, in the same update and undo step as the
  change (`FR-AUTO-010`, `FR-AUTO-014`), as DR-0062's did. This is the
  "one document, one update again" DR-0063 left as a follow-up.
- One whose checklist of the page holds an entry that points at a page when
  it runs uses another document, and runs beside the write on the device
  (`FR-AUTO-044`). A list of other documents still always does.
- A schedule may use the page's own blocks: the server reads the page's
  blocks to run it, on that one document (`FR-AUTO-042`). A scheduled run
  whose checklist holds an entry that points at a page fails with why
  (`FR-AUTO-088`). This replaces DR-0063's "the server reads no block".
- A write to a block's field keeps the field's kind and stores the bare
  value: `()`, another kind, and an addition are refused (`FR-AUTO-084`),
  and every write of a run is checked before any is made, so a failed run
  writes nothing.

### What fires it

- **"Changed" is what a value reads.** A trigger fires when the value its
  path names reads differently after the change: a list whole when a
  member's field, the members, or their order differ; one field of a list
  when that field of any member differs, a member that was not there, or is
  no longer, reading nothing; an entry when any of its fields does, its
  removal included. A field the variable does not hold (an indent) fires
  nothing (`FR-AUTO-085`). For a property, which is written whole, a
  change is still any write of a new value.
- **"Added" and "removed" for a checklist of the page** give each member
  the list gained or lost as an object of its fields, a lost one as it was
  (`trigger.added`, `trigger.removed`); a move to another checklist is
  both, a reorder neither (`FR-AUTO-086`).
- **Members now and before.** The crate's `fired_in` and `run_in` take the
  members each list holds now and held before the change; `old.tasks` reads
  the members before, each as it was (`FR-AUTO-053`).
- **Only the device's own changes.** The core records, as it records the
  properties a local write changed, each field of a block a local write
  changed (with its value before) and each block whose blocks inside
  changed (with those it held before), from every local write: the app's
  writes through the core, and the page editor's own transactions (its
  undo and redo included), merged into the core as local. An update from
  another device or the server records nothing (`FR-AUTO-087`), so only
  the device that made a change runs what it fires, and what an automation
  writes runs nothing (`FR-AUTO-013`).

## Consequences

- **Positive** — A checklist of the page is read, watched, and written in
  the page, offline, in the change's own update and undo step; a schedule
  may count or tick a checklist of the page; a member can react to an
  entry added or removed. A list fires only when what it reads changes, so
  indenting an entry or reordering does not run an automation of ticks.
- **Negative** — The core keeps, on the device, what it needs to tell a
  local change of the page's blocks from a remote one, and works out what
  a local write changed in them. An entry that points at a page still
  sends its automation beside the write, and the server cannot run a
  schedule over it. A variable picked as one entry names its block, not
  "the entry that changed". Stored automations that name a list by its old
  `block` location are read as before (`in_page` is false by default);
  their analyses name it `list` now.
- **Invariants** — What an automation writes runs nothing (`FR-AUTO-013`);
  replaying stored updates runs nothing (`FR-AUTO-055`); nothing a member
  writes stops the core or the server (`NFR-AUTO-002`); a remote update runs
  no automation (`FR-AUTO-012`, `FR-AUTO-087`).
- **Follow-up** — The core's local change tracking, its runs inside the
  write over the page's blocks, the change shape `takeLocalChanges` hands
  the device, the editor's own updates merged as local, and a scheduled run
  over the page's blocks (`src/crdt.rs`, WASM, `pageDocument.svelte.ts`);
  table rows as blocks of the page (DR-0060 stage 3).

## Alternatives considered

- **Keep slots as properties of documents** — an entry of the page has no
  document since DR-0060 stage 2.
- **Fire "changed" on any write to a watched field** — simpler, but
  indenting an entry or reordering a checklist would run an automation of
  ticks, and writing a value back would fire it.
- **Tell a member by its place in the list** — a reorder would read as
  every member changed, and added and removed would be guessed.
- **Run every automation over a checklist on the device, beside the write**
  — as DR-0065 did; two updates for one change, no schedule over a
  checklist, and the device would look up members the core holds.

## Amended by DR-0060 stage 3 (2026-12-07)

DR-0060 stage 3 moves tables into the page CRDT as `column` and plain `row`
blocks inside a `table` block, closing the "table rows as blocks of the page"
follow-up above (`FR-AUTO-223`–`228`):

- **Own-page table handles.** A `table` block resolves natively as an
  `in_page: true` `Handle::List` whose members are its shown `row` blocks in
  display order (ignoring sibling `column` blocks so column reorders neither
  create phantom rows nor trigger `.added`/`.removed`). Each column field is
  keyed `v_col_<colId>` in expressions and handles, with `Slot.name = <colId>`
  matching `<rowId>|<colId>` in `map:fields` and display column names carried
  in `source.fields` (so labels and errors never leak raw UUIDs). Individual
  rows (`Handle::Object`) and cells (`Handle::Property`) resolve only when on
  the automation's own page (`if own`).
- **Typed row cells vs bare checklist fields.** Unlike checklist `entry`
  fields (which stay bare scalars and non-nullable per `FR-AUTO-084`), table
  `row` cell fields hold typed property values `{ type, value, item_type? }`.
  Automations unwrap typed property values when reading `row` cells, wrap
  them when writing, allow clearing a cell with `()`, and allow appending to
  `list`-typed cells (`FR-AUTO-224`). Before writing any row cell, the core
  verifies that the target block is a shown `row` inside a shown `table` and
  that the field names a shown `column` of that same table (`FR-AUTO-090`,
  `FR-AUTO-224`).
- **In-write and scheduled runs.** Because own-page tables no longer live in
  separate row documents, change-triggered automations touching only the
  page's own properties, checklists, and tables run inside the write
  (`FR-AUTO-010`, `FR-AUTO-014`), and scheduled automations on the server
  accept own-page tables (`FR-AUTO-042`, `FR-AUTO-223`).

## Code anchors

- `crates/planrs-automation/src/model.rs` — `Slot::block`,
  `Handle::List::in_page`, `Location` (`block`, `list`, `Location::field`),
  `Handle::members_location`, `Handle::is_list_in_page`, `BLOCK_KEYS`,
  `overlaps`, `uses_other_documents`.
- `crates/planrs-automation/src/analysis.rs` — `block_field_problems`,
  appends to a block's field refused, added and removed on a list, a
  schedule refused only with other documents, `Analysis::blocks`.
- `crates/planrs-automation/src/run.rs` — `fired_in`, `run_in`,
  `list_changed`, `Write::block`; `src/values.rs` — `field_value`.
- `crates/planrs-automation/src/lib.rs` tests — the page's own blocks
  (`FR-AUTO-041`, `FR-AUTO-042`, `FR-AUTO-079`, `FR-AUTO-084`–`FR-AUTO-086`,
  `FR-AUTO-089`); `tests/robustness.rs` — block fields and members before
  and after.
- `src/crdt.rs` — `LocalChanges` (`take_local_changes`,
  `prune_local_changes`), the observers on properties, `map:fields`, and
  the block roots recording a device's own changes, `merge_local_update`
  (WASM `mergeLocalUpdate`), `run_automations_for` (members now and before
  from the entry blocks, `fired_in`/`run_in` inside the write, the rest
  left to the device), `automation_inputs`, `write_automation_properties`
  (block fields checked first, then written in one transaction),
  `run_scheduled_automation`, `rich_text_to_plain` and
  `plain_to_rich_text` (an entry's label as text), WASM `runAutomation`
  (the members before); `web/src/lib/app/pageDocument.svelte.ts`
  (the editor's update merged as local), `web/src/lib/api/automationReports.ts`
  (`parseLocalChanges`); `web/src/lib/app/automationValues.svelte.ts`
  (`blockVariables`, `entryMember`: the picker's entries as block fields),
  `web/src/lib/app/automationRunner.ts` (`leftToDevice`, `membersOf`,
  `misnamedBlock`: the device's runs with members now and before).
- DR-0060 stage 3 (own-page tables): `src/crdt.rs` (`automation_lookup`,
  `page_list_members`, `misnamed_block`, `automation_field_value`,
  `written_label`, `write_automation_properties` for `table`/`row`/`column`);
  `crates/planrs-automation/src/` (`model.rs` `Automation::location_label`,
  `rules.rs` removing `Lookup::Table` bypass and reading display column names
  in `labels_of`; `run.rs` and `analysis.rs` for typed row cell
  unwrapping/wrapping, `()` clearing, `list` appending, and updated
  `FR-AUTO-042` schedule refusal wording); `web/src/lib/app/automationValues.svelte.ts`
  (reading `column`/`row` blocks from `snapshot.inside`, 0-row table templates),
  `web/src/lib/app/automationHandles.ts` (`named()` distinguishing `'table'`
  vs `'checklist'` with display column labels; `tablesFor`/`withTables`/
  `keyedByColumn` retired), `web/src/lib/app/automationRunner.ts`
  (`misnamedBlock`, `membersOf`, `ruleActionsWritable` for in-page table rows),
  `web/src/lib/models/automations.ts` (`Slot.typed`, display labels in
  `automationLabels`/`locationLabels`), and
  `web/src/lib/components/automations/expressionValues.ts`
  (`forEachListBlock`).
