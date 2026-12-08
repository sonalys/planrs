# DR-0067: Blocks are read tolerantly: writers may store anything within the document's limits, a known field of the wrong type reads as its zero value, each name has one source, and one block that cannot be shown costs only itself

Status: accepted (2026-12-04); proof of concept. Amends DR-0060 (stage 2:
what a block's field may hold, and how a block is read whole) and DR-0066
(what an automation reads of a field holding another type). DR-0068
(proposed) would amend its rich text: no HTML is parsed, a string is rich
text only in the core's own format, and an entry's `label` is no field.

## Context

DR-0060 stage 2 made a checklist's entries blocks of the page, each field of
a block held one by one in `map:fields`. Scripts will soon write any field,
and any client can already store any plain value there: the server checks a
field's size, the number of a block's fields, and the shape of its key,
never its kind. The readers did not follow:

- **The core's writers refused other kinds.** A whole-block write checked
  every field against the kind its block's type declares, so copying and
  pasting a block with one malformed entry failed, and so did re-adding a
  remembered one.
- **Any field name hid the block's own value.** A block read whole took
  every field over the stored record, so a field `value` on a text block
  (`a|value`) hid the text, and a field `page` on an entry (`e1|page`)
  pointed it somewhere the checklist's own readers did not see.
- **One bad value took down the page.** The page is drawn from one derived
  list and one editor document; a value of another type (`canvas.objects`
  not a list, a heading's `value` not text) threw while the whole page was
  drawn.
- **An automation read a tick holding text as text**, so `filter(|t|
  t.checked)` failed the run over the whole list.
- **A referenced value was parsed as HTML in an element of the live
  document**, where an `<img onerror>` runs.

The behavior is specified in [`product.spec.md`](../specs/product.spec.md)
(`FR-COLLAB-038`, `FR-COLLAB-040`–`FR-COLLAB-042`, `NFR-RELIABILITY-030`),
[`ChecklistBlock.spec.md`](../../web/src/lib/components/checklist/ChecklistBlock.spec.md)
(`FR-CHECK-073`–`FR-CHECK-078`),
[`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md)
(`FR-SECTION-118`–`FR-SECTION-121`), and
[`automations.spec.md`](../../crates/planrs-automation/automations.spec.md)
(`FR-AUTO-084`, `FR-AUTO-087`, `FR-AUTO-091`–`FR-AUTO-092`).

## Decision

### Writers

- **A writer may store anything in any field**, within the document's
  limits: the size of a field, the number of a block's fields, the depth of
  a value, the shape of a key, and integers a JavaScript number holds.
  Nothing refuses a value for its kind; the automation editor's type checks
  are editing help, and safety never depends on them. An update is refused
  only for the document's limits.
- **A write that changes a block's type** removes, in that write, the
  fields its old type declared (an entry's `checked`, `label`, `indent`
  when it becomes a view), so a block never carries another type's fields.
- **A write changes only what it names.** The app writes the names it owns
  that differ from what it shows and keeps every other stored name; a
  value shown as its zero value is stored only when its field is next
  written (a tick, a label edit), with the right type, and no other field
  is written.

### Readers

- **Reading never fails for a value.** The core, the server, and the
  browser load, serve, merge, and show a page whatever its blocks' fields
  and records hold. A record that is no object, a record whose id is not
  its key, or an order element that is no id is skipped by a read; the
  checked path the server stores through still refuses it.
- **A known field holding another type, or missing, reads as its type's
  zero value**: `checked` false, `label` empty, `indent` 0; an entry's
  `page` that is no object, or whose `$ref` is not text, is empty, or is
  blank, points at nothing. The stored value is left as it is.
- **Each name has one source.** `id`, `type`, and `parent` come from the
  block and where it lies; the fields its type declares (`checked`,
  `label`, `indent` of an entry) always come from `map:fields`, and a copy
  of such a name in the stored record is ignored; the names its type keeps
  in its record (`page` of an entry; `value`, `level`, `checklist`, `view`,
  `draft`, `table`, `canvas`, `image`, `link`) and any other name the stored
  record holds come from the record, never from a field of the same name;
  any other field is custom: kept, passed through, and ignored by the app. The core, the device, and the browser's
  Yjs reader apply the same rule, so they agree on what a block holds.

### Isolation

- **One block that cannot be shown costs only itself.** Each page block
  and each checklist row is drawn inside its own error boundary; one that
  cannot be drawn shows a placeholder naming its type with a Remove button,
  the rest of the page is drawn, and the error is logged once.
- **A block of a type the app does not know** is shown at the top level as
  a placeholder, kept, movable, and removable. A block inside a checklist
  that is no entry is a placeholder row, never deleted by itself, and never
  a member of the list for automations.
- A boundary catches errors while drawing and in effects, not in event
  handlers, timers, or async work: there the normalizers that read each
  block once into the shape the app draws are the defence.
- A bare `{ type: 'checklist' }` block whose entries sat in the page's
  `sections.checklist` shows empty: the proof of concept may prune stored
  data, and there is no migration.

### Rich text

- **Rich text from a block's field or a referenced value is untrusted.** It
  is parsed in an inert document (`DOMParser` or a `<template>`), never in
  an element of the live document, shown only through the editor's schema,
  never serialized back into `innerHTML`, and never set with `{@html}`. The
  browser's Sanitizer is not used: its default strips the `data-*`
  attributes the readers need (`data-doc-ref`, `data-user-id`).
- Read as plain text (an entry's label for an automation), a `<br>` and the
  end of a block element between content are a line break, and a mention is
  matched only inside a tag, never in the text.

### Automations

- **A declared field holding another type reads as not there**: false for a
  tick, nothing otherwise (`FR-AUTO-046`), whether it is a field of a block
  or a member of a list. One malformed member never fails a run over its
  list.
- A write to a block's field still keeps the kind the block's type declares,
  or else the one the editor saw (`FR-AUTO-084`): the automation, not the
  document, holds that rule.
- **Members gained and lost are told in time bounded by the list's size**;
  a list above the cap of 1,000 members fails its trigger with the run's
  reason, without comparing members.
- Undoing a change an automation wrote is the member's own change, and runs
  what watches it.

## Consequences

- **Positive** — No value takes down a page, a run, or the server. Fields
  the app does not know survive every write. The core, the device, and the
  Yjs reader agree on what a block holds.
- **Negative** — A malformed value stays until its field is next written.
  Every reader must go through the normalizers. A copy carries the
  normalized values. The server no longer tells a writer that a field has
  the wrong kind.
- **Invariants** — The limits of size, count, depth, and key shape still
  refuse an update (`FR-COLLAB-038`); a shared type is never a field
  (`NFR-RELIABILITY-025`); nothing a member writes stops the core or the
  server (`NFR-AUTO-002`, `NFR-RELIABILITY-030`). A number reads back as
  the very number written: `serde_json` parses with `float_roundtrip`,
  never to a neighbouring float.
- **Follow-up** — Table rows and cells take the same rules in DR-0060
  stage 3; free-form scripts replace `FR-AUTO-084`'s kind check.

## Alternatives considered

- **Validate kinds on the server** — limits what scripts may store, and
  documents already stored still need tolerant readers.
- **Read a label of another type as its JSON text** — shows data the writer
  did not mean as text; a zero value is uniform across fields.
- **Repair on read** — a read that writes makes updates nobody asked for, on
  every device that opens the page.
- **One error boundary for the page** — loses the whole page to one block.

## Code anchors

- `src/crdt.rs` — `block_fields`, `record_names`, `whole_block`,
  `entry_page`, `shown_blocks`, `stored_block_order`, `field_write`,
  `check_blocks_and_fields`, `read_entries_view`, `entry_slot`,
  `automation_field_value`, `write_automation_properties`,
  `rich_text_to_plain`, `plain_to_rich_text`, `mentioned_in_html`.
- `crates/planrs-automation/src/run.rs` — `present`, `fired_in`;
  `src/model.rs` — `Slot::location`; `tests/robustness.rs`.
- `web/src/lib/models/blockFields.ts`, `checklistView.ts`;
  `web/src/lib/collab/blocksInside.ts`, `pageBlocks.ts` (`setPageBlock`);
  `web/src/lib/app/pageSections.svelte.ts`, `viewSources.svelte.ts`,
  `automationRunner.ts`, `references.svelte.ts`;
  `web/src/lib/editor/richText.ts` (`inertHtml`), `virtualSections.ts`;
  `web/src/lib/components/page/BlockPlaceholder.svelte`,
  `PageSections.svelte`, `ChecklistBlock.svelte`,
  `ChecklistRowContent.svelte`.
