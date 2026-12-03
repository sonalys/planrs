# Design records

Status: maintained (2026-12-03)

Design records explain **why** planrs works the way it does and what a change
would cost. They are not requirement lists; behavior lives in the specs. Read
only the record that matches the component or tradeoff in question.

```sh
# Find a decision by component, invariant, or code path.
rg -n '^# DR-|workspace_core|outbox|compaction' docs/design/*.md

# Read one record.
rg -n '^## |^Status:' docs/design/0005-offline-consistency.md
```

| Record | Decision | Depends on specs |
| --- | --- | --- |
| [DR-0001](0001-local-first-workspace.md) | Shared Rust core compiled natively and to WASM; browser persists a local snapshot | `FR-SYNC`, `NFR-COMPAT` |
| [DR-0002](0002-crdt-document-model.md) | Yrs CRDT for content; JSONB structural metadata outside the CRDT (page layout superseded by DR-0014) | `FR-DOC`, `FR-SYNC`, `FR-COLLAB` |
| [DR-0003](0003-authorization-model.md) | Grant-only ReBAC engine shared by server and browser | `FR-ACCESS`, `FR-AUTH`, `FR-SHARE` |
| [DR-0004](0004-collaboration-transport.md) | One multiplexed WebSocket with reference-counted subscriptions | `FR-COLLAB`, `FR-DOC` |
| [DR-0005](0005-offline-consistency.md) | IndexedDB cache, LWW relation outbox, write-gated replay (CRDT replay amended by DR-0051: the server's answer, not the device's view of its grant, settles a held update) | `FR-SYNC`, `FR-REL`, `FR-COLLAB` |
| [DR-0006](0006-storage-and-retention.md) | Snapshot plus append-only update log; 30-day trash and log retention (when snapshots are written superseded by DR-0050) | `FR-DOC`, `FR-TRASH`, `NFR-RELIABILITY` |
| [DR-0007](0007-specification-model.md) | Product spec, co-located feature specs, design records, tests as evidence | all |
| [DR-0008](0008-batched-share-relations.md) | Batched ancestor relation reads and share saves | `FR-SHARE`, `FR-GRAPHQL`, `FR-REL` |
| [DR-0009](0009-manual-page-order.md) | Page order stored on workspace-index folder nodes | `FR-INDEX`, `FR-SIDEBAR` |
| [DR-0010](0010-drag-preview-overlay.md) | Drag previews rendered in a fixed overlay instead of the browser drag image | `FR-DRAG`, `FR-SECTION`, `FR-TABLE` |
| [DR-0011](0011-reference-metadata-resolution.md) | Unknown reference metadata is resolved on demand, not treated as denied (the offline rule superseded by DR-0054) | `FR-ACCESS` |
| [DR-0012](0012-agent-code-navigation.md) | Agent code navigation uses a project-local MCP-to-LSP bridge | — |
| [DR-0013](0013-single-page-editor-root.md) | One ProseMirror root per page, with opaque section widgets (superseded by DR-0014) | `FR-DOC`, `FR-SECTION`, `FR-CHECK`, `FR-TABLE`, `FR-EDITOR`, `FR-COLLAB` |
| [DR-0014](0014-sectionless-page-blocks.md) | Page bodies are one ordered `page_blocks` array of opaque values; no section order or arrangement mode | `FR-DOC`, `FR-SECTION`, `FR-SYNC`, `FR-COLLAB` |
| [DR-0015](0015-tiptap-native-page-content.md) | One authoritative Tiptap page document; native headings and reference-backed checklist rows with explicit unlinking | `FR-DOC`, `FR-SECTION`, `FR-CHECK`, `FR-EDITOR`, `FR-COLLAB` |
| [DR-0016](0016-clone-authorship-and-access.md) | Clones keep the source author and copy direct access grants instead of granting the copier ownership | `FR-ACCESS`, `FR-DOC` |
| [DR-0017](0017-checklist-row-indent.md) | Checklist rows store a per-arrangement indent depth in a flat reference array; subtree moves clamp to valid levels | `FR-CHECK` |
| [DR-0018](0018-incremental-page-updates.md) | One page Y.Doc; text/heading edits stay in CRDT fragments and coalesced updates are merged before persistence | `FR-DOC`, `FR-COLLAB`, `FR-SYNC` |
| [DR-0019](0019-page-body-fragment.md) | Live pages render one editor bound to the `page-body` fragment; structure reconciliation preserves live content and legacy data is pruned | `FR-DOC`, `FR-SECTION`, `FR-EDITOR`, `FR-SYNC` |
| [DR-0020](0020-typed-boolean-checklist-state.md) | Checklist checked state uses typed boolean properties; legacy bare booleans stay readable and are rewritten on toggle | `FR-CHECK`, `FR-PROP` |
| [DR-0021](0021-unified-selection-block.md) | One ordered, block-keyed selection report in awareness; references are binary opaque parts | `FR-PRESENCE`, `FR-COLLAB` |
| [DR-0022](0022-offline-document-creation.md) | Client-chosen document ids; offline create and clone replayed from a FIFO queue | `FR-SYNC`, `FR-CHECK` |
| [DR-0023](0023-part-ownership.md) | A checklist entry, pasted list, or table row is a part of its `parent`; a row names its table block in `source`; the `*_created` markers are removed | `FR-CHECK`, `FR-TABLE`, `FR-DOC` |
| [DR-0024](0024-clipboard-without-clipboard-events.md) | When the browser withholds clipboard events, the app dispatches them itself (superseded by DR-0025) | `FR-SECTION`, `FR-CHECK`, `FR-EDITOR` |
| [DR-0025](0025-clipboard-commands.md) | Copy, cut, and paste are commands that clipboard owners answer; triggers are chosen by what the browser offers; one clipboard format, with the app's formats packed in the HTML | `FR-SECTION`, `FR-CHECK`, `FR-EDITOR` |
| [DR-0026](0026-page-structure-transactions.md) | The editor's replica writes the page's block list; an action is one transaction and one undo step; changes in other documents are recorded as inverse operations | `FR-SECTION`, `FR-EDITOR`, `FR-CHECK`, `FR-SYNC` |
| [DR-0027](0027-caught-paste.md) | A paste the browser makes without a paste event is caught in an element of the app's own and handed to the clipboard owners; the clipboard is never read | `FR-SECTION`, `FR-CHECK`, `FR-EDITOR` |
| [DR-0028](0028-app-composition.md) | The web app is domain modules with module-level state under `web/src/lib/app/`; `App.svelte` is the shell that registers their effects | — |
| [DR-0029](0029-canvas-objects-are-documents.md) | A canvas block lists its objects; each object is a document holding its own position and looks, and any of those properties may be a reference to a property of another document | `FR-CANVAS`, `FR-DOC`, `FR-PROP`, `FR-PRESENCE` |
| [DR-0031](0031-canvas-list-entries.md) | The objects a canvas lists, their order, and its height are entries of the page document, one per object, so concurrent changes merge (supersedes the list of DR-0029) | `FR-CANVAS`, `FR-SYNC`, `FR-COLLAB` |
| [DR-0030](0030-canvas-arrows-and-looks.md) | A canvas arrow is an object naming its two ends and its path dots; looks are more properties; the dark sheet filters instead of recolouring; a deleted link becomes its last value (where an end is drawn superseded by DR-0034; the dark sheet's filter and colour-typed looks by DR-0044) | `FR-CANVAS`, `FR-PROP` |
| [DR-0036](0036-awareness-removed-on-close.md) | The server remembers which connection published each awareness client and relays a Yjs removal for them when the connection closes or unsubscribes | `FR-PRESENCE`, `FR-COLLAB` |
| [DR-0034](0034-canvas-arrow-anchors-and-elbows.md) | An arrow end may name one of eight connection points of its object; arrows are drawn with right-angle turns, routed when drawn and never stored | `FR-CANVAS` |
| [DR-0032](0032-workspace-snapshot-codec.md) | The browser workspace snapshot is postcard behind a magic prefix; older snapshots are discarded, not migrated | `FR-SYNC` |
| [DR-0033](0033-server-composition-and-errors.md) | The server controller is one module per concern; repository ports return a typed error and storage failures never reach clients verbatim; strict lints for both targets | `FR-AUTH`, `FR-API` |
| [DR-0035](0035-client-seeded-demo-workspace.md) | Setup creates no documents; the client detects an empty workspace and an administrator adds the demo in one document batch | `FR-WORKSPACE`, `FR-SEED`, `NFR-SEED` |
| [DR-0037](0037-views-name-a-block.md) | A view names one block of another page by id (any kind but a view) and is resolved live and read-only; every checklist block names its own list document (partly supersedes DR-0023) | `FR-SECTION`, `FR-CHECK`, `FR-TABLE`, `FR-CANVAS` |
| [DR-0038](0038-oidc-sign-in.md) | Optional OpenID Connect sign-in configured by environment: `openidconnect` crate, stateless pending-sign-in cookie, accounts linked by issuer and subject (username linking opt-in), and provider groups choosing the one workspace role | `FR-OIDC`, `FR-AUTH`, `FR-MEMBER` |
| [DR-0039](0039-role-levels-as-relations.md) | A role's level is one relation on the workspace, `admin` or `member`; `admin` there also writes the workspace tree and index; the `is_admin` flag is gone | `FR-WORKSPACE`, `FR-ACCESS`, `FR-MEMBER`, `FR-OIDC` |
| [DR-0040](0040-session-end-on-the-device.md) | An ended session is refused (`401`, WebSocket `4401`) instead of served as the public user; the device keeps unsent changes for its owner's next sign-in and never sends them as another account; signing out needs a connection, clears the device's workspace data, and stops automatic single sign-on until the next sign-in | `FR-SESSION`, `FR-AUTH`, `FR-SYNC`, `FR-REL`, `FR-OIDC` |
| [DR-0041](0041-per-worktree-cargo-targets.md) | Each linked worktree builds into a Cargo target directory of its own, with sccache sharing dependencies by content | — |
| [DR-0042](0042-blob-storage.md) | File bytes live in a blob store port keyed by SHA-256 (filesystem today; immutable, stored once, written then renamed); each upload's metadata and path are a read-only `blob` document readable through a ReBAC `referrer` relation by the readers of every document that references it; raw-body upload up to 50 MiB; revalidated downloads with sandboxing headers; hourly removal of unreferenced blob documents and unnamed bytes | `FR-BLOB`, `FR-IMAGE`, `FR-DOC`, `FR-TRASH`, `FR-ACCESS` |
| [DR-0043](0043-column-type-change.md) | A column type change converts, empties, or unlinks the column's values; only row documents made for the table are rewritten, by the client, one document at a time; an unlinked column carries `unlinked: true` and its cells are linked by hand | `FR-TABLE` |
| [DR-0044](0044-canvas-named-inks.md) | Canvas colours are fourteen named inks, each with a stroke and a background colour for the light and the dark scheme, defined as CSS variables; objects store the ink's name; no filter and no colour picker (supersedes DR-0030's dark-sheet filter and colour-typed `fill` and `stroke`) | `FR-CANVAS`, `FR-SEED` |
| [DR-0045](0045-offline-image-uploads.md) | An image inserted offline first creates its blob document as a pending document through the offline document outbox (only the server sets `state`), its bytes wait in an IndexedDB `blobs` store (database version 4) with queued references and fill the pending document on upload; a pending blob answers `409`; image blocks download their bytes themselves to show downloading, uploading, offline, redacted, and retry states | `FR-IMAGE`, `FR-BLOB`, `FR-SESSION`, `FR-SYNC` |
| [DR-0046](0046-image-copies-carry-png.md) | A copy of exactly one image block also writes `image/png` (converted when needed) next to the planrs HTML, with no plain text; paste prefers the planrs blocks over image files | `FR-IMAGE` |
| [DR-0047](0047-link-previews.md) | The member who adds a link makes its preview once, through the server (https only, public addresses only, capped); the thumbnail is a blob referred to by the document; the preview is kept in the document so readers never fetch the site; a `url` value is `{ href, display, preview }`; in text, compact is a link mark and preview is a `link` block | `FR-UNFURL`, `FR-LINK`, `FR-PROP` |
| [DR-0048](0048-link-card-layout.md) | A link block stores its card layout in its value, `{ href, preview?, layout? }`: `stacked` puts the image on top, and side (image at the start of the line) is the default, stored by leaving `layout` out; `url` values have no layout | `FR-LINK` |
| [DR-0049](0049-block-alignment-and-image-size.md) | Text alignment is a `textAlign` attribute (`center`, `right`) of paragraphs and headings, kept as the `text-align` style; an image block's value holds `displayWidth` and `align`; one write per gesture through the page history | `FR-EDITOR`, `FR-IMAGE` |
| [DR-0050](0050-write-back-document-cache.md) | The server keeps hot documents decoded in an LRU cache (`PLANRS_DOCUMENT_CACHE_CAPACITY`) that serves reads and writes; an update is still one durable log insert before its acknowledgement, with the listing projection and activity in the same statement; the snapshot and `updated_at` are written back, merging any log event the cached copy lacks, every `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` and on shutdown; eviction and the release of documents idle for `PLANRS_DOCUMENT_IDLE_SECS` only let go of written-back documents | `NFR-RELIABILITY`, `FR-DOC`, `FR-API` |
| [DR-0051](0051-local-replicas-durable-outcomes.md) | Edits apply at once to long-lived local replicas; the server answers every update once, in order, with `update_ack` or `update_rejected { retry }` naming its update id (the CRDT id of the items it adds, or a hash of a delete-only update), computed the same way on both sides; a pending record leaves the device only on a durable answer, so a missed answer is reached again on replay; a final refusal drops that update and the document's later ones and rebuilds from the server's state (never a compensating update); updates may require documents made on the device, and a refused creation takes them along; checklist entries are written through replicas | `FR-COLLAB`, `FR-SYNC`, `FR-CHECK`, `FR-SESSION` |
| [DR-0052](0052-binary-websocket-frames.md) | Every WebSocket message is binary, laid out for encode and decode time (fixed-width little-endian fields, 16-byte ids, length-prefixed strings), with both sides' codecs generated from one protocol definition (`websocket.protocol`, `scripts/wire-codegen.mjs`) over hand-tuned field primitives and checked against one vector file, not serde, WASM decoding, MessagePack, CBOR, or protobuf; updates and awareness travel as raw bytes; a subscription's acknowledgement and first state, a `document` event and its update, and one update's section events share a frame; relays are encoded once for every subscriber; the browser connects with its wire version and reloads on a `4426` close; no compression | `FR-WS`, `FR-COLLAB`, `FR-PRESENCE` |
| [DR-0053](0053-batched-subscriptions-per-level.md) | A page opens in one batch per link level (the page; the lists, rows, and references its blocks name; the entries those name), not one request per document: the browser sends the subscriptions and other control messages of one synchronous step together, in frames up to the server's limit, and anything sent at once goes after them; the server answers a frame's consecutive subscriptions together, with one summaries query, the grants once, one query per ancestor level, and one load of the uncached documents, in shared frames; a checklist reads its entries from their subscriptions; the offline download goes a level at a time; one access model per batch; content updates start no access checks; the server still does not read block contents (DR-0014) | `FR-WS`, `NFR-WS`, `FR-SYNC`, `FR-COLLAB` |
| [DR-0054](0054-redaction-means-denial.md) | Redaction means a denial: the server refusing a document or the device's access model denying it; a closed connection, a timeout, a network error, or a page not cached offline never redacts; a value already shown stays shown through a dropped connection; while offline, a target the device holds nothing of shows as not available offline with its value hidden; an answer from the device's own copy is never remembered as a denial (supersedes DR-0011's offline rule) | `FR-ACCESS`, `FR-CHECK`, `FR-TABLE` |
| [DR-0055](0055-self-host-installer.md) | A one-line `curl … \| sh` installer at a stable URL writes a Compose folder (`compose.yml` plus a private `.env` with a random database password, PostgreSQL unpublished, the app on loopback) and never edits it again; re-runs only report or start the stack | `FR-INSTALL` |
| [DR-0056](0056-server-stores-what-an-update-adds.md) | The server stores and relays only the update its applying transaction produced (never `encode_state_as_update`, which carries the whole delete set), and the shared core's local updates likewise; a replay is acknowledged without being stored or relayed; missing predecessors are refused with `retry: true`; no stored state carries pending data; an unreadable or gapped update is refused before the cached document is let go; WebSocket commands edit the cached document under one client id per loaded copy; an update that would make a document larger than the server can send is refused (amends DR-0051, DR-0006, DR-0050) | `FR-COLLAB`, `NFR-RELIABILITY` |
| [DR-0057](0057-canvas-block-objects.md) | A canvas block object (image, link, table, checklist, view, list, dictionary) is a canvas object with `shape` `block` whose block is one JSON value in its document's `block` property; a table or checklist object is a virtual section whose id is the object's id, its rows parts of the object; drawn as a frame whose top bar is the handle and whose content alone takes presses and keys | `FR-CANVAS` |

## Conventions

- Number records monotonically. Never reuse a number.
- Status: `proposed`, `accepted`, `superseded by DR-NNNN`.
- A record states context, decision, consequences (positive, negative,
  invariants, follow-up), alternatives, and code anchors.
- Supersede rather than rewrite. If implementation and record drift, fix one in
  the same change; do not leave both claims standing.
- Keep the date in the status line and update it whenever the status changes.
- Add a record when a change introduces a dependency, persistence format,
  protocol, authorization rule, offline strategy, or another choice that would
  be expensive to reverse. Small local choices belong in code comments.

Copy [`template.md`](template.md) to start a record, then add it to the table.
