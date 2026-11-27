# planrs

## Run with PostgreSQL

Docker Compose starts the app and PostgreSQL 19 with a persistent database
volume. Its default credentials are for local development only.

```sh
make up-build   # build the server image and start the stack
```

`make up` starts the stack with the already-built `planrs:local` image, and
`make image IMAGE=<registry>/<owner>/planrs TAG=<tag>` builds another reference.
`docker compose up --build` still works where Docker BuildKit is available.
Run `make help` for the full target list.

## Static analysis

`make check` runs the full local gate, including the dead-code checks:

- Rust: `cargo clippy --workspace --all-targets -- -D warnings` catches
  unreachable and unused code, and `cargo machete` (install with
  `cargo install cargo-machete --locked`) reports dependencies that are no
  longer used. `make machete` runs the dependency scan on its own.
- Web: `bun run lint` (Biome) enforces the recommended rule set, and
  `bun run lint:dead` (Knip) reports unused files, exports, exported types, and
  dependencies. `web/knip.json` marks the service worker as an entry point and
  ignores generated `wasm-bindgen` output. The app tsconfig also enables
  `noUnusedLocals` and `noUnusedParameters`, so dead locals and imports fail the
  normal type-check.

## Container image and CI

`.gitea/workflows/ci.yml` checks Rust formatting, runs clippy, scans for unused
dependencies, and runs the test suite; it type-checks the web app, lints it
with Biome, scans for dead files/exports/dependencies, and builds both the web
app and the container through the same `make image` recipe. Pushes to `main`
and `v*` tags publish the image to the Gitea container registry as
`<server>/<owner>/planrs`; set the repository
variable `REGISTRY` to override the registry host. The image serves the built web
frontend, the GraphQL API, the REST login/user routes, and the WebSocket
transport from one origin, so a deployment is reachable on a single host and
port (`http://localhost:3000` by default).

The frontend is bundled from `web/dist`. `PLANRS_WEB_DIR` overrides that
directory at runtime, and `PLANRS_ADDR` overrides the listen address
(`0.0.0.0:3000` by default). Session cookies are `Secure` by default; set
`PLANRS_COOKIE_SECURE=false` only when intentionally serving plain HTTP to a
trusted network. When no built frontend is present the process only serves the
`/api` routes.

The app runs database migrations at startup. The migration history is a single
baseline schema for the current pre-release data model; recreate the Postgres
volume (`docker compose down -v`) instead of carrying forward an older
development database. `DATABASE_URL` is required when running the binary
directly. PostgreSQL stores users, 30-day hashed login
sessions, each document's latest Yrs state, and a bounded recent update history.
Every CRDT update is appended to the update log, but
the full state snapshot is only materialized every 32 updates, so the hot path
is a small `INSERT` plus a projected-properties update instead of an
`O(document size)` rewrite. Loading replays the bounded tail; the server also
keeps a small in-process cache of decoded documents to avoid restoring on every
append. Update rows older than 30 days are compacted hourly, keeping the newest
100 events per document for history and diagnostics. Yrs garbage-collects
deleted CRDT blocks on transaction commit (`skip_gc` is false), so each stored
snapshot is already compacted; the hourly job only bounds the persisted update
log.
On a fresh database, onboarding creates a bootstrap user, seeds the demo
workspace on the server, and logs the generated credentials once; protect the
application logs.

## Observability

The server initializes OpenTelemetry on startup. Every HTTP request becomes a
server span, incoming W3C `traceparent` headers continue an upstream trace, and
onboarding and maintenance jobs run in named spans. Console logs are prefixed
with the active `trace_id` and `span_id`, so any log line emitted while handling
a request, a job, or a document update can be correlated with its trace.

SQLx queries produce `db.query` client spans with the actual execution duration,
query summary, statement, and row counts. The same query events also include
`elapsed` and `elapsed_secs` in the logs, and the default log filter enables them
with `sqlx::query=debug`. Slow statements are also logged at warn level after the
SQLx default threshold. Override the filter with `RUST_LOG`.

