# DR-0039: A role's level is one relation on the workspace

Status: accepted (2026-12-01)

## Context

Roles were rows with an `is_admin` flag. The flag only fed the
last-administrator rule (`FR-MEMBER-007`); what an administrator could do came
from three separate relations on `role:admin`: `admin` on the workspace system
resource, `editor` on the workspace root folder, and `editor` on every
workspace index (DR-0003). A custom role marked `is_admin` therefore counted as
an administrator without being able to administer anything until someone also
gave it those grants. Single sign-on now creates roles from provider groups
(DR-0038), and administrators manage roles in settings, so a role's power has
to be one thing that is set in one place, in the ReBAC graph the server and the
browser already share.

## Decision

- **One tuple per role.** A role's level is the relation from `role:<name>` to
  `system:workspace`: `admin` or `member` (`FR-WORKSPACE-006`). The
  `access_relations` key is `(subject, object type, object id)`, so a role
  cannot hold two levels. `roles` keeps only the name, which accounts and
  invitations reference; the `is_admin` column is migrated into tuples and
  dropped, and the `role_levels` view reads the level back for SQL.
- **`admin` on the workspace is the whole grant.** The shared model links the
  workspace root folder and every workspace index to `system:workspace`
  through a structural `workspace` relation, and folder `can_read`,
  `can_write`, and `can_create` and the index's `direct_write` include
  `workspace->admin` (`FR-ACCESS-005`). Only the real workspace root
  (`WORKSPACE_FOLDER`, now owned by `planrs-auth`) is linked, so stray folder
  trees stay out of reach. Direct grants keep their precedence over inherited
  access (`FR-ACCESS-004`), and public principals ignore system tuples.
- **`member` grants nothing by itself.** It makes the role exist in the graph;
  what members can see still comes from grants to them or their role.
- **Levels change under the administrators lock.** Creating a role, changing a
  level, deleting a role, changing an account's role, and deleting an account
  all take the same advisory lock, so the last-administrator rule holds under
  concurrency, now counting accounts whose role's level is `admin`.
- **Deleting a role deletes its grants.** A role no live account and no active
  invitation holds can be deleted; its level and every grant addressed to it go
  in the same transaction, and history (deleted accounts, past invitations)
  points at `member` instead (`FR-MEMBER-010`).
- **Each account still has one role.** Membership stays the `users.role`
  column; several roles per account was considered and deferred.

## Consequences

- **Positive** — a role's power is visible and changed as one relation; custom
  administrator roles really administer; group sync and settings share one
  mechanism; the browser's offline access control follows automatically
  because it runs the same `planrs-auth` model.
- **Negative** — the model gained structural `workspace` links, so every
  folder and index check carries one more contextual tuple. Existing
  `role:admin` folder and index editor tuples are now redundant; they are left
  in place, not deleted, and new ones are no longer written.
- **Invariants** — one level tuple per role; `admin` and `member` are built in
  and keep their levels (`FR-MEMBER-009`); the workspace always keeps a live
  administrator (`FR-MEMBER-007`); `public` is never a role name.
- **Follow-up** — several roles per account (membership as relations) would
  let group sync give every mapped group's role; it needs the effective
  relation fan-out and the last-administrator rule to handle sets of roles.

## Alternatives considered

- **Keep `is_admin` and mirror it into grants** — two sources of truth that can
  drift; the flag would still be invisible to ReBAC.
- **Expand an admin level into folder and index grants when it is set** — more
  tuples to keep in sync, and a new index would again need a grant per admin
  role, as `grant_admin_editor` did.
- **Membership as relations (`user member role:x`)** — the larger change
  above; deferred.

## Code anchors

- `crates/planrs-auth/src/lib.rs` — `AUTH_MODEL`, `folder_parent_tuples`, and
  `build_engine` link the root and the index to the workspace.
- `migrations/202612020002_role_levels.sql` — level tuples, the `member`
  relation, and the `role_levels` view.
- `src/adapters/postgres.rs`, `src/adapters/memory.rs` — `create_role`,
  `set_role_level`, `delete_role`, and the last-administrator checks.
- `src/controller/roles.rs` — the role endpoints.
- `crates/planrs-auth/tests/rebac.rs`, `src/controller/roles_tests.rs`,
  `tests/postgres_repository.rs` — the evidence.
