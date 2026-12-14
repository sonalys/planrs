# planrs agent instructions

## Worktrees

- Never edit `main` directly (`.agents/hooks.json` blocks it); read-only work needs no worktree.
- Before editing, create a linked worktree: `bash scripts/worktree-new.sh <slug> [base-ref]` → `.worktrees/<slug>` (same FS as `~/.bun/install/cache` for hardlinked `node_modules`), or delegate edits with `Workspace: "share"` (`inherit` for read-only).
- Do all edits, builds, checks, and commits inside the worktree. If `.git/` is read-only in the sandbox, run only `.git/`-writing commands (`worktree-new.sh`, `git commit`, `make merge-land`, `git worktree remove`, `git branch -d`) outside it.

## Builds, caches & checks

- **Cargo:** Always run `scripts/cargo …` (never bare `cargo`) inside a worktree for isolated `CARGO_TARGET_DIR` + shared `sccache` (`CARGO_INCREMENTAL=0`). `Makefile` and `scripts/session-build.sh` set this automatically.
- **Rust tests:** `make test` runs test binaries in parallel (`scripts/cargo-test-parallel.sh`; `PLANRS_TEST_SERIAL=1` for serial).
- **Server / WASM:** Build server with `bash scripts/session-build.sh server` and run the printed copy in `/tmp/opencode/deployments/` (never `target/debug/planrs`). Build/restore WASM with `bash scripts/session-build.sh wasm --if-stale` (or `bun run --cwd web build:wasm`; uses shared content-addressed WASM cache, `wasm-dev` locally).
- **Web deps:** `make web-install` (`scripts/web-install.sh`, auto-run by `bun run --cwd web test` and `test:browser`) hash-stamps lockfile/patches and hardlinks from Bun cache. Never symlink `web/node_modules`.
- **Cached gates (`scripts/check-cache.sh`, parallel lanes):** Prefer `make` gates over raw `cargo`/`bun` so passing runs warm the shared check cache for `make merge-land`:
  - `make check-affected` (auto-selects checks for diff vs `main`) · `make check-cache-status`
  - Scoped (`NO_CACHE=1` forces cold run): `make static-rust` / `make static-web` / `make static` · `make check-rust` / `make check-web` / `make check` · `make script-test` · `make install-test`
  - Browser tests: `bun run --cwd web test:browser` (Chromium; never run `playwright install`).

## Preview, screenshots & telemetry

Invoke `./scripts/agent-env.sh` from repo root with `--worktree <slug>` (omit on `main`); don't manually probe ports/containers or write ad-hoc Playwright screenshot scripts:

- `up [--empty|--fresh|--rebuild]` — background daemon (reuses running preview, builds server+WASM, signs in, seeds demo)
- `wait [--page TITLE]` — sandbox-safe; prints URL, credentials, and target page
- `shot [--page TITLE] [--full]` / `blocks [--page TITLE]` — headless PNG screenshot / layout dump
- `mark` · `inspect [digest|errors|sql|http|auth|ws|crdt|frontend|trace <id>] --since "$M"` · `run -- <cmd>` — per-worktree SQLite OTel
- `status` / `down` — check or stop preview; use `scripts/agent-debugger.mjs` for source-mapped CDP breakpoints

## Land & clean up

1. From a clean linked worktree with all commits: `make merge-land` (pre-flight cached checks → FIFO queue → rebase → affected cached checks → `--no-ff` merge onto `main`; `make merge-status` to inspect). Never resolve conflicts or re-run checks on `main`.
2. Stop preview if started: `./scripts/agent-env.sh down --worktree <slug>`.
3. From main checkout: `git worktree remove .worktrees/<slug> && git branch -d <slug> && make cache-prune` (`make cache-gc` sweeps >7d Cargo artifacts).

## Repo gates

- Zero comments allowed in code files (`make no-comments`).
- After editing `src/controller/websocket.protocol`, run `make wire`.
- `web/` imports: `@/` across directories, relative within the same directory (`web/src/lib/architecture.test.ts`).
