# DR-0072: Plugins are WebAssembly components with WIT interfaces, installed by an administrator from a signed index, stored in the database, loaded when the server starts, and run only on the server in a sandbox whose network an administrator grants

Status: accepted (2026-12-04); proof of concept. DR-0073 says how
automations call them. Amended by [DR-0081](0081-workspace-crate-boundaries-and-wasm-facade.md) (2026-12-08), [DR-0082](0082-server-service-layer-and-module-conventions.md) (2026-12-08), and [DR-0084](0084-plugin-store-developer-signing-and-upgrades.md) (2026-12-09): `crates/planrs-plugins` drops its `wasm32` stub and `planrs-link-preview` dependency (using `crates/planrs-net` directly), server orchestration moves from `src/plugins.rs` to `src/services/plugins.rs`, and index signing is replaced by URL-only format-v2 indexes with per-plugin developer ed25519 signing/pinning, bundled-only plugin icons, automatic store/update checks, pre-update breaking-change alerts, and extensible capability declarations.

## Context

Administrators want to extend what automations can do with code planrs does
not ship: read a weather service, a CRM, an issue tracker. The forces:

- **A plugin is someone else's code.** It must be a black box that sees only
  what it is given: its arguments, its own settings, its own small store, and
  the network destinations an administrator allowed. It must never reach the
  server's files, environment, database, or private network, and it must
  never stop the server (NFR-AUTO-002 holds for plugins too).
- **Plugins hold credentials.** An API key entered by an administrator must
  not be readable by members, by the browser, or from a database dump
  without the server's key, and must never be shown again.
- **Automations are typed** (DR-0063): the checker and the completer know the
  type of every function before anything runs, in the browser and on the
  server alike. A plugin's functions must be as well typed, so a writer gets
  the same help and the same errors.
- **Automations that change a page run on the member's device, offline too**
  (DR-0062). Plugins need the network and secrets, so they can only run where
  the secrets are: the server.
- **Several servers may share one database** (FR-AUTO-024). Nothing tells one
  server what another changed except the database.
- The link-preview fetcher (DR-0047) already refuses private addresses,
  resolves names itself, and pins connections; plugins need the same guard
  with an administrator's allow-list instead of "public only".

Behavior is specified in
[`plugins.spec.md`](../../src/controller/plugins.spec.md) (`FR-PLUGIN`,
`NFR-PLUGIN`).

## Decision

### A plugin is a WebAssembly component and a manifest in one file

- The file is a WebAssembly **component** (the component model, built for
  example with `cargo build --target wasm32-wasip2` and `wit-bindgen`).
- Its **interface is WIT**. It imports `planrs:plugin@0.1.0`
  ([`wit/planrs-plugin/host.wit`](../../wit/planrs-plugin/host.wit): `types`,
  `config`, `storage`, `log`, `http`) and exports at most two interfaces of its
  own package: **`queries`**, functions that only read, and **`commands`**,
  functions that act. The interface's name is the promise; nothing else marks
  a function as safe to call from a condition (DR-0073).
- Its **manifest** (`planrs-plugin.toml`) is stored in the component's custom
  section named `planrs-plugin`, so the file's SHA-256 covers it. It holds the
  plugin's id, name, version, summary, publisher, homepage, licence, the host
  version it needs (`host = "planrs:plugin@0.1.0"`), the **settings** an
  administrator fills in (`[[config]]`), the **sandbox** it asks for
  (`[sandbox]`), and the **docs** of its functions, parameters, and record
  fields, which `planrs-plugin pack` copies from the WIT source because a
  compiled component keeps no doc comments.
- A setting has a `key` (an identifier), a `kind` (`text`, `secret`, `link`,
  `integer`, `number`, `boolean`, `choice`, `texts`), a `label`, and optionally
  `help`, `required`, `default`, `min`/`max` (numbers), `max_length` and
  `pattern` (text), `options` (choices: `{ value, label }`), and `group`. The
  browser draws a form from them; the server checks every value against them.
  A plugin reads a value with `config.get(key)`; a secret reads as `text`.
- The sandbox request is `network` (destinations: `{ url }`, an origin such as
  `https://api.example.com`, or `{ from_config = "<key>" }`, the origin of a
  `link` setting), `storage_bytes`, `memory_mib`, `call_timeout_ms`, and
  `requests_per_call`. The administrator grants each destination or not, may
  add others, and may lower or raise each limit up to the server's maximum.

### The types a plugin may use are the automation language's types

When a plugin is installed and every time it is loaded, the server decodes
the component's WIT (`wit-component`) and maps every exported function to the
automation language's types (`dsl::Type`). A function using a type that does
not map is refused, naming the function and the type, so everything an
automation can call is typed.

