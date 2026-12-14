#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
(cd "$root/web" && bun test scripts/agent-otel.test.ts)
help_out="$(bash scripts/agent-env.sh inspect --help)"
grep -q "agent-env.sh inspect <aspect>" <<<"$help_out"

echo "agent-otel script tests passed."