Repository, access-check, GraphQL, HTTP handler, onboarding, seeding, and
maintenance functions are instrumented as nested spans, so traces show the
server work below each request rather than only the outer HTTP span. WebSocket
per-message and per-event spans are roots, as described below. Time-consuming
CRDT work is instrumented too: restoring snapshot plus update tails, applying
updates, validating and encoding state, taking snapshots, and page-section reads
and writes each produce a `crdt.*` span below the request or repository span.
ReBAC checks produce `rebac.*` spans (engine build, access check, document and
folder access) wrapping the underlying `authz.check` resolver span. The engine
also emits `authz.list_objects` and `authz.list_subjects` spans from its list
APIs.

WebSocket traffic is traced per operation instead of nesting everything under
the long-lived connection span. Each inbound client text or binary message
produces a `ws.message` root span and starts a new trace, except awareness
frames, which stay on the session span. Resync and access-change events produce
a `ws.event` root span; outbound update and awareness relay stays on the
session span and is intentionally not traced per frame. The `websocket.session`
span covers the connection lifecycle, and its `session_id` attribute correlates
the per-operation traces with the connection. Clients batch binary CRDT frames,
but continuous typing still produces one trace per batch; configure sampling at
the OTLP collector if that volume matters in production.

Domain mutations emit structured audit events on the `audit` target, including
the acting user and the affected document, user, or access relation:

```text
audit event=user.created actor_id=... user_id=... username=... role=...
audit event=user.updated actor_id=... user_id=... username_changed=... role_changed=... password_changed=...
audit event=user.deleted actor_id=... user_id=... username=...
audit event=document.created actor_id=... document_id=... content_type=... folder=... parent=...
audit event=document.updated actor_id=... document_id=... changed_fields=...
audit event=document.metadata_changed actor_id=... document_id=... sections=properties|tree
audit event=document.deleted actor_id=... document_id=...
audit event=document.restored actor_id=... document_id=...
audit event=access.relation_set actor_id=... subject_id=... object_type=... object_id=... relation=...
audit event=access.relation_deleted actor_id=... subject_id=... object_type=... object_id=...
audit event=auth.login_succeeded actor_id=... username=...
audit event=auth.login_failed reason=unknown_user|invalid_password username=...
```

These events are emitted at info level (failed login and failed access grants at
warn), so the default `info` filter includes them and they can be filtered in
Loki or Alloy with `target="audit"`.

Session lifecycle events are emitted on the `session` target when an auth
session is created or invalidated, and when a WebSocket connection opens or
closes:

```text
session event=session.opened kind=auth actor_id=... username=...
session event=session.closed kind=auth actor_id=... user_id=... username=... count=... reason=user_deleted
session event=session.opened kind=websocket session_id=... actor_id=... subject_id=...
session event=session.closed kind=websocket session_id=... actor_id=... subject_id=... duration_ms=...
```

OTLP export uses gRPC and is enabled when an endpoint is configured through the
standard OpenTelemetry variables:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
OTEL_SERVICE_NAME=planrs
# Optional signal-specific endpoints:
# OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://otel-collector:4317
# OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://otel-collector:4317
```

Trace and log export are enabled independently by the general or signal-specific
endpoint. Set `OTEL_SDK_DISABLED=true` to skip OpenTelemetry setup entirely.
Without an endpoint the process still generates local trace and span ids for
logging but does not try to reach a collector.

Log in with `POST /api/login` and JSON containing `username` and `password`. The
returned session cookie is required for GraphQL and WebSocket routes. The
GraphQL `me` query returns the authenticated `{id, username, role}`; login and
user administration remain REST.

## Users

Any signed-in user can list, create, rename, reset, or remove workspace
users:

```http
GET /api/users
POST /api/users
Content-Type: application/json

{"username":"alice","password":"secret"}

PATCH /api/users/<user-id>
Content-Type: application/json

{"username":"alice-renamed","password":"new-secret"}

