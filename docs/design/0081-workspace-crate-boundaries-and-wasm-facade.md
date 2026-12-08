# DR-0081: Workspace crate boundaries, dedicated WASM facade, and server-only root

Status: accepted (2026-12-08)

Amends [DR-0001](0001-local-first-workspace.md) (workspace crate topology),
[DR-0032](0032-workspace-snapshot-codec.md) (`WorkspaceCore` location),
[DR-0047](0047-link-previews.md) (`is_public_address` location),
[DR-0072](0072-webassembly-plugins.md) (`planrs-plugins` dependencies and
non-WASM build), and [DR-0080](0080-build-check-cache-and-merge-queue.md)
(crate-based WASM cache inputs replacing `src/` blocklists).

## Context

Under DR-0001, the root `planrs` crate was simultaneously the native server
binary (`src/main.rs`), the shared CRDT engine (`src/crdt.rs`, `src/update_skim.rs`),
and the browser `cdylib` (`crate-type = ["cdylib", "rlib"]` exporting `WorkspaceCore`,
`WasmCrdtDocument`, rich-text/expression adapters, and re-exporting `planrs-auth`'s
WASM bindings). Over time that layout accumulated four structural costs:

1. **Target-conditional sprawl.** `src/lib.rs`, `src/crdt.rs`, root `Cargo.toml`,
   and `crates/planrs-plugins` carried `#[cfg(not(target_arch = "wasm32"))]`
   gates and empty `wasm32` stubs so `cargo clippy --workspace --target
   wasm32-unknown-unknown` could compile server-only crates.
2. **Mixed browser FFI and domain dependencies.** `src/crdt.rs::mod wasm` grew
   into a multi-domain `#[wasm_bindgen]` dump mixing CRDT, automation,
   expression, and rich-text bindings, while `crates/planrs-auth` carried its
   own `wasm-bindgen` dependency. Meanwhile root `Cargo.toml` pulled browser-only
   dependencies (`wasm-bindgen`, `postcard`, `planrs-local-graphql`, `getrandom`,
   `uuid/js`), `planrs-api` pulled `async-trait` into WASM, server GraphQL
   duplicated DTO mapping against `planrs-local-graphql`, and `planrs-plugins`
   depended on `planrs-link-preview` solely for `is_public_address` and `Url`.
3. **Asymmetric build/cache manifests.** Under DR-0080, `scripts/session-build.sh`
   and `scripts/check-cache.sh` maintained server-only `src/` blocklists,
   `.gitea/workflows/ci.yml` maintained a WASM file allowlist, and `Dockerfile`
   maintained a manual crate list. Adding a server module under `src/` without
   updating the blocklists caused spurious fat-LTO WASM rebuilds; adding a WASM
   file under `src/` without updating CI silently poisoned CI's WASM cache.
4. **Incomplete `spec-check` invalidation.** `scripts/check-cache.sh affected`
   missed `spec-check` when code files were renamed or deleted or when non-spec
   Markdown files such as `web/README.md` or `crates/*/README.md` changed.

## Decision

### 1. Three-way workspace split (`planrs-crdt`, `planrs-wasm`, native `planrs`)

- **Shared CRDT crate (`crates/planrs-crdt`)**: Owns `CrdtDocument`,
  `property_ids`, `rich_text_bridge`, `update_skim`, and the CRDT conflict
  integration suite (`crates/planrs-crdt/tests/conflicts.rs`). Server-only
  functionality (`ClientUpdate`, `decode_update`, `decode_state_vector`,
  `section_changes` / `*_changed` trackers, `edit_and_encode_delta`,
  `apply_update_and_encode_delta`, `encode_rest`, `merge_stored_update`, and
  `tracing` spans) is gated behind an explicit Cargo feature `server`
  (`default = []`, `server = ["dep:tracing"]`) rather than
  `cfg(target_arch = "wasm32")`.
- **Browser WebAssembly facade (`crates/planrs-wasm`)**: Declares
  `[lib] crate-type = ["cdylib", "rlib"]` with its default library name
  `planrs_wasm` (avoiding Cargo/rustdoc target collision with root `planrs`)
  and owns every `#[wasm_bindgen]` export organized by domain:
  `auth`, `automations`, `crdt`, `expression`, `rich_text`, and
  `workspace_core`. `crates/planrs-auth` drops `mod wasm` and its `wasm-bindgen`
  dependency. Every WASM build invokes `wasm-bindgen --out-name planrs` so
  `web/src/wasm/planrs.{js,d.ts}`, `planrs_bg.wasm.d.ts`, and `planrs_bg.wasm`
  keep the exact same filenames and JavaScript/TypeScript API surface with zero
  caller changes under `web/src/`.
- **Pure-native root server crate (`planrs`)**: Drops `cdylib`, `wasm-bindgen`,
  `planrs-local-graphql`, `planrs-richtext`, `postcard`, `getrandom`, and
  `uuid/js`, and removes every `#[cfg(...wasm32...)]` gate from `Cargo.toml`
  and `src/lib.rs`. Root `Cargo.toml` depends on
  `planrs-crdt = { workspace = true, features = ["server"] }`, and `src/lib.rs`
  re-exports `planrs_crdt as crdt`, `planrs_crdt::update_skim`, and
  `planrs_auth as auth`.

### 2. Decoupled leaf crate contracts

- **`crates/planrs-net`** owns the zero-dependency SSRF public-address check
  (`is_public_address`), amending DR-0047. `planrs-link-preview` depends on and
  re-exports `planrs_net::is_public_address`; `planrs-plugins` depends directly
  on `planrs-net` and `url`, dropping its dependency on `planrs-link-preview`.
