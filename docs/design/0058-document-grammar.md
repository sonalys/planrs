# DR-0058: A document has a grammar: a root's name starts with its kind (`map:`, `list:`, `text:`), maps and lists hold plain values, objects lie in flat maps by id, shared types only in rich text; a CRDT client is one member's; a subscription names what the device holds

Status: accepted (2026-12-03); supersedes DR-0014's storage of a page's
blocks (one array) and its last-writer-wins claim; amends DR-0019 (the name
of the page body's root), DR-0052 (wire version 2), and DR-0056 (what the
reader of updates accepts); DR-0068 (proposed) would amend what a `text:`
root holds, the page body's root name, and the schema gate

## Context

DR-0056 made the server read every update before the CRDT library does. To
bound what an update can nest, that reader had to guess what a document
looks like: which roots are maps, how deep shared types may hang below one
another, where a new type would attach. Nothing said what a document is
allowed to hold, so nothing could be refused for not fitting. The same gap
showed up elsewhere:

- **A page's blocks were one array of JSON strings.** Changing a block meant
  removing it and inserting the new one, so two people changing one block
  left two blocks with its id, and a drag rewrote the whole array, so two
  people dragging at once duplicated every block (`b,a,c,d,a,b,d,c`).
  DR-0014 called this last-writer-wins; it was not. A write also took the
  block's position from a snapshot one frame old, so after a remote change
  it could hit another block.
- **Any root name and any nesting was accepted.** A client could create
  roots without limit, put list items under a map root where no reader
  looks, or nest shared types thousands deep under `properties`, which the
  server then serialized by recursion.
- **Nobody owned a CRDT client id.** Yrs keeps the first item it sees under
  a `(client, clock)` and silently drops any later one. A writer who sent
  items under another member's client id, ahead of that member's clocks,
  made the server drop the member's real edits and still acknowledge them.
- **Every subscription downloaded the whole document**, also on a reconnect
  of a tab that already held it.
- **An editor with an older schema deleted what it did not know.** The
  editor binding removes from the shared document any node or mark its
  schema cannot build, and that deletion reaches everyone. A tab left open
  across a deploy did this by opening a page.
- **One-off writers made a new CRDT client per write.** Every client id that
  ever wrote stays in a document's state vector for good.

The behavior is specified in [`product.spec.md`](../specs/product.spec.md)
(`FR-COLLAB-023`–`024`, `NFR-RELIABILITY-025`–`028`),
[`PageSections.spec.md`](../../web/src/lib/components/page/PageSections.spec.md)
(`FR-SECTION-112`–`114`),
[`websocket.spec.md`](../../src/controller/websocket.spec.md) (`FR-WS-016`),
and
[`RichTextEditor.spec.md`](../../web/src/lib/components/editor/RichTextEditor.spec.md)
(`FR-EDITOR-048`).

## Decision

- **A root's name starts with its kind, and that is all the server knows
  of a root.** A document has three kinds of root and no others, each named
  `<kind>:<name>`, at most 128 bytes:
  - `map:<name>`, a flat map of plain values (`map:properties`,
    `map:page-blocks`, `map:canvas-objects`);
  - `list:<name>`, a list of plain values (`list:page-block-order`);
  - `text:<name>`, rich text (`text:page-body`, `text:checklist:<id>`,
    `text:<block id>`).

  The server keeps no list of roots: which roots a document has, and what
  each is for, is the business of whoever writes them, so the browser adds
  a root without a change to the server. The three prefixes are
  `MAP_ROOT_PREFIX`, `LIST_ROOT_PREFIX`, and `TEXT_ROOT_PREFIX` in
  `src/update_skim.rs`; the browser names roots through `mapRoot`,
  `listRoot`, and `richTextRoot`. The core knows five roots by name, the
  ones it reads to serve what it serves (`map:shape`, `map:sections`,
  `map:properties`, `map:page-blocks`, `list:page-block-order`), and they
  follow the same rule.
- **Maps and lists hold plain values. An object with identity is an entry
  of a flat map, keyed by its id; order is a list of ids; a reference is an
  id.** A shared type is never an entry of a map or an element of a list.
- **Shared types nest only in rich text**, and only as elements and texts:
  the tree the editor needs, and the one place a tree is stored.
