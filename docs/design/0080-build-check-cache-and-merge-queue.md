# DR-0080: Shared build caches, content-addressed check cache, and FIFO agent merge queue

Status: accepted (2026-12-08); amended by [DR-0081](0081-workspace-crate-boundaries-and-wasm-facade.md) (2026-12-08): WASM cache and affected-check inputs use explicit lockstep WASM crate lists instead of `src/` server blocklists

## Context

Parallel agents work on this repository in git worktrees (DR-0041). An audit of
the build and verification layers on 2026-12-08 found two systemic sources of
wasted time and disk:

1. **Build and toolchain cache gaps**:
   - `RUSTC_WRAPPER=sccache` was only exported inside linked worktrees when
     `CARGO_TARGET_DIR` was unset, so the main checkout neither populated nor
     hit `sccache`. `sccache` also used its defaults (`~/.cache/sccache` on the
     snappered home volume, capped at 10 GiB — already evicting 2-day-old
     entries across debug, test, clippy, wasm, and release builds).
   - `scripts/worktree-target.sh --prune` treated `prunable` stanzas from
     `git worktree list --porcelain` as live worktrees and had no way to prune
     accumulated Cargo `incremental/` and per-hash `build/` directories (which
     had grown to 52 GiB in the main target directory alone).
   - `scripts/session-build.sh` ran `touch src/main.rs` and `touch src/lib.rs`
     unconditionally even in isolated per-worktree target directories, forcing
     a ~490 MiB server relink on every preview start, and every new worktree
     paid a cold `wasm-release` fat-LTO build (`web/src/wasm` is git-ignored).
   - `web/tsconfig.{app,node,scripts}.json` set `tsBuildInfoFile` without
     `"incremental": true`, and `svelte-check --tsgo` ran without
     `--incremental`.
   - `Dockerfile` installed `wasm-bindgen-cli` and compiled all Rust crates
     after copying sources, and `.gitea/workflows/ci.yml` had no cache layers.

2. **Rebase-and-recheck thrashing across parallel agents**:
   - When multiple agents finished around the same time, each rebased onto
     `main` and ran its merge gate simultaneously. The first to merge moved
     `main`, forcing every other agent to rebase again and re-run its gate,
     even when the intervening merge touched completely disjoint paths (for
     example `web/` vs server-only Rust).

## Decision

### 1. Build and toolchain caching

- **Global `sccache` with off-home storage and 25 GiB cap**: `Makefile` and
  `scripts/worktree-env.sh` export `RUSTC_WRAPPER=sccache` whenever `sccache`
  is installed (both main checkout and linked worktrees, respecting an explicit
  `RUSTC_WRAPPER=` override to disable it). When Cargo's default target dir is
  outside the repo (such as `/var/lib/build/cargo`), `worktree-target.sh
  --sccache-dir` selects the sibling `sccache` directory (`/var/lib/build/sccache`)
  when writable and sets `SCCACHE_CACHE_SIZE=25G` by default.
- **Safe `--prune` and opt-in `--gc`**: `scripts/worktree-target.sh --prune`
  parses `git worktree list --porcelain` per stanza, prunes `prunable` entries
  when their parent directory is accessible (avoiding false deletion from
  sandboxes), skips any target directory with an active Cargo or session-build
  `flock`, and caps the WASM cache (10 newest) and check cache (14 days).
  `--gc [DAYS]` (default 7, `make cache-gc`) also removes stale `incremental/`
  and per-hash `build/` subdirectories older than `DAYS` when unlocked.
- **Isolated `session-build.sh` and content-addressed WASM cache**:
  `scripts/session-build.sh` only `touch`es `src/main.rs` / `src/lib.rs` when
  building into a shared target directory, skips copying the ~490 MiB server
  binary when its mtime and size already match, excludes server-only Rust
  modules (`src/lib.rs` `cfg(not(target_arch = "wasm32"))`) from WASM staleness
  and cache keys, and caches `web/src/wasm/` artifacts by SHA-256 across
  worktrees under `<cargo-target>/planrs-wasm-cache` (retaining 10 entries).
