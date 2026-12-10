# DR-0094: Multi-group membership and a single administrator group

Status: accepted (2026-12-10). Supersedes [DR-0039](0039-role-levels-as-relations.md) (custom administrator roles and per-role level tuples on `system:workspace`) and amends [DR-0038](0038-oidc-sign-in.md) (OIDC group sync now assigns all resolved workspace groups rather than collapsing to one role) and [DR-0003](0003-authorization-model.md) (group subjects use `group:<name>` and fan out across a member's group set).

## Context

Under DR-0038 and DR-0039, every user account held a single workspace role (`users.role`), custom roles could be toggled between `admin` and `member` levels via `PATCH /api/roles/{name}`, and OIDC group sync had to collapse a person's multiple identity-provider groups into a single role using a tie-breaker (`choose_role`).

Three problems surfaced in practice:

1. **Single-role membership fights OIDC and real teams.** Identity providers (Authentik, Keycloak, Entra ID, Google) naturally express team membership as a set of groups (`["engineering", "on-call", "product"]`). Collapsing that set to one role prevented sharing documents with two overlapping teams simultaneously.
2. **Multiple administrator roles carry no distinct authority.** Any administrator can already edit memberships and grants across the workspace, so creating separate custom administrator roles added complexity (`role_levels` view, `PATCH /api/roles/{name}`, per-role Admin/Member segmented controls, "Administers the workspace" checkboxes) without adding a meaningful security boundary.
3. **Settings UI clutter.** Rendering both the built-in name (`admin`, `member`) and a level chip (`ADMIN`, `MEMBER`) repeated labels twice on built-in rows, the inline `"Built-in roles cannot be deleted."` paragraph bloated every built-in row, and stacking the `Create role` button below the input wasted vertical space.

Existing deployments are reseeded cleanly, so the schema, API, wire subjects, and UI can move directly to groups without maintaining dual `role:`/`group:` translation layers.

Behavior is specified in [`docs/specs/product.spec.md`](../specs/product.spec.md) (`FR-WORKSPACE-006`, `FR-MEMBER-001`–`013`, `FR-ACCESS-005`, `FR-ACCESS-016`), [`src/controller/oidc.spec.md`](../../src/controller/oidc.spec.md) (`FR-OIDC-002`, `FR-OIDC-030`–`037`), [`src/controller/relations.spec.md`](../../src/controller/relations.spec.md), [`ShareDialog.spec.md`](../../web/src/lib/components/auth/ShareDialog.spec.md), [`UserProfile.spec.md`](../../web/src/lib/components/auth/UserProfile.spec.md), [`workspaceSocket.spec.md`](../../web/src/lib/api/workspaceSocket.spec.md), and [`workspaceSeed.spec.md`](../../web/src/lib/app/workspace/workspaceSeed.spec.md).

## Decision

### 1. Workspace groups and a single built-in `admin` group

- Rename workspace `roles` to `groups` across storage (`groups` table), HTTP API (`/api/groups`), GraphQL (`me.groups`, `users.groups`), OIDC (`PLANRS_OIDC_GROUP_MAP`, `PLANRS_OIDC_DEFAULT_GROUP`), ReBAC subjects (`group:<name>`), and UI.
- Built-in groups are `admin` and `member`, seeded idempotently at startup (`FR-WORKSPACE-006`).
- **Single administrator group.** Built-in `admin` is the only group that administers the workspace, through the single ReBAC tuple `('group:admin', 'system', 'workspace', 'admin')` (`FR-ACCESS-005`). Built-in `member` and every custom group are non-admin groups: they never hold `admin` on `system:workspace` and carry no `member` level tuple.
- Retire `FR-MEMBER-009`, drop the `role_levels` view and `PATCH /api/roles/{name}` (`set_role_level`), and narrow `POST /api/groups` to accept `{ name }` only (`FR-MEMBER-008`). Group names keep the existing identifier rule: 1–64 ASCII lowercase letters, digits, `-`, and `_`, excluding `public`.

### 2. Multi-group membership for users and invitations

- Migration `migrations/202612100001_multi_group_membership.sql` drops `role_levels`, renames `roles` to `groups`, introduces join tables `user_groups (user_id, group_name)` and `invitation_groups (invitation_id, group_name)` with foreign keys to `groups(name)`, migrates existing single-role values, drops `users.role` and `invitations.role`, updates `access_relations` `role:*` subjects to `group:*` (dropping non-admin system tuples), and tightens `access_relations_relation_check` back to `('owner', 'viewer', 'editor', 'admin')`.
- Every live user and every invitation carries a non-empty, deduplicated, sorted list of groups (`groups: Vec<String>`, defaulting to `["member"]`).
- **Last-administrator invariant (`FR-MEMBER-007`).** Under `PostgresRepository::ADMINISTRATORS_LOCK_KEY`, updating a user's groups or soft-deleting a user fails with `RepositoryError::LastAdministrator` if no other live user remains in `admin`. Additionally, `PATCH /api/users/{id}` refuses removing `admin` from the caller's own account while still permitting administrators to add or remove non-admin groups on themselves (`FR-MEMBER-012`).
- Deleting a custom group (`DELETE /api/groups/{name}`, `FR-MEMBER-010`) requires that no live user and no active invitation holds it, removes all `access_relations` targeting `group:<name>`, removes the group from soft-deleted users and past invitations (inserting `member` if no group would remain for that historical record), and deletes the row from `groups`.

### 3. ReBAC fan-out, WASM snapshot, and wire protocol

- `SubjectId` replaces `role:` with `group:` (`SubjectId::group`, `group_name`, `is_group`).
- `planrs-auth::Principal` replaces `Role` with `Principal::Authenticated(Vec<String>)` and `Principal::Public`. `AccessControl` accepts the principal's groups, includes direct user grants plus every `group:<name>` tuple whose group is in the principal's group set (ignoring `group:*` grants for unheld groups and ignoring any non-`group:admin` group tuple targeting `system:workspace#admin`), and caps `Principal::Public` to read-only non-system grants (`FR-MEMBER-013`).
- On the server, `AccessPrincipal` holds `groups: Vec<String>` (empty/public for public visitors) and fetches effective relations for `[user_id, group:g1, group:g2, ...]` in one batched `list_subjects_relations` query. Live relation broadcasts (`publish_subject_relations`) for a `group:<name>` subject fan out to every connected user whose `groups` contains `<name>`, recomputing each connected user's union of direct + all-held-group grants in a single batched query.
- In `crates/planrs-wasm`: `WasmAccessControl` and `WorkspaceCore::import_workspace` accept JSON-encoded group lists (`["admin","engineering"]` for authenticated users, `null` for public link visitors), and `CORE_SNAPSHOT_VERSION` rises from `4` to `5` (`groups: Option<Vec<String>>`).
- In `src/controller/websocket.protocol`, `WIRE_VERSION` rises from `6` to `7` so connected browsers reload onto `group:<name>` relation snapshots (`FR-WS-002`, `FR-WS-003`), with a matching wire-7 entry appended to `web/src/lib/editor/schemaFingerprint.json`.

### 4. OIDC multi-group sync

- Rename `PLANRS_OIDC_ROLE_MAP` to `PLANRS_OIDC_GROUP_MAP` and `PLANRS_OIDC_DEFAULT_ROLE` to `PLANRS_OIDC_DEFAULT_GROUP` (default `member`).
- With `PLANRS_OIDC_GROUP_SYNC` enabled, every sign-in resolves **all** matching workspace groups from the provider's groups claim:
  - Provider groups listed by exact name in `PLANRS_OIDC_GROUP_MAP` contribute their mapped workspace group(s) (including `admin`), or nothing when mapped to empty (`Everyone=`).
  - Unmapped provider groups whose ASCII-lowercased name is a valid group name and is **not** `admin` contribute that lowercased group name automatically (`Engineering` -> `engineering`). Unmapped `admin`/`Admin` is ignored so only explicit mapping can grant workspace administration.
  - When no group resolves, the account receives `[PLANRS_OIDC_DEFAULT_GROUP]`.
  - Every missing custom group in the resolved set is created automatically (`FR-OIDC-034`). If replacing an existing user's groups would leave zero live users in `admin`, the group change is skipped (`FR-OIDC-035`) and sign-in succeeds.

### 5. Clean Groups & multi-group membership UI

- Replace `RoleManager.svelte` with `GroupManager.svelte`:
  - Keep `Built in` on built-in rows (`admin`, `member`) and remove the duplicate `ADMIN`/`MEMBER` level chips and custom level toggles.
  - Remove the inline `"Built-in roles cannot be deleted."` line and surface delete blockers (`"Built-in groups cannot be deleted."` or in-use reasons) as an accessible `popover="hint"` / `role="tooltip"` tooltip on the `aria-disabled="true"` `Delete` button (`aria-describedby`, `interestfor` + hover/focus/Escape fallback per WCAG 1.4.13).
  - Place the `Create group` button inline to the right of the `New group` text input and remove the `"Administers the workspace"` checkbox.
- Update `SettingsMembersTab.svelte` and `SettingsInvitationsTab.svelte` to display multi-group chips and an accessible chip-input combobox (`GroupChipInput.svelte`: selected groups render as removable `<Chip>` tokens with explicit `×` remove buttons and no Backspace removal, typing filters unselected workspace groups in a floating listbox with ArrowUp/ArrowDown/Enter/Escape while preserving self-admin and last-admin locks), update `SettingsGeneralTab.svelte` and `AccountSettings.svelte` to show `Groups`, and update `ShareDialog.svelte` / `ShareOptions.svelte` to share with `group:<name>` targets (`Group access`).

## Consequences

- **Positive** — users naturally belong to multiple overlapping groups (e.g., `admin` + `engineering` + `design`), OIDC group sync mirrors identity-provider memberships without lossy tie-breaking, authorization simplifies to a single `admin` group, and the Settings Groups card removes visual noise and duplicate badges.
- **Negative** — breaking wire/API/schema rename from `role` to `groups` and `role:` to `group:`, acceptable because existing development workspaces reseed cleanly.
- **Invariants** — built-in `admin` and `member` always exist and cannot be deleted; only `group:admin` administers the workspace via `system:workspace#admin`; every live user and every invitation holds at least one valid group; at least one live user always remains in `admin`; `public` is never a valid group name.
- **Follow-up** — group descriptions or nested group-in-group hierarchies remain out of scope until needed.

## Alternatives considered

- **Keep single `users.role` alongside a separate `groups` table** — splits sharing and permissions across two overlapping concepts and keeps the redundant role UI.
- **Keep mutable `is_admin` on custom groups** — gives no extra privilege separation because any admin can already grant themselves `admin`, while complicating the last-admin check, ReBAC model, and UI.
- **Keep native `disabled` on blocked `Delete` buttons with a `title` attribute** — native `disabled` prevents keyboard focus and `title` fails WCAG 1.4.13 (not hoverable/keyboard-accessible); `aria-disabled="true"` with a `popover="hint"` `role="tooltip"` satisfies both pointer and keyboard users.

## Code anchors

- `migrations/202612100001_multi_group_membership.sql` — `groups`, `user_groups`, `invitation_groups`, and `group:` `access_relations`.
- `crates/planrs-api/src/ids.rs` — `SubjectId::group`, `GROUP_PREFIX`.
- `crates/planrs-auth/src/lib.rs`, `crates/planrs-auth/tests/rebac.rs` — `Principal`, multi-group `AccessControl`, single admin group enforcement.
- `crates/planrs-wasm/src/{auth,workspace_core}.rs` — JSON group lists and snapshot v5.
- `src/controller/websocket.protocol`, `src/controller/ws_protocol.rs`, `web/src/lib/editor/schemaFingerprint.json` — wire v7 and `group:` vector.
- `src/ports/repository/accounts.rs`, `src/adapters/{postgres,memory}/{users,accounts,access}.rs` — multi-group persistence and last-admin lock.
- `src/services/{seed,oidc}.rs`, `src/controller/{groups,users,invitations,oidc,graphql,access,events,session,setup,router}.rs` — HTTP/GraphQL/OIDC multi-group handling.
- `web/src/lib/components/auth/{GroupManager,GroupChipInput,ShareDialog,ShareOptions,AccountSettings,InvitationRow}.svelte`, `web/src/lib/components/app/settings/Settings{Members,Invitations,General}Tab.svelte`, `web/src/lib/app/workspace/{members,share}.svelte.ts` — frontend UI and state.
