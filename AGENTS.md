# planrs agent instructions

This repository uses specification-driven development (SDD). Specifications are
the source of truth for intended behavior; design records explain decisions and
tradeoffs; tests are the executable acceptance evidence. Read this file before
changing behavior, then load only the documents a task needs.

## Start here

| Need | Read |
| --- | --- |
| Product intent, actors, cross-cutting requirements | [`docs/specs/product.spec.md`](docs/specs/product.spec.md) |
| Every spec, requirement prefix, code anchor, and verification path | [`docs/specs/README.md`](docs/specs/README.md) |
| Why the system is built this way | [`docs/design/README.md`](docs/design/README.md) |
| Documentation map and conventions | [`docs/README.md`](docs/README.md) |
| Commands and local gate | [`README.md`](README.md), [`Makefile`](Makefile) |
| See the running app (screenshot, browser or API check) | [See the running app](#see-the-running-app) below: three calls, no checks first |

Feature specs are co-located with the code they govern as `*.spec.md`. Do not
move them into `docs/`; the index links to them.

## Non-negotiable rules

1. **Spec first for behavior.** A change that alters observable behavior must
   add or update a requirement in the owning spec, in the same commit as the
   code. New requirements get a new stable ID; never renumber or reuse IDs.
2. **One behavior per requirement.** Use `shall`, state the trigger and the
   observable outcome, and keep implementation details out of the requirement
   text. Put file/function anchors in the spec's implementation notes or
   acceptance criteria.
3. **Tests are evidence, not a replacement for the spec.** Tag the covering
   test with the requirement ID in a comment (for example
   `// FR-SHARE-034`) and name the test file in the spec's acceptance criteria.
4. **Design records capture why.** Add a record under `docs/design/` before
   changing a cross-cutting decision: persistence format, protocol, dependency,
   authorization rule, offline strategy, or any hard-to-reverse tradeoff.
   Supersede an old record; do not rewrite its history.
5. **Keep the index current.** If a spec is added, superseded, or its code
   anchors/status change, update `docs/specs/README.md` in the same commit.
6. **Run the narrowest gate (cache-backed).** Match the gate to what actually
   changed; do not run the Rust backend gate when only `web/` (and docs/specs)
   changed, and do not run the web gate for server-only Rust changes:
   - Docs/specs only: `make spec-check`
   - Frontend only (`web/`, plus docs/specs): `make check-web`
   - Server-only Rust (no WASM crates and no `websocket.protocol`): `make check-rust`
   - Installer scripts only: `make install-test` (plus `make spec-check` if docs changed)
   - Build/queue scripts only: `make script-test` (plus `make spec-check` if docs changed)
   - Cross-cutting changes (both Rust and `web/`, WASM crates compiled into
     `web/src/wasm`, `src/controller/websocket.protocol`, or shared tooling):
     `make check`
   All aggregate gates (`make static*`, `make check*`, `make check-affected`,
   and `make merge-land`) run through `scripts/check-cache.sh` (DR-0080): they
   execute Rust, Web, and Docs/Scripts lanes in parallel and reuse
   content-addressed passing results across subagents, rebases, and worktrees
   (pass `NO_CACHE=1` to force a cold re-run). When ready to land from a clean
   linked worktree, prefer running `make merge-land` directly instead of running
   a separate manual `make check` first; if you already ran `make static*` or
   `make check*`, `make merge-land` reuses those cached results in milliseconds.
   Do not re-run checks on `main` after the merge (see "Merging: verify once").
7. **Static analysis before review.** Before a change goes to a reviewer, an
   agent or a person, run the matching static gate (`make static-web` for
   frontend-only, `make static-rust` for server-only Rust, or `make static`
   when both sides or shared WASM/wire code changed) and fix every finding:
   formatting, lints, type errors, unused dependencies, and dead code. Delete
   code the change left unused rather than silencing the tool. A reviewer only
   ever sees code that passes its static gate; findings it would have caught
   are not review material. Because `make static*` writes to the shared check
   cache, running it before review also warms `make check*` and `make merge-land`.

## Token-efficient questions

Use the index before opening documents. Use the LSP tools for code symbols and
`rg` with line numbers for documents and exact text; read only the matching
section, not the whole file.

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
cd web && bun run test src/lib/api/workspaceSocket.test.ts
```

Rules of thumb:

- Read the index row, one spec section, and at most one design record before
  acting. Expand only when the answer is still ambiguous.
- Do not bulk-read `docs/`, all specs, or all tests.
- If the index and a spec disagree, the spec wins; fix the index in your change.
- If no spec owns the behavior, treat this as a specification gap (see the gap
  register in `docs/specs/README.md`); read the nearest test to infer the
  current contract, then write the spec as part of the change.
- If two specs conflict or the product intent is genuinely ambiguous, stop and
  ask; record the answer in the owning spec instead of choosing silently.

## Code navigation: LSP first

OpenCode has no built-in LSP client. This repository registers an MCP bridge
(`mcpls`) that exposes language-server tools for Rust, TypeScript, and Svelte.
Use them for code symbols instead of guessing from text search:

| Need | Tool |
| --- | --- |
| Definition of a symbol | `lsp.get_definition` |
| Every use of a symbol | `lsp.get_references` |
| Type or docs at a position | `lsp.get_hover` |
| Outline of one file | `lsp.get_document_symbols` |
| Symbol anywhere in the workspace | `lsp.workspace_symbol_search` |
| Compiler or type errors | `lsp.get_diagnostics` |
| Callers or callees of a function | `lsp.get_incoming_calls` / `lsp.get_outgoing_calls` |

The tools are available through Code Mode under `tools.lsp`. Rules:

- For `.rs`, `.ts`, `.tsx`, `.js`, and `.svelte`, start with LSP. Use `rg`,
  `glob`, and `read` for specs, design records, config, docs, exact strings,
  and any file without an LSP server.
- Use paths under the current checkout or worktree root. The bridge indexes the
  directory OpenCode launched it from; do not point it at the main checkout.
- Positions are 1-based and `character` counts UTF-16 code units. Prefer
  `symbol_name` when it is unique. If the tool reports an ambiguous symbol, add
  `symbol_kind` or `container`, or pass `line`/`character`.
- A first call may report that a server is still initializing. Wait and retry;
  do not replace the answer with grep. `indexing_in_progress` means the result
  may be partial.
- `get_definition` returns locations, not file bodies. Read the returned file
  and range before editing.
- Before changing a shared symbol, run `get_references` (and
  `get_incoming_calls` for a function). After edits, run `get_diagnostics` on
  each touched code file, then the narrow test target.
- For a `.svelte` file, `get_diagnostics` fails with `-32601 Unhandled method
  textDocument/diagnostic` when the server has published no diagnostics for it.
  Call `get_cached_diagnostics` instead: `availability: "published"` with an
  empty list means the file is clean.
- In a worktree without `web/node_modules`, Svelte diagnostics can include
  false type errors (for example `onclick` on a `<button>`). Run `bun install`
  in `web/` before trusting them.
- LSP answers *where* and *what type*; the spec workflow still decides *what
  should change*.
- If the tools are missing, report no server, or a language fails with
  `failed to spawn LSP server`, run `bash scripts/setup-agent-lsp.sh`, verify
  with `make lsp-check`, and start a new session. The toolchain is installed
  once in the main checkout and shared by every worktree, so both commands work
  from a worktree. Configuration lives in `.opencode/`; see DR-0012.

## Top-down: intent to code

Use this when the question is "what should happen?" or "where is this defined?".

1. Find the capability in the product spec capability table.
2. If the row points to `this spec`, read the matching requirement section in
   `product.spec.md`. Otherwise follow its link to the owning feature spec and
   confirm the row in `docs/specs/README.md`.
3. `rg` the requirement prefix, read that section, and note its acceptance
   criteria.
4. Open the listed code anchor (spec header or index row) and the cited test.
5. If the question is "why", read the linked design record before proposing a
   change.

Example: *"What happens when a member opens sharing offline?"* → product
capability **Sharing** → `ShareDialog.spec.md` → `FR-SHARE-027`,
`FR-SHARE-036` → `ShareDialog.test.ts` and `workspaceSocket.test.ts`.

## Bottom-up: code to intent

Use this when the question is "what contract must I preserve?" or "why does this
exist?".

1. Find the touched path in the **code anchor map** in `docs/specs/README.md`.
2. Read the owning spec's requirements and acceptance criteria.
3. For rationale or invariants, follow the design link in the same row.
4. If the path is not mapped, search the specs and design records for the
   module name; if still absent, use the gap register. Do not invent intent.

Example: *"I am changing outbox replay in `workspaceQueue.ts`."* → index row
**`workspaceSocket.ts` / `workspaceQueue.ts`** → relation transport
(`workspaceSocket.spec.md`) `FR-REL-035`–`FR-REL-036` → design record
**DR-0005 Offline consistency** → run `workspaceSocket.test.ts`.

## Question router

| Question | First stop | Then |
| --- | --- | --- |
| What is the product supposed to do? | `docs/specs/product.spec.md` | Capability row → feature spec |
| What exactly must this feature do? | Owning `*.spec.md` | Acceptance criteria → tests |
| Why was this built this way? | `docs/design/README.md` | Matching design record |
| What breaks if I change this file? | Code anchor map | Owning spec + cited tests |
| Where is this symbol defined? | `lsp.get_definition` | `rg` only for text, not semantics |
| What uses this symbol? | `lsp.get_references` / `lsp.get_incoming_calls` | Read the call sites before editing |
| Is this behavior specified at all? | Gap register | Nearest test; write the missing spec |
| Can I add a permission/relation? | `FR-ACCESS` in product spec | DR-0003; `crates/planrs-auth/tests/rebac.rs` |
| How do I verify? | Spec acceptance criteria | Narrow test target; scoped merge gate (`spec-check` / `check-web` / `check-rust` / `check`) |
| How should I build this UI, style, or browser behavior? | `modern-web-guidance` skill (`search` → `retrieve`) | Adapt the guide to Svelte 5; owning spec for behavior |

## Before you code

- Identify the owning spec and requirement IDs in your plan.
- If no requirement covers the change, write a `proposed` spec and confirm the
  behavior before implementing; do not infer product intent from code alone.
- Decide whether a design record is required; if yes, draft it first.
- Note the tests that will prove the change and how to run them.
- Use `lsp.get_references` to enumerate call sites before changing a shared
  symbol, and plan a `lsp.get_diagnostics` pass on each touched code file.
- Confirm the current behavior by reading the test, not by guessing from a
  README summary.
- **Frontend: load the `modern-web-guidance` skill first. Always.** Any change
  under `web/` that touches `.svelte`, client-side `.ts`, CSS, or markup,
  including bug fixes and small tweaks, starts by loading the skill. Search one
  focused query per UI pattern or platform capability, retrieve the matching
  guides, and check the change against them before it is done. The guides use
  vanilla HTML/CSS/JS: adapt them to Svelte 5 (for example `bind:this` for
  `showModal()`, per-instance IDs) without dropping the platform feature. Skip
  it only for Rust, build/CI config, or test-only edits. When delegating
  frontend work, tell the subagent to load the skill and pass the guide IDs.

## See the running app

To look at the app (a screenshot, a browser check, an API call), make
exactly these three calls. Do not check status, ports, processes,
containers, or `/tmp/opencode/deployments` first, and do not read the
scripts: `up` reuses this checkout's preview when one is running, picks free
ports, signs in, adds the demo content, and removes everything it started
when its task is closed. A read-only look needs no worktree of its own.

1. Shell tool with `background: true`, `workdir` at the checkout root, and
   no `timeout` (a timeout stops it): `bash scripts/agent-env.sh up`
2. Shell tool: `bash scripts/agent-env.sh wait --page "Feature tour"`, or
   without `--page` for the welcome page. It prints `ready <url>`, the
   `env:` file, the administrator's `username:` and `password:`, the
   `containers:` it runs, the `pids:` of its supervisor, backend, Vite, and
   reaper, and `browser: <snippet>`; `up` prints the same lines but the
   snippet.
3. `execute`: paste the snippet. It returns the id of a signed-in tab on
   that page; then `tools.browser.screenshot({ tabID })`, `snapshot`, or
   `evaluate`. Without `tools.browser` (a `general` subagent, for example),
   run `bash scripts/agent-env.sh shot --page "Feature tour"` instead and
   read the PNG it prints (`--full` for the whole page). Do not write
   Playwright for this.

`bash scripts/agent-env.sh blocks --page "Feature tour"` lists a page's
blocks without a browser. For API checks, use the session's cookie jar:
`curl -b /tmp/opencode/deployments/<checkout>.cookies "<url>api/..."`. Leave
the task running when you finish; it is an OpenCode task the user closes.
If the `up` task ends while you are working (its background result is an
error such as `Shell.NotFoundError`, or it reports `stopped`, and the
preview no longer answers), the user stopped it on purpose: do not run `up`
again on your own. Tell them the preview is down and that you will start it
again when they ask, and carry on with work that needs no preview.
Run `bash scripts/agent-env.sh down` only when asked, or after merging when
you remove the worktree the preview runs from (see "Merging: verify
once"); a preview cannot outlive its checkout. For a workspace
without the demo content, use `bash scripts/agent-env.sh up --empty` as
step 1.
Never start the backend, Vite, or Postgres by hand when this works; the
browser-testing guide covers screenshots, reading a page's blocks, and the
manual steps.

## Working efficiently

- Use the in-app `browser` tools for interactive checks; do not launch Chromium
  per probe. Keep Playwright for the checked-in browser suite.
- Instrument the failing transition once before patching, then re-run only the
  affected test file. For full-stack static or test verification (including
  inside swarm workers and subagents), run the cache-backed Make targets
  (`make static-rust`, `make static-web`, `make static`, `make check-rust`,
  `make check-web`, or `scripts/check-cache.sh run --checks ...`) rather than
  bare `cargo clippy` / `cargo test` / `bun run check` / `bun run test`, so
  passing results warm the shared cache and downstream steps (coordinator
  checks, rebases, `make merge-land`) get instant cache hits. Land once via
  `make merge-land` (see "Merging: verify once").
- To read state in the running app, set a breakpoint or a no-pause log point
  with `scripts/agent-debugger.mjs` instead of editing `console.log` into the
  source: no reload, nothing to strip, and the call stack comes with it. See
  "Read state at a source line" in the browser-testing guide for the Svelte
  traps (`$.get(name)` for state, `$$props.name` for props).
- Before attributing a browser-test failure to the current diff, run it at
  `HEAD` in a temporary worktree. Re-query flow-editor sections after `waitFor`;
  stale references point at detached, empty nodes.
- Destructive drag/delete probes dirty the preview database. Use a session-owned
  database, or reset the preview and recreate the admin before final screenshots.
- Grep the diff for debug logs and run `git diff --check` before committing.

## Isolation from other sessions

Several agents work on this repository on the same machine at once, each in
its own worktree. Anything one of them starts is invisible to the others
unless it is kept apart. A preview started as in "See the running app"
already follows every rule below; they apply to anything else you start.

- **Builds.** A target directory shared by worktrees mixes their builds:
  Cargo reuses another worktree's artifacts when yours are older, so tests
  can run another branch's code. A linked worktree builds into its own
  (DR-0041) through `make`, `scripts/cargo`, `scripts/session-build.sh`, and
  the LSP bridge, and both main and worktrees share `sccache` (DR-0080). Run
  Cargo as `scripts/cargo …` (for example `scripts/cargo test -p authz`), never
  a bare `cargo`, in a worktree. Build the server with
  `bash scripts/session-build.sh server` and run the copy it prints. Web tests
  need no setup: `bun run test` (and `test:browser`, `make web-test`) syncs
  `web/node_modules` via `scripts/web-install.sh`, and every Vitest run first
  restores `web/src/wasm` from the shared content-addressed WASM cache (or
  builds it when Rust WASM sources changed); `bun run --cwd web build:wasm`
  builds it by hand. Place worktrees on the same filesystem as
  `~/.bun/install/cache` (not `/tmp`) when practical so Bun hardlinks
  `node_modules` instead of copying ~500 MiB per worktree. After removing a
  worktree, run `make cache-prune` (`bash scripts/worktree-target.sh --prune`)
  from the main checkout; run `make cache-gc` periodically to sweep stale Cargo
  incremental/build directories.
- **Databases.** Start a Postgres container of your own for a preview. Never
  create a database, role, or table in a container another session started,
  even when its port answers; use a shared server only when the user names
  one.
- **Browser origins.** Cookies are kept per host, not per port, and every
  session's browser shares one cookie jar, so previews on `127.0.0.1` sign
  each other in and out. Serve your preview on a loopback address of your
  own (`127.0.x.y`, never `127.0.0.1`) and open it by that address.
- **Ports and processes.** Pick free ports with `ss -ltn`, record every PID,
  container, and port in `/tmp/opencode/deployments/<worktree>.env`, and stop
  only those. Report a server or container that no env file claims instead
  of stopping it.

## Definition of done

- [ ] Owning spec updated with stable requirement IDs (or a new spec + index row).
- [ ] Tests added/updated, tagged with the requirement ID where practical.
- [ ] Spec status/date and code anchors accurate.
- [ ] Design record added or superseded if a cross-cutting decision changed.
- [ ] `docs/specs/README.md` and link targets updated.
- [ ] `make spec-check` passes.
- [ ] The matching static gate (`make static-web` for web-only, `make static-rust`
      for server-only Rust, or `make static` for cross-cutting changes) passed,
      with every finding fixed and dead code removed, before the change went to
      review.
- [ ] Touched code files report no new `lsp.get_diagnostics` errors or warnings.
- [ ] Frontend changes were built from the `modern-web-guidance` guides retrieved
      for them, and the summary names the guide IDs applied (or the topics
      searched when none applied).
- [ ] Frontend changes were exercised in a running app and the browser console
      has no new errors or Svelte warnings.
- [ ] Narrow behavior tests pass.
- [ ] The branch is rebased onto the current `main` and verified via
      `make merge-land` (or, for manual merges, the matching cache-backed merge
      gate `make spec-check`, `make check-web`, `make check-rust`, or
      `make check` in the worktree after rebase). Checks are never re-run on
      `main` after the merge.

## Merging: verify once

Prefer the local FIFO merge queue (`make merge-land` /
`bash scripts/merge-queue.sh land`, DR-0080) from a clean linked worktree as
your **single** rebase + verify + merge step (do not run a separate manual
rebase + `make check` + `git merge` and then also run `make merge-land`):

```sh
# In the linked worktree, after the last commit:
make merge-land          # pre-flight cached checks (parallel lanes) -> FIFO queue -> rebase if main moved -> cached affected checks -> --no-ff merge
```

Pre-flight runs outside the queue to warm the content-addressed per-check cache
(`scripts/check-cache.sh`, shared with `make static*` and `make check*`) and
fail fast without blocking other agents; checks already warmed by `make static*`
or worker runs hit cache immediately. Once at the queue head, if `main` moved
while waiting, the worktree rebases once and re-checks only affected checks
whose inputs actually changed (intervening merges touching disjoint paths hit
100% cache), then merges `--no-ff` onto `main` atomically before releasing the
next waiter. Use `make merge-status` to inspect the queue.

For manual merges without the queue, the gate runs once, in the worktree, on a
branch that already contains the current `main`. The `--no-ff` merge of such a
branch cannot conflict, and its tree equals the tree you verified. Re-running
checks on `main` only repeats the gate.

Pick the gate from `git diff --name-only main...HEAD` (or run
`make check-affected`) so you do not compile or test an untouched stack:

| Touched paths | Static gate (before review) | Merge gate (once after rebase) |
| --- | --- | --- |
| Docs / specs only | `make spec-check` | `make spec-check` |
| `web/` only (plus docs/specs) | `make static-web` | `make check-web` |
| Server-only Rust (no WASM crates, no `websocket.protocol`) | `make static-rust` | `make check-rust` |
| Both Rust and `web/`, WASM crates, `websocket.protocol`, or shared scripts/tooling | `make static` | `make check` |

```sh
# In the worktree, after the last commit:
git rebase main          # resolve conflicts here, never in the main checkout
# Run the matching merge gate from the table above (only once):
make check-web           # or make spec-check / make check-rust / make check

# In the main checkout (clean, on main). If the first command fails, main
# moved after your rebase: go back to the worktree and rebase again.
git merge-base --is-ancestor main <branch> \
  && git merge --no-ff <branch> \
  && git diff --quiet <branch> main   # main now matches the verified tree
```

If `main` moved after the rebase, rebase again in the worktree. Re-run the
matching merge gate if the rebase had conflicts or the new `main` commits touch
the same crates or `web/` modules; otherwise re-run only the narrow tests for
your change. Never resolve conflicts or run the gate in the main checkout.

After the merge, clean up in this order: stop the worktree's preview with
`bash scripts/agent-env.sh down` (run in the worktree, without asking: the
preview cannot outlive its checkout), close its browser tabs, remove the
worktree, delete the merged branch, then run
`bash scripts/worktree-target.sh --prune` from the main checkout.

## Repository notes

- Rust workspace: native server (`src/`: `controller/`, `services/`, `ports/`,
  `adapters/`), `crates/authz` (generic ReBAC), `crates/planrs-auth` (planrs
  access model), `crates/planrs-api` (shared GraphQL/workspace contracts),
  `crates/planrs-crdt` (shared Yrs CRDT core), `crates/planrs-richtext`
  (rich-text and expression formats), `crates/planrs-automation` (typed
  automation DSL and Rhai runtime), `crates/planrs-local-graphql` (offline
  GlueSQL/GraphQL schema), `crates/planrs-wasm` (browser WebAssembly facade),
  `crates/planrs-net` (public-address SSRF guard), `crates/planrs-link-preview`
  (server link unfurling), and `crates/planrs-plugins` (server Wasmtime plugin
  host).
- Web: Vite + Svelte 5 + TypeScript under `web/` (domain layout and DR-0028
  boundaries enforced by `web/src/lib/architecture.test.ts`; DR-0083). Use `@/`
  for cross-directory imports and relative imports within a directory.
- Behavior changes usually need both server and local/WASM parity. Check the
  owning spec's compatibility requirements before changing one side.
- Agent LSP tooling: `bash scripts/setup-agent-lsp.sh` installs it under the
  main checkout's `.opencode/tools/`, which every worktree shares;
  `make lsp-check` verifies Rust, TypeScript, and Svelte. See DR-0012.
- Browser testing: use the in-app `browser` tools for interactive inspection
  (open the running app, snapshot, click, fill, evaluate, screenshot). Do not
  launch Chromium through Playwright for one-off probes. See
  [`docs/agents/frontend-browser-testing.md`](docs/agents/frontend-browser-testing.md)
  for starting the app, sign-in selectors, real-gesture measurements, Playwright
  test runs, Firefox runs, breakpoints with `scripts/agent-debugger.mjs`, and
  the page-root opt-in trap.
- Run commands from the repository root unless a spec says otherwise.
