# Agent workspace workflow

Detailed runbook backing [`AGENTS.md`](../../AGENTS.md). Load only the section
your task needs.

## Worktree lifecycle

Multiple agents work on this repository concurrently, each in its own linked
worktree. The main checkout must stay clean on `main` so `make merge-land` can
land branches atomically.

### 1. Create or enter a linked worktree

- **In-session worktree:** run `bash scripts/worktree-new.sh <slug>` (optional
  second argument `[base-ref]`, default `main`). It validates `<slug>`, creates
  `.worktrees/<slug>` on branch `<slug>`, and prints its absolute path.
  - Because `.worktrees/` lives inside the workspace on the same filesystem as
    `~/.bun/install/cache`, Bun hardlinks `node_modules` instead of copying
    ~500 MiB, and agent sandboxes can read/write inside it.
  - If your shell sandbox mounts `.git/` read-only, run only the single
    `worktree-new.sh` (or `git commit` / `make merge-land`) command outside the
    sandbox and keep builds/tests sandboxed.
- **Delegated work:** when spawning subagents or swarm workers that edit files,
  use `workspace: "share"` (linked worktree) or `workspace: "branch"` (isolated
  clone). Readers, `backend-reviewer`, and `frontend-reviewer` keep
  `workspace: "inherit"`.
- **Guardrail:** `.agents/hooks.json` (`scripts/agent-guard-main.sh`) notices
  when a session starts on `main` and blocks file write/edit tool calls targeting
  the main checkout on `main`.

### 2. Build, test, and verify inside the worktree

- **Cargo isolation (DR-0041, DR-0080):** run Cargo through `scripts/cargo …`
  (e.g. `scripts/cargo test -p authz`), never bare `cargo`, inside a linked
  worktree. Bare `cargo` writes into the shared target directory and can run
  stale artifacts from another worktree. `Makefile`, `scripts/cargo`,
  `scripts/session-build.sh`, and `scripts/agent-lsp.sh` all export isolated
  `CARGO_TARGET_DIR` plus shared `sccache`.
- **Server binary:** build with `bash scripts/session-build.sh server` and run
  the copy it prints.
- **Web deps & WASM:** `bun run --cwd web test` (and `test:browser`,
  `make web-test`) automatically syncs `web/node_modules` via
  `scripts/web-install.sh` and restores `web/src/wasm` from the shared
  content-addressed WASM cache (or builds it when WASM Rust sources changed).
  Run `bun run --cwd web build:wasm` to build it manually.
- **Cache-backed gates (DR-0080):** run `make static-web` / `make static-rust` /
  `make static` before review and `make check-affected` / `make check-*` for
  verification so passing results warm the shared content-addressed check cache.
- **Commit hygiene:** before committing, check the diff for stray debug logs
  (`DBG`, `TEMP`, `console.log`) and run `git diff --check`.

### 3. Land via the FIFO merge queue

From a clean linked worktree after the final commit:

```sh
make merge-land      # pre-flight cached checks -> FIFO queue -> rebase -> cached affected checks -> --no-ff merge
make merge-status    # inspect queue and recent landings
```

- Pre-flight runs outside the queue to fail fast and warm the check cache
  without blocking other agents.
- At the queue head, if `main` moved while waiting, the worktree rebases once
  and runs only checks whose inputs changed (disjoint merges hit 100% cache),
  then merges `--no-ff` onto `main` atomically.
- **Manual merge fallback** (only when the queue cannot be used):

```sh
# In the linked worktree, after the last commit:
git rebase main          # resolve conflicts here, never in the main checkout
make check-affected      # or make spec-check / check-web / check-rust / check

# In the main checkout (clean, on main). If the first command fails, main
# moved: return to the worktree and rebase again.
git merge-base --is-ancestor main <branch> \
  && git merge --no-ff <branch> \
  && git diff --quiet <branch> main
```

Never re-run checks on `main` after a verified `--no-ff` merge.

### 4. Clean up in order

1. If you started a preview in the worktree, stop it from the worktree first:
   `bash scripts/agent-env.sh down` (a preview cannot outlive its checkout) and
   close its browser tabs.
2. From the main checkout, remove the worktree and merged branch, then prune
   dead Cargo targets and stale caches:

```sh
git worktree remove .worktrees/<slug>
git branch -d <slug>
make cache-prune
```

Run `make cache-gc` periodically to sweep stale Cargo `incremental/` and
per-hash `build/` directories older than 7 days.

## Isolation from other sessions

A preview started with `scripts/agent-env.sh up` follows all of these rules
automatically; apply them to anything you start manually:

- **Builds:** always use `scripts/cargo`, `make`, or `scripts/session-build.sh`.
- **Databases:** start a Postgres container of your own. Never create a
  database, role, or table in another session's container, even if its port
  answers; use a shared server only when the user explicitly names one.
- **Browser origins:** browsers scope cookies per host, not per port. Serve
  previews on a dedicated loopback host (`127.0.x.y`, never `127.0.0.1`).
- **Ports and processes:** pick free ports with `ss -ltn`, record every PID,
  container, and port in `/tmp/opencode/deployments/<worktree>.env`, and stop
  only what you recorded. Report unclaimed servers/containers instead of
  stopping them.

## Token-efficient spec queries

Read one index row, one spec section, and at most one design record before
acting; expand only when still ambiguous.

```sh
# What specs exist, and which one owns an area?
rg -n '^\| .*(FR-|NFR-)|^## ' docs/specs/README.md
rg -n '^\| ' docs/specs/product.spec.md

# Find a requirement, then read only its section.
rg -n 'FR-SHARE-03[0-9]' web/src/lib/components/auth/ShareDialog.spec.md
rg -n '^## |^### ' web/src/lib/components/auth/ShareDialog.spec.md

# Which spec or design record mentions this file?
rg -n 'workspaceSocket\.ts' docs/specs/README.md docs/design

# Find the tests that prove a requirement, then run only them.
rg -n 'FR-REL-035|offline queue' web/src/lib/api/workspaceSocket.test.ts
bun run --cwd web test src/lib/api/workspaceSocket.test.ts
```

- **Top-down (intent → code):** `docs/specs/product.spec.md` capability row →
  owning `*.spec.md` section + acceptance criteria → listed code anchor & test →
  linked design record if asking *why*.
- **Bottom-up (code → intent):** code anchor map in `docs/specs/README.md` →
  owning spec & acceptance criteria → linked design record for invariants. If
  unmapped, `rg` the module name across specs/design records, then check the gap
  register.
- **Permissions / relations:** check `FR-ACCESS` in
  `docs/specs/product.spec.md`, DR-0003, and `crates/planrs-auth/tests/rebac.rs`.

## Token-efficient telemetry queries (DR-0088)

Every preview started by `scripts/agent-env.sh up` runs a per-worktree OTLP
collector writing to `/tmp/opencode/deployments/<checkout>.otel.db` (`0600`,
SQLite WAL, readable directly inside no-network sandboxes). Start at L0 and
drill down only when an anomaly appears:

```sh
# Action-scoped window (eliminates startup/demo noise):
M=$(bash scripts/agent-env.sh mark)
# ... trigger UI gesture, curl, or browser probe ...
bash scripts/agent-env.sh inspect digest --since "$M"       # L0: 1-line verdict or anomaly pointers

# Or wrap any probe command for an automatic 1-line telemetry footer:
bash scripts/agent-env.sh run -- curl -fsS -b /tmp/opencode/deployments/<name>.cookies "<url>api/setup"

# L1 aspect lenses (pick only the facet you need):
bash scripts/agent-env.sh inspect errors --since "$M"       # clustered warn/err logs + 4xx/5xx traces
bash scripts/agent-env.sh inspect sql --since "$M"          # SQL profile + automatic N+1 detector
bash scripts/agent-env.sh inspect http --since "$M"         # route/GraphQL p50/p95/max + DB/CRDT share
bash scripts/agent-env.sh inspect auth --since "$M"         # ReBAC denials (allowed=false) + session/audit
bash scripts/agent-env.sh inspect ws --since "$M"           # WS sessions, message variants, resync bursts
bash scripts/agent-env.sh inspect crdt --since "$M"         # crdt.* latencies + payload bytes + Yrs errors
bash scripts/agent-env.sh inspect frontend --since "$M"     # LoAF heavy scripts, INP subparts, console errors

# L2 folded trace waterfall (8-char trace prefix; folds repeated siblings + inline warn/err logs):
bash scripts/agent-env.sh inspect trace <prefix>

# L3 raw escape hatch (single span full SQL/attrs, or bounded read-only SQLite query):
bash scripts/agent-env.sh inspect span <span-prefix>
bash scripts/agent-env.sh inspect query "SELECT name, COUNT(*) AS n FROM spans GROUP BY name"

# Objective before/after performance diff:
bash scripts/agent-env.sh inspect baseline save before --since "$M1"
bash scripts/agent-env.sh inspect diff before --since "$M2"
```