DELETE /api/users/<user-id>
```

Passwords are bcrypt-hashed and never returned. User ids are generated UUIDv7
values. Removing a user is a soft delete: the row, its access relations, its
document ownership, and its activity history are retained so the account can be
restored later, but the user disappears from listings, lookups, and login.
Existing sessions are invalidated immediately. A deleted username may be reused
by a new account. A user cannot remove itself, and the last remaining user
cannot be removed.

The GraphQL `users` query returns the minimal `{id, username}` directory for the
current workspace. It includes admins plus users with `viewer` or `editor`
access to the workspace folder or one of its descendants, and is used to resolve
`@` mentions and `user` property values without exposing roles or password data.

Each member name opens a profile view backed by two independent, paginated
GraphQL fields:

```graphql
query {
  userActivity(userId: "<user-id>", limit: 20) {
    items { document { id title } lastActivityAt activityCount }
    nextCursor
  }
  userDocuments(userId: "<user-id>", limit: 20) {
    items { id title }
    nextCursor
  }
}
```

Activity is served from `user_document_activity`, one row per member and
document maintained in the same transaction as `append_update`. Each row keeps
the newest event, its timestamp, and the update count, so the profile query is
an index scan ordered by `last_event_id` instead of an aggregation over the
member's whole update log. Created documents are ordered by `created_at`
(newest first). Both lists only include workspace-indexed pages — documents
with `content_type: "page"` and a `folder` property — so table rows and
checklist child documents do not appear. Results are filtered through the
caller's access relations, so a profile never reveals a page the caller cannot
read. `documents.author_id` records the actor of the first update, and indexes
cover `(author_id, created_at, id)` plus
`user_document_activity (actor_id, last_event_id DESC)`; neither endpoint
replays document history. Compaction can prune old update rows without
changing a member's activity totals.

### GraphQL API

The public workspace API is `POST /api/graphql`, executed by Juniper 0.18:

```http
POST /api/graphql
Content-Type: application/json

{"query":"query { documents(filterJson: \"{\\\"content_type\\\":\\\"page\\\"}\") { items { id title } } }"}
```

Queries cover documents (property filters, pagination, trash), document activity
and history, access relations, member activity/created pages, the current
user (`me`), and the workspace user directory. Mutations cover
`setRelation`/`deleteRelation` and document creation, structural property
updates, trash, and restore. Login and user administration remain REST for
the final migration step; the old document/access REST routes were removed.

`/api/ws` remains the real-time transport for CRDT document updates, awareness,
document events, and access snapshots. The socket does not carry general API
queries or mutations.

`setRelation` and `deleteRelation` are applied optimistically and kept in a
last-writer-wins outbox while offline, then replayed through GraphQL on
reconnect. The server validates admin rights and relation values before
projecting them into `access_relations`; rejected edits are dropped and the
authoritative relation snapshot is restored.

Access relation changes are pushed over the WebSocket as `access_changed`
snapshots. The server re-evaluates open subscriptions in memory from those
snapshots and no longer polls every five seconds. Document folder/parent/trash
changes trigger a targeted `DocumentChanged` revalidation for subscribers.

### Unified WASM workspace core

`src/workspace_core.rs` composes one WebAssembly core with:

- **Yrs** CRDT document state.
- **GlueSQL 0.21** (`MemoryStorage`) for the portable SQL projection.
- The shared **ReBAC** access model.
- **Juniper 0.18** for the local GraphQL schema.

The browser sends CRDT updates and GraphQL queries into the core and persists
one bincode snapshot (SQL projection + CRDT states + access state) in
IndexedDB. The local adapter uses this core for offline document/relation
queries; the remote adapter uses the same GraphQL shape at `POST /api/graphql`.
If the core cannot initialize, the TypeScript cache path remains as a fallback.
Feature code does not branch on connectivity.

## Roles and relationship-based access

Users have one of two roles:

- `admin` — full read/write access to every document, plus user, folder, role,
  and sharing management.
- `member` — access is resolved from relationship grants.

Access relations are stored as `(subject, relation, object)` tuples where the
object is a `document` (UUID) or a `folder` key. A folder key is a path of UUID
segments, for example
`0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002`.
The workspace root folder has the fixed root UUID; folders created by the app
append a new UUID segment under the root or parent folder, so renaming a folder
never changes its permission path.

```graphql
query {
  objectRelations(objectType: "document", objectId: "<document-id>") {
    subjectId relation
  }
}