| WIT | Automation type |
| --- | --- |
| `bool` | a boolean |
| `s8`…`s64`, `u8`…`u64` | a whole number (out of the WIT type's range fails the call) |
| `f32`, `f64` | a number |
| `string`, `char` | text |
| `list<T>` | `[]T` |
| `record` | an object with its fields, `kebab-case` read as `snake_case` |
| `option<T>` | T, or nothing |
| `result<T, E>` (a function's result only) | T; an error fails the run with E as text |
| `enum` | text, one of its cases |
| `planrs:plugin/types.json` | anything (the JSON it holds, read) |
| `planrs:plugin/types.time` | a time |
| `planrs:plugin/types.place` | a place (`{ lat, lng }`, as a place property holds it) |
| `variant`, `flags`, `tuple`, `resource`, `list<u8>` | refused |

A function's automation name is `<alias>.<name>`, the WIT name in
`snake_case`: `weather.current(home)`. The pure catalog types
(`planrs_automation::plugins`) carry these to the checker, the completer, and
the browser.

### Only the server downloads, stores, loads, and runs plugins

- An administrator adds an **index**: an `https://` URL of a JSON file and the
  ed25519 public key that signs it. The server fetches the index and its
  signature (`<url>.sig`, the base64 of the 64-byte signature of the index's
  exact bytes) through the egress guard (public addresses only), and refuses
  an index whose signature does not verify. Each plugin version in the index
  names its file's URL (absolute, or relative to the index), SHA-256, size,
  and host version. `file:` indexes are read only when
  `PLANRS_PLUGIN_FILE_INDEXES=on` (development and tests).
- **Installing** downloads the file through the same guard, refuses it unless
  its SHA-256 is the index's, reads its manifest and WIT, refuses it when the
  host version is not one this server supports or a type does not map, and
  stores the bytes in `plugin_artifacts` (keyed by SHA-256) beside the
  installation. A browser never receives a plugin's file.
- An **installation** is one use of one plugin version: an **alias** (a
  lower-case identifier of at most 32 characters, unique, not a name the
  language reserves, fixed once chosen), its settings, its secrets, its
  network grants, its limits, whether it is enabled, why it is off, its last
  load error, and a **revision** that every change raises. Two installations
  of one plugin (two API keys) are two aliases.
- **Every member may use every enabled installation** in their automations
  (the decision of this proof of concept; a per-installation grant is a
  follow-up). Only administrators manage plugins and read their logs.
- **Loading** happens when the server starts, before the automation scheduler
  does, for every enabled installation, a few at a time, each within 60
  seconds: read the bytes, check their SHA-256, read the manifest and WIT, map
  the types, decrypt the secrets, check the settings against the manifest,
  compile, link (only the imports below), and instantiate once without calling
  anything. A plugin that fails any step is **turned off**: `enabled` false,
  `disabled_reason = 'load_failed'`, the step and message stored, a line
  written to its log. The server starts anyway. It stays off until an
  administrator turns it on, which loads it again.
- Each server keeps loaded plugins in memory by installation id and revision.
  Before each call it reads the installation's revision and state from the
  database: a newer revision is loaded first, a disabled one is not called.
  The database is the only thing servers share.
- `PLANRS_PLUGINS=on|off` (default **off**) turns the whole system on; off,
  nothing is loaded, the plugin endpoints answer 404, and the catalog is
  empty.

### The sandbox

- **Engine.** Wasmtime 51, async, Cranelift. Every call gets a fresh store
  and instance from a pre-linked component: nothing survives a call but what
  the plugin writes to its storage.
- **Imports.** `planrs:plugin/*` as specified; WASI 0.2's `cli`, `io`,
  `clocks`, `random`, `filesystem`, and `sockets` are linked locked down (no
  arguments, no environment, no preopened directory, every socket address
  refused, standard input empty, standard output and error captured into the
  log, 64 KiB per call). A component importing anything else fails to load.
- **Limits.** Memory (`memory_mib`, default 32, at most 64) counted over
  every memory of the call, with few instances, memories, and tables; CPU by
  epoch interruption with a deadline equal to the call's timeout
  (`call_timeout_ms`, default 10,000, at most 30,000), the whole call within
  that timeout, `requests_per_call` (default 4, at most 16), a response body
  of at most 1 MiB, at most 4 MiB copied from the plugin in one call
  (Wasmtime's hostcall fuel: the answer, and what it hands the host's
  functions), a `json` answer read only when at most 1 MiB, at most 8 plugin
  calls at a time on a server. A trap, a limit, or a timeout fails the call,
  never the server.
- **Web requests go through `planrs:plugin/http`**, a host function that
  sends one request and returns the whole response, rather than `wasi:http`:
  one blocking call is simple to write in any language, and the policy lives
  in one place. A request is sent only when its URL's scheme, host, and port
  match one of the installation's grants (`https` by default; `http` only when
  granted; a host may be `*.example.com`). The server resolves the name
  itself, refuses any address that is not public unless the grant allows
  private addresses, never allows loopback, link-local, unspecified, or cloud
  metadata addresses, and connects only to the addresses it checked. It uses
  no proxy, follows no redirect (a `3xx` is the plugin's answer), and drops
  the `host`, `connection`, `content-length`, `transfer-encoding`, and
  `proxy-*` headers the plugin sets. A refused request is the plugin's
  `denied` error and a line in its log naming the host, never the path.
- **Storage.** `planrs:plugin/storage` is a key-value store per installation
  of at most `storage_bytes` (default **64 KiB**, at most **1 MiB**), counting
  key and value bytes. A call reads the store as it was when it started; its
  writes are kept only when the call succeeds, written in one transaction that
  checks the quota again; a key written by two calls at once keeps the last.
  Administrators see how much it holds and can empty it, not what it holds.

### Secrets

Secret settings are encrypted with XChaCha20-Poly1305 under the 32-byte key
`PLANRS_SECRET_KEY` (base64), with the installation id and the setting's key
as associated data, and stored in `plugin_secrets`. No endpoint returns a
secret; the settings form shows only whether one is set. Without the key,
saving a secret is refused, and an installation holding one fails to load.
The self-host installer writes a random key into its `.env`. Every log line a
plugin or the host writes about an installation, and every failure an
automation run reports, has each of its secret values (of 4 characters or
more) replaced with `[secret]`.

### Logs

Each installation has a log (`plugin_logs`) of lines from the plugin (`log`,
standard output and error) and from the server about it: loads and load
failures, being turned on and off, settings and grants changed, a refused
request, a trap, a limit, a timeout, a full store, and one line per call
(function, automation, duration, outcome). A line holds at most 2 KiB, a call
at most 200 lines (then one line saying how many were dropped), and an
installation keeps 7 days and at most 50,000 lines, trimmed by the hourly
maintenance. Lines are also traced as `planrs::plugin`. Only administrators
read them (`GET /api/admin/plugins/{id}/logs`, paged by line id), since a
plugin's arguments may hold page data.

## Consequences

- **Positive** — any language that builds components can extend automations
  with typed functions; a plugin is isolated by Wasmtime's sandbox and by an
  allow-list the administrator reads before granting; credentials stay on the
  server, encrypted; a broken plugin never stops the server and says why it
  is off.
- **Negative** — Wasmtime and Cranelift add build time and size to the
  server; every server compiles every plugin when it starts (about a second
  each); a plugin cannot use `wasi:http` libraries; a function can only use
  the types above; there is no cross-server notification, so each call reads
  the installation's revision.
- **Invariants** — a browser never receives a plugin's bytes or a secret
  (`FR-PLUGIN-012`, `FR-PLUGIN-033`); a plugin reaches only granted
  destinations at checked addresses (`FR-PLUGIN-040`–`046`); a plugin that
  cannot load is off and the server starts (`FR-PLUGIN-020`–`023`); nothing a
  plugin does stops the server (`NFR-PLUGIN-001`).
- **Follow-up** — per-installation use grants (ReBAC), upgrades with an API and
  permission diff and rollback, the automations using an installation,
  `wasi:http`, an OCI index, out-of-process isolation, a compile cache, a
  version and date in the signed index against replays, revision checks on
  concurrent changes, and the review's other findings listed in the spec's
  open questions.

## Alternatives considered

- **Extism** — bytes in, bytes out: no typed interface for the checker.
- **Running plugins in the browser (jco)** — exposes credentials and bypasses
  the network grants; automations that change a page could not wait for it
  offline anyway.
- **`wasi:http` for requests** — standard, but asynchronous streams make simple
  plugins hard to write and the policy hook sees requests piecemeal; may be
  added beside `planrs:plugin/http` later.
- **Settings described in WIT (a record the plugin exports)** — typed, but
  labels, help, secrets, choices, and defaults would need conventions WIT does
  not have; the manifest says them plainly and the plugin's code never needs
  them.
- **Plugin files on the filesystem** — servers sharing a database would each
  need the file; the database already holds what every server reads.
- **Trust by HTTPS and SHA-256 only** — an index served from a compromised host
  could name a different file with its own digest; a pinned signing key
  cannot be forged by the host.

## Code anchors

- `wit/planrs-plugin/host.wit` — the host interface.
- `crates/planrs-plugins/` — manifest, packing, WIT reading and type mapping,
  index and signatures, secrets, egress policy, the Wasmtime runtime, storage,
  and logs; `src/bin/planrs-plugin.rs`, the `pack`, `inspect`, `keygen`, and
  `index` tool.
- `crates/planrs-automation/src/plugins.rs` — the catalog types.
- `src/plugins.rs`, `src/controller/plugins.rs`, `src/adapters/postgres.rs`,
  `migrations/202612050001_plugins.sql` — loading, the endpoints, and storage.
- `plugins/weather/` — the example plugin; `plugins/index/` — the example
  index.
- `crates/planrs-plugins/tests/`, `src/controller/plugins_tests.rs` — the
  evidence.
