# DR-0041: Per-worktree Cargo target directories

Status: accepted (2026-12-01)

## Context

Agents work on this repository in parallel, each in its own git worktree
(see `AGENTS.md`, "Isolation from other sessions"). The machine's
`~/.cargo/config.toml` points every Cargo build at one target directory, so
all worktrees built into the same place.

That mixes their builds. Cargo names a workspace crate's artifacts after its
path relative to the workspace root, which is the same in every worktree,
and it keeps an artifact while the crate's sources are older than it.
Worktrees are checked out with fresh file times, but once another worktree
builds later, a worktree whose files are older reuses that build. On
2026-12-01 a `make check` ran an `authz` test binary compiled in another
worktree, which had since been removed; `env!("CARGO_MANIFEST_DIR")` in it
named the removed directory and the fixture tests failed. Had the branches
differed in Rust code, the tests would have passed or failed on the other
branch's code without any sign of it. The server binary and the WASM
package are single files in that directory as well, so one worktree's
build replaced another's between its build and its copy.

## Decision

Each linked worktree builds into a Cargo target directory of its own:
`<the directory Cargo would otherwise use>/planrs-worktrees/<worktree name>`.

The setting travels as `CARGO_TARGET_DIR`, not as a config file: the
repository tracks a `.cargo/config.toml` (the linker), and Cargo reads one
config file per directory, so a worktree cannot add its own beside it.
`scripts/worktree-target.sh --print` names the directory for a linked
worktree and prints nothing for the main checkout, CI, or a checkout that
builds into its own `target/`. `scripts/worktree-env.sh` exports it, and the
`Makefile`, `scripts/cargo` (the way to run Cargo by hand in a worktree),
`scripts/session-build.sh`, and `scripts/agent-lsp.sh` (so rust-analyzer
analyses the same build) all use it. A `CARGO_TARGET_DIR` already in the
environment wins. `scripts/worktree-target.sh --prune` deletes the
directories of worktrees that no longer exist; it only deletes inside
`planrs-worktrees`.

When `sccache` is installed, the same places set it as `RUSTC_WRAPPER`, so
worktrees share compiled dependencies through a cache keyed by content,
which cannot hand one branch another's code.

## Consequences

- **Positive** — a build, test, or lint in a worktree compiles and runs that
  worktree's code, with that worktree's paths compiled in.
- **Positive** — a worktree's server binary and WASM package cannot be
  replaced by another worktree's build.
- **Negative** — every worktree keeps its own build: a few gigabytes each,
  until it is pruned. Without sccache, a new worktree's first build
  compiles every dependency.
- **Negative** — sccache does not cache incremental builds, so the
  workspace's own crates are compiled once per worktree either way.
- **Negative** — a bare `cargo` typed in a worktree still builds into the
  shared directory; the rule is to run `scripts/cargo` there instead.
- **Invariants** — `scripts/worktree-target.sh` never deletes outside
  `planrs-worktrees`; the main checkout and CI keep the target directory
  they would use without it.
- **Follow-up** — the main checkout still shares its directory with
  anything else configured to use it; it is the only checkout that does.

## Alternatives considered

- **Keep the shared directory and lock builds** — the lock in
  `scripts/session-build.sh` keeps two builds of the same file apart, but
  not a later build from reusing an artifact of another branch, which is
  decided by file times.
- **Touch the sources before every build** — makes the builder's code the
  newest, which then becomes the stale artifact another worktree reuses,
  and relies on every agent doing it.
- **An untracked `.cargo/config.toml` per worktree** — picked up by every
  Cargo command without a wrapper, but the repository already tracks that
  file, and a second file in the same directory would replace its linker
  settings.
- **Separate per-worktree `target/` without the shared parent** — the same
  isolation, but builds would land on whatever disk holds the worktree;
  keeping them under the configured directory leaves them where the
  machine's owner put build output.

## Amendments

### 2026-12-08: global `sccache`, safe pruning/GC, and shared build caches (DR-0080)

The per-worktree target isolation decision stands; [DR-0080](0080-build-check-cache-and-merge-queue.md)
extends it:

- `RUSTC_WRAPPER=sccache` is now exported for both the main checkout and linked
  worktrees (respecting explicit `RUSTC_WRAPPER=` overrides), with `SCCACHE_DIR`
  placed beside Cargo's external target directory when writable and
  `SCCACHE_CACHE_SIZE` defaulting to `25G`.
- `scripts/worktree-target.sh --prune` now also removes `prunable` worktrees
  whose parent directory is accessible, skips locked target directories, and
  trims the shared WASM and check caches; `--gc [DAYS]` prunes stale
  `incremental/` and per-hash `build/` directories.
- `scripts/session-build.sh` skips forced `touch` relinks when building into an
  isolated target directory and shares `web/src/wasm/` artifacts across
  worktrees by content hash.

## Code anchors

- `scripts/worktree-target.sh` — the per-worktree directory and pruning.
- `scripts/worktree-env.sh` — exports `CARGO_TARGET_DIR` and
  `RUSTC_WRAPPER`.
- `scripts/cargo` — runs Cargo by hand with them.
- `Makefile` — exports them for every target.
- `scripts/session-build.sh`, `scripts/agent-lsp.sh` — source them before
  building or starting rust-analyzer.