- **Web incremental checks and lockfile-stamped installs**:
  `scripts/web-install.sh` skips `bun install` when `package.json`, `bun.lock`,
  and `patches/` match `node_modules/.planrs-deps.sha256` and passes
  `--prefer-offline`. `web/tsconfig.{app,node,scripts}.json` enable
  `"incremental": true`, `web/package.json` runs `svelte-check --tsgo
  --incremental`, and `web/scripts/prune-svelte-check.mjs` also prunes deleted
  entries from `.svelte-check/manifest.json`.
- **Docker and CI caching**: `Dockerfile` installs `wasm-bindgen-cli` before
  copying sources and pre-builds third-party Rust dependencies in a manifest-only
  layer (cleaning workspace stub crates before copying real sources so both
  BuildKit and classic/Podman builders reuse the layer). `.gitea/workflows/ci.yml`
  adds `actions/cache@v4` for Cargo registry/tools/targets, Bun cache,
  content-keyed `web/src/wasm`, and `.svelte-check`.

### 2. Content-addressed per-check cache and affected-path runner

`scripts/check-cache.sh` (`make check-affected`, `make check-cached`,
`make check-cache-status`) maps files changed relative to a base ref (plus
uncommitted working-tree changes) to only the checks they can affect, and caches
passing check results under `<cargo-target>/planrs-check-cache` (falling back to
`<git-common-dir>/planrs-check-cache` or `$TMPDIR`).

- Each check's cache key hashes a schema version, check name, relevant tool
  versions and env knobs (for example whether `PLANRS_TEST_DATABASE_URL` /
  `AUTHZ_POSTGRES_URL` is set for `test`), and the working-tree SHA-256 of every
  non-ignored file in that check's input pathspecs (plus the full repo path list
  for `spec-check` so deleted link targets invalidate it).
- Only passing runs are cached; failed checks are never recorded.
- Cross-boundary dependencies are modeled explicitly (`README.md` -> plugin
  tests; `fixtures/` -> `spec-check`, Rust tests, and `web-test`;
  `wire.vectors.json` -> `wire-check`, Rust, and web; WASM-compiled Rust ->
  Rust and `web-check`/`web-test`/`web-build`; server-only Rust -> Rust only).

### 3. Local FIFO agent merge queue

`scripts/merge-queue.sh` (`make merge-land`, `make merge-status`) serializes
branch landings onto `main` through a lock-protected FIFO queue under
`<git-common-dir>/planrs-merge-queue/`:

1. **Speculative pre-flight outside the queue**: validates worktree and main
   checkout cleanliness, rebases onto current `main` if behind, and runs
   `scripts/check-cache.sh run` before acquiring the queue head so broken
   branches fail fast and warm the check cache in parallel.
2. **FIFO wait with crash recovery**: each waiter records its PID and
   `/proc/<pid>/stat` start time; dead or crashed waiters are pruned
   automatically on every poll, and traps dequeue on exit/signal.
3. **Atomic head critical section**: at queue head, if `main` moved while
   waiting, the worktree rebases once (aborting and releasing the queue
   immediately on conflict) and runs `scripts/check-cache.sh run`. Checks whose
   relevant inputs were untouched by intervening merges hit cache immediately;
   overlapping checks re-run once while holding the queue head so `main` cannot
   move again before `git merge --no-ff` completes.

## Consequences

- **Positive** — disjoint parallel worktrees (such as `web/` vs server Rust or
  docs) rebase and land through the merge queue with zero redundant test runs.
- **Positive** — overlapping worktrees serialize at the queue head instead of
  racing and re-running gates multiple times.
- **Positive** — new worktrees with unchanged Rust restore `web/src/wasm/` from
  the content-addressed cache in milliseconds instead of running fat-LTO.
