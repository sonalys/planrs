# DR-0001: Shared Rust core compiled natively and to WebAssembly

Status: accepted (2026-11-28); amended by [DR-0081](0081-workspace-crate-boundaries-and-wasm-facade.md) (2026-12-08): shared CRDT core moves to `crates/planrs-crdt`, browser WASM bindings (`WorkspaceCore` and FFI adapters) move to `crates/planrs-wasm`, and the root `planrs` crate is native server-only

## Context

planrs must keep editing, reading, and authorization decisions working offline
while the same rules run on the server. Duplicating the document model,
permission model, and query layer in TypeScript and Rust would drift and double
the test surface. The client also needs a cache it can reopen without a round
trip.

## Decision

The document model, access model, and a local GraphQL schema live in Rust. The
workspace crates compile for native server use and for
`wasm32-unknown-unknown`; `src/workspace_core.rs` composes Yrs, the GlueSQL
projection, `planrs-auth`, and the Juniper local schema. The browser loads the
WASM module, persists one binary workspace snapshot (SQL projection, CRDT
states, access state) in IndexedDB, and executes supported reads and relation
edits locally through `WorkspaceCore`.

The server remains authoritative for durable state and every authorization
decision. The local core is a cache plus an offline executor, never a second
source of truth.

## Consequences

- **Positive** — one rule set for server and browser; offline reads and checks
  keep working; the client and server share serialization and model types.
- **Negative** — the WASM artifact must be rebuilt after Rust changes; local
  and remote schemas can drift; cache format changes need versioning and
  cleanup; native-only dependencies must stay behind `cfg`.
- **Invariants** — the local transport exposes the same operation set for
  supported features (`FR-SYNC-002`, `NFR-COMPAT-001`); the server revalidates
  writes (`FR-COLLAB-004`); a local snapshot never becomes authoritative.
- **Follow-up** — browser coverage for offline reload and service-worker
  updates is thin; add it when the offline spec is written.

## Alternatives considered

- **Separate TypeScript model and permission engine** — rejected: two rule sets,
  duplicated tests, and unavoidable drift.
- **Server-only reads with an IndexedDB document cache** — rejected: cannot
  answer access or filter questions offline without a local engine.
- **A hosted sync service (for example a managed CRDT backend)** — rejected:
  deployment and authorization requirements are part of this product, not an
  external service.

## Code anchors

- `src/workspace_core.rs` — composition of CRDT, projection, access, and local
  GraphQL.
- `crates/planrs-local-graphql/src/lib.rs` — offline schema.
- `crates/planrs-auth/src/lib.rs` — shared access model and WASM bindings.
- `web/src/lib/api/workspaceCore.ts`, `web/src/lib/api/wasm.ts` — browser facade.
- `crates/authz/README.md` — WASM and native engine contract.
