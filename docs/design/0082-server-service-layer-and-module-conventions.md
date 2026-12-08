# DR-0082: Server application service layer, pure repository ports, and Rust 2024 module conventions

Status: accepted (2026-12-08)

Amends [DR-0033](0033-server-composition-and-errors.md) (completing its
follow-up to introduce a server service layer and preparing for splitting
`src/controller/tests.rs` and large server modules).

## Context

Under DR-0033, the server moved out of a single monolithic `router.rs` into
one controller module per concern, with typed repository errors
(`RepositoryError`) and `#[cfg(test)]` in-memory fakes. DR-0033 explicitly
recorded as a follow-up that application use-case logic still lived inside
`src/controller/` and reached directly into repository traits, while
`src/controller/tests.rs` remained a single large test file.

Over subsequent features (OIDC sign-in under DR-0038, WebAssembly plugins
under DR-0072, batched offline document creation under DR-0022, scheduled
automations under DR-0062/DR-0064, and CRDT client ownership under DR-0058),
server application logic drifted across three different locations:

1. **Top-level root modules under `src/`** — `src/plugins.rs`, `src/oidc.rs`,
   and `src/seed.rs` sat directly beside `src/controller.rs`, `src/ports.rs`,
   and `src/adapters.rs`.
2. **Application use cases inside `src/controller/`** —
   `src/controller/{documents,workspace,onboarding,password}.rs` held zero
   HTTP/Axum transport handlers (only application orchestration, workspace
   contract implementation, startup onboarding, and off-runtime password
   hashing).
3. **Domain algorithms inside `src/ports/repository.rs`** — the 1,360-line
   repository port file mixed seven persistence traits and DTOs with ~360
   lines of domain scheduling, batch planning, CRDT client-ownership claims,
   and mention extraction (`next_scheduled_run`, `scheduled_automations`,
   `learnt_schedule`, `reread_schedule`, `whole_milliseconds`,
   `clone_properties`, `plan_batch_document`, `claim_clients`,
   `tagged_members`).

Separately, the workspace mixed legacy `foo/mod.rs` files with Rust 2018+/2024
`foo.rs` + `foo/` modules and embedded multi-thousand-line `#[cfg(test)] mod
tests` blocks inline inside production files.

## Decision

### 1. Explicit server `src/services/` application layer

The native server crate (`src/lib.rs`) is organized into four architectural
layers plus `telemetry`:

| Layer | Role |
| --- | --- |
| `src/controller/` | Thin HTTP, GraphQL, and WebSocket transport handlers, middleware, extractors, broadcast hub, and request/response framing |
| `src/services/` | Application use cases, domain workflows, and pure planning/scheduling algorithms |
| `src/ports/` | Pure persistence, blob, link-preview, and plugin port traits, DTOs, and typed port errors (`RepositoryError`) |
| `src/adapters/` | Concrete storage and egress implementations (`postgres`, `document_cache`, `filesystem_blobs`, `http_link_preview`, and `#[cfg(test)] memory`) |

`src/services.rs` owns the server's application services:

- `services::plugins` (`src/services/plugins.rs` + `src/services/plugins/tests.rs`) — plugin lifecycle, store, catalog, and execution.
- `services::oidc` (`src/services/oidc.rs`) — OpenID Connect configuration, client, and claim mapping.
- `services::onboarding` (`src/services/onboarding.rs`) — workspace startup role seeding and setup check.
- `services::seed` (`src/services/seed.rs`) — baseline workspace roles, fixed folder keys, and admin-level grant bootstrap.
- `services::password` (`src/services/password.rs`) — off-runtime bcrypt hashing and verification (`FR-AUTH-002`, `FR-AUTH-007`–`009`).
- `services::documents` (`src/services/documents.rs`) — document creation, cloning, atomic batch authorization, property updates, trash, and restore use cases.
- `services::workspace` (`src/services/workspace.rs`) — `ServerWorkspaceBackend` (`planrs_api::WorkspaceBackend`), access-filtered `PageScan`, and activity actor resolution.
- `services::planning` (`src/services/planning.rs`) — pure domain scheduling (`next_scheduled_run`, `scheduled_automations`, `learnt_schedule`, `reread_schedule`, `whole_milliseconds`), batch planning (`clone_properties`, `plan_batch_document`), CRDT client claims (`claim_clients`), and mention projection (`tagged_members`).

### 2. Pure repository ports split by aggregate

`src/ports/repository.rs` is a thin facade declaring four pure trait/DTO
submodules and re-exporting their public symbols explicitly (no wildcard
re-exports, keeping `clippy::pedantic` clean and adapter paths stable):

- `src/ports/repository/accounts.rs` — `UserRepository`,
  `OnboardingRepository`, `InvitationRepository`, `SessionRepository`, and
  account/role/invitation DTOs (`User`, `UserProfile`, `UserSummary`,
  `RoleSummary`, `RoleDeletion`, `Invitation`).
- `src/ports/repository/access.rs` — `AccessRepository`.
- `src/ports/repository/documents.rs` — `DocumentRepository` and document,
  update, activity, mention, and automation-schedule DTOs (`LoadedDocument`,
  `DocumentSummary`, `DocumentCommand`, `DocumentUpdate`, `UpdateOutcome`,
  `DocumentSectionChange`, `DocumentActivity`, `UserDocumentActivity`,
  `DocumentMention`, `ClientOwners`, `ScheduledAutomation`, `NextRun`,
  `DueAutomation`, `ScheduledRun`, `AutomationSchedule`,
  `MAX_DOCUMENT_STATE_BYTES`).
