# Demo workspace seed Specification

Status: implemented (2026-12-11)

Scope: how the client recognises an empty workspace, who may fill it with the
demo content, what they and everyone else see, and which documents and access
fixtures the demo creates. The demo includes a gallery page that shows views,
tags, tables, checklists, a canvas, read-only sharing, and reference redaction
together.

Implemented by: `web/src/lib/app/workspace/demoWorkspace.ts` (`planDemoWorkspace`,
`findDemoFolders`, `isWorkspaceEmpty`, `addDemoContent`),
`web/src/lib/app/workspace/demoWorkspace/pages.ts` (seed page and block
builders), `web/src/lib/app/workspace/demoWorkspace/automations.ts`
(`seedGalleryAutomations`),
`web/src/lib/collab/indexDocument.ts` (`addWorkspaceFolders`),
`web/src/lib/app/workspace/workspaceSeed.svelte.ts` (`workspaceSeedState`,
`seedDemoWorkspace`), `web/src/lib/app/workspace/workspaceIndex.svelte.ts`
(`WorkspaceIndexMissingError`), `web/src/lib/app/workspace/workspaceLoad.ts`,
`web/src/lib/components/workspace/EmptyWorkspace.svelte`, and `App.svelte`. Related
specs: [`product.spec.md`](../../../../../docs/specs/product.spec.md)
(`FR-WORKSPACE`, `FR-ACCESS`), [`TableBlock.spec.md`](../../components/table/TableBlock.spec.md),
[`ChecklistBlock.spec.md`](../../components/checklist/ChecklistBlock.spec.md),
[`CanvasBlock.spec.md`](../../components/canvas/CanvasBlock.spec.md). Design:
[DR-0035](../../../../../docs/design/0035-client-seeded-demo-workspace.md);
the stored view block shape follows
[DR-0037](../../../../../docs/design/0037-views-name-a-block.md), and the
checklist block with its entry blocks, table block with its column and
row blocks, and canvas block with its canvas object blocks follow
[DR-0060](../../../../../docs/design/0060-document-schema.md).

## Context

Setup creates only the first administrator and the `admin` group's grants; it
creates no documents (`FR-WORKSPACE-003`). A new workspace therefore starts
empty. The client notices that and offers an administrator the demo content,
which exercises the product's page model end to end and gives reviewers
fixtures for access checks: a public page that is readable but not writable, a
workspace-only page that must redact for guests, and a single page that shows
every page content type together. People who cannot add the demo are told the
workspace is empty instead of being shown an empty folder or an error.

The general workspace and access rules stay in `product.spec.md`; this spec owns
the empty state, the seeding action, which documents the demo creates, and the
access relations it installs.

## Actors

- **Administrator** — a member in the `admin` group; the only
  actor who can add the demo, and the owner of every document it creates.
- **Member** — an authenticated non-admin user; sees the empty state without an
  action, and reads seeded documents through folder grants without writing them.
- **Guest** — a public principal that opens a public link; never sees the empty
  state, reads the Resources folder, and never writes.

## Definitions

- **Empty workspace** — a workspace for which a complete online listing returns
  no live page documents, or which has no workspace index yet.
- **Gallery** — the seeded **All features** page.
- **Read-only fixture** — a seeded document with a direct `viewer` grant for the
  `member` group (`group:member`) and the public subject.
- **Private fixture** — a workspace-only seeded document with no public grant.

## Functional requirements

### Starter documents

- **FR-SEED-001** When an administrator adds the demo content to an empty
  workspace, the client shall create exactly one welcome page, a feature tour, a
  project hub, a launch checklist, a release tracker, a shared-resources page, a
  gallery, a read-only checklist page, a read-only table entry page, and a
  private notes page, and shall create no second workspace index.
- **FR-SEED-002** *(amended by `FR-SEED-026`, DR-0060 stage 4)* Checklist
  entries, table columns and rows, and canvas objects are blocks of their page
  and are written with it, with zero part documents (no checklist, table row,
  or canvas object documents) created (DR-0060 stages 2–4).
- **FR-SEED-003** The Resources folder shall grant the public subject `viewer`,
  and the read-only checklist and read-only table entry documents shall each
  grant the `member` group (`group:member`) and the public subject a direct `viewer` relation.

### Gallery content

