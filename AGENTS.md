# planrs agent instructions

This repository uses specification-driven development (SDD): specs define intent,
design records explain why, and tests prove behavior. Keep this file as a concise
rulebook and index; read linked runbooks only when the task needs them.

## Non-negotiable rules

1. **Work in a linked git worktree — never edit `main`.**
   Read-only inspection needs no worktree. Before creating or editing any file,
   confirm you are not in the main checkout on `main` (`test -f .git`, or
   current branch ≠ `main`). If you are in the main checkout on `main`:
   - Run `bash scripts/worktree-new.sh <slug>` (creates `.worktrees/<slug>` on
     branch `<slug>`; if `.git/` is read-only inside a sandbox, run that single
     command outside the sandbox), **or**
   - Delegate to a subagent/swarm with `workspace: "share"`.
   Do all edits, builds, checks, and commits inside that worktree. Direct file
   edits in the main checkout are blocked by `.agents/hooks.json`.

2. **Spec first for behavior changes.**
   Any change to observable behavior must add or update a requirement in the
   owning co-located `*.spec.md` (do not move feature specs into `docs/`) in the
   same commit. Write one observable behavior per requirement using `shall`
   (trigger + outcome, no implementation details) with a new stable ID
   (`FR-*`/`NFR-*`); never renumber or reuse IDs. Update `docs/specs/README.md`
   in the same commit when adding/superseding a spec or changing status/anchors.
   If no spec covers the area, check the gap register in `docs/specs/README.md`,
   read the nearest test, and add a `proposed` spec before coding.
   - **Precedence:** accepted/implemented spec > code > index > README. Fix the
     index if it disagrees with a spec; if specs conflict or product intent is
     ambiguous, stop and ask.

3. **Tests prove requirements.**
   Add or update tests covering every changed requirement, tag them with the ID
   (`// FR-SHARE-034`), and list the test file in the spec's
   `## Acceptance criteria`. Confirm current behavior from the spec and tests,
   not from a README summary.

4. **Design records capture cross-cutting decisions.**
   Add a numbered record under `docs/design/` (and register it in
   `docs/design/README.md`) before changing persistence format, wire protocol,
   dependencies, authorization rules, offline strategy, or any hard-to-reverse
   tradeoff. Supersede old records; never rewrite history.

5. **Frontend standards (`web/`).**
   Before editing `.svelte`, client `.ts`, CSS, or markup under `web/` (skip
   only for test-only or build/CI config), load `modern-web-guidance`, retrieve
   matching guides, adapt them to Svelte 5, and list applied guide IDs (or
   searched topics) in your summary (instruct frontend subagents to do the
   same). Reuse existing components
   (`web/src/lib/components/{common,forms,navigation}/`) and match sibling
   pages' UI/UX, alignment, copy restraint (no duplicated buttons/text or chip
   overuse), and active/focus tokens (`web/src/styles/{tokens,controls}.css`).
   Use `@/` across directories and relative imports within a directory
   (DR-0083, enforced by `web/src/lib/architecture.test.ts`). Exercise UI
   changes in the running app (`docs/agents/frontend-browser-testing.md`) with
   zero new console errors or Svelte warnings.

6. **Pass static gates and run specialized reviewers.**
   Run the matching cache-backed static gate below and fix every finding
   (formatting, lints, type errors, unused deps, dead code — delete dead code
   instead of silencing tools) before review. Delegate review to
   `backend-reviewer` (Rust/WASM/SQL/wire/scripts) and/or `frontend-reviewer`
   (`web/` UI/TS/CSS) from `.agents/plugins/planrs-reviewers/` with
   `workspace: "inherit"` (run both in parallel for cross-cutting diffs; no
   generic reviewer).

7. **Verify and land once via `make merge-land`.**
   From a clean linked worktree with all changes committed, land via
   `make merge-land` (pre-flight cached checks → FIFO queue → rebase if `main`
   moved → cached affected checks → `--no-ff` merge onto `main`). Never resolve
   conflicts or run merge gates in the main checkout, and never re-run checks on
   `main` after landing. Clean up afterward: stop any preview
   (`bash scripts/agent-env.sh down` in the worktree), remove the worktree,
   delete the merged branch, and run `make cache-prune` from the main checkout.

## Documentation map

Query indexes with `rg` and read only the matching section; do not bulk-read
`docs/`.

| Need | Read |
| --- | --- |
| Product intent, actors, cross-cutting requirements | [`docs/specs/product.spec.md`](docs/specs/product.spec.md) |
| Spec registry, prefixes, code anchors, gap register | [`docs/specs/README.md`](docs/specs/README.md) |
| Why a cross-cutting decision was made | [`docs/design/README.md`](docs/design/README.md) |
| Spec lifecycle and writing rules | [`docs/README.md`](docs/README.md) |
| Worktrees, multi-session isolation, specialized reviewers, spec queries, LSP bridge, manual merge, DoD | [`docs/agents/workspace-workflow.md`](docs/agents/workspace-workflow.md) |
| Preview app (`agent-env.sh`), browser/Firefox testing, breakpoints | [`docs/agents/frontend-browser-testing.md`](docs/agents/frontend-browser-testing.md) |
| Commands and operator setup | [`Makefile`](Makefile), [`README.md`](README.md) |

## Scoped gates & commands

Pick the narrowest gate for what changed (all aggregate gates run through
`scripts/check-cache.sh` with parallel lanes; pass `NO_CACHE=1` to force a cold
run; `make check-affected` and `make merge-land` select affected checks
automatically):

| Touched paths | Static gate (before review) | Merge gate (when run manually) |
| --- | --- | --- |
| Docs / specs only | `make spec-check` | `make spec-check` |
| `web/` only (+ docs/specs) | `make static-web` | `make check-web` |
| Server-only Rust (no WASM crates, no `websocket.protocol`) | `make static-rust` | `make check-rust` |
| Installer scripts only | `make install-test` | `make install-test` |
| Build / queue / agent scripts only | `make script-test` | `make script-test` |
| Cross-cutting (Rust + `web/`, WASM crates, `websocket.protocol`, shared tooling) | `make static` | `make check` |

- **Worktree Cargo:** Run Cargo as `scripts/cargo …` (never bare `cargo`) inside
  a linked worktree so per-worktree target isolation (DR-0041) and shared
  `sccache` (DR-0080) apply.
- **Warm the shared cache:** Prefer `make static*` / `make check*` /
  `make check-affected` over raw `cargo clippy` / `cargo test` / `bun run check`
  so passing runs hit cache immediately during `make merge-land`.
- **Code navigation:** When `tools.lsp` (the `mcpls` bridge in `.opencode/`) is
  available in your runtime, use it first for `.rs`, `.ts`, `.js`, and `.svelte`
  symbols and diagnostics; otherwise use `rg` and the static gates. See
  [`docs/agents/workspace-workflow.md`](docs/agents/workspace-workflow.md).

## Repository layout & parity

- **Rust server:** `src/` (`controller/`, `services/`, `ports/`, `adapters/`).
- **Rust crates:** `crates/` (`authz`, `planrs-auth`, `planrs-api`,
  `planrs-crdt`, `planrs-richtext`, `planrs-automation`, `planrs-local-graphql`,
  `planrs-wasm`, `planrs-net`, `planrs-link-preview`, `planrs-plugins`).
- **Web app:** `web/` (Vite + Svelte 5 + TypeScript; domain layout per DR-0083).
- **Server / local parity:** Behavior changes usually require both server and
  local/WASM parity; check the owning spec's compatibility requirements before
  changing one side.
- Run commands from the worktree root unless a spec says otherwise.
