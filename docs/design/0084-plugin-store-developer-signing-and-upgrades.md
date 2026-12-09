# DR-0084: Per-plugin developer signing, unsigned index URLs, bundled plugin icons, upgrade breaking-change checks, and extensible plugin capabilities

Status: accepted (2026-12-09). Amends [DR-0072](0072-webassembly-plugins.md) (index trust model, index format v2, manifest fields, upgrades, and UI/UX).

## Context

DR-0072 introduced WebAssembly plugins as a proof of concept with one ed25519
signing key per store index: administrators pasted both an index URL and an
index public key, manually clicked to open the store, had no upgrade path, and
saw plain text rows with no icons.

As the plugin ecosystem grows beyond a single repository's example index:

- **Store indexes aggregate plugins from many developers.** Requiring one
  index-wide signing key forces administrators to copy-paste base64 keys just
  to browse a store and concentrates trust in the index host rather than the
  plugin author.
- **Updates need supply-chain pinning and breaking-change protection.** A
  compromised store index must not be able to silently substitute another
  signer's binary when an administrator upgrades an installed plugin, and an
  upgrade that removes or incompatibly changes exported functions, host
  versions, capabilities, or required settings must warn the administrator
  before applying.
- **Plugins need visual identity without leaking browser traffic.** Every
  plugin should have an icon (with a generic fallback when absent), without
  making third-party image requests from the administrator's browser.
- **Plugins will eventually integrate beyond Rhai automations** (grammar
  correction, image generation, assistants, editor actions). The manifest,
  index, compatibility diff, and store UI should stay capability-extensible
  rather than hardcoding automation-only assumptions.

Behavior is specified in
[`plugins.spec.md`](../../src/controller/plugins.spec.md) (`FR-PLUGIN-002`,
`FR-PLUGIN-004`, `FR-PLUGIN-011`, `FR-PLUGIN-080`–`085`).

## Decision

### 1. Unsigned index URLs (format v2) and per-plugin developer signing

- **Index format v2 (`INDEX_VERSION = 2`)** replaces index-level `.sig`
  verification. Adding a store index requires only its URL (`https://`, or
  `file:` when `PLANRS_PLUGIN_FILE_INDEXES=on`); `plugin_indexes` no longer
  stores a `public_key` column (`migrations/202612050001_plugins.sql`,
  updated directly since proof-of-concept databases are reseeded).
- **Each plugin is signed with its developer's own ed25519 key**:
  - `planrs-plugin.toml` (`[plugin]`) declares `public_key` (base64 32-byte
    ed25519 verifying key), packed into the component's `planrs-plugin` custom
    section so the artifact's SHA-256 and signature cover it.
  - `planrs-plugin sign --plugin-file <file.wasm> --key <secret>` verifies
    that the secret key matches `manifest.plugin.public_key` and signs the
    exact `.wasm` bytes, writing `<file.wasm>.sig` (base64 64-byte signature).
  - `IndexPlugin` declares `public_key` (and optional `icon` and
    `capabilities`); `IndexVersion` carries `signature` (base64 ed25519
    signature of the `.wasm` bytes) alongside `version`, `url`, `sha256`,
    `size`, and `host`.
- **Verification and Trust-On-First-Use (TOFU) key pinning**:
  - When inspecting or installing a plugin version, the server downloads the
    `.wasm`, verifies its SHA-256 and byte length, verifies `signature` over
    the exact `.wasm` bytes using `IndexPlugin.public_key`, and verifies that
    `manifest.plugin.public_key == IndexPlugin.public_key`.
  - The install dialog displays the verified developer public key and its
    deterministic SHA-256 fingerprint (`key_fingerprint`), and provides an
    optional "Expected developer public key" input checked on both client and
    server (`expected_public_key`) for out-of-band verification.
  - On install, the server pins the developer's `public_key` on
    `plugin_installations.public_key`. Every subsequent update check flags a
    key mismatch and every update inspection/upgrade refuses any artifact not
    signed by the installation's pinned developer key.

### 2. Bundled-only plugin icons with generic fallback

- `Manifest.plugin.icon` and `IndexPlugin.icon` hold an optional bundled data
  URI (`data:image/svg+xml;base64,…`, `data:image/png;base64,…`,
  `data:image/webp;base64,…`, or `data:image/jpeg;base64,…`), decoded size at
  most 32 KiB.
- External `http://` / `https://` / `file:` icon URLs are rejected by both
  manifest and index validation, ensuring zero third-party network requests
  from the browser. SVG payloads are additionally checked to reject active
  script tags, inline event handlers, `<foreignObject>`, and external URL
  references; the browser renders them strictly inside `<img>` elements.
- `planrs-plugin pack` resolves a local relative `icon` path next to
  `planrs-plugin.toml`, encodes it to a validated data URI inside the packed
  manifest, and `planrs-plugin index-add` copies it into `index.json`.
- When a plugin omits `icon` (or if decoding fails), `PluginIcon.svelte`
  renders planrs's built-in generic `plugin` icon from the shared `Icon`
  registry.

### 3. Automatic index loading, update checking, and breaking-change alerts

- Opening Settings → Plugins automatically loads installations, fetches all
  added indexes (`GET /api/admin/plugins/store`), and checks every
  installation for newer semantic versions across loaded indexes without
  downloading `.wasm` binaries upfront.
