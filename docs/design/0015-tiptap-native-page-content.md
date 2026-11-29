# DR-0015: Tiptap-native page content with reference-backed checklist items

Status: proposed (2026-11-29)

Depends on DR-0013 and DR-0014. Supersedes the rendering split in DR-0014
once the page fragment becomes authoritative.

## Context

The current page renders authored text in per-run ProseMirror editors and
checklists, tables, and views as opaque Svelte blocks. That split created the
selection bridge, manual caret traffic between editors, per-section fragments,
block-end carets, and most of the focus bugs. The block data model is already
one ordered `page_blocks` array, but the editing surface still treats each
block as a separate contenteditable root.

Two simplifications are now the target:

- Headings are ordinary Tiptap heading nodes inside rich text, not a block
  kind. The table of contents reads `h1`/`h2`/`h3` from the page document.
- Checklist rows are native Tiptap task-list structure, not a single opaque
  checklist block. A row's label and checked value can come from a referenced
  document, so copies share values until they are unlinked.

## Decision

- One ProseMirror document is authoritative for a page body. It is stored in
  one `page-body` Yjs fragment. `page_blocks` remains only the seed and the
  server-visible ordered summary; it is not pushed over a live fragment.
- Text, headings, lists, and task lists are native ProseMirror nodes. Tiptap
  owns caret movement, selection, Enter/Backspace, list indentation, and
  page-document undo/redo.
- A checklist row is a task item node with attributes:
  - an optional item document reference,
  - the label path,
  - the checked path.
  When a reference is present, the NodeView reads the label and checked value
  from that document and writes toggles/label edits back to it. Without a
  reference, the row owns its values.
- Copy and cut preserve the item reference. Pasting a row or a checklist block
  creates another view of the same item documents. "Unlink" clones the
  referenced document or item documents and rewrites the node to own the new
  copy.
- A checklist block is a task list node; a checklist document reference is a
  task-list container whose rows point at the same item documents.
- Unlinking is explicit. The default copy/cut behavior never clones documents.
- The TOC scans native heading nodes and produces `toc:<section-id>:<index>`
  focus keys so it can target an individual heading inside one text block.
- The existing opaque `ChecklistBlock`, table, and view NodeViews remain as
  node views for data-backed content until their native replacement lands.
  Their content ownership and access checks do not move into the page document.

## Migration sequence

1. Make the `page-body` fragment authoritative: seed an empty page once, stop
   pushing `flowSections` values into a live editor, and make structural edits
   editor transactions.
2. Delete the per-run flow editor path and `pageFlowRuns`.
3. Convert heading blocks to native heading nodes. Stop creating `heading`
   blocks; migrate seed data. Keep the TOC query on `h1`/`h2`/`h3`.
4. Replace checklist blocks with task-list nodes whose rows carry item refs.
5. Delete the selection bridge, keyboard caret guards, manual arrow
   navigation, block-end carets, and per-run focus handles that only exist to
   cross separate contenteditable roots.

## Consequences

- **Positive** — one selection/caret/undo model for the page body; headings and
  task lists are native; copy/cut share values by reference; unlinking is an
  explicit data operation.
- **Positive** — the TOC has one source: heading nodes in the page document.
- **Negative** — a reference-backed task row still renders a small nested
  editor for its label, so cross-document label editing remains an editor
  boundary. It is no longer a boundary for list structure, selection between
  rows, or Enter/Backspace.
- **Negative** — checklist item undo still spans the page document (row
  structure) and item documents (label/checked values). The page history must
  keep inverse operations for the reference-backed values.
- **Invariant** — copying never silently forks shared checklist values.
  Unlinking is the only clone path.
