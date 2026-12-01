# DR-0016: Clones keep the source author and access grants

Status: accepted (2026-11-29)

Depends on DR-0003 and DR-0006.

## Context

Duplicating a page, unlinking a copied checklist, and cloning checklist item or
table documents created a plain new document owned by the user who ran the
copy. Ownership is a relation grant, not just display metadata, so a reader
could turn read-only source data into a copy they own and can share or edit.
`created by` and `updated by` also flipped to the copier because the first
stored event was theirs.

The product needs copies to be useful while preserving the source's access
boundary. A copy must not be a new privilege.

## Decision

- A clone is created by the server through `clone_document`, never by a plain
  client-side `createDocument` followed by a state write.
- The clone's CRDT state is copied as one synthetic event attributed to the
  source's author. `created by` and `updated by` therefore both name the
  source author at creation. The source author is the one recorded on the
  source document (`documents.author_id`), not the actor of its oldest
  surviving update: compaction removes old updates, and the author must not
  change with it (DR-0006, `NFR-RELIABILITY-004`).
- The clone copies the source document's direct access relations, including
  its owner, editors, viewers, and public viewer grant. The cloning user is
  not granted ownership. Folder-derived grants still apply from the clone's
  placement, exactly as for any other new document.
- Placement is explicit. Client-supplied `folder` or `parent` replaces the
  source placement instead of leaving both placement keys on the clone.
- Reading the source is required. A source the caller cannot read returns
  `Not found`.
- Legacy or newly copied data may be replaced freely; there is no migration
  path for clones created before this decision.

## Consequences

- **Positive** — cloning a readable document cannot mint ownership. The copy's
  audit trail starts with the source author.
- **Positive** — a viewer of the source stays a viewer of the clone; an editor
  stays an editor.
- **Negative** — a caller who can read but not write the source may create a
  clone they cannot edit, because the clone mirrors the source grant. The
  unlinking UI already requires write access to the source and explains the
  read-only case.
- **Negative** — an initial rewrite of the cloned page structure (rewriting a
  checklist section to point at cloned item documents) is a later update by
  the cloning user, so `updated by` advances after creation. `created by` and
  ownership stay with the source author.
- **Invariant** — a copy never transfers ownership implicitly. Ownership
  changes only through the explicit transfer path.
- **Invariant** — the server copies opaque CRDT bytes; it does not interpret
  blocks, sections, or checklist entries.

## Notes

### 2026-11-30: copying a read-only page with its parts

The consequence above, that a reader may create a clone they cannot edit,
used to stop at the page itself: the documents that are part of a page are
placed under it, and placing a document under a parent takes write access to
the parent, which the reader does not have on the copy. Inside one
`applyDocumentBatch` request a clone may now be placed under an earlier clone
of the same request whatever the caller's access to it, and a clone's content
update is applied although the caller cannot write the copy. The decision
and its invariants are unchanged: every copy mirrors the direct grants of its
own source, the copying user owns none of them, and the rewrite of the copied
structure is a later update by the copying user. See DR-0022, "Deep copies
of read-only documents", and `FR-SYNC-030`–`032`.

## Code anchors

- `src/controller/router.rs` — `clone_document_service`,
  `validate_document_placement`, `GraphqlMutation::clone_document`
- `src/adapters/postgres.rs` — `DocumentRepository::clone_document`
- `src/ports/repository.rs` — `DocumentRepository::clone_document`
- `web/src/lib/api/workspaceSocket.ts` — `cloneDocument`
- `web/src/lib/app/duplicate.ts`, `web/src/lib/app/checklistPaste.ts` — `duplicatePage`, `unlinkChecklistBlock`
- `src/controller/router.rs` tests —
  `cloning_preserves_source_author_and_direct_relations`