mutation {
  setRelation(
    subjectId: "<user-id>"
    objectType: "document"
    objectId: "<document-id>"
    relation: "viewer"
  )
}

mutation {
  deleteRelation(
    subjectId: "<user-id>"
    objectType: "folder"
    objectId: "0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002"
  )
}
```

Relations are grants: `viewer` (read), `editor` (read, write, and create
documents in a folder), `owner` (write plus sharing control), and `admin` on the
workspace system resource. A subject can also be a workspace role:
`role:member` applies a grant to every member, and `role:admin` carries the
workspace admin grants. Role and user grants are combined; there is no deny
relation. To remove access, remove the grant.

Public link access uses the wildcard subject `*`:

```graphql
mutation {
  setRelation(
    subjectId: "*"
    objectType: "document"
    objectId: "<document-id>"
    relation: "editor"
  )
}
```

`viewer` makes the page (or everything under a folder) readable to the public,
while `editor` also allows edits. Public guests see only documents granted to
the public subject; they cannot manage users or change access relations. The
share dialog exposes these choices as “Anyone with the link”. Authorization
changes go through GraphQL mutations: they are never stored in CRDT documents
and therefore require a connection.

The shared engine in `crates/planrs-auth` implements a relationship-based
access model: direct grants plus computed `can_read`/`can_write`, and
inheritance through folder and document parents. Relations only grant access;
there is no property flag that overrides them. The model is embedded in the
crate as `AUTH_MODEL`.

Resolution rules:

1. Relations only grant access. A direct user, role, or link grant on a
   document takes precedence over access inherited from its folder or parent,
   even when the inherited grant is stronger. With no direct grant, folder and
   parent grants combine. There is no explicit deny.
2. Folder access is inherited by descendants using the UUID folder path
   (`<root-uuid>/<folder-uuid>` inherits from `<root-uuid>`). Folder `editor` is
   also the create capability: it allows creating documents in that folder and
   every descendant folder, including the workspace root folder. `viewer`
   grants read access without creation.
3. The `owner` relation always grants write access to the author. Every
   document has exactly one owner, and that owner can transfer ownership to
   another user; deleting the owner relation is rejected.
4. Admins are ordinary relation subjects: `role:admin` holds the workspace
   system admin grant and an editor grant on the workspace tree.
5. Checklist pages created by the current frontend are ordinary pages with a
   `parent` document id and inherit that page's access. Legacy checklist
   documents without a parent remain readable/writable for authenticated users.
6. The workspace index document is readable by every authenticated user;
   writing it requires an explicit editor or owner grant.

The GraphQL `relations` query returns the caller's own tuples; anonymous
callers receive the public (`*`) tuples. The web client caches this plus its
roles and visible document metadata in IndexedDB / localStorage, then loads
them into the WASM `WasmAccessControl`. Offline list filtering and read-only
gating therefore use the exact same resolution engine. The API remains
authoritative: every GraphQL and WebSocket operation reloads tuples from
PostgreSQL and enforces them server-side.

After a successful online login, the web client also stores a salted,
device-local credential verifier generated by the WASM core. If the network is
unavailable later, the cached user can unlock the cached workspace with the
last verified password. The GraphQL `me` query still invalidates the cached
session when the server is reachable, and every GraphQL call is rechecked
against the real session cookie.

Document list responses are filtered to readable documents. Property updates,
trash/restore, document events, and WebSocket subscriptions enforce the same
rules. A WebSocket re-checks write access at most every two seconds and revalidates
active subscriptions when access relations change, so revoked readers/writers
are dropped promptly without polling every subscription. Creating a page
requires folder `editor` access to its folder (inherited by descendant folders
and the workspace root folder) or write access to its parent page; creating a
checklist page requires write access to the page that owns the checklist. The
web client uses the same `can_create` capability to disable creation controls
where the caller cannot add pages. Folder creation, renaming, deletion, and
index changes require admin.

New user management endpoints require admin. A user may still update their
own username/password from Settings.

## Documents and events

Document listings and reads are filtered to what the caller can access. Asking
for a document the caller cannot read returns the same `404` as a missing
document, so API responses do not reveal whether an unreadable page exists.
Documents carry a JSONB `properties` object for queryable metadata such as a
content type. Create a document with properties, or with no body for empty
properties:

```graphql
mutation {
  createDocument(
    propertiesJson: "{\"content_type\":\"page\",\"title\":\"Welcome\"}"
  ) {
    id
    properties
  }
}
```

The response contains the document UUID and its `properties`. Documents, their
activity, and update history are queried through GraphQL with cursor
pagination. `filterJson` matches string document properties, so the frontend can
list only pages without opening each document:

```graphql
query {
  documents(filterJson: "{\"content_type\":\"page\"}", limit: 50) {
    items { id title properties }
    nextCursor
  }
  document(id: "<document-uuid>") { id properties }
  documentEvents(id: "<document-uuid>", limit: 50) {
    items { id actorId createdAt updateBase64 }
    nextCursor
  }
  documentActivity(id: "<document-uuid>") {
    author { id username }
    authorAt
    lastEditor { id username }
    lastEditorAt
    deletedAt
  }
}
```

The activity response resolves the author and latest editor from the CRDT update
log, along with `deleted_at` / `deleted_by`. The web client uses this for the
page byline and trash notice. The semantic audit trail was removed; page history
remains available through the document event endpoint.

Page title and custom properties live in a reserved CRDT `properties` map on the
document root, outside the shaped sections. Each property is its own map entry,
so different properties edited concurrently (or offline) merge per key. The
server projects non-structural keys into the JSONB `properties` column for
listings, filtering, and property references. Typed property values support
strings, URLs, document references, workspace user references, integers, floats,
dates, lists, dictionaries, and latitude/longitude coordinates. Linked pages
and mentioned users are represented as reference properties (`$ref` / `$user`),
not as special page sections.

Page section layout is stored separately: a `page_sections` map keyed by section
id and a `page_section_order` array of ids. Mutations address sections by id;
reordering is a distinct operation on the order array. Snapshots expose the
combined result as an ordered vector, so the array index is the visual position.
The CRDT layer treats section entries generically; text, heading, checklist,
view, and table are front-end interpretations. Outgoing rich-text references are
computed at runtime from the document content and are not persisted as a page
property.

Structural metadata (`content_type`, `folder`, `parent`) is deliberately not
part of that CRDT map. It stays outside the CRDT so folder moves and permission
checks remain server-authoritative. Change it with the GraphQL
`updateDocumentProperties` mutation:

```graphql
mutation {
  updateDocumentProperties(
    id: "<document-uuid>"
    propertiesJson: "{\"folder\":\"0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002\"}"
  ) {
    id
    properties
  }
}
```

Delete is a soft delete. Trashed documents disappear from ordinary lists and
reject new updates, but they remain visible in the trash until purged:

```graphql
mutation { deleteDocument(id: "<document-uuid>") }
query { document(id: "<document-uuid>") { id deletedAt properties } }
query { documents(filterJson: "{\"content_type\":\"page\"}", trashed: true) { items { id } } }
mutation { restoreDocument(id: "<document-uuid>") { id deletedAt } }
```

Trashed documents can still be fetched and read, so a stale link can show what
was deleted, but every access check caps them at read-only until restored. The
web client shows an **In Trash** banner with the deletion time and a Restore
action. Deleting a page also trashes the table-row and checklist documents that
declare it as `parent`, so they cannot stay writable through inherited access.
Restoring the page revives the descendants that were trashed in the same
operation; documents trashed separately stay in the trash. A background task
permanently deletes trashed documents 30 days after `deleted_at`, including
their descendant documents and every access relation attached to them. The web
client also prunes cached document state, relation caches, and profile entries
for documents that no longer exist in either the active or trashed lists.
`DocumentSummary` includes `deleted_at`; it is `null` for active documents.

Event pages are newest-first and include each Yrs delta as base64 in
`update_base64`. `next_cursor` is absent when there are no more results.
Page sizes are clamped to 1–100. Update events are retained for recent history;
rows older than 30 days are compacted while keeping the newest 100 per document.
Document reads use the latest stored state rather than replaying the event log.

Open one authenticated WebSocket at `ws://127.0.0.1:3000/api/ws`. A single
connection can subscribe to many documents, so a page, its metadata, checklist
items, and reference labels share one socket. Subscribe with:

```json
{"type":"subscribe","document_id":"<uuid>","mode":{"kind":"stream"}}
{"type":"subscribe","document_id":"<uuid>","mode":{"kind":"document"}}
{"type":"subscribe","document_id":"<uuid>","mode":{"kind":"sections","sections":["displayName","avatar"]}}
```

`stream` receives binary Yrs updates; `document` additionally receives
`document_event` messages before each delta; `sections` receives only
`section_event` messages for the selected sections. The server replies with
`{"type":"subscribed","document_id":...,"scope":...,"last_event_id":...}` and
then the initial state: the full Yrs state for `stream`/`document`, or the
current value of each selected section. Repeated subscriptions to the same
document and mode are refcounted by the client hub. Unsubscribe with the same
`document_id` and `mode`.

Every binary frame is prefixed with the 16-byte document UUID. The rest is
either a raw Yrs update or a `YRSCHNK1` chunk: 8-byte magic, 16-byte transfer
UUID, zero-based chunk index (u32 big-endian), chunk count (u32), total update
length (u64), then up to 256 KiB of payload. Transfers are limited to 256 MiB.
The client hub routes frames by document id and reassembles chunks per document.

Document commands carry the document id:

```json
{"type":"define_shape","document_id":"<uuid>","name":"note","sections":{"title":"string","done":"boolean"}}
{"type":"set_section","document_id":"<uuid>","operation":{"section":"title","value":"First note"}}
{"type":"get_section","document_id":"<uuid>","section":"title"}
```

