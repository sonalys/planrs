#!/usr/bin/env bash
# OpenCode starts this over stdio as the project's MCP-to-LSP bridge.
#
# It must not change directory: mcpls uses the process working directory as
# the workspace, so OpenCode's `cwd` selects the checkout or worktree to index.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tools="$root/.opencode/tools"

export PATH="$tools/bin:$tools/node_modules/.bin:$HOME/.cargo/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

mcpls="$tools/bin/mcpls"
if [ ! -x "$mcpls" ]; then
  mcpls="$(command -v mcpls || true)"
fi
if [ -z "$mcpls" ]; then
  echo "agent LSP bridge is not installed; run 'bash scripts/setup-agent-lsp.sh' from $root" >&2
  exit 1
fi

exec "$mcpls" --config "$root/.opencode/mcpls.toml"
