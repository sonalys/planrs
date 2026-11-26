# planrs

## Run with PostgreSQL

Docker Compose starts the app and PostgreSQL 19 with a persistent database
volume. Its default credentials are for local development only.

```sh
docker compose up --build
```

The app runs database migrations at startup. `DATABASE_URL` is required when
running the binary directly. PostgreSQL stores accounts, 30-day hashed login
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
On a fresh database, onboarding creates a bootstrap account and logs its
generated credentials once; protect the application logs.

Log in with `POST /login` and JSON containing `username` and `password`. The
returned session cookie is required for document and WebSocket routes.
`GET /whoami` returns the authenticated `{account_id, username}`.

## Accounts

Any signed-in account can list, create, rename, reset, or remove workspace
accounts:

```http
GET /accounts
POST /accounts
Content-Type: application/json

{"username":"alice","password":"secret"}

PATCH /accounts/<account-id>
Content-Type: application/json

{"username":"alice-renamed","password":"new-secret"}

DELETE /accounts/<account-id>
```

Passwords are bcrypt-hashed and never returned. Removing an account deletes its
sessions; document history keeps the old actor id so collaboration records are
not lost. An account cannot remove itself, and the last remaining account
cannot be removed.

`GET /users` returns the minimal `{id, username}` directory for the current
workspace. It includes admins plus accounts with `viewer` or `editor` access to
the workspace folder or one of its descendants, and is used to resolve `@`
mentions and `user` property values without exposing roles or password data.

Each member name opens a profile view backed by two independent, paginated
endpoints:

```http
GET /users/<account-id>/activity?limit=20&before=<event-id>
GET /users/<account-id>/documents?limit=20&before=<created-at>|<document-uuid>
```

Activity groups the member's CRDT updates by document, returning the newest
touch, the number of updates, and the document summary. Created documents are
ordered by `created_at` (newest first). Both lists only include workspace-indexed
pages — documents with `content_type: "page"` and a `folder` property — so table
rows and checklist child documents do not appear. Results are filtered through
the caller's access relations, so a profile never reveals a page the caller
cannot read. `documents.author_id` records the actor of the first update,
maintained on append and backfilled by migration, and indexes cover
`(actor_id, created_at, id)` plus `(actor_id, id)` on the update log so neither
endpoint replays document history.

## Roles and relationship-based access

Accounts have one of two roles:

- `admin` — full read/write access to every document, plus user, folder, role,
  and sharing management.
- `member` — access is resolved from relationship grants.

Access relations are stored as `(subject, relation, object)` tuples where the
object is a `document` (UUID) or `folder` (folder filter key):

```http
GET /access/document/<document-id>
GET /access/folder/<folder-key>

PUT /access/document/<document-id>/<account-id>
Content-Type: application/json

{"relation":"viewer"}

DELETE /access/folder/<folder-key>/<account-id>
```

Relations are `viewer` (read), `editor` (read + write), and `blocked` (deny).
Admins can manage relations for every object.

Public link access uses the wildcard subject `*`:

```http
PUT /access/document/<document-id>/*
Content-Type: application/json

{"relation":"editor"}
```

`viewer` makes the page (or everything under a folder) readable without an
account, while `editor` also allows edits. A `blocked` tuple still wins over an
inherited grant. Public guests see only public documents; they cannot read the
workspace index, manage users, or change access relations. The share dialog
exposes these choices as “Anyone with the link”. Authorization changes are
plain REST writes: they are never stored in CRDT documents and therefore
require a connection.

The shared engine in `crates/planrs-auth` implements a relationship-based
access model: direct grants plus computed `can_read`/`can_write`, inheritance
through folder and document parents, and exclusion through `blocked`. The model
is embedded in the crate as `AUTH_MODEL`.

Resolution rules:

1. Admins always have write access.
2. A direct document relation wins over inherited folder access.
3. Folder access is inherited by descendants using the `folder` property key
   path (`workspace/projects` inherits from `workspace`).
4. A `blocked` relation stops inheritance at that object.
5. Checklist pages created by the current frontend are ordinary pages with a
   `parent` document id and inherit that page's access. Legacy checklist
   documents without a parent remain readable/writable for authenticated users.
6. The workspace index document is readable by every authenticated user but
   writable only by admins.

`GET /access/me` returns the caller's own tuples; anonymous callers receive the
public (`*`) tuples. The web client caches this plus its roles and visible
document metadata in IndexedDB / localStorage, then loads them into the WASM
`WasmAccessControl`. Offline list filtering and read-only gating therefore use
the exact same resolution engine. The API remains authoritative: every REST and
WebSocket operation reloads tuples from PostgreSQL and enforces them
server-side.

