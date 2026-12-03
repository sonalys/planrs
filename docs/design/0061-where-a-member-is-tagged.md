# DR-0061: Where a member is tagged is projected from the register: a table the server writes with each update, a store the device writes with each copy; the device that writes a mention keeps the register in line

Status: accepted (2026-12-03); builds on DR-0060 (the register of the
members a document tags) and DR-0050 (an update and its projections in one
statement)

## Context

DR-0060 gave every document a register of the members it tags
(`map:mentions`, keyed by the member's id) and let the server know, when it
stores an update, whether the update changed it. What to do with that was
left for later. A member's profile should list the documents that tag them,
online and offline, showing only what the viewer may read
([`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md)
`FR-PROFILE-005`, `FR-PROFILE-006`).

Two things were missing:

- **Nothing wrote the register.** The editor writes a mention as a
  `userMention` element of rich text, and a `user` property holds
  `{ "$user": "<id>" }`; neither touched `map:mentions`.
- **Nothing could list where a member is tagged** without decoding every
  document, on the server or on the device.

Stored documents with mentions from before the register are not converted:
the data is pruned.

## Decision

### The device that changes a document keeps the register in line

- The core reads whom a document mentions from what it holds
  (`mentioned_members`): every `userMention` element of a `text:` root, by
  its `userId` attribute, and every object with a `$user` string in a plain
  value of a `map:` root, at any depth. `reconcile_mentions` makes the
  register exactly that set, in one transaction, and writes nothing when it
  already is (`FR-COLLAB-032`).
- The browser calls it (`reconcileMentions`) after a change it makes to a
  document, and sends the update with its other writes: for the open page a
  short while after the last local edit (typing is not scanned keystroke by
  keystroke) and before the page is closed; for a document written through
  its own socket, with the write. A change received from another device is
  not reconciled: whoever made it does.
- The rule lives in the core so every writer applies the same one; the server
  still reads only the register, never the text.

### The server projects the register into `document_mentions`

- `document_mentions (document_id, user_id, mentioned_at)`, keyed by document
  and member, with an index by member and time, removed with its document
  (`FR-COLLAB-031`).
- When a stored update changed the register, the same `APPEND_UPDATE`
  statement that stores the event deletes the members no longer tagged and
  adds the new ones with the event's time; a member still tagged keeps the
  time they were first tagged. An update that leaves the register adds no
  work to the statement. A copy (`clone_document_with_id`) and a batch
  document start with whom their stored state tags.
- An entry of the register that is not a member's id is not projected; ids
  are not checked against `users`.
- `userMentions(userId, before, limit)` lists the documents that tag a
  member, newest first, leaving out documents in trash, and filtered by what
  the caller may read with the same scan as the other profile lists. The
  cursor is `<mentioned_at>|<document id>`.

### The device projects the register into its own store

- The browser's offline database gains a `mentions` store (database version
  6): one record per document it holds, `{ id, members, since }`, with a
  multi-entry index on `members`. It is written in the same IndexedDB
  transaction as the document's coalesced state, from the copy that state was
  merged into, whether the change was local, from another tab, or from the
  server, and removed with the document's copy (`FR-SYNC-044`). `since` keeps,
  for each member, when the device first saw them tagged.
- Online, a profile lists what the server answers; offline, it lists the
  documents in the device's store that tag the member, intersected with the
  document summaries the device holds for the signed-in member (what the
  server let them read when they were last listed), leaving out documents in
  trash, newest first by `since`.

## Consequences

- **Positive** — A member's profile lists where they are tagged with one
  indexed query on the server and one index read on the device; neither reads
  a document's text. The server learns who a document tags without knowing
  the editor's schema. Telling a member they were tagged later needs no change
  to documents or to this table.
- **Negative** — The register lags behind a document by the debounce, and a
  register left stale by concurrent edits (one device tags a member inside a
  paragraph another deletes) stays stale until the next local change to that
  document. A device that does not know where a newer client stores a mention
  would take that member out when it reconciles. The device's offline list
  holds only the documents it keeps offline, and its times are when the
  device saw a member tagged, not when the server stored it.
- **Invariants** — The server writes to no document (DR-0060). The register
  is the only input of both projections. `document_mentions` changes only in
  the statement that stores the update that changed the register, or with the
  document's creation. The device's projection changes only with the
  document's stored copy.
- **Follow-up** — Notifying a member when they are tagged.

## Alternatives considered

- **The server reads mentions from the text** — the server would have to know
  the editor's schema and decode every update's rich text; DR-0060 chose a
  register for exactly this.
- **Register a member only when the picker inserts a mention** — paste, undo,
  deletion, a moved block, and property values would each need their own
  write, and deletion would never take a member out.
- **Reconcile on every keystroke** — a scan of the whole document per
  keystroke, for a register that rarely changes.
- **One row per member and document in IndexedDB** — replacing a document's
  members would be a delete and several puts; one record per document with a
  multi-entry index is replaced in one put.
- **Offline, list from the local GraphQL core** — it holds no access model
  check and no register; the summaries the server listed for the member are
  what the device knows the member may read.

## Code anchors

- `src/crdt.rs` — `mentioned_members`, `reconcile_mentions`,
  `reconcileMentions` (WASM), `take_mentions_changed`.
- `migrations/202612030002_document_mentions.sql`; `src/adapters/postgres.rs`
  — `APPEND_UPDATE`, `clone_document_with_id`, `batch_rows`,
  `list_documents_mentioning`; `src/adapters/document_cache.rs` — `Applied`,
  `Append::mentions`; `src/adapters/memory.rs`.
- `src/controller/workspace.rs` — `user_mentions`;
  `src/controller/graphql.rs` — `userMentions`.
- `web/src/lib/api/offline.ts` — the `mentions` store;
  `web/src/lib/api/workspaceSocket.ts` — `userMentions`;
  `web/src/lib/app/pageDocument.svelte.ts`,
  `web/src/lib/api/documentSockets.ts` — reconciling after local writes;
  `web/src/lib/components/auth/UserProfile.svelte` — the list.
- Tests: `the_register_follows_the_members_a_document_mentions` (`src/crdt.rs`),
  `who_a_document_tags_is_stored_only_when_the_register_changed`
  (`src/adapters/document_cache.rs`),
  `who_a_document_tags_is_stored_with_the_update_that_changes_it`
  (`tests/postgres_repository.rs`),
  `a_profile_lists_the_documents_that_tag_a_member_and_the_caller_may_read`
  (`src/controller/tests.rs`), and the web tests named in the specs.