- **Positive** — `svelte-check --tsgo --incremental` cuts warm web typechecks
  from ~5.8s to ~1.6s, and main checkout builds now warm `sccache` for all
  worktrees.
- **Negative** — new check rules or cross-boundary file reads (like a new test
  embedding a file outside `src/`/`crates/`/`tests/`) must be kept accurate in
  `scripts/check-cache.sh` (unrecognized root files conservatively fall back to
  all checks).
- **Negative** — `sccache` only applies `SCCACHE_DIR` and `SCCACHE_CACHE_SIZE`
  when its daemon starts; an already-running host daemon picks up the new
  location after `sccache --stop-server` or idle shutdown.
- **Invariants** — failed checks are never cached; `--prune` and `--gc` never
  delete locked Cargo target directories or paths outside their named cache
  subdirectories; `merge-queue.sh land` never resolves conflicts or runs checks
  in the main checkout.

## Alternatives considered

- **Share a single mutable `web/node_modules` via symlink across worktrees** —
  rejected because `bun add`/`bun install` in a worktree would mutate another
  worktree's packages and Vite/Vitest write into `node_modules/.vite`. Same-FS
  worktrees already get zero-copy Bun hardlinks from `~/.bun/install/cache`.
- **Use `cargo-chef` in `Dockerfile`** — rejected to avoid introducing an
  extra tool install in the image when a manifest-only stub layer works on both
  BuildKit and Podman's classic builder.
- **Run checks only on `git diff` without a content-addressed cache** — skips
  unrelated stacks on first run, but still forces full re-runs after every
  rebase onto a moved `main` even when the check's own inputs did not change.

## Code anchors

- `scripts/worktree-target.sh` — target dir, `sccache`/WASM/check cache paths,
  safe `--prune`, and `--gc`.
- `scripts/worktree-env.sh`, `Makefile` — global `sccache` exports and
  cache/check/merge targets.
- `scripts/session-build.sh`, `scripts/agent-env.sh` — isolated-target no-touch
  builds, server copy skip, and shared WASM artifact cache.
- `scripts/web-install.sh`, `web/package.json`, `web/tsconfig.*.json`,
  `web/scripts/prune-svelte-check.mjs` — lockfile-stamped Bun installs and
  incremental TypeScript/Svelte type checking.
- `scripts/check-cache.sh`, `scripts/merge-queue.sh` — affected-path cached
  check runner and FIFO merge queue.
- `scripts/worktree-target.test.sh`, `scripts/check-cache.test.sh`,
  `scripts/merge-queue.test.sh` — hermetic tests (`make script-test`).
- `Dockerfile`, `.dockerignore`, `.gitea/workflows/ci.yml` — container and CI
  layer/artifact caching.

## Settled follow-up (2026-12-08)

Retrospective analysis of a cross-cutting swarm landing (DR-0068 5d-2) showed
checks still running 4–5 times before merge because `make static*` /
`make check*` bypassed `scripts/check-cache.sh`, swarm workers ran raw
`cargo`/`bun` commands instead of cache-backed gates, and `check-cache.sh`
executed independent stacks serially while `main` advanced concurrently:

- **Cache-backed `Makefile` gates**: `static-rust`, `static-web`, `static`,
  `check-rust`, `check-web`, and `check` now invoke `scripts/check-cache.sh
  run --checks ...` (`NO_CACHE=1` forwards `--no-cache`), while individual leaf
  targets (`spec-check`, `clippy`, `test`, `web-test`, …) stay direct for CI
  and `check-cache.sh` itself. Passing static runs and worker checks now warm
  the exact cache read by `make check*` and `make merge-land`.
- **Parallel check lanes**: `scripts/check-cache.sh` partitions cache-miss
  checks into three independent lanes (`rust`, `web`, `misc`) and runs active
  lanes concurrently after preparing shared web dependencies and WASM bindings
  once up front (`--serial` or `PLANRS_CHECK_PARALLEL=0` disables parallelism),
  buffering per-lane logs so output stays legible and waiting for every lane
  before exiting on failure.