After a successful online login, the web client also stores a salted,
device-local credential verifier generated by the WASM core. If the network is
unavailable later, the cached account can unlock the cached workspace with the
last verified password. `GET /whoami` still invalidates the cached session when
the server is reachable, and every API call is rechecked against the real
session cookie.

Document list responses are filtered to readable documents. Property updates,
trash/restore, document events, and WebSocket subscriptions enforce the same
rules. A WebSocket re-checks write access every two seconds and revalidates all
active document subscriptions every five seconds, so revoked readers/writers
are dropped promptly. Creating a page requires write access to its folder or
parent page; creating a checklist page requires write access to the page that
owns the checklist. Folder creation, renaming, deletion, and index changes
require admin.

New account management endpoints require admin. A user may still update their
own username/password from Settings.

## Documents and events

Document listings and reads are filtered to what the caller can access. Asking
for a document the caller cannot read returns the same `404` as a missing
document, so API responses do not reveal whether a private page exists.
Documents carry a JSONB `properties` object for queryable metadata such as a
content type. Create a document with properties, or with no body for empty
properties:

```http
POST /documents
Content-Type: application/json

{"properties":{"content_type":"page","title":"Welcome"}}
```

The response contains the document UUID and its `properties`. Browse documents
and their update history with cursor pagination. Query parameters other than
`limit` and `before` are matched against string properties, so the frontend can
list only pages without opening each document:

```http
GET /documents?limit=50
GET /documents?content_type=page&limit=50
GET /documents?limit=50&before=<document-uuid>
GET /documents/<document-uuid>/events?limit=50
GET /documents/<document-uuid>/events?limit=50&before=<event-id>
GET /documents/<document-uuid>/activity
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
The CRDT layer treats section entries generically; text, checklist, and view are
front-end interpretations. Outgoing rich-text references are computed at
runtime from the document content and are not persisted as a page property.

Structural metadata (`content_type`, `folder`, `parent`) is deliberately not
part of that CRDT map. It stays REST-only so folder moves and permission checks
remain server-authoritative. Use the property endpoint to change it:

```http
PATCH /documents/<document-uuid>/properties
Content-Type: application/json

{"properties":{"folder":"workspace/projects"}}
```

Delete is a soft delete. Trashed documents disappear from ordinary lists and
reject new updates, but they remain visible in the trash until purged:

```http
DELETE /documents/<document-uuid>
GET /documents/<document-uuid>
GET /documents?trash=true&content_type=page&limit=50
POST /documents/<document-uuid>/restore
```

Trashed documents can still be fetched and read, so a stale link can show what
was deleted, but every access check caps them at read-only until restored. The
web client shows an **In Trash** banner with the deletion time and a Restore
action. A background task permanently deletes trashed documents 30 days after
`deleted_at`. `DocumentSummary` includes `deleted_at`; it is `null` for active
documents.

Event pages are newest-first and include each Yrs delta as base64 in
`update_base64`. `next_cursor` is absent when there are no more results.
Page sizes are clamped to 1–100. Update events are retained for recent history;
rows older than 30 days are compacted while keeping the newest 100 per document.
Document reads use the latest stored state rather than replaying the event log.

Open one authenticated WebSocket at `ws://127.0.0.1:3000/ws`. A single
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
write grant. Write access is rechecked at most every two seconds, and every
subscription is revalidated every five seconds; revoked subscriptions are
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
- Every folder is a property filter such as `{"folder":"workspace/projects"}`.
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
coordinates. A first run seeds a demo workspace with a welcome page, a feature
tour, a project hub, a launch checklist, and a shared-resources folder. The
Project hub renders the launch checklist as a live view, the welcome page uses
inline references and typed properties, and the Resources folder demonstrates
folder-level public access with a blocked private page.

The **Dev tools** drawer keeps the lower-level console: section inspector,
subscription modes, reference diagnostics, event history, protocol log, stress
checks, and a live editor for the page-index tree.

```sh
docker compose up --build   # in one terminal
cd web && bun install && bun run dev
```

Open <http://localhost:5173>. See [`web/README.md`](web/README.md) for the page
index format, property filters, trash behavior, WASM rebuild commands, and
checks.

The database retains recent event history and compacts older rows, so storage
does not grow without bound. Event browsing is paginated, and current-state
reads do not replay the update log.