A write requires a stream/document subscription for that document and a current
write grant. Write access is rechecked at most every two seconds, and
subscriptions are revalidated when access relations change; revoked
subscriptions are
removed and the client receives an `error` scoped to the document. After a
binary update is persisted, the sending socket receives
`{"type":"update_ack","document_id":...,"id":<event-id>}`. Clients use the
acknowledgement to clear queued offline updates. Invalid messages are returned
as `{"type":"error","document_id":...,"message":"..."}`.

Collaborative cursors and selections use ephemeral awareness messages on the
same connection:

```json
{"type":"awareness","document_id":"<uuid>","update":"<base64-encoded awareness update>"}
{"type":"awareness_request","document_id":"<uuid>"}
```

The server relays awareness updates to every subscription for the document; it
does not persist them. Awareness uses the Yjs awareness protocol and is
intentionally separate from the document CRDT updates.

Section types are `string`, `number`, `boolean`, `array`, `reference`, `date`,
`datetime_tz`, and `view`. Dates use `YYYY-MM-DD`; timezone-aware datetimes
use RFC 3339 (for example, `2026-11-24T21:00:00+01:00`). `null` is not a
section type.
A `view` section renders a list of referenced documents. It declares a content
type for the front end and the child sections the view needs:

```json
{
  "type": "view",
  "content_type": "checklist",
  "sections": {
    "label": {"name": "Label", "type": "string", "target": "label"},
    "done": {"name": "Done", "type": "boolean", "target": "done"}
  }
}
```

Each section entry has a role key, a display name, its expected type, and the
target section name on each referenced child document. Its value is an array of
reference annotations, normally with a `sections` list matching the view targets.
The front end uses `content_type` to choose a renderer and subscribes only to
the selected child sections. Entry sections may be omitted in a child document;
consumers should treat a missing section as its zero value (for example `false`
for `done` and `""` for `label`) and may set it again later.

New checklist pages use an `array` section instead. Each entry carries its own
label/checked property mapping, so different entries can use different page
properties:

