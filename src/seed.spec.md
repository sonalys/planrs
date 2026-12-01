# Demo workspace seed Specification

Status: implemented (2026-12-01)

Scope: the starter documents created once for a new workspace and the access
fixtures they expose. It covers the gallery page that demonstrates views, tags,
tables, checklists, a canvas, read-only sharing, and reference redaction
together.

Implemented by: `src/seed.rs` (`create_starter_workspace`, `Seeder`). Related
specs: [`product.spec.md`](../docs/specs/product.spec.md) (`FR-WORKSPACE`,
`FR-ACCESS`), [`TableBlock.spec.md`](../web/src/lib/components/table/TableBlock.spec.md),
[`ChecklistBlock.spec.md`](../web/src/lib/components/page/ChecklistBlock.spec.md).

## Context

Setup creates the demo workspace on the server so every client opens the same
documents instead of racing to seed them from the browser. The starter content
must exercise the product's page model end to end and give reviewers fixtures
for access checks: a public page that is readable but not writable, a
workspace-only page that must redact for guests, and a single page that shows
every page content type together.

The general workspace and access rules stay in `product.spec.md`; this spec owns
only which documents the seed creates and the access relations it installs.

## Actors

- **Bootstrap administrator** — the first account; owns every seeded document.
- **Member** — an authenticated non-admin user; reads seeded documents through
  folder grants and cannot write them.
- **Guest** — a public principal that opens the public link; reads the Resources
  folder and never writes.

## Definitions

- **Gallery** — the seeded **All features** page.
- **Read-only fixture** — a seeded document with a direct `viewer` grant for the
  `member` role and the public subject.
- **Private fixture** — a workspace-only seeded document with no public grant.

## Functional requirements

### Starter documents

- **FR-SEED-001** When the first administrator is created, the system shall seed
  exactly one workspace index, a welcome page, a feature tour, a project hub, a
  launch checklist, a release tracker, a shared-resources page, a gallery, a
  read-only checklist page, a read-only table entry page, and a private notes
  page.
- **FR-SEED-002** The seed shall create the checklist item, table row, and
  source documents referenced by the gallery before any view or cell points at
  them.
- **FR-SEED-003** The Resources folder shall grant the public subject `viewer`,
  and the read-only checklist and read-only table entry documents shall each
  grant the `member` role and the public subject a direct `viewer` relation.

### Gallery content

- **FR-SEED-004** The gallery shall contain a view of the read-only checklist
  page's checklist block, of its table block, and of one of its text blocks,
  each expressed as a `view` block with `$ref` (the page) and `block` (the
  viewed block's id) (DR-0034).
- **FR-SEED-005** The gallery shall contain one local checklist, one local table,
  and user properties including a `Tags` list, so views, tags, tables, and
  checklists appear on one page.
- **FR-SEED-006** The gallery local table shall include the read-only table
  entry as a row whose cells link to that page's properties, and the private
  notes page as a row whose cells stay hidden from readers without access.
- **FR-SEED-007** The gallery text shall reference the private notes page, so a
  guest sees a redacted reference while an owner sees the linked page.
- **FR-SEED-008** The gallery shall contain one `canvas` block whose objects
  are documents that are parts of that block (`parent` is the gallery page and
  `source` is the block id), with at least one object of each shape kind
  (`rectangle`, `ellipse`, `diamond`, `text`), one object whose `text` is a
  reference to another seeded page's `title` property, one dashed,
  straight-cornered box, two arrows that each join two of its shapes (one of
  them bent through a dot), and every `fill` and `stroke` stored as the colour
  property type.
- **FR-SEED-009** Every seeded checklist block shall name a list document of
  its own (`checklist.$ref`) whose `parent` is the block's page and whose
  entries are parts of that list, and no seeded page shall keep checklist
  entries in a page-level `checklist` section (`FR-CHECK-054`, DR-0034).
- **FR-SEED-010** The project hub shall hold a view of the launch checklist's
  checklist block, and the feature tour a view of the gallery's canvas block,
  so a new workspace shows views of a checklist, a table, a text block, and a
  canvas.

## Non-functional requirements

- **NFR-SEED-001** Seeding shall be idempotent with respect to roles and shall
  run only while the workspace has no documents, so a restart or a second setup
  request cannot duplicate the gallery or its fixtures.

## Out of scope

- Work projections and source resolution inside the editor; owned by
  `TableBlock.spec.md`, `ChecklistBlock.spec.md`, and `RichTextEditor.spec.md`.
- Access inheritance and public write caps; owned by `FR-ACCESS` and `FR-AUTH`
  in [`product.spec.md`](../docs/specs/product.spec.md).
- Existing-workspace migrations; the seed applies to a new workspace only.

## Acceptance criteria

- `FR-SEED-001`–`FR-SEED-003` — `src/seed.rs`
  (`seeds_index_pages_and_public_sharing`) counts the seeded page documents,
  checks the public folder grant, and asserts the direct viewer grants.
- `FR-SEED-004`–`FR-SEED-007` — `src/seed.rs`
  (`seeded_pages_render_references_and_public_view_access`) asserts the gallery's
  three view blocks (each `view.block` exists on the read-only checklist page
  and is not a view), local table rows and cells, `Tags` and `Related pages`
  properties, redacted private reference target, and the public read/write
  matrix.
- `FR-SEED-008` — `src/seed.rs`
  (`seeded_pages_render_references_and_public_view_access`) asserts the gallery's
  single canvas block, its seven object documents with their `parent` and
  `source`, the shape kinds the five shapes cover, the one `text` reference to
  a page `title`, the dashed, straight-cornered box, the two arrows whose
  `start` and `end` reference shapes of the same canvas (exactly one with a
  non-empty, even-length `points` list), and the `color` type of every `fill`
  and `stroke`.
- `FR-SEED-009` — `src/seed.rs`
  (`seeded_pages_render_references_and_public_view_access`) follows every
  checklist block's `checklist.$ref` to a list whose `parent` is the page and
  whose entries have the list as `parent`, compares the launch checklist's
  labels and checked states, and asserts no page keeps a non-empty `checklist`
  section.
- `FR-SEED-010` — `src/seed.rs`
  (`seeded_pages_render_references_and_public_view_access`) asserts the project
  hub views exactly the launch checklist's checklist block and the feature tour
  exactly the gallery's canvas block.
- `web/src/lib/components/page/seedPages.test.ts` parses every seeded page name,
  including the gallery and both read-only fixtures.

## Open questions

None.
