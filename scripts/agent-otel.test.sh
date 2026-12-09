#!/usr/bin/env bash
# Automated test suite for the ephemeral OTLP receiver, progressive-disclosure
# query CLI, and read-only stdio MCP adapter (DR-0088).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

# 1. Run TypeScript unit + HTTP ingest + query/baseline tests under Bun.
(cd "$root/web" && bun test scripts/agent-otel.test.ts)

# 2. Verify `agent-env.sh inspect --help` succeeds without a running preview.
help_out="$(bash scripts/agent-env.sh inspect --help)"
grep -q "agent-env.sh inspect <aspect>" <<<"$help_out"

# 3. Smoke-test the stdio MCP adapter handshake + tool catalog + read-only call.
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
tmp_db="$tmp_dir/mcp.otel.db"

bun -e "
import { openTelemetryDb, TelemetryStore } from '$root/web/scripts/agent-otel/store.ts';
const db = openTelemetryDb('$tmp_db', { readOnly: false });
const store = new TelemetryStore(db);
const now = BigInt(Date.now()) * 1_000_000n;
store.ingestTraces({
  resourceSpans: [{
    resource: { attributes: [{ key: 'service.name', value: { stringValue: 'planrs' } }] },
    scopeSpans: [{
      spans: [{
        traceId: 'abcdef0123456789abcdef0123456789',
        spanId: 'abcdef0123456789',
        name: 'http.server.request',
        startTimeUnixNano: String(now),
        endTimeUnixNano: String(now + 12_000_000n),
        attributes: [
          { key: 'http.request.method', value: { stringValue: 'GET' } },
          { key: 'http.route', value: { stringValue: '/api/setup' } },
          { key: 'http.response.status_code', value: { intValue: '200' } },
        ],
      }],
    }],
  }],
});
db.close();
"

mcp_out="$(
  PLANRS_OTEL_DB="$tmp_db" bash scripts/agent-otel-mcp.sh <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"telemetry_digest","arguments":{}}}
{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"telemetry_trace","arguments":{"trace_id":"abcdef01"}}}
EOF
)"

grep -q '"name":"planrs-telemetry"' <<<"$mcp_out"
grep -q '"telemetry_digest"' <<<"$mcp_out"
grep -q '"telemetry_aspect"' <<<"$mcp_out"
grep -q 'ok (all, mark #1): 1 traces' <<<"$mcp_out"
grep -q 'http.server.request GET /api/setup' <<<"$mcp_out"

echo "agent-otel script and MCP tests passed."