- `src/ports/repository/batch.rs` — `DocumentBatchWriter` and batch DTOs
  (`DocumentBatchEntry`, `DocumentBatchError`, `DocumentBatchSource`,
  `PlannedDocument`).

The public API of `planrs::ports::repository` exports only traits, DTOs, IDs,
and error types. Domain planning algorithms live in
`planrs::services::planning`.

### 3. Rust 2024 module and sibling test conventions

Across the native server crate and workspace crates:

- **No `mod.rs` files.** Every multi-file module uses the Rust 2018+/2024
  `foo.rs` + `foo/` layout (`src/adapters.rs`, `src/controller.rs`,
  `src/ports.rs`, `src/services.rs`, `src/ports/repository.rs`, and crate
  submodules).
- **Visibility hygiene.** Modules reachable only within the crate use
  `pub(crate)` (not `pub`) so `unreachable_pub = "warn"` stays clean and
  external binary/integration-test boundaries stay explicit (`services::oidc`,
  `services::onboarding`, `services::plugins`, `services::planning`, and
  `ports::*` remain `pub` for `src/main.rs` and `tests/`).
- **Sibling `tests.rs` submodules.** Large unit test suites live in sibling
  `<module>/tests.rs` files (or `<module>/tests/<topic>.rs` when a single test
  suite outgrows one file) declared with `#[cfg(test)] mod tests;` from the
  parent module rather than inline at the bottom of production files. Small
  self-contained unit test blocks (< ~100 lines) may stay inline.

## Consequences

- **Positive** — `src/lib.rs` exposes a clean four-layer server architecture
  (`controller`, `services`, `ports`, `adapters`) plus `telemetry` and shared
  domain re-exports, with zero ungrouped service files at the crate root.
- **Positive** — `src/ports/repository/` contains only persistence contracts
  and DTOs organized by aggregate, keeping port definitions easy to read and
  independent of scheduling or batch-planning logic.
- **Positive** — Uniform `foo.rs` + `foo/` layout eliminates `mod.rs` tab
  ambiguity and aligns every server and workspace crate on one convention.
- **Positive** — Because DR-0081 isolated WASM into `crates/planrs-wasm`,
  all server service/port refactors under `src/` run strictly on the native
  `make check-rust` gate with zero WASM rebuilds.
- **Negative** — Call sites in `src/controller/` and `src/main.rs` import
  moved application services from `crate::services::*` rather than `super::*`
  or the crate root.
- **Invariants** — All existing HTTP, GraphQL, and WebSocket contracts,
  authorization rules (`FR-ACCESS`, `FR-AUTH`, `FR-OIDC`, `FR-PLUGIN`,
  `FR-SYNC`), typed `RepositoryError` boundaries (DR-0033), and off-runtime
  bcrypt hashing (`FR-AUTH-009`) remain unchanged; `planrs::ports::repository`'s
  public surface exports only traits, DTOs, IDs, and errors; no `mod.rs`
  files are reintroduced.
- **Follow-up** —
  1. Split oversized server modules and test suites in Wave B4
     (`src/adapters/postgres.rs`, `src/adapters/memory.rs`,
     `src/controller/tests.rs`, `src/controller/ws_session.rs`,
     `src/controller/blobs.rs`, `src/services/plugins.rs`,
     `src/services/documents.rs`, `src/services/oidc.rs`, and
     `tests/postgres_repository.rs`), and remove the transitional
     `pub(crate) use crate::services::planning::*` compatibility shim in
     `src/ports/repository.rs` once `postgres` and `memory` import directly
     from `crate::services::planning`.
  2. Decouple `services::documents` and `services::workspace` from
     `controller::router::AppState` and `controller::{access,events,error}` by
     introducing a transport-free service context and access/event ports in a
     future pass so service tests run without constructing Axum router state.

## Alternatives considered

- **Leave application services inside `src/controller/` and root `src/`** —
  rejected: leaves DR-0033's follow-up unresolved and forces contributors to
  guess whether a new use case belongs at the crate root, inside `controller/`,
  or inside `ports/repository.rs`.
- **Extract `services/` into a separate workspace crate immediately** —
  rejected: `services::documents` and `services::workspace` still share
  `AppState`, `AccessPrincipal`, and live event publishers with
  `src/controller/`; establishing the in-crate `src/services/` boundary first
  avoids circular crate dependencies and lets internal splits land cleanly
  before any crate extraction.
- **Break `ports::repository` imports in `postgres.rs` and `memory.rs` inside
  the same commit** — rejected: keeping `ports/repository.rs` as a re-export
  facade preserves zero-conflict boundaries with subsequent adapter splits.

## Code anchors

- `src/lib.rs`, `src/main.rs` — server layer roots and binary wiring.
- `src/services.rs`, `src/services/{documents,oidc,onboarding,password,planning,plugins,seed,workspace}.rs`, `src/services/plugins/tests.rs` — server application service layer.
- `src/ports/repository.rs`, `src/ports/repository/{accounts,access,documents,batch}.rs` — pure repository traits and DTOs by aggregate.
- `src/controller.rs` — thin transport module tree.