- **The reader enforces the grammar before the update is applied**: an
  item an update places in a root must name a root of a known kind and be
  of that kind (a keyed plain value in a map, a plain value in a list, an
  element or text in rich text), and the only shared types an update may
  create are elements and texts. A shared type placed beside another item
  (a later value of a map key, the next element of a list) names no root:
  the reader follows it through the update's own items to a root, and
  where it ends at an item of the document, the server looks up where that
  item lies and refuses the update when that is a root of plain values.
  The core also reads the roots of its snapshot entry by entry, without
  recursion, and refuses a shared type there. The depth limits of DR-0056
  now bound one thing: the tree of rich text.
- **A document has at most 65,536 roots.** A root stays in memory for as
  long as the document does, whatever became of its content, and an open
  set of names would otherwise let ten bytes of an update make one. Only
  an item placed in a root by name makes a root, so the roots are counted
  only for an update that holds one.
- **A page's blocks are a flat map and an order list.** `map:page-blocks`
  (written `page_blocks` below and in the code's comments) maps a
  block's id to the block, a plain object (no longer JSON text inside a
  string); `page_block_order` lists the ids. A block is shown when its id is
  in the list and the map holds it; the list is read once per id, at its
  first place. Changing a block is one map write, so two people changing a
  block resolve to one value and a second block with its id cannot exist.
  Moving a block changes only the list, so a move and a change of the same
  block both stay. Two people moving one block leave its id in the list
  twice; every reader shows it once, at the same place, and the next
  structural write removes the other. A write finds its block by id when it
  is made.
- **A CRDT client id is the member's who first wrote under it.** The
  document's row records, for every client id an update or a command wrote
  under, whose it is: a member's, or the server's for its own edits. An
  update that adds items under a client id that is another's, or under one
  the document holds items of with nobody recorded (a copy of another
  document), is refused finally, before it is applied. Only items the
  document does not hold yet count: an update that carries what is already
  stored, a whole state for one, is not refused for it. The refused device
  rebuilds its copy under a new client id (DR-0051), so two members'
  devices that drew the same random id also recover, where before the
  second one's edits were dropped and acknowledged. The server's own copy
  that drew a member's id is let go and loaded again. The record is a JSON column on the
  document's row, read with the row and written with the update that makes
  the claim, so it costs no query.
- **A subscription names what the device holds.** `subscribe` carries the
  state vector of the copy the tab knows the server stored (never of its
  own unanswered edits); the server answers `subscribed { since: true }`
  and only what that vector lacks, encoded from the copy it holds in
  memory. The tab applies it to its confirmed copy and hands the whole
  state on, so nothing downstream sees part of a document; if the copy is
  gone or the answer does not fit it, it subscribes again without a vector.
  A vector the server cannot read, one that holds nothing of the document,
  one that holds what the server does not (the device would keep that
  unnoticed), and every `sections` subscription, is answered the whole
  state. The wire version is 2.
- **The editor's schema is part of the wire version.** A fingerprint of the
  schema is checked in next to the wire version it took effect at; a test
  fails when the schema changes without a higher wire version, and the
  server disconnects any browser that speaks another version, which then
  reloads (`FR-WS-002`–`003`). When rich text still does not fit the schema,
  the editor's binding reports it instead of deleting it: the editor stops
  accepting edits to that text, writes and reports nothing of it (not on
  losing focus, not through its history), the page that holds it accepts
  no write until it is opened again, and the member is told to reload. Tiptap's own `disableCollaboration` is not used: it destroys the
  whole document.
- **One writer per document for a tab's one-off writes.** They run one at a
  time on one long-lived copy of the document, so they share one CRDT
  client; a final refusal, a write that fails, and any rollback of the
  document on the device let go of that copy.
- **A relayed update is the stored one.** The server hands the update it
  stored to its subscribers without copying its bytes.
- **The browser's copy merges what is already decided without a way
  back.** An update the server stored, or one the editor beside the copy
  already holds, is merged without first encoding the whole document as a
  fallback, and the merge says whether anything outside rich text changed,
  so typing, a peer's included, no longer makes the page read its snapshot
  again.

## Consequences

- **Positive** — What a document may hold is written down in one place and
  refused at the door when it does not fit, so the reader no longer
  guesses. Blocks cannot be duplicated by concurrent edits, a drag sends a
  few dozen bytes instead of the page, and a block's JSON is no longer
  encoded twice. A member's edits cannot be silently replaced by another
  writer, and colliding client ids recover. A reconnect transfers what
  changed. A stale tab cannot delete content it does not understand.