Additional lenses: `cache`, `automation`, `plugins`, `audit`, `traces`, `logs`
(FTS5 `--grep`), `metrics`. Pass `--include-idle` to include zero-work
`document_cache.flush` / `automations.tick` cycles, or `--json` for scripts.
Runtimes loading `.opencode/opencode.json` also expose read-only `telemetry_*`
MCP tools (`scripts/agent-otel-mcp.sh`).

## Optional LSP bridge (OpenCode / `mcpls`)

`.opencode/opencode.json` registers a local MCP-to-LSP bridge (`mcpls`, DR-0012)
exposing `tools.lsp` for Rust, TypeScript, and Svelte in runtimes that load
`.opencode/` (such as OpenCode). When `tools.lsp` is available:

| Need | Tool |
| --- | --- |
| Definition / references | `lsp.get_definition` / `lsp.get_references` |
| Type / docs at position | `lsp.get_hover` |
| File outline / workspace search | `lsp.get_document_symbols` / `lsp.workspace_symbol_search` |
| Callers / callees | `lsp.get_incoming_calls` / `lsp.get_outgoing_calls` |
| Compiler / type errors | `lsp.get_diagnostics` (`get_cached_diagnostics` for `.svelte`) |

- Use paths under the active worktree root; positions are 1-based with UTF-16
  `character` offsets (prefer unique `symbol_name`).
- Wait and retry if a server is initializing (`indexing_in_progress` may be
  partial); read the file/range returned by `get_definition` before editing.
- Before changing a shared symbol, run `get_references` / `get_incoming_calls`.
  After edits, run `get_diagnostics` on touched files (for `.svelte`,
  `get_diagnostics` fails with `-32601` when clean — call
  `get_cached_diagnostics` instead, where `availability: "published"` with `[]`
  means clean). Ensure `web/node_modules` exists (`bash scripts/web-install.sh`)
  before trusting Svelte diagnostics.
- If tools are missing or fail to spawn, run `bash scripts/setup-agent-lsp.sh`,
  verify with `make lsp-check`, and restart the session. The toolchain installs
  once under the main checkout's `.opencode/tools/` and is shared across
  worktrees.

## Specialized reviewers

Review is split into two read-only Antigravity subagents packaged in
[`.agents/plugins/planrs-reviewers/`](../../.agents/plugins/planrs-reviewers/plugin.json)
(no generic reviewer; minimal read-only toolset `read_file`, `run_command`,
`manage_task`):

| Touched paths | Subagent | Prompt context to pass |
| --- | --- | --- |
| `src/`, `crates/`, `migrations/`, `wit/`, `plugins/`, `scripts/`, `Makefile`, `.gitea/`, backend specs | `backend-reviewer` | Base ref/diff scope, owning `FR-*`/`NFR-*` IDs or DRs, static gates already run, running preview telemetry if relevant |
| `web/`, frontend specs | `frontend-reviewer` | Base ref/diff scope, owning `FR-*`/`NFR-*` IDs, applied `modern-web-guidance` guide IDs (or searched topics), sibling reference pages/components, running preview URL/page if active |
| Cross-cutting (Rust/WASM/wire + `web/`) | Both in parallel | Each reviewer's scoped context above plus shared wire/GraphQL/WASM contract notes |

- Always pass `workspace: "inherit"` so the reviewer inspects the active
  worktree's exact diff without cloning or mutating files.
- Pass the matching static gate (`make static-rust`, `make static-web`, or
  `make static`) before invoking reviewers so they spend tokens on real defects
  rather than formatting or lint noise.

## Definition of done

- [ ] Work was performed in a linked worktree (main checkout untouched).
- [ ] Owning spec updated with stable requirement IDs (or new spec + index row).
- [ ] Tests added/updated, tagged with requirement IDs, and narrow tests pass.
- [ ] Spec status/date, code anchors, and `docs/specs/README.md` are current.
- [ ] Design record added or superseded if a cross-cutting decision changed.
- [ ] `make spec-check` passes.
- [ ] Matching static gate (`make static-web`, `make static-rust`, or
      `make static`) passed with zero findings and dead code removed.
- [ ] Touched files report no new LSP diagnostics (when `tools.lsp` is active).
- [ ] Frontend changes applied `modern-web-guidance` guides (IDs named in the
      summary), reused existing components and tokens, and were exercised in the
      running app with no new console errors or Svelte warnings.
- [ ] Diff reviewed by `backend-reviewer` and/or `frontend-reviewer` (parallel
      for cross-cutting diffs) with findings resolved.
- [ ] Landed via `make merge-land` (or rebased + matching merge gate in worktree
      for manual merges), preview stopped, worktree and branch removed, and
      `make cache-prune` run.
