#!/usr/bin/env bash
# Automated test suite for the ephemeral OTLP receiver and progressive-disclosure
# query CLI (DR-0088).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# 1. Run TypeScript unit + HTTP ingest + query/baseline tests under Bun.
(cd "$root/web" && bun test scripts/agent-otel.test.ts)

# 2. Verify `agent-env.sh inspect --help` succeeds without a running preview.
help_out="$(bash scripts/agent-env.sh inspect --help)"
grep -q "agent-env.sh inspect <aspect>" <<<"$help_out"

echo "agent-otel script tests passed."