- **Negative** — Documents stored before this record are not converted:
  their roots are not read under the new names, and the databases that
  held them were emptied. Every new kind of root is a change to the server,
  and every schema change is now a deliberate change to
  a version. The binding reports known content arranged as the schema
  refuses the same way (a body left with no block by two people removing
  the last two), where it used to delete what did not fit: the page is
  read-only until it is reloaded, and says so without naming a newer
  version. Two devices of one member that draw the same
  client id are not told apart: ownership is the member's, not the
  device's. Concurrent changes to one
  block still resolve to one whole block: a table's cells are not merged
  field by field. A block removed by one person while another changes it
  stays removed, and its entry stays in the map unlisted until a later
  cleanup. The first update of an editing session rewrites the document's
  row to record its client. A document copied from another holds client
  ids nobody may write under. The device must hold a confirmed copy to
  subscribe with a state vector, so the first open in a tab still takes the
  whole state.
- **Invariants** — A root is of the kind its name says and holds only that
  (`NFR-RELIABILITY-025`). A block is shown once (`FR-SECTION-112`), found
  by id at write time (`FR-SECTION-113`), and moved without rewriting the
  list (`FR-SECTION-114`). An update writes only under its member's client
  ids (`FR-COLLAB-024`). What follows `since: true` is applied to what the
  vector named, never installed as a document (`FR-COLLAB-023`). A schema
  change raises the wire version (`FR-WS-016`); content the schema lacks is
  never deleted (`FR-EDITOR-048`).
- **Follow-up** — The server still reads the five roots of the core, and
  checks a shape, its sections, and that a page block has an id: it serves
  the listing of properties, section subscriptions, and the shape commands
  from them. Leaving a document's shape to the browser, which knows it from
  the content type, and the server with the grammar and its limits alone,
  is a change to those interfaces and a record of its own. Table rows and
  cells, and checklist membership, as flat
  maps by id like blocks, so concurrent changes to one table or list merge.
  A cleanup of map entries no list names. The v2 update encoding for stored
  snapshots was considered and left: PostgreSQL already compresses the
  column, a state-vector subscription removes most whole-state transfers,
  and Yrs' v2 encoder corrupted binary values until its newest release.

## Alternatives considered

- **Keep one array of blocks and ignore duplicates on read** — smaller
  change, and built first. It hides the duplicates but keeps a block's
  content and its place in one item, so a move and a change of one block
  still fight, and every change of a block removes and inserts an item.
- **Fractional order keys in a map instead of an order list** — no list at
  all, so nothing to deduplicate, but a key generator in two languages and
  keys that grow under repeated inserts at one place; the list keeps exact
  insert semantics and only a concurrent move of one block needs the
  first-place rule.
- **A table of client ids** — the proper relational shape, at the cost of a
  query on every load and plumbing through every path that creates a
  document; the row's column is read and written with what is already read
  and written.
- **Fixed client ids for one-off writers** — two live copies writing under
  one id reuse clocks, which Yrs drops silently. One long-lived copy that
  holds everything it wrote cannot.
- **Tiptap's `enableContentCheck`** — its way to stop syncing destroys the
  page's whole document, and it changes how every content insertion is
  parsed.

## Code anchors

- `src/update_skim.rs` — the kinds of root and the checks before
  decoding (`root_kind`, `type_anchors`); `src/crdt.rs` — where a shared
  type placed beside an item lands (`check_type_places`), the limit to a
  document's roots (`MAX_ROOTS`), the plain-value check of the snapshot,
  page blocks
  (`page_blocks_value`, `set_page_block`, `move_page_block`,
  `set_page_blocks`), `ClientUpdate::clients`, `decode_state_vector`.
- `web/src/lib/collab/pageBlocks.ts`, `web/src/lib/app/pageSections.svelte.ts`,
  `web/src/lib/app/sectionDrag.svelte.ts` — blocks by id in the browser;
  `web/src/lib/collab/pageBody.ts` (`mapRoot`, `listRoot`,
  `richTextRoot`).
- `src/ports/repository.rs` (`claim_clients`, `ClientOwners`),
  `src/adapters/document_cache.rs` (`append_once`),
  `migrations/202612030001_document_crdt_clients.sql` — client ids.
- `src/controller/websocket.protocol`, `src/controller/ws_session.rs`
  (`start_subscriptions`), `src/adapters/document_cache.rs`
  (`load_many_since`), `web/src/lib/api/socket.ts` (`heldStateVector`,
  `completeState`) — subscriptions by state vector.
- `web/src/lib/editor/editorSchema.ts`, `schemaFingerprint.ts`,
  `schemaFingerprint.json`, `web/src/lib/components/editor/RichTextEditor.svelte`
  — the schema gate and the content guard.
- `web/src/lib/api/documentSockets.ts` — one writer per document.
- The tests tagged with the requirement ids above — evidence.