```json
{"$ref":"<page-uuid>","properties":{"label":"title","done":"done"}}
```

The mapping resolves against the target page's `properties` map and shaped
sections. The `view` form above remains for legacy checklist pages.

A `reference` section stores a document reference annotation:

```json
{"$ref":"<document-uuid>"}
```

To select a single section, include its name:

```json
{"type":"define_shape","name":"article","sections":{"related":"reference"}}
{"type":"set_section","operation":{"section":"related","value":{"$ref":"<document-uuid>","section":"displayName"}}}
```

To select multiple sections as one object, use `sections`:

```json
{"$ref":"<document-uuid>","sections":["done","label"]}
```

The reference has no version: `$ref` always identifies the latest state of that
document. The server validates and preserves the annotation but does not fetch
or verify the referenced document or section; consumers resolve it by loading
the latest state (and can subscribe to the selected sections for subsequent
changes). Each document is one entity with its own shape and sections; it cannot
contain nested entities. Consumers read a referenced section from
`sections[section]`. Omitting both `section` and `sections` references the document as a
whole. Arrays contain scalar values or reference annotations, not nested objects
or arrays. Shape definitions are immutable.

## WebAssembly

```sh
rustup target add wasm32-unknown-unknown
cargo build --target wasm32-unknown-unknown --lib --release
wasm-bindgen --target web target/wasm32-unknown-unknown/release/planrs.wasm --out-dir pkg
```

`WasmCrdtDocument` provides `defineShape`, `setSection`, `applyUpdate`,
`loadSnapshot`, `getSection`, and `snapshot`. Schema and section
values are JSON strings. Mutation methods return only the incremental Yrs
update bytes since the previous mutation; apply peer updates using
`applyUpdate`.

## Development workspace

`web/` is a one-page Notion-like workspace built with Vite, Svelte, and
TypeScript. Pages are documents with `properties.content_type = "page"`, and
the sidebar is driven by a separate `workspace-index` document:

- The index document holds a JSON tree of folders and sub-folders.
- A unique partial index in PostgreSQL allows exactly one active index document.
- Every folder is a property filter such as
  `{"folder":"0190a000-0000-7000-8000-000000000001/0190a000-0000-7000-8000-000000000002"}`.
- The client fetches active pages once and evaluates folder filters client-side;
  the API also supports server-side property filters for the same values.
- Folders can be created, renamed, and deleted from the sidebar.
- Pages can be renamed inline from the sidebar; right-click context menus expose
  page, folder, and root actions and hide actions that do not apply.
- Drag pages onto folders to move them; drag folders onto folders to nest them;
  drop on the **Pages** header to move a folder to the top level.
- Pages that match no folder filter stay in the workspace page index and can
  still be referenced or opened directly.
- Trashed pages are visible in the app and are permanently removed after 30 days.

Each page has a title, icon, generic text sections, and a checklist.
Properties can be typed values, references, urls, dates, lists, dicts, and
coordinates. Onboarding seeds a demo workspace with a welcome page, a feature
tour, a project hub, a launch checklist, and a shared-resources folder. The
Project hub renders the launch checklist as a live view, the welcome page uses
inline references and typed properties, and the Resources folder demonstrates
folder-level public access.

The **Dev tools** drawer keeps the lower-level console: section inspector,
subscription modes, reference diagnostics, event history, protocol log, stress
checks, and a live editor for the page-index tree.

The container image serves the built workspace from the API origin, so
`make up-build` alone is enough: open <http://localhost:3000>. For frontend
development with hot reload, run Vite alongside the backend:

```sh
make up-build   # in one terminal
cd web && bun install && bun run dev   # in another
```

Open <http://localhost:5173>; Vite proxies `/api` (including `/api/ws`) to the
backend. See [`web/README.md`](web/README.md) for the page index format, property
filters, trash behavior, WASM rebuild commands, and checks.

The database retains recent event history and compacts older rows, so storage
does not grow without bound. Event browsing is paginated, and current-state
reads do not replay the update log.
