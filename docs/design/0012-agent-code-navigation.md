# DR-0012: Agent code navigation through an LSP bridge

Status: retired (2026-12-10; originally accepted 2026-11-29). The OpenCode-only `.opencode/` `mcpls` bridge and `scripts/agent-lsp*` scripts were removed: Antigravity does not load `.opencode/`, and exposing `mcpls`'s 31 tools directly as MCP adds ~36K tokens per turn without OpenCode's `codemode` sandbox; agents use `rg` and cached static gates instead.

## Context

The repository spans a Rust workspace and a Svelte/TypeScript web app, and the
spec-first workflow repeatedly asks the agent to find a symbol, its callers, and
its type before editing. Text search answers none of those precisely: `rg` finds
spellings, not bindings, so it misses trait impls, re-exports, and type-driven
call sites and it reports comments and strings as code.

OpenCode V2 does not run language servers or expose LSP tools; it accepts `lsp`
configuration but ignores it. The agent also works in git worktrees by default,
so any navigation setup must follow the active checkout instead of pinning the
main checkout's paths. The language servers themselves are not project
dependencies, and installing them globally makes the setup hard to reproduce.

## Decision

The project registers one local MCP server, `lsp`, in
`.opencode/opencode.json`. OpenCode launches `scripts/agent-lsp.sh` over stdio
with the checkout or worktree as its working directory; that script execs
`mcpls`, an MCP-to-LSP bridge, with `.opencode/mcpls.toml`.

`.opencode/mcpls.toml` declares three servers and no absolute paths:

- `rust-analyzer` for `**/*.rs`, started when the workspace contains `Cargo.toml`
  or `rust-toolchain.toml`.
- `typescript-language-server` for TypeScript and JavaScript extensions, started
  when the workspace contains `package.json`, `tsconfig.json`, or `jsconfig.json`.
- `svelteserver` for `**/*.svelte`, started when the workspace contains a Svelte
  config.

`scripts/setup-agent-lsp.sh` installs the bridge and the Node-based servers under
`.opencode/tools/` (git-ignored) and adds the `rust-analyzer` rustup component.
`scripts/check-agent-lsp.mjs` (run by `make lsp-check`) starts the same bridge
OpenCode uses and asks each server for a document outline.

`AGENTS.md` makes LSP the first stop for code symbols, with text search reserved
for documentation, specs, config, exact strings, and files no server covers.

## Consequences

- **Positive** — definition, references, hover, document/workspace symbols,
  diagnostics, and call hierarchy come from compiler and language-server state,
  so symbol lookups are exact across modules and type aliases.
- **Positive** — the bridge indexes whatever directory OpenCode launches it
  from, so a worktree gets its own analysis without editing configuration.
- **Positive** — the install is project-local and idempotent; no global npm or
  cargo package is required beyond the Rust toolchain.
- **Positive** — servers that do not apply are not started, and a failed server
  degrades to the remaining languages instead of blocking the bridge.
- **Negative** — the first call after a cold start can wait for indexing;
  whole-workspace queries report `indexing_in_progress` until the server settles.
- **Negative** — the TypeScript server runs the TypeScript 6 `tsserver` from
  `.opencode/tools/`, while the web app compiles with TypeScript 7. Navigation
  matches the project's `tsconfig`, but a future TypeScript 7-only feature may
  need the native `tsc --lsp` server instead.
- **Negative** — Svelte navigation needs the server's `svelte` package; a
  worktree without `web/node_modules` still parses Svelte files but may miss
  project-specific type information until `bun install` runs.
- **Invariants** — `.opencode/mcpls.toml` stays free of absolute paths and
  worktree-specific roots; the bridge never substitutes for the spec workflow;
  LSP results are evidence about the current code, not product intent.
- **Follow-up** — revisit if OpenCode V2 adds native LSP tools or if TypeScript 7
  becomes the only supported compiler for the web app.

## Alternatives considered

- **Stay on OpenCode V1 for its built-in LSP tools** — trades the current client
  and its workflow for one feature; not a repository-level choice.
- **`mcp-language-server`** — simpler single-language bridge, but its workspace
  watcher opened every file in the checkout, including `.svelte`, Markdown, and
  SQL, and crashed `rust-analyzer` on this repository.
- **Grep and AST search only** — no binding resolution, no type information, and
  no reliable reference list for a rename.
- **Global installs of `mcpls` and the language servers** — works on one machine
  but is not reproducible for contributors or CI, and leaks tooling outside the
  project.

## Amendments

### 2026-11-30: one toolchain shared by every worktree

The decision above stands; this corrects where the toolchain is found.
`.opencode/tools/` is git-ignored, so a worktree never has a copy. Both scripts
resolved it relative to their own checkout, so in a worktree the launcher found
no project toolchain, fell back to a global `mcpls`, and started only
`rust-analyzer`: every TypeScript and Svelte call failed with
`failed to spawn LSP server`. `make lsp-check` passed because it ran in the main
checkout.

- The toolchain directory is the main checkout's `.opencode/tools/`, resolved
  from the git common directory by `scripts/agent-lsp-tools.sh`. The launcher
  and the installer both source it, so they cannot disagree. Outside a standard
  git layout it stays relative to the script's own checkout.
- The workspace is unchanged: the bridge still indexes the directory OpenCode
  launches it from and reads that checkout's `.opencode/mcpls.toml`, which
  stays free of absolute paths.
- When the project toolchain is missing and a global `mcpls` is used, the
  launcher says so on stderr instead of degrading silently.
- **Known limit** — `svelteserver` 0.18 advertises pull diagnostics but only
  serves them to a client that advertises the capability, which `mcpls` 0.10
  does not. `get_diagnostics` on a `.svelte` file therefore answers from the
  push cache when the file has diagnostics and fails with `-32601` when it has
  none; `get_cached_diagnostics` answers in both cases. Neither tool has an
  option for this. Revisit when either is upgraded.

## Code anchors

- `.opencode/opencode.json` — registers the local `lsp` MCP server.
- `.opencode/mcpls.toml` — language server commands, file routing, and markers.
- `scripts/agent-lsp.sh` — MCP entry point; keeps the worktree as the workspace.
- `scripts/agent-lsp-tools.sh` — resolves the shared toolchain directory.
- `scripts/setup-agent-lsp.sh` — project-local toolchain installation.
- `scripts/check-agent-lsp.mjs` — smoke test for Rust, TypeScript, and Svelte.
- `AGENTS.md` — LSP-first navigation rules and fallbacks.