- **Cache-key accuracy (`CACHE_SCHEMA=v2`)**: `wire-check` hashes the generated
  codec files (`src/controller/ws_messages.rs`, `web/src/lib/api/wire.ts`,
  `web/src/test/wireCodec.ts`) instead of the nonexistent `wsProtocol.ts`;
  `spec-check` hashes `FIXTURES_APPEND_ONLY` and `${FIXTURES_BASE:-main}:fixtures`;
  `test` hashes `PLANRS_FUZZ_ITERATIONS`; and `crates/*/tests/*` maps to
  Rust-only checks (matching `WASM_RUST_SPECS`).
- **Single-pass agent workflow**: `AGENTS.md` directs agents and swarm workers
  to warm the shared cache through `make static*` / `check-cache.sh` and land
  directly via `make merge-land` rather than running separate uncached gates
  before queueing.
- **`session-build.sh` cleanup trap**: `wasm_tmp` was moved out of `local`
  function scope so `EXIT` cleanup never trips `set -u` after a cold WASM
  build (landed with `ca38ea24`).

## Settled follow-up: merge-land throughput (2026-12-09)

Profiling `make merge-land` landings on 2026-12-09 showed Rust checks taking
4–5 minutes (`clippy` 69–90s + `test` 164–208s) plus cold `wasm-release`
fat-LTO blocking all parallel lanes up front:

- **`CARGO_INCREMENTAL=0` with `sccache`**: `Makefile` and
  `scripts/worktree-env.sh` export `CARGO_INCREMENTAL=0` whenever `sccache` is
  auto-enabled (respecting explicit caller overrides) so `sccache` caches
  workspace library crates across linked worktrees instead of marking them
  non-cacheable.
- **Optimized dev/test dependencies (`Cargo.toml`)**: `[profile.dev.package."*"]`
  and `[profile.dev.package.planrs-richtext]` set `opt-level = 2` so Rhai, Yrs,
  JSON, crypto, and rich-text fuzz suites execute at near-release speed while
  workspace crates keep fast `opt-level = 0` compiles and line-table backtraces.
- **Parallel Rust test execution (`scripts/cargo-test-parallel.sh`,
  `crates/planrs-automation/tests/robustness.rs`)**: `make test` compiles all
  workspace test binaries in one Cargo pass and runs them concurrently
  (heaviest suites scheduled first; `PLANRS_TEST_SERIAL=1` falls back to serial
  `cargo test`), and `no_expression_stops_the_language_service_or_a_run`
  evaluates its deterministic seeded rounds across worker threads via
  `std::thread::scope`.
- **Fast `wasm-dev` profile and isolated `wasm-target` (`Cargo.toml`,
  `scripts/session-build.sh`, `Makefile`)**: local WASM builds default to
  `[profile.wasm-dev]` (skipping fat-LTO and `wasm-opt -Oz` while preserving
  `yrs` `overflow-checks = true`; `Dockerfile`, `CI=true`, and `--release` keep
  `wasm-release`) inside `$CARGO_TARGET_DIR/wasm-target`. `clippy-wasm` splits
  into its own cached check and lane (`CACHE_SCHEMA=v3`), and WASM builds run
  lazily inside the `web` lane so `rust`, `wasm`, `web`, and `misc` run
  concurrently without `.cargo-lock` contention.
- **Faster `spec-check` and live progress (`scripts/check-specs.sh`,
  `scripts/check-cache.sh`, `scripts/merge-queue.sh`)**: `check-specs.sh`
  validates all relative Markdown links in one Python pass concurrently with
  fixture checks; parallel lanes stream live `RUN`/`PASS`/`FAIL` status lines
  immediately while dumping full logs on failure; `merge-queue.sh status`
  degrades cleanly to lockless read-only display inside read-only `.git/`
  sandboxes.
