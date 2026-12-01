# DR-0034: An administrator seeds the demo workspace from the client

Status: accepted (2026-12-01)

## Context

Setup used to create the demo workspace on the server (`src/seed.rs`): right
after the first administrator was stored, the server wrote the workspace
index, the starter pages, their checklist entries, the gallery canvas, and the
sharing fixtures. That had three costs:

- The demo content is a description of the page model (blocks, checklists,
  tables, views, canvases, references), and the web client already owns that
  model. The server carried a second, hand-kept copy in Rust that had to follow
  every page-model change.
- Seeding was best effort. A failure still returned success, and because the
  seeder was also what granted the `admin` role its workspace administration
  and root-folder grants, the first administrator could be left without them
  (the `FR-WORKSPACE-003` drift).
- Every new workspace got the demo whether it wanted it or not.

The client can already create many documents, each with its first content
update and a client-chosen id, as one all-or-nothing request
(`applyDocumentBatch`, DR-0022), and it can apply several relation changes in
one request (`applyRelationChanges`, DR-0008).

## Decision

- Setup installs only the authorization bootstrap: the baseline roles and the
  `admin` role's `system` administration and root-folder `editor` grants. It
  grants them before the account is created and fails setup if it cannot. It
  creates no documents.
- The client creates the workspace index, as it already did when none existed
  (an administrator's first load). The server decides who may: a refused
  creation means the workspace is not set up yet, so that session shows the
  empty state and looks again now and then (`FR-SEED-012`, `FR-SEED-015`).
  The client does not decide from its own copy of the relations, which can be
  stale.
- The client decides that a workspace is empty when a complete online listing
  holds no live page documents (`FR-SEED-009`). An administrator then gets an
  action that adds the demo content; anyone else sees that the workspace is
  empty and nothing to act on (`FR-SEED-010`–`FR-SEED-012`).
- The demo content is planned entirely on the client: every id is chosen
  first, so no document needs a second write to point at a later one. All
  documents go to the server in one `applyDocumentBatch`, parents before their
  parts; the sharing fixtures follow in one `applyRelationChanges`. Before
  writing, the client lists the workspace again and stops if a page exists,
  and it first adds any missing demo folder to the index so no seeded page is
  an orphan (`NFR-SEED-001`).

## Consequences

- **Positive** — the page model is described once, in the client; the demo
  content uses the same writers and formats as anything a person makes.
- **Positive** — the admin grants no longer depend on the demo succeeding, and
  a failed grant leaves no half-made account.
- **Positive** — a workspace can start empty; the demo is opt-in.
- **Negative** — two administrators adding the demo at the same moment can
  both pass the emptiness check and get two copies. The window is one listing
  round trip and the action is manual, so no server-side lock is kept.
- **Negative** — the documents and the relations are two requests (a grant
  needs its document to exist). If the second fails, the demo exists without
  its public and member fixtures; the client still opens it and warns that
  sharing failed, and the person can share those pages by hand (`FR-SEED-014`).
- **Negative** — a session on a workspace without an index polls for it every
  twenty seconds until one exists. Only a member who signs in before any
  administrator has loaded the app can be in that state.
- **Negative** — server tests no longer cover the demo content; the web suite
  checks the planned batch instead.
- **Invariants** — setup never creates documents (`FR-WORKSPACE-003`); only an
  administrator's client writes the demo, and only into an empty workspace
  (`FR-SEED-010`, `NFR-SEED-001`); every seeded part follows its parent in the
  batch.

## Alternatives considered

- **Keep seeding on the server, triggered by an endpoint** — rejected: it keeps
  the duplicate page model in Rust, which is the main cost.
- **Seed automatically on the administrator's first load** — rejected: the
  demo should be a choice, and an automatic write on load races between tabs.
- **One document per request** — rejected: about forty round trips, and a
  failure part-way leaves a partial demo.

## Code anchors

- `src/seed.rs` — `seed_roles`, `grant_admin_access`, folder keys.
- `src/controller/setup.rs` — `create_initial_admin`.
- `web/src/lib/models/demoWorkspace.ts` — `planDemoWorkspace`, `withDemoFolders`,
  `isWorkspaceEmpty`, `addDemoContent`.
- `web/src/lib/app/workspaceSeed.svelte.ts` — empty detection and `seedDemoWorkspace`.
- `web/src/lib/components/page/EmptyWorkspace.svelte` — the empty state.
- `web/src/lib/models/demoWorkspace.test.ts`, `web/src/lib/components/page/EmptyWorkspace.test.ts`,
  `first_visitor_creates_the_admin_account_without_documents` in `src/controller/tests.rs`.