- **`crates/planrs-plugins`** is strictly server-only (amending DR-0072): it
  drops `#![cfg(not(target_arch = "wasm32"))]`, its empty `wasm32` `main()`,
  and target-conditional dependency sections in `Cargo.toml`.
- **`crates/planrs-api`** gates `WorkspaceBackend` + `async-trait` behind
  `feature = "server"` (off by default so WASM drops `async-trait`) and shared
  Juniper GraphQL DTOs (`Document`, `DocumentPage`, `AccessRelation`) behind
  `feature = "graphql"`, shared by `planrs-local-graphql` and the native server
  without making the server depend on `planrs-local-graphql`.

### 3. Explicit WASM crate set and lockstep tooling parity

The workspace defines an explicit set of 8 WASM-bound crates:
`authz`, `planrs-api`, `planrs-auth`, `planrs-automation`, `planrs-crdt`,
`planrs-local-graphql`, `planrs-richtext`, and `planrs-wasm`.

- `Makefile` and `.gitea/workflows/ci.yml` run `cargo clippy --lib --target
  wasm32-unknown-unknown` against those 8 crates explicitly (plus `-p authz
  --no-default-features --features wasm`), never `--workspace`.
- `scripts/session-build.sh`, `scripts/check-cache.sh`, `.gitea/workflows/ci.yml`,
  and `Dockerfile` build `-p planrs-wasm` with `--out-name planrs` and hash only
  root Cargo manifests plus those 8 crates (excluding `*.md` and `tests/`). All
  `src/` files and server-only crates (`planrs-link-preview`, `planrs-net`,
  `planrs-plugins`) are excluded from WASM inputs by construction with zero
  `src/` blocklists.
- `scripts/check-cache.test.sh` enforces manifest parity across `Makefile`,
  `scripts/session-build.sh`, `scripts/check-cache.sh`, `.gitea/workflows/ci.yml`,
  `Dockerfile`, and `Cargo.toml`.
- `scripts/check-cache.sh affected` includes `spec-check` whenever any `*.md`
  file changes (including `web/README.md` and `crates/*/README.md`) or any file
  is deleted or renamed relative to the base ref.

## Consequences

- **Positive** — Server-only refactors under `src/` (including future modules
  such as `src/services/`) never invalidate WASM builds or web check caches and
  require zero edits to build/cache scripts.
- **Positive** — `planrs-crdt` server behavior is controlled by a standard Cargo
  feature (`server`) testable natively both with and without the feature, and
  all browser `#[wasm_bindgen]` exports live in one crate (`planrs-wasm`).
- **Positive** — Automated `script-test` parity catches any drift between
  `Cargo.toml`, `Makefile`, `Dockerfile`, CI, and local caching scripts.
- **Negative** — Adding a new WASM-bound crate requires registering it in the
  five lockstep manifests (though `make script-test` fails immediately if any
  manifest is missed).
- **Invariants** — `web/src/wasm/planrs.{js,d.ts}` and `planrs_bg.wasm` keep
  identical filenames and exported JS/TS signatures via `--out-name planrs`
  (`FR-SYNC-002`, `NFR-COMPAT-001`); `planrs-crdt` compiles cleanly with default
  features and with `--features server`; `planrs` (root) never depends on
  `wasm-bindgen`, `planrs-local-graphql`, or `postcard`; `planrs-wasm` is the
  sole planrs `cdylib` (standalone `authz --features wasm` remains independent
  per DR-0003).
- **Follow-up** — Decompose `crates/planrs-crdt/src/lib.rs` into domain modules
  and update remaining prose code anchors across `docs/specs/README.md` and
  co-located specs in subsequent backend refactor waves.

## Alternatives considered

- **Keep root `planrs` as `cdylib`+`rlib` and split only submodules under `src/`**
  — rejected: retains `cfg(not(target_arch = "wasm32"))` throughout root
  `Cargo.toml`, `src/lib.rs`, and `planrs-plugins`, keeps browser-only crates in
  the root manifest, and preserves brittle `src/` blocklists in build/cache
  scripts.
- **Name the WASM crate `planrs-browser` and rename `web/src/wasm/planrs.*`** —
  rejected: forces unnecessary churn across frontend imports and tests when
  `wasm-bindgen --out-name planrs` preserves the JS/TS contract cleanly.
- **Keep `cfg(target_arch = "wasm32")` inside `planrs-crdt`** — rejected:
  conflates compilation target with role; an explicit `server` Cargo feature
  makes the contract visible in `Cargo.toml` and lets native tests verify both
  feature configurations.

## Code anchors

- `Cargo.toml`, `src/lib.rs` — workspace members and pure-native root server.
- `crates/planrs-crdt/` — shared CRDT core (`server` feature), `update_skim`,
  and `tests/conflicts.rs`.
- `crates/planrs-wasm/` — `cdylib`+`rlib` browser WASM facade (`auth`,
  `automations`, `crdt`, `expression`, `rich_text`, `workspace_core`).
- `crates/planrs-auth/`, `crates/planrs-plugins/`, `crates/planrs-net/`,
  `crates/planrs-api/` — decoupled leaf crates.
- `Makefile`, `Dockerfile`, `.gitea/workflows/ci.yml`, `scripts/session-build.sh`,
  `scripts/check-cache.sh`, `scripts/check-agent-lsp.mjs` — lockstep build,
  cache, CI, and LSP wiring.
- `scripts/check-cache.test.sh`, `scripts/worktree-target.test.sh` — automated
  manifest parity and `spec-check` invalidation tests.
