# DR-0032: The workspace snapshot is postcard behind a magic prefix

Status: accepted (2026-12-01); amended by [DR-0081](0081-workspace-crate-boundaries-and-wasm-facade.md) (2026-12-08): `WorkspaceCore` moves from `src/workspace_core.rs` to `crates/planrs-wasm/src/workspace_core.rs` (snapshot format and version checks unchanged)

## Context

The browser persists one binary snapshot of the WASM core in IndexedDB
(DR-0001): the local SQL projection, the CRDT states, the relations, the role,
and the offline set. It was encoded with `bincode` 1.3, twice: the core
snapshot, and inside it the GlueSQL storage of the local projection.

`bincode` is unmaintained. Its 1.x line receives no fixes, and its last
release, 3.0.0, contains only a compile error and a notice that development
has ceased. The dependency has to go before it becomes a blocker.

The old layout also carried its version inside the encoded payload, so
telling an old snapshot from a new one depended on decoding bytes of unknown
layout first.

## Decision

The snapshot is encoded with `postcard` 1.x through `serde`.

A core snapshot starts with the bytes `planrs-core\0`, outside the codec,
followed by the postcard encoding of `CoreSnapshot`, whose first field is
`CORE_SNAPSHOT_VERSION`. `WorkspaceCore::restore` refuses bytes that lack the
prefix, fail to decode, or carry another version, and leaves the core
unchanged.

The local projection's own blob is the postcard encoding of
`(SNAPSHOT_VERSION, MemoryStorage)`. `SNAPSHOT_VERSION` covers the GlueSQL
storage types as well as the codec: raise it with a GlueSQL upgrade that
changes them.

Snapshots written by earlier builds are not migrated. The snapshot is a cache
of server state (DR-0001, DR-0005); a refused snapshot is rebuilt from the
next workspace import. Pending edits live in their own IndexedDB stores and
are not part of it.

No server data is affected. PostgreSQL stores raw Yrs updates, not this
codec.

## Consequences

- **Positive** — the workspace depends on a maintained codec; a snapshot in
  any other layout is refused by a byte comparison before decoding; postcard's
  variable-length integers make the snapshot smaller.
- **Negative** — the first load after upgrading discards the cached snapshot,
  so a user who upgrades while offline has no local workspace until the next
  connection. Postcard is not self-describing: a type that needs
  `deserialize_any` (an untagged enum, `serde_json::Value`) cannot be stored
  in the snapshot directly. JSON values are stored as strings.
- **Invariants** — every layout change raises a version constant; `restore`
  never replaces the core's state with a snapshot it could not fully decode;
  the snapshot is never authoritative (`FR-SYNC-001`).
- **Follow-up** — `MemoryStorage` is a GlueSQL internal type. The local
  projection only scans two small tables, so replacing GlueSQL with plain maps
  would remove the nested blob and the coupling to its layout.

## Alternatives considered

- **Stay on `bincode` 1.3** — rejected: unmaintained, and a future toolchain
  or advisory would force the migration at a worse time.
- **`bincode` 2 in legacy configuration** — rejected: it reads the old bytes,
  but it is the same abandoned project.
- **`wincode`** — bincode-compatible, so old snapshots would still load; it is
  a young crate, and compatibility with a cache that can be rebuilt is worth
  little.
- **JSON** — self-describing and debuggable, but several times larger for CRDT
  states and the projection, and the snapshot is rewritten often.

## Code anchors

- `src/workspace_core.rs` — `CORE_SNAPSHOT_MAGIC`, `CORE_SNAPSHOT_VERSION`,
  `snapshot`, `restore`; `core_owns_crdt_storage_access_and_graphql` covers the
  round trip and the refusal of foreign bytes.
- `crates/planrs-local-graphql/src/lib.rs` — `SNAPSHOT_VERSION`,
  `LocalDatabase::snapshot`, `LocalDatabase::from_snapshot`;
  `graphql_round_trips_documents_relations_and_pagination` covers the round
  trip.
