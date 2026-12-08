# DR-0033: The server is modules by concern, with typed repository errors

Status: accepted (2026-12-01); amended by [DR-0082](0082-server-service-layer-and-module-conventions.md) (2026-12-08): introduces `src/services/` between `src/controller/` and aggregate-split `src/ports/repository/`, standardizes Rust 2024 `foo.rs` + `foo/` modules (no `mod.rs`), and splits `src/controller/tests.rs`

## Context

The whole HTTP, GraphQL, and WebSocket surface lived in one file,
`src/controller/router.rs`, of about 11,600 lines: route table, session
handling, user and invitation handlers, access checks, document use cases, the
GraphQL schema, the WebSocket protocol and session loop, the broadcast hub,
and 6,000 lines of tests. Finding what governed a behavior meant searching the
file, and every change touched it.

Every repository method returned `Result<_, String>`. The controller told
failures apart by comparing message text (`error == "Username already
exists"`), and the text of a storage failure, a formatted database driver
message, was forwarded to HTTP, GraphQL, and WebSocket clients.

Password hashing sat in the ports module and ran on the async runtime, and
its failure path formatted the plaintext password into a panic message.

## Decision

**Errors.** Repository ports return `RepositoryError` (`src/ports/error.rs`).
Its variants name what a caller can act on: `UsernameTaken`,
`DocumentIdTaken`, `DocumentTrashed`, `InvalidUpdate`, and `Storage` and
`Corrupt` for everything else. The cause travels as a boxed `source`, so the
ports depend on no driver type. `is_caller_error` separates errors whose
message is meant for the client from the rest. The controller logs the rest
once, with the source chain, and answers `Internal server error`.

**Account invariants live in the repository.** A rule that must hold under
concurrent requests is enforced where the write happens, in one transaction,
not checked by a handler before it writes: `update_user` and
`soft_delete_user` refuse with `LastAdministrator` and serialize on one lock;
a session is valid only for the password hash it was made with, so a password
change ends sessions atomically; `change_password` keeps the caller's session
in the same step.

**Composition.** `src/controller/` is one module per concern, and none of them
is a catch-all:

| Module | Holds |
| --- | --- |
| `router` | the route table, `Dependencies`, `AppState` |
| `session` | login, logout, the session cookie, the session middleware |
| `password` | hashing and verification, off the async runtime |
| `users`, `setup`, `invitations` | the REST handlers for accounts |
| `access` | the request principal and every access check |
| `documents` | document use cases and placement rules |
| `workspace` | the workspace contract shared with the browser core, and paging |
| `graphql` | schema, resolvers, the HTTP endpoint |
| `ws_protocol` | the WebSocket wire format and chunking |
| `ws_session` | one connection: subscriptions, messages, relayed events |
| `events`, `hub` | what is published on a change, and the topics that carry it |
| `awareness` | which connection publishes each awareness client (DR-0036) |
| `error` | handler errors and what a client is told |
| `tests` | the behavior tests of the whole surface |

A module imports what it uses from its siblings by name; there is no shared
prelude. An item is `pub(super)` only when a sibling or the tests use it.

**Test fakes.** The in-memory repositories are `#[cfg(test)]`
(`src/adapters/memory.rs`). They are fakes of the ports, not a second
production adapter, and no longer ship in the server binary.

**Lints.** The workspace enables Clippy's pedantic group and forbids
`unwrap`, `expect`, and stray output outside tests, for the native and the
WASM build. `unsafe_code` is forbidden. An exception is an `#[expect]` with a
reason on the narrowest item.

## Consequences

- **Positive** — a behavior has one obvious file; a storage failure cannot
  leak driver text to a client by default; a new failure a caller can act on
  is a new variant the compiler makes every `match` consider; panics on
  request paths are a lint failure.
- **Negative** — the split is by item, not by a new design: `ws_session` is
  still 1,200 lines, use-case logic still lives in the controller and reaches
  repositories directly, and the tests are one 6,000-line file. Controller
  helpers that only produce validation text for a client still return
  `String`.
- **Invariants** — handlers do not check-then-write an account invariant;
  no repository port returns a `String` error; no message
  outside `is_caller_error` reaches a client; password hashing never runs on
  the async runtime (`FR-AUTH-009`) and no error names a password
  (`FR-AUTH-002`).
- **Follow-up** — move use cases (`documents`, the account flows) behind a
  service layer with transactional ports, so "create the account, consume the
  invitation, grant access" is one unit of work; split `tests.rs` along the
  modules; give REST errors the JSON `{code, message}` shape GraphQL clients
  already need.

## Alternatives considered

- **`anyhow` at the ports** — rejected: callers must branch on a few specific
  failures, and an opaque error brings back message matching.
- **Expose `sqlx::Error` in the ports** — rejected: it ties every port, and the
  in-memory fakes, to one driver.
- **A prelude module re-exporting every controller item** — rejected: it keeps
  the single-namespace coupling the split is meant to remove and hides what
  each module depends on.
- **Split into separate crates** — rejected for now: the modules share
  `AppState` and the access checks, and a crate boundary would need the
  service layer first.

## Code anchors

- `src/ports/error.rs` — `RepositoryError`, `is_caller_error`.
- `src/controller/error.rs` — `HandlerError`, `client_message`,
  `ServiceError`.
- `src/controller/mod.rs` — the module list.
- `src/controller/password.rs` — hashing rules and their tests.
- `Cargo.toml`, `clippy.toml` — `[workspace.lints]` and the test exemptions.
- `Makefile`, `.gitea/workflows/ci.yml` — the lint gate for both targets.
