# DR-0003: Grant-only relationship-based authorization

Status: accepted (2026-11-28); amended by [DR-0094](0094-multi-group-membership.md) (2026-12-10) and [DR-0103](0103-inherited-permission-revocation.md) (2026-12-12)

## Context

Access must work for nested folders, shared documents, public links, workspace
roles, offline checks, and live revocation. A simple `role` column cannot express
per-document ownership or inherited folder grants, and a separate client-side
permission implementation would drift from server enforcement.

## Decision

Authorization is a subject/relation/object graph evaluated by a generic ReBAC
engine in `crates/authz`. `crates/planrs-auth` builds a per-principal snapshot
from the actor's workspace role, access relations, and document metadata, then
answers read/write questions through the same engine on the server and in WASM.

- Relations are grant-only: `owner`, `viewer`, `editor`, `admin`. There is no
  deny relation; the strongest inherited grant wins.
- Subjects are user UUIDs, `role:<name>`, or the public wildcard `*`. Object
  types are `document`, `folder`, and `system`.
- Folder keys are UUID paths. The builder adds folder-parent and
  document-to-folder/parent tuples, so a grant on a folder inherits down the
  path. A direct document grant takes precedence over an inherited one.
- A document has exactly one `owner`, enforced by a partial unique index;
  ownership is transferred rather than removed.
- Administrators receive ordinary relations: workspace `admin`, editor on the
  workspace tree, and editor on the workspace index. The workspace index is
  readable by every authenticated user but never inherits folder or parent
  access or becomes public, and it passes no access on: a document that names
  the index as its parent inherits nothing from it (`FR-ACCESS-009`).
- Public principals use the `public` role and are capped at read even if an
  `editor` grant exists. Relation mutations accept only the public `viewer`
  grant, and the server and WASM client share the same cap.

The server enforces every decision. The browser repeats checks only to hide
unavailable actions and to work offline.

## Consequences

- **Positive** — one model for folder inheritance, ownership, roles, and public
  links; offline checks match the server; new roles are data rows, not code
  branches; relation changes can invalidate live subscriptions consistently.
- **Negative** — the engine must build a snapshot for each principal; recursive
  walks need depth limits; the model is harder to read than a role check; both
  server and WASM builds must stay in sync.
- **Invariants** — no deny relation (`FR-ACCESS-001`); one owner per document
  (`FR-ACCESS-003`); direct grants outrank inherited grants (`FR-ACCESS-004`);
  unreadable documents look missing (`FR-DOC-006`); public principals never
  write (`FR-AUTH-005`).
- **Follow-up** — the generic engine has no requirement-ID spec yet; its
  behavior is pinned by `crates/authz/tests/semantics.rs` and the conformance
  fixtures.

## Alternatives considered

- **Role checks in SQL** — rejected: cannot express per-document ownership,
  folder inheritance, or public links without ad-hoc queries.
- **One ACL row per document only** — rejected: sharing a folder would require
  fanning grants out to every descendant and keeping them in sync.
- **External authorization service** — rejected: adds a network dependency and
  cannot run offline in WASM.

## Code anchors

- `crates/authz/src/engine.rs`, `model/`, `sql.rs` — generic resolver, schema
  1.1 model, list/expand operations.
- `crates/planrs-auth/src/lib.rs` — planrs roles, folder-chain tuples,
  workspace-index rules, WASM `AccessControl`.
- `src/controller/access.rs`, `src/controller/events.rs` — server enforcement
  and access-change broadcasts.
- `migrations/202612010001_baseline.sql` — relation vocabulary and the
  single-owner index.
- `crates/planrs-auth/tests/rebac.rs`,
  `crates/authz/tests/semantics.rs` — authorization evidence.