- **FR-SEED-004** The gallery shall contain a view of the read-only checklist
  page's checklist block, one of its table block, and one of its introductory
  text block, each expressed as a `view` block with `$ref` (the page) and
  `block` (the viewed block's id) (DR-0037).
- **FR-SEED-005** The gallery shall contain one local checklist, one local table,
  and user properties including a `Tags` list, so views, tags, tables, and
  checklists appear on one page.
- **FR-SEED-006** The gallery local table shall include plain row blocks whose
  `reference` column holds a reference value pointing to the read-only table
  entry page and another row pointing to the private notes page, so readers
  with access follow the read-only page link while the private notes reference
  stays redacted for readers without access (`FR-TABLE-006`, `FR-TABLE-104`,
  DR-0060 stage 3).
- **FR-SEED-007** The gallery text shall reference the private notes page, so a
  guest sees a redacted reference while an owner sees the linked page.
- **FR-SEED-008** *(storage amended by `FR-SEED-026`, DR-0060 stage 4)* The
  gallery shall contain one `canvas` block whose objects are `canvas_object`
  blocks inside that canvas block (with zero canvas object documents created),
  with at least one object of each shape kind (`rectangle`, `ellipse`,
  `diamond`, `text`), one object whose `text` is a reference to another seeded
  page's `title` property, one dashed, straight-cornered box, two arrows that
  each join two of its shapes by sibling block ID (one of them bent through a
  dot), and every `fill` and `stroke` stored as the name of a canvas ink
  (`FR-CANVAS-144`).
- **FR-SEED-026** (DR-0060 stage 4) Every seeded canvas block of a page shall
  store its height (`420`) in `map:fields` (storing no legacy `block.canvas`
  payload) and hold its objects as `canvas_object` blocks inside that `canvas`
  block in the page document, with arrow `start` and `end` stored as sibling
  block ID strings, creating zero canvas object or other part documents across
  the entire demo batch (`FR-CANVAS-234`–`236`).
- **FR-SEED-023** Every shape and arrow dot on the gallery's seeded canvas
  (`FR-SEED-008`) shall be placed below the canvas toolbar's top band and
  above its bottom zoom controls so no seeded object is obscured at 100% zoom.
- **FR-SEED-025** (amended by DR-0087) When seeding the gallery page (**All
  features**), the seed shall include valid, non-conflicting shape-2 visual
  flow automations exercising triggers, conditions, boolean logic gates, value,
  math, string, template, inline-object, and pure `If / Else` transforms,
  compact Hero-expandable `Map List` (with `Each item` start, `Mapped item`
  output, and pure `Map List` → `Set Value` whole-checklist replacement rather
  than `For Each`), and scheduled flows, alongside supporting typed properties
  on that page (preserving all existing blocks and properties), such that every
  seeded automation passes analysis with zero problems and zero
  cross-automation watch/write overlaps and executes cleanly.

### Checklists, tables, and views

- **FR-SEED-017** Every seeded checklist block of a page shall hold its own
  entries as entry blocks inside it, written with the page, each with its
  label, checked state, and indent and with no document of its own, and shall
  name no list document; no seeded page shall keep checklist entries in a
  page-level `checklist` section (`FR-CHECK-054`, `FR-CHECK-070`, DR-0060).
- **FR-SEED-024** (DR-0060 stage 3) Every seeded table block of a page shall
  hold its columns as `column` blocks and its rows as plain `row` blocks inside
  that `table` block, written with the page, with cell values stored as typed
  fields of each `row` block keyed by column id, storing no legacy `block.table`
  payload and creating no separate row documents (`FR-TABLE-100`,
  `FR-TABLE-104`, `FR-TABLE-106`).
- **FR-SEED-018** The project hub shall hold a view of the launch checklist
  page's checklist block, and the feature tour a view of the gallery's canvas
  block, so the demo shows views of a checklist, a table, a text block, and a
  canvas; every seeded view shall name a block that exists on its source page
  and is not itself a view.

### Stored layout (DR-0068)

`FR-SEED-019` is accepted with DR-0068 package 5 step 5d-2 (`FR-SEED-017`
stores each entry's label in the page's labels root instead of a field).
`FR-SEED-020` and `FR-SEED-021` remain proposed until their packages.

- **FR-SEED-019** (DR-0068) The demo shall store each checklist
  entry's label in its page's labels root, as the rich-text format, and in
  no field.
- **FR-SEED-020** (proposed, DR-0068) The demo shall store each list and
  dictionary property's items one by one in the shared value roots.
- **FR-SEED-021** (proposed, DR-0068) The demo shall store each text and
  heading block's content in its page's body as the rich-text format, with
  no copy in the block's record, and no HTML anywhere.

### Properties by id (DR-0068)

- **FR-SEED-022** *(amended by `FR-SEED-026`, DR-0060 stage 4)* The demo shall
  store each seeded page's user properties by id, as the server and the
  properties panel read a page's properties (`FR-COLLAB-065`), and shall create
  no part documents.

### Empty state

- **FR-SEED-009** When a signed-in, online, non-guest session finds the
  workspace empty, and no page is open, the main area shall show that the
  workspace is empty instead of the folder view.
- **FR-SEED-010** The empty state shall offer the action that adds the demo
  content only to an administrator.
- **FR-SEED-011** For anyone who is not an administrator, the empty state shall
  say the workspace is empty and offer no action.
- **FR-SEED-012** When the server refuses to let a signed-in session create the
  missing workspace index, the client shall show the empty state rather than
  report an error.
- **FR-SEED-013** While the demo is being added, the action shall be disabled
  and say so; when it finishes, the client shall reload the page tree and open
  the welcome page; when it fails before any document is stored, the empty
  state shall show the error and offer the action again.
- **FR-SEED-014** When the demo documents are stored but installing their
  access grants fails, the client shall still open the welcome page and shall
  warn that sharing the demo failed.
- **FR-SEED-015** While a session shows the empty state because the workspace
  has no index, the client shall look for the index again periodically and
  shall load the workspace once one exists.
- **FR-SEED-016** The action shall write nothing, and shall say why, when the
  client is offline or the page index is not loaded.

## Non-functional requirements

- **NFR-SEED-001** Adding the demo shall list the workspace again from the
  server immediately before writing and stop without writing when a live page
  exists or the listing came from the device cache; it shall
  create every seeded document in one all-or-nothing request, and shall first
  find the folders named Projects and Resources directly inside the Workspace
  folder, adding either one that is missing there in one index update, and
  place the pages in the folders found, so no seeded page is left outside
  the tree.

## Out of scope

- Work projections and source resolution inside the editor; owned by
  `TableBlock.spec.md`, `ChecklistBlock.spec.md`, and `RichTextEditor.spec.md`.
- Access inheritance and public write caps; owned by `FR-ACCESS` and `FR-AUTH`
  in [`product.spec.md`](../../../../../docs/specs/product.spec.md).
- Adding the demo to a workspace that already has pages, and removing it again.
- Two administrators adding the demo at the same moment; see DR-0035.

## Acceptance criteria

- `FR-SEED-001`–`FR-SEED-003`, `NFR-SEED-001` (one batch, folders) —
  `web/src/lib/app/workspace/demoWorkspace.test.ts` decodes the planned batch,
  counts the 10 seeded page documents and asserts zero part documents, checks
  placement, the public folder grant and the direct viewer grants;
  `demoWorkspace.test.ts` ("finds Projects and Resources inside the
  Workspace folder, or null") and `web/src/lib/collab/indexDocument.test.ts`
  ("adds inside the Workspace folder only the named folders it lacks, in one
  update") check how the demo's folders are found and added.
- `FR-SEED-004`–`FR-SEED-007` — `demoWorkspace.test.ts` asserts the gallery's
  three view blocks, its one local checklist, local table column and plain row
  blocks (with `reference` cells pointing to the read-only table entry page and
  the private notes page), `Tags` and `Related pages` properties, and the
  private reference.
- `FR-SEED-002`, `FR-SEED-017`, `FR-SEED-024`, `FR-SEED-026` —
  `demoWorkspace.test.ts` ("gives every checklist block entry blocks of its own,
  written with its page" and "links the pages and fills the gallery with views,
  tables, and checklists") checks that each checklist block stores only its id
  and type and holds `entry` blocks inside it, that each seeded table block
  stores only its id and type (no `block.table`) and holds `column` and plain
  `row` blocks with typed cell fields inside it in the page document, that the
  seeded canvas block stores only its id, type, and `height` field (no legacy
  `block.canvas`) and holds `canvas_object` blocks inside it, that zero seeded
  documents are parts (10 page documents total), compares the launch checklist's
  labels and checked states, and asserts no page keeps a non-empty `checklist`
  section.
- `FR-SEED-004`, `FR-SEED-018` — `demoWorkspace.test.ts` ("names an existing,
  non-view block of the source page in every view") checks every view stores
  only `$ref` and `block` and names a non-view block of another seeded page,
  that the project hub views the launch checklist's checklist block, the
  gallery the read-only page's checklist, table, and introduction, and the
  feature tour the gallery's canvas block.
- `FR-SEED-008`, `FR-SEED-023`, `FR-SEED-026` — `demoWorkspace.test.ts` asserts
  the gallery's single canvas block (`height: 420` in `map:fields`, no legacy
  `block.canvas`), its seven `canvas_object` child blocks inside that canvas
  block (zero part documents), the shape kinds the five shapes cover, the one
  `text` reference to a page `title`, the dashed, straight-cornered box, the
  two arrows whose `start` and `end` are sibling block ID strings of shapes in
  the same canvas (exactly one with a non-empty, even-length `points` list), an
  ink name in every `fill` and `stroke`, and that every shape and arrow
  waypoint sits below the top toolbar band and above the bottom zoom controls
  inside the 420px canvas.
- `FR-SEED-025` — `demoWorkspace.test.ts` decodes the gallery page's seeded
  `map:automations` register and supporting typed properties (confirming all
  existing blocks and properties remain intact), verifies that the seeded
  shape-2 visual flow automations cover triggers, conditions, boolean logic
  gates, value/math/string/template/inline-object transforms, compact
  Hero-expandable `Map List` with `Each item` and `Mapped item` anchors, pure
  Replace-Only `Map List` → `Set Value` checklist replacement (zero `For Each`),
  and scheduled flows, analyzes every seeded automation through real WASM with
  zero problems and zero cross-automation watch/write overlaps, and verifies
  that they execute cleanly.
- `FR-SEED-009`–`FR-SEED-011`, `FR-SEED-013` —
  `web/src/lib/components/workspace/EmptyWorkspace.test.ts` renders the empty state
  for an administrator and for a member, and the busy and failed states.
- `FR-SEED-009`, `FR-SEED-012`, `NFR-SEED-001` (listing before writing) —
  `demoWorkspace.test.ts` (`isWorkspaceEmpty`, `addDemoContent`) covers when
  the workspace counts as empty, that seeding stops without writing when the
  fresh listing has a page, and the order folders → batch → grants.
- `FR-SEED-013`, `FR-SEED-014` — `demoWorkspace.test.ts` (`addDemoContent`):
  a refused batch rejects without installing grants; a refused grant step
  after the batch is reported in the outcome.
- `FR-SEED-003`, `FR-SEED-007` (guest access) — `demoWorkspace.test.ts`
  ("demo access fixtures") evaluates the planned grants in the WASM access
  model: a guest reads the shared page, the gallery, and both fixtures without
  writing them, and reads neither the private notes nor the welcome page.
- `FR-SEED-012`, `FR-SEED-015` — running app: with the administrator created
  through `POST /api/setup` only (so no client made an index), a member who
  joins sees the empty state and no error while `createDocument` answers
  `Forbidden`; the tab asks again every twenty seconds, and leaves the empty
  state within one interval of an administrator creating the index.
- `FR-SEED-016` — the guards at the top of `seedDemoWorkspace` and in its
  `listPages`; no automated test (`workspaceSeed.svelte.ts` has none of its
  own).
- `FR-SEED-022` (DR-0068 6a-3c) — `demoWorkspace.test.ts` ("writes its
  pages by id by default and its parts by name": the welcome page's
  `Status` read by id once declared and not by name before; no part lists
  a property by id), and "writes a page by id when pages are read by id"
  (the projection of every page equal to what the demo wrote by name
  before). The demo was reseeded with this package: a demo added before
  it holds its user properties by name, which are no longer read
  (`FR-PROP-095`).
- `FR-SEED-019` (DR-0068, accepted with package 5 step 5d-2):
  `demoWorkspace.test.ts` ("stores each checklist entry's label in its
  page's labels root, and in no field") decodes the planned batch and finds
  each of the 20 entries' labels in `text:labels`, reading as the entry's
  label, and no `label` field.
- `FR-SEED-020`–`FR-SEED-021` (proposed, DR-0068) — tests to come with the
  record's packages 6 and 8: `demoWorkspace.test.ts` decodes the planned
  batch and finds the `Tags` list's items in `map:values` and
  `list:value-order` (package 6), and every text and heading block's
  content in `text:body` as the format's elements, no record `value` or
  `level`, and no string holding HTML markup (package 8).
- `web/src/lib/components/page/seedPages.test.ts` parses every seeded page name,
  including the gallery and both read-only fixtures.
- Running app: after setup the administrator sees the empty state with the
  action, adds the demo, and lands on the welcome page; a member invited into an
  empty workspace sees the empty message without an action; a guest opens the
  gallery through its public link read-only.

## Open questions

None.
