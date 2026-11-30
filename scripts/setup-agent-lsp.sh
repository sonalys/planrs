#!/usr/bin/env bash
# Install the project-local language-server toolchain used by the agent.
#
# Everything except the rust-analyzer component goes under the main checkout's
# .opencode/tools/ (git-ignored), so no global npm or cargo install is required
# and every git worktree shares the one install.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/agent-lsp-tools.sh
. "$root/scripts/agent-lsp-tools.sh"
tools="$(agent_lsp_tools_dir "$root")"
mkdir -p "$tools/bin"

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "missing required command: $1" >&2
    exit 1
  fi
}

need cargo
need npm
need rustup

if ! rustup component list --installed | grep -q '^rust-analyzer'; then
  echo "installing the rust-analyzer component"
  rustup component add rust-analyzer
fi

if [ ! -x "$tools/bin/mcpls" ]; then
  echo "installing mcpls into $tools"
  cargo install --root "$tools" --locked mcpls
fi

if [ ! -x "$tools/node_modules/.bin/typescript-language-server" ] \
  || [ ! -x "$tools/node_modules/.bin/svelteserver" ]; then
  echo "installing TypeScript and Svelte language servers into $tools"
  npm install --prefix "$tools" --no-save --no-audit --no-fund \
    typescript@~6 \
    typescript-language-server@^6 \
    svelte@^5 \
    svelte-language-server@^0.18
fi

echo "agent LSP toolchain ready:"
"$tools/bin/mcpls" --version
"$tools/node_modules/.bin/typescript-language-server" --version | head -1
"$tools/node_modules/.bin/svelteserver" --version | head -1 || true