- `StoreView` includes `updates: Vec<AvailableUpdateView>` reporting each
  installation with a newer semantic version, plus index-level signals
  (`major_bump`, `host_changed`, `host_unsupported`, `key_mismatch`).
- Before updating an installation, `POST /api/admin/plugins/{id}/inspect-update`
  downloads and verifies the candidate `.wasm` against the installation's
  pinned developer key, inspects its manifest and WIT interfaces, and runs
  `planrs_plugins::compat::diff_installation` to produce a structured
  `CompatibilityReport` (`Breaking`, `Warning`, `Info` changes across version,
  host API, declared capabilities, exported functions/kinds/parameters/return
  types/record fields, manifest settings, and sandbox requests).
- `POST /api/admin/plugins/{id}/upgrade` enforces the pinned developer key and
  refuses updates containing breaking changes unless `acknowledge_breaking` is
  explicitly `true`. The UI presents a prominent breaking-changes alert
  (`role="alert"`) and requires explicit confirmation before updating, while
  allowing the administrator to supply any newly required settings or grants
  in the same step. Upgrades update the installation in place, preserving its
  id, alias, storage, logs, and pinned developer key, raising its revision,
  reloading when enabled, and pruning unreferenced artifacts.

### 4. Extensible capability metadata

- `PluginInfo.capabilities` and `IndexPlugin.capabilities` carry lower-case
  kebab-case capability identifiers (defaulting to `["automations"]` when a
  plugin exports automation functions).
- Index parsing and UI display preserve unknown future capability strings
  (such as `grammar`, `image-generation`, or `assistant`) rather than failing
  deserialization, and the compatibility diff tracks removed capabilities as
  breaking and added capabilities as warnings.

## Consequences

- **Positive** — Adding a store takes one URL paste; developers own their own
  signing keys independently of index hosts; pinned developer keys block
  malicious key swaps on upgrade; breaking API and manifest changes surface
  clearly before applying an update; bundled icons work offline with zero
  external image leaks; capability metadata keeps the store, manifest, and
  compatibility engine ready for non-Rhai plugin types.
- **Negative** — Format v1 index files must be regenerated in format v2 with
  per-plugin developer signatures; bundling icons slightly increases
  `index.json` size (bounded by 32 KiB per icon and 2 MiB per index); TOFU on
  first install relies on HTTPS + optional out-of-band key comparison rather
  than mandatory pre-pinned developer keys.
- **Invariants** — Every installed or upgraded `.wasm` verifies against its
  developer's ed25519 signature and matches `manifest.plugin.public_key`
  (`FR-PLUGIN-011`, `FR-PLUGIN-080`); upgrades never accept a different
  developer key than the one pinned at install (`FR-PLUGIN-083`); breaking
  updates require explicit acknowledgement on both UI and server
  (`FR-PLUGIN-083`); no external icon URL is accepted or loaded by the browser
  (`FR-PLUGIN-081`).
- **Follow-up** — Rollback to a previously installed version, developer key
  rotation with dual-signed transition certificates, and runtime host
  interfaces for non-automation capabilities (`grammar`, `image-generation`,
  `assistant`).

## Alternatives considered

- **Keep index-level public keys beside per-plugin keys** — Still forces the
  user to paste a public key when adding a store, contradicting the goal of
  URL-only store setup while duplicating trust anchors.
- **Mandatory developer public key paste on first install** — Strongest TOFU
  avoidance, but adds high friction to browsing and installing from a store;
  showing the verified fingerprint with an optional paste-to-verify field plus
  strict update pinning balances usability and supply-chain safety.
- **External `https://` icon URLs** — Exposes administrator browsing IP and
  timing to third-party hosts and breaks in offline/air-gapped deployments;
  bundled validated data URIs stay self-contained and covered by the plugin's
  signature.
- **Eagerly downloading every newer `.wasm` on page open** — Writes unrequested
  third-party binaries on passive page loads; checking SemVer, host, and key
  metadata from `index.json` on open and running deep WIT + manifest inspection
  on "Review update" avoids wasted downloads while still alerting before every
  update.

## Code anchors

- `crates/planrs-plugins/src/{index,manifest,pack,compat,version}.rs`,
  `crates/planrs-plugins/src/bin/planrs-plugin.rs` — index v2, per-plugin
  ed25519 artifact signing, bundled icon validation, SemVer helpers, and API /
  manifest compatibility diffing.
- `migrations/202612050001_plugins.sql`, `src/ports/plugins.rs`,
  `src/adapters/{postgres,memory}/plugins.rs` — URL-only `plugin_indexes`,
  pinned installation `public_key`, and in-place `upgrade_installation`.
- `src/services/plugins/{dto,store}.rs`, `src/controller/{plugins,router}.rs`
  — URL-only index add, update checks in `store`, `inspect-update`, and
  `upgrade` endpoints.
- `web/src/lib/api/plugins.ts`, `web/src/lib/app/plugins/plugins.svelte.ts`,
  `web/src/lib/components/app/plugins/` — auto-loading plugin store UI,
  `PluginIcon.svelte`, store/installed cards, optional key verification, and
  pre-update breaking-changes alert.
- `crates/planrs-plugins/tests/integration/`, `src/services/plugins/tests.rs`,
  `src/controller/plugins_tests.rs`, `tests/postgres_repository/plugins.rs`,
  `web/src/lib/components/app/plugins/*.test.ts` — test evidence.
