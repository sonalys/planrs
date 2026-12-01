#!/usr/bin/env bash
# OpenCode starts this over stdio as the project's MCP-to-LSP bridge.
#
# It must not change directory: mcpls uses the process working directory as
# the workspace, so OpenCode's `cwd` selects the checkout or worktree to index.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/agent-lsp-tools.sh
. "$root/scripts/agent-lsp-tools.sh"
tools="$(agent_lsp_tools_dir "$root")"

export PATH="$tools/bin:$tools/node_modules/.bin:$HOME/.cargo/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

mcpls="$tools/bin/mcpls"
if [ ! -x "$mcpls" ]; then
  mcpls="$(command -v mcpls || true)"
  if [ -n "$mcpls" ]; then
    echo "agent LSP toolchain is missing from $tools; using $mcpls, so the TypeScript and Svelte servers may not start. Run 'bash scripts/setup-agent-lsp.sh' from $root" >&2
  fi
fi
if [ -z "$mcpls" ]; then
  echo "agent LSP bridge is not installed; run 'bash scripts/setup-agent-lsp.sh' from $root" >&2
  exit 1
fi

# rust-analyzer builds where `make` and scripts/cargo do (DR-0041), so a
# worktree's diagnostics come from its own code.
# shellcheck source=scripts/worktree-env.sh
. "$root/scripts/worktree-env.sh"

exec "$mcpls" --config "$root/.opencode/mcpls.toml"
