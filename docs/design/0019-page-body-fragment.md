# DR-0019: Live pages use one page-body fragment

Status: accepted (2026-11-29); amended by DR-0058 (2026-12-03): the root is
named `text:page-body`, as every rich-text root is `text:<name>`

Implements the fragment cutover in DR-0015 step 1-2 and supersedes DR-0018's
per-run fragment caveat. Existing page data is not migrated: the development
database and seed data are recreated, as DR-0014 already allows.

## Context

DR-0018 removed whole-block JSON rewrites and coalesced updates, but live pages
still rendered contiguous text and heading runs as separate ProseMirror
editors, each bound to its own Yjs fragment. That kept selection, caret, undo,
and keyboard handling split across editable roots, and structural reconciliation
had to route through `page_blocks` values that are no longer the live text store.

The user chose the simpler end state: one page body, one Yjs fragment, and no
migration of existing live documents. Seed data is authoritative and can be
recreated.

## Decision

- A live page renders one page-root ProseMirror/Tiptap editor. Its document is
  the single Yjs `page-body` XML fragment on the page's one `Y.Doc`.
- `page_blocks` remains the seed and ordered layout/opaque-widget summary. It is
  not the live text store and is not rewritten for text or heading edits.
- Text and heading content is serialized from the `page-body` fragment for
  focus, TOC, reference extraction, and drafts. The fragment is authoritative
  when the summary is stale.
- Structural changes driven by the app (insert, remove, reorder, heading level,
  slash commands) are reconciled into the fragment as a structure-only
  transaction. Matching section ids keep their current fragment content while
  structural attributes and order are updated, so a structural update cannot
  overwrite concurrent text.
- Checklist, table, and view content remains in its existing documents and
  sections. They are atom nodes inside the page body with NodeViews; the page
  fragment never mirrors their content.
- A live page does not mount its page body editor until the collaboration
  document and awareness are available. A Yjs-bound editor never accepts a full
  content replacement from `page_blocks`; it waits for the fragment to load and
  only applies structure insertions, removals, and reorders that preserve
  existing section content.
- The first client to open a page seeds `page-body` from the `page_blocks` seed
  using the existing `planrs-collab` claim flag. Concurrent seeders race on that
  flag; the winner inserts the document and the others observe a non-empty
  fragment. Empty pages seed no content.
- No legacy page content is migrated. A database recreated from seed data is
  the supported upgrade path for this change.

## Consequences

- **Positive** — one selection, caret, keymap, and undo history for authored
  text and headings. Text and headings no longer cross an editor boundary.
- **Positive** — structural app updates preserve live text because the page
  fragment, not `page_blocks`, supplies content.
- **Positive** — the page body has one CRDT root for collaboration, offline
  state, and compaction; per-run fragments are no longer created for live
  pages.
- **Negative** — app-driven structural undo still restores a block from the
  page summary, so undoing the deletion of a non-empty text block is not yet a
  reliable content restore. A later change must make structural edits page
  document transactions.
- **Negative** — the TOC and reference consumers still read a projection of the
  fragment rather than native heading/task nodes; DR-0015's native-heading and
  task-list migration remains.
- **Negative** — a client opening a brand-new page still seeds the fragment
  client-side. The claim flag handles the common race, but server-side seeding
  is the durable follow-up.
- **Invariant** — a live page has exactly one contenteditable page body bound to
  `page-body` (`FR-SECTION-002`, `FR-EDITOR-016`).
- **Invariant** — a structure reconciliation never replaces a section whose id
  already exists; it only updates attributes/order and inserts or removes
  missing sections (`FR-SYNC-008`).
- **Invariant** — a Yjs-bound editor never accepts `setContent` from
  `page_blocks`, and a live page does not mount the editor before collaboration
  is ready (`FR-EDITOR-017`, `FR-SECTION-017`).
- **Invariant** — opaque widget content never enters the page fragment
  (`FR-SECTION-003`).

## Alternatives considered

- **Migrate existing per-run fragments into `page-body`** — rejected: the
  development data model is pre-release and a deterministic reseed is cheaper
  and less risky.
- **Keep per-run fragments and only batch updates** — rejected: it leaves the
  split selection/undo roots that motivated DR-0013 and DR-0015.
- **Server-seed `page-body` from JSON** — deferred: it requires a Rust
  ProseMirror-to-Yjs XML encoder; the client claim is sufficient while data is
  recreated from seed.
- **Rebuild the whole fragment on every structural update** — rejected: it would
  overwrite concurrent text from stale `page_blocks` values.

## Code anchors

- `web/src/lib/collab/pageBody.ts` — the `page-body` root name.
- `web/src/lib/components/page/PageSections.svelte` — one page-root editor and
  its `page-body` collaboration binding.
- `web/src/lib/components/editor/RichTextEditor.svelte` — one-fragment seeding
  and structure-only reconciliation that preserves existing content.
- `web/src/lib/editor/virtualSections.ts` — flow section and widget nodes inside
  the single page document.
- `web/src/lib/components/page/PageSections.flow.browser.test.ts` — one-root,
  `page-body` convergence, and structural-preservation evidence.
- `web/src/lib/collab/updateBatcher.test.ts` — coalesced update evidence.
