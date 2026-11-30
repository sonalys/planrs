# Sourced by agent-lsp.sh and setup-agent-lsp.sh; not executable on its own.
#
# The agent LSP toolchain is git-ignored, so a git worktree never has a copy.
# Both scripts must agree on one location, or the launcher looks where the
# installer did not install: use the main checkout, which every worktree of
# the repository shares.

# Print the toolchain directory for the checkout or worktree at "$1".
agent_lsp_tools_dir() {
  local root="$1" common
  if common="$(git -C "$root" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" \
    && [ "$(basename "$common")" = ".git" ]; then
    root="$(dirname "$common")"
  fi
  printf '%s\n' "$root/.opencode/tools"
}
