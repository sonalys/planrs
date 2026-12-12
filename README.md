# planrs

planrs is a collaborative, local-first workspace: a Rust server, a Yrs CRDT
document model, and a Svelte web client that keeps working offline.

## Install

On a computer with [Docker](https://docs.docker.com/get-docker/), paste this
into a terminal:

```sh
curl -fsSL https://raw.githubusercontent.com/sonalys/planrs/main/scripts/install.sh | sh
```

It creates `~/planrs` with a `compose.yml` (planrs and PostgreSQL) and a
private `.env` holding a generated database password, then asks whether to
start planrs. Open the address it prints (`http://localhost:3000`) and create
the administrator account. Run the same line again at any time: it never
changes an existing install, only reports whether planrs is running and offers
to start it.

planrs accepts connections from that computer only. To use it from other
devices, serve it over HTTPS through a reverse proxy; the comments in the
generated `compose.yml` show the other options.

Settings go before `sh`, for example `curl -fsSL … | PLANRS_PORT=8080 sh`.
`PLANRS_PORT`, `PLANRS_BIND` (the IPv4 address the port listens on), and
`PLANRS_IMAGE` shape a new install; afterwards they live in `.env`.
`PLANRS_DIR` (the install folder) and `PLANRS_START=yes|no` (answer the
question without asking) apply to every run. A new install will not take over
containers or volumes Docker already has under the same Compose project name,
for example from a source checkout named `planrs`; pick another folder with
`PLANRS_DIR` then. Behavior: [`scripts/install.spec.md`](scripts/install.spec.md).

## Run with PostgreSQL

From a checkout, Docker Compose starts the app and PostgreSQL 19 with a
persistent database volume. Its default credentials are for local development
only; use the installer above to run planrs for real.

```sh
make up-build   # build the server image and start the stack
```

`make up` starts the stack with the already-built `planrs:local` image, and
`make image IMAGE=<registry>/<owner>/planrs TAG=<tag>` builds another reference.
`docker compose up --build` still works where Docker BuildKit is available.
Run `make help` for the full target list.

The container image serves the built web frontend, the GraphQL API, the REST
login/user routes, and the WebSocket transport from one origin, so a deployment
is reachable on a single host and port (`http://localhost:3000` by default).

## Configuration

The frontend is bundled from `web/dist`. `PLANRS_WEB_DIR` overrides that
directory at runtime, and `PLANRS_ADDR` overrides the listen address
(`0.0.0.0:3000` by default). Session cookies are `Secure` by default; set
`PLANRS_COOKIE_SECURE=false` only when intentionally serving plain HTTP to a
trusted network. When no built frontend is present the process only serves the
`/api` routes.

Uploaded files (for example images in pages, at most 50 MiB each) are stored
in `PLANRS_BLOB_DIR` (`data/blobs` under the working directory by default,
`/app/data/blobs` in the container image), one file per distinct content named
by its SHA-256; their metadata lives in PostgreSQL. Keep the directory on
persistent storage and back it up together with the database: the compose
stack mounts the `blob_data` volume there. The server creates the directory
at startup and refuses to start when it cannot write to it. An hourly job
removes files no document uses any more.

When a member pastes a link, the server fetches the linked page once to make
its preview (title, description, and a thumbnail stored as a blob); readers of
the page never contact the linked site. The server only fetches `https` links
on port 443 whose host resolves to public addresses. Set
`PLANRS_LINK_PREVIEWS=off` to turn this off; links then stay plain.

`PLANRS_DB_MAX_CONNECTIONS` sets the size of the PostgreSQL connection pool
(10 by default). Startup waits about half a minute for a database that is not
reachable yet, and stops at once on rejected credentials or an invalid value.

The server keeps the documents being worked on decoded in memory and serves
their reads and updates from there. `PLANRS_DOCUMENT_CACHE_CAPACITY` sets how
many it keeps (256 by default); the least recently used go first, once their
changes are written back. Every update is stored in the update log before it
is acknowledged. The full snapshot and the modification time are written back
every `PLANRS_DOCUMENT_FLUSH_INTERVAL_SECS` seconds (5 by default, at most
86400) and on shutdown. A document nobody has read or changed for
`PLANRS_DOCUMENT_IDLE_SECS` seconds (300 by default) leaves memory. All three
settings must be positive integers.

Pages can hold automations. The ones a change triggers run on the device that
makes the change; the ones on a schedule run on the server, which looks for
due automations every `PLANRS_AUTOMATION_TICK_SECS` seconds (15 by default, at
most 86400, a positive integer).

### Plugins

Scheduled automations can call WebAssembly plugins (a proof of concept:
[DR-0072](docs/design/0072-webassembly-plugins.md),
[DR-0084](docs/design/0084-plugin-store-developer-signing-and-upgrades.md),
[`plugins.spec.md`](src/controller/plugins.spec.md)). They are off unless
`PLANRS_PLUGINS=on`. An administrator adds a plugin store index by pasting its
`https://` URL in Settings → Plugins (each plugin is signed individually by
its developer's ed25519 key, verified on install, and pinned for updates),
installs a plugin from the store, fills in its settings, and grants the web
addresses it may reach.
The server downloads each plugin, keeps it in PostgreSQL, loads every enabled
one at startup (one that fails to load is turned off and says why), and runs
each call in a fresh sandbox; browsers only ever see the types of a plugin's
functions. Secret settings such as API keys are encrypted with
`PLANRS_SECRET_KEY` (64 hexadecimal digits or the base64 of 32 bytes; the
installer writes one into `.env` for new installs; generate one with
`openssl rand -hex 32`); without it, secret settings cannot be saved. Back
the key up with the database.

#### Try the weather plugin

The example weather plugin (the weather now and a forecast for any place,
from [Open-Meteo](https://open-meteo.com), no account needed) installs from
this repository's published index:

1. Turn plugins on: in the install folder's `.env` (the installer writes
   `PLANRS_PLUGINS=off`, and `PLANRS_SECRET_KEY`), set `PLANRS_PLUGINS=on`,
   then run `docker compose up -d`. With the repository's `compose.yaml`, put
   `PLANRS_PLUGINS=on` and `PLANRS_SECRET_KEY=<openssl rand -hex 32>` in a
   `.env` next to it.
2. Signed in as the administrator, open Settings → Plugins → Sources and paste
   the store index URL:

   ```text
   https://raw.githubusercontent.com/sonalys/planrs/main/plugins/published/index.json
   ```

3. Open the Store tab, install **Weather** under the alias `weather` (you can
   optionally compare its developer public key
   `Un4lRyYh1lzMznsIjsxfSdPGgTKPN65NlK6vogh8nrk=`), keep or change its settings
   (units, how long an answer is reused), and grant the addresses it asks
   for (`https://api.open-meteo.com`).
4. In a page with a coordinates property (say `Region`), add a scheduled
   automation that writes, for example, `weather.current(#Region).temperature`
   into a number property, or `weather.forecast(#Region, 3)` into a list.

The index and per-plugin developer signing are described in
[`plugins/published/`](plugins/published/README.md). For development,
`PLANRS_PLUGIN_FILE_INDEXES=on` also reads `file:` indexes: the development
index in [`plugins/index/`](plugins/index/README.md) holds the same plugin,
signed with a key that is public on purpose (`make plugins` rebuilds both).

The app runs database migrations at startup. The migration history is the
ordered SQL set under `migrations/`; the initial file is a clean baseline for
the pre-release data model, and later files extend it. Recreate the Postgres
volume (`docker compose down -v`) instead of carrying forward an older
development database. `DATABASE_URL` is required when running the binary
directly.

On a fresh database, the first visitor is asked to create the workspace
administrator account. The workspace starts empty; the administrator can fill
it with demo pages from the empty-workspace screen, while other members are told
the workspace is empty. No credentials are generated or written to the logs. Administrators add members by
creating a single-use invitation link with one or more workspace groups. Invitations expire
after seven days and can be cancelled from the Members settings before use.

Groups are managed in the Members settings (DR-0094): built-in `admin` manages
the workspace and can edit every page through `group:admin` on `system:workspace`,
while built-in `member` and custom groups get only what is shared with them or
with `group:<name>`.

### Single sign-on (OpenID Connect)

Setting `PLANRS_OIDC_ISSUER` adds a **Sign in with …** button next to the
password form. Register a client at your provider with the redirect URL
`https://<your-host>/api/auth/oidc/callback`. Pocket ID, Authentik, Keycloak,
Authelia, and Dex work out of the box. The full behavior is in
[`src/controller/oidc.spec.md`](src/controller/oidc.spec.md) and the reasoning
in DR-0038 and DR-0094.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PLANRS_OIDC_ISSUER` | unset (off) | The provider's issuer URL, exactly as its discovery document states it. |
| `PLANRS_OIDC_CLIENT_ID` | required | The client id. |
| `PLANRS_OIDC_CLIENT_SECRET` | unset | The client secret; leave unset for a public client (PKCE is always used). |
| `PLANRS_OIDC_REDIRECT_URL` | required | `https://<your-host>/api/auth/oidc/callback`, as registered at the provider. |
| `PLANRS_OIDC_SCOPES` | `openid profile email` | Scopes to request; `openid` is always added. Add `groups` if your provider needs it for the groups claim. |
| `PLANRS_OIDC_NAME` | `SSO` | The provider's name on the sign-in button. |
| `PLANRS_OIDC_AUTO_REDIRECT` | `false` | Send the sign-in screen straight to the provider. Open `/?login=password` to reach the password form anyway. |
| `PLANRS_OIDC_ALLOW_NEW_USERS` | `false` | Create an account for anyone the provider signs in. Otherwise only linked accounts can sign in. |
| `PLANRS_OIDC_LINK_EXISTING_USERS` | `false` | On a first sign-in, take over the existing account whose username equals the username claim exactly. Only enable it if users cannot choose their username at the provider. |
| `PLANRS_OIDC_USERNAME_CLAIM` | `preferred_username` | The claim new usernames come from (then `email`, then `sub`); characters outside letters, digits, `-`, and `_` become `_`. |
| `PLANRS_OIDC_DEFAULT_GROUP` | `member` | The group for new accounts, and for accounts whose provider groups yield no workspace group. |
| `PLANRS_OIDC_GROUP_SYNC` | `false` | Set each account's groups from its provider groups at every sign-in. |
| `PLANRS_OIDC_GROUPS_CLAIM` | `groups` | The claim holding the groups; a dotted path such as `realm_access.roles` reaches nested claims. |
| `PLANRS_OIDC_GROUP_MAP` | empty | `ProviderGroup=workspace_group` translations, separated by commas, semicolons, or newlines, for example `Admins=admin,Staff=member,Everyone=`. An empty workspace group ignores the provider group. Unmapped groups whose names, ignoring case, are valid group names (letters, digits, `-`, `_`) become workspace groups of the same name in lowercase, so `Engineering` syncs to `engineering` without a map entry, except `admin`: only an explicit map entry can grant `admin`. Map entries match provider group names exactly. |
| `PLANRS_OIDC_DISABLE_PASSWORD_LOGIN` | `false` | Allow only single sign-on. The first person to sign in on a fresh workspace becomes the administrator. |

With group sync on, every resolved group from the claim is assigned to the
account (falling back to `PLANRS_OIDC_DEFAULT_GROUP` if none resolve), and
custom groups named by the provider are created automatically. Only the
built-in `admin` group administers the workspace. The provider also
supplies each person's first name, last name, and picture (`given_name`,
`family_name`, `picture`), which the app shows wherever it shows that person.
An invalid value in any of these variables — or setting the removed
`PLANRS_OIDC_ROLE_MAP` or `PLANRS_OIDC_DEFAULT_ROLE` variables from before the
role-to-group migration — stops startup with a message naming the variable.

Example for Pocket ID:

```sh
PLANRS_OIDC_ISSUER=https://id.example.com
PLANRS_OIDC_CLIENT_ID=0f3c…
PLANRS_OIDC_CLIENT_SECRET=…
PLANRS_OIDC_REDIRECT_URL=https://planrs.example.com/api/auth/oidc/callback
PLANRS_OIDC_NAME="Pocket ID"
PLANRS_OIDC_SCOPES="openid profile email groups"
PLANRS_OIDC_ALLOW_NEW_USERS=true
PLANRS_OIDC_GROUP_SYNC=true
PLANRS_OIDC_GROUP_MAP="planrs_admins=admin"
PLANRS_OIDC_AUTO_REDIRECT=true
```

OTLP export defaults to gRPC (`grpc`) and also supports `http/json` and
`http/protobuf` via `OTEL_EXPORTER_OTLP_PROTOCOL` (or signal-specific
`OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` / `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`) when
an endpoint is configured through the standard OpenTelemetry variables:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
OTEL_SERVICE_NAME=planrs
# Optional protocol (`grpc` by default, `http/json`, or `http/protobuf`):
# OTEL_EXPORTER_OTLP_PROTOCOL=grpc
# Optional signal-specific endpoints:
# OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://otel-collector:4317
# OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://otel-collector:4317
```

Trace and log export are enabled independently by the general or signal-specific
endpoint. Set `OTEL_SDK_DISABLED=true` to skip OpenTelemetry setup entirely.
Without an endpoint the process still generates local trace and span ids for
logging but does not try to reach a collector.

## Architecture

- **Server** — Axum serves the frontend, `POST /api/graphql`, the REST
  `/api/setup`, `/api/login`, `/api/users`, `/api/groups`, and `/api/invitations`
  routes (including invitation archive), and the `/api/ws` WebSocket. GraphQL
  covers workspace reads, document mutations, access relations, member
  activity, `me`, and the user directory.
- **Storage** — PostgreSQL stores users, hashed login sessions, each document's
  latest Yrs state, a bounded recent update history, and document properties in
  JSONB. Every CRDT update is appended to the update log; full snapshots are
  materialized periodically so the hot path stays a small insert. A background
  job compacts old update rows while keeping a recent tail for history.
- **Authorization** — the shared ReBAC engine in `crates/planrs-auth` resolves
  relationship grants for the server and the browser. The generic engine lives
  in `crates/authz`.
- **Unified WASM core** — `crates/planrs-wasm/src/workspace_core.rs` (built
  over `crates/planrs-crdt`, `crates/planrs-local-graphql`, and
  `crates/planrs-auth`) composes Yrs, the GlueSQL portable projection, the
  ReBAC model, and the local Juniper schema. The browser persists one binary
  snapshot (SQL projection + CRDT states + access state) in IndexedDB.
- **Web client** — `web/` is a Vite + Svelte 5 + TypeScript workspace. It opens
  one multiplexed WebSocket, caches documents in IndexedDB, and keeps editing
  offline through the WASM core. In production a service worker precaches the
  app shell; development deliberately unregisters it so hot reload stays fresh.
- **Observability** — OpenTelemetry traces HTTP requests, GraphQL, repositories,
  CRDT work, ReBAC checks, and WebSocket operations. Domain mutations emit
  structured audit events on the `audit` target; auth sessions and WebSocket
  connections emit lifecycle events on the `session` target. Console logs are
  prefixed with the active `trace_id` and `span_id`, and SQLx spans include
  statement timing; override the default filter with `RUST_LOG`.

## Development

`make check` runs the full local gate, including the dead-code and
specification checks. Scoped gates avoid compiling or testing an untouched
stack: `make check-web` (`make static-web` for static analysis only) covers
frontend-only changes (`web/` + docs/specs), and `make check-rust`
(`make static-rust`) covers server-only Rust changes. `make static` runs the
whole repo's static analysis (no tests): every finding is fixed, and dead code
removed, before a change goes to review. The checks are:

- WebSocket protocol: `make wire` writes the Rust and TypeScript codecs from
  `src/controller/websocket.protocol`, and `make wire-check` fails when they
  are out of date (DR-0052).
- Docs: `make spec-check` validates requirement ID format and uniqueness,
  spec/design index coverage, and relative documentation links, and checks
  the frozen rich-text fixtures against their hash manifest
  (`scripts/check-fixtures.sh`, with its own test). It needs `bash`, `git`,
  GNU coreutils, and `jq`.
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

`make verify` adds the production web build, browser interaction tests, and the
Storybook build.

`.gitea/workflows/ci.yml` checks Rust formatting, runs clippy, scans for unused
dependencies, and runs the test suite; it type-checks the web app, lints it
with Biome, scans for dead files/exports/dependencies, validates the
specification index, and builds both the web app and the container through the
same `make image` recipe. Pushes to `main` and `v*` tags publish the image to
the Gitea container registry as `<server>/<owner>/planrs`; set the repository
variable `REGISTRY` to override the registry host.

For frontend development with hot reload, run Vite alongside the backend:

```sh
make up-build   # in one terminal
cd web && bun install && bun run dev   # in another
```

Open <http://localhost:5173>; Vite proxies `/api` (including `/api/ws`) to the
backend. See [`web/README.md`](web/README.md) for the frontend layout and build
commands.

Rebuild the WASM package after changing Rust code:

```sh
rustup target add wasm32-unknown-unknown
cargo build -p planrs-wasm --target wasm32-unknown-unknown --lib --profile wasm-release
wasm-bindgen --target web --typescript --out-name planrs \
  --remove-name-section --remove-producers-section \
  target/wasm32-unknown-unknown/wasm-release/planrs_wasm.wasm --out-dir web/src/wasm
```

From `web/`, `bun run build:wasm` performs both steps through
`scripts/session-build.sh wasm`, which reads the real Cargo target directory
(it may be shared between worktrees) and holds a lock while it builds and
generates the bindings. `WasmCrdtDocument`
exposes `defineShape`, `setSection`, `applyUpdate`, `loadSnapshot`,
`getSection`, and `snapshot`; schema and section values are JSON strings.

## Specifications, design, and tests

Behavior is specified by requirement IDs in co-located `*.spec.md` files;
tests are the acceptance evidence. Start at [`AGENTS.md`](AGENTS.md) for the
agent workflow, [`docs/specs/README.md`](docs/specs/README.md) for the
requirement registry and gap register, and
[`docs/design/README.md`](docs/design/README.md) for design decisions.

The test suites remain the executable record of current behavior:

- [Rust server tests](src/controller/tests.rs) (`src/controller/tests/`) — login, users, GraphQL,
  ReBAC enforcement, trash, document mutations, and the WebSocket protocol.
- [Repository tests](src/adapters/memory/tests.rs) and [PostgreSQL integration tests](tests/postgres_repository.rs) (`tests/postgres_repository/`) — update snapshots, property
  projection and filters, trash/purge, and update-log compaction.
- [CRDT tests](crates/planrs-crdt/tests/conflicts.rs) and [unit tests](crates/planrs-crdt/src/lib.rs) —
  concurrent merge behavior, section types, references, and structural rules.
- [Authorization tests](crates/planrs-auth/tests/rebac.rs) — groups, folder and
  parent inheritance, direct-grant precedence, ownership, and public links.
- [Generic authz tests](crates/authz/tests/semantics.rs) — the subject /
  relation / resource contract, depth limits, and model round-trips.
- [Web tests](web/src/lib) — folders, sidebar behavior, page sections, tables,
  properties, rich text, sharing, routing, and offline sync. Browser-only
  interaction tests live beside them as `*.browser.test.ts`.

Specifications carry the functional requirements in requirement-ID form.
Product-wide rules are in [product requirements](docs/specs/product.spec.md);
feature specs are co-located: [GraphQL relations](src/controller/relations.spec.md),
[share dialog](web/src/lib/components/auth/ShareDialog.spec.md),
[sidebar](web/src/lib/components/navigation/Sidebar.spec.md),
[relation transport](web/src/lib/api/workspaceSocket.spec.md), and
[workspace index ordering](web/src/lib/models/workspace/indexTree.spec.md). Run
`make spec-check` to validate requirement IDs, index coverage, and links.
