#!/usr/bin/env bash
# Launch the read-only stdio MCP adapter for this checkout's ephemeral
# OpenTelemetry database (/tmp/opencode/deployments/<checkout>.otel.db).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PLANRS_WORKTREE="$root"
exec env -C "$root/web" \
  -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u all_proxy -u ALL_PROXY \
  bun run ./scripts/agent-otel-mcp.ts
