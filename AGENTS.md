# planrs agent instructions

## Worktrees

- Never edit `develop` or `main` directly (`.agents/hooks.json` blocks direct edits in the main checkout); read-only work needs no worktree. Day-to-day development integrates into `develop`; `main` is reserved for releases.
- Before editing, create a linked worktree: `bash scripts/worktree-new.sh [--install] <slug> [base-ref]` → `.worktrees/<slug>` (defaults to `develop`; `--install` hardlinks `web/node_modules` from `~/.bun/install/cache` in the same step), or delegate edits with `Workspace: "share"` (`inherit` for read-only).
- Do all edits, builds, checks, and commits inside the worktree. Sandbox boundary: run `.git/` writes (`worktree-new.sh`, `git commit`, `make merge-land`, `git worktree remove`, `git branch -d`), `make web-install`, and live preview actions (`agent-env.sh up|reload|shot|blocks|user|down`) outside the sandbox; `scripts/cargo`, `make check-*`, and `agent-env.sh wait|status|mark|inspect` are sandbox-safe.

## Builds, caches & checks

- **Cargo:** Always run `scripts/cargo …` (never bare `cargo`) inside a worktree for isolated `CARGO_TARGET_DIR` + shared `sccache` (`CARGO_INCREMENTAL=0`). `Makefile` and `scripts/session-build.sh` set this automatically.
- **Rust tests:** `make test` runs test binaries in parallel (`scripts/cargo-test-parallel.sh`; `PLANRS_TEST_SERIAL=1` for serial).
- **Server / WASM:** Build server with `bash scripts/session-build.sh server` and run the printed copy in `/tmp/opencode/deployments/` (never `target/debug/planrs`). Build/restore WASM with `bash scripts/session-build.sh wasm --if-stale` (or `bun run --cwd web build:wasm`; uses shared content-addressed WASM cache, `wasm-dev` locally).
- **Web deps:** `make web-install` (`scripts/web-install.sh`, auto-run by `bun run --cwd web test` and `test:browser`) hash-stamps lockfile/patches and hardlinks from Bun cache. Never symlink `web/node_modules`.
- **Checks & gates (`scripts/check-cache.sh`, repo-wide lock):** Only one `check-cache.sh` run executes at a time across worktrees. Don't pre-run full check gates (`make check`, `make check-affected`, `make check-rust`, `make check-web`) before landing — iterate with targeted tests (`scripts/cargo test -p …`, `bun run --cwd web test -- …`) and `make fix`, then let `make merge-land` run affected checks atomically during merge:
  - `make fix` (auto-format Rust + auto-fix web lint) · `make check-cache-status` · `make check-affected` (auto-selects checks for diff vs `develop`)
  - Scoped (`NO_CACHE=1` forces cold run): `make static-rust` / `make static-web` / `make static` · `make check-rust` / `make check-web` / `make check` · `make script-test` · `make install-test`
  - Browser tests: `bun run --cwd web test:browser` (Chromium; never run `playwright install`).

## Preview, screenshots & telemetry

Invoke `./scripts/agent-env.sh` from repo root with `--worktree <slug>` (omit on the main checkout); don't manually probe ports/containers or write ad-hoc Playwright screenshot scripts:

- `up [--empty|--fresh|--rebuild]` — background daemon (reuses running preview; `--rebuild` hot-reloads server+WASM when live)
- `reload [--no-cache]` — hot-rebuild and restart server+WASM while keeping Postgres, Vite, and OTel alive
- `wait [--page TITLE]` — sandbox-safe; prints URL, credentials, and target page
- `shot [--page TITLE | --route ROUTE] [--full]` / `blocks [--page TITLE]` — headless PNG screenshot (page or `#/...` route) / layout dump
- **POCs & interactive UI previews:** After `up` + `wait`, open the live preview URL in the browser tool (and sign in with the printed credentials) so the user can view and interact with the live app directly alongside any `shot` captures.
- `user <username> [--group GROUPS] [--password PASS]` — provision an invited collaborator without touching the admin session
- `mark` · `inspect [digest|errors|sql|http|auth|ws|crdt|frontend|trace <id>] --since "$M"` · `run -- <cmd>` — per-worktree SQLite OTel
- `status` / `down` — check or stop preview; use `scripts/agent-debugger.mjs` for source-mapped CDP breakpoints

## Land & clean up

1. From a clean linked worktree with all commits: `make merge-land` (FIFO queue → rebase onto `develop` as needed → locked affected cached checks → `--no-ff` merge onto `develop`; `make merge-status` to inspect; pass `--target main` only for release/hotfix merges). Don't run full checks or rebase in parallel before `make merge-land`; never resolve conflicts or re-run checks on the main checkout.
2. Stop preview if started: `./scripts/agent-env.sh down --worktree <slug>`.
3. From main checkout: `git worktree remove .worktrees/<slug> && git branch -d <slug> && make cache-prune` (`make cache-gc` sweeps >7d Cargo artifacts).

## Repo gates

- Zero comments allowed in code files (`make no-comments`).
- After editing `src/controller/websocket.protocol`, run `make wire` (if `version` changed, also append to `web/src/lib/editor/schemaFingerprint.json`; `make wire-check` enforces both).
- `web/` imports: `@/` across directories, relative within the same directory (`web/src/lib/architecture.test.ts`).
