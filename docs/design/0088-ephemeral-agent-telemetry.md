# DR-0088: Ephemeral per-worktree OpenTelemetry collection and token-efficient agent querying

Status: accepted (2026-12-09); amended (2026-12-10): the OpenCode-only stdio MCP wrapper (`scripts/agent-otel-mcp.sh` / `web/scripts/agent-otel-mcp.ts`) was retired in favor of the zero-token `scripts/agent-env.sh mark|inspect` CLI.

## Context

`planrs` already instruments HTTP requests (`trace_http`), GraphQL, PostgreSQL
repositories, `sqlx::query` statements (`SqlxQuerySpans`), CRDT operations
(`crdt.*`), ReBAC authorization (`rebac.*`, `authz.*`), WebSockets
(`websocket.session`, `ws.message`, `ws.event`), hot-document write-back
(`document_cache.flush`), and scheduled automations (`automations.tick`), plus
structured `audit`, `session`, and `planrs::plugin` logs (`NFR-OBS-001`,
`NFR-OBS-002`).

Inside an agent's ephemeral preview (`scripts/agent-env.sh up`), however, no
OTLP collector ran and no `OTEL_EXPORTER_OTLP_ENDPOINT` was set. As a result,
`SdkTracerProvider` dropped every completed span in memory and agents could see
only unstructured text in `/tmp/opencode/deployments/<name>.backend.log`.
Meanwhile, heavy container stacks (e.g., Grafana LGTM) are impractical to run
per concurrent worktree, and raw OTLP JSON payloads waste thousands of tokens
per trace while breaking sandboxed no-network queries.

## Decision

1. **Standard OTLP protocol selection in `src/telemetry.rs` (`NFR-OBS-003`).**
   Enable `http-json` and `http-proto` on `opentelemetry-otlp` alongside
   `grpc-tonic`, bridging HTTP exports through `opentelemetry-http` onto
   `planrs`'s existing `reqwest` (`rustls` + `ring`) client without adding a
   second TLS stack. Honor `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL`,
   `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL`, and `OTEL_EXPORTER_OTLP_PROTOCOL`
   (`grpc`, `http/json`, `http/protobuf`), keeping `grpc` as the default for
   backward compatibility with existing `compose.yaml` deployments and
   rejecting unknown protocol strings at startup.
2. **High-signal span and HTTP correlation enrichments (`NFR-OBS-004`, `NFR-OBS-005`).**
   - `trace_http` emits W3C `traceresponse` (when an active span context is
     valid) and `Server-Timing: app;dur=<ms>` so `curl`, Playwright, and browser
     tools can correlate any response directly to its `trace_id`.
   - `graphql.request` records `graphql.operation.name` (operation name or root
     field, never variables) and `graphql.errors.count`.
   - `ws.message` records the `WsClientMessage` variant name in `kind` (and
     `document_id` when applicable).
   - `document_cache.flush` records `written` and `failed`; `automations.tick`
     records `claimed`, `stored`, and `failed` so idle background ticks can be
     filtered out of agent digests by default.
3. **Ephemeral per-worktree Bun OTLP/HTTP-JSON receiver (`bun:sqlite` WAL + FTS5).**
   `scripts/agent-env.sh up` supervises `web/scripts/agent-otel.ts serve` on a
   claimed loopback port (`4318 + slug`), writing normalized spans, trace
   rollups, metrics, and logs (with `logs_fts`) to an owner-only (`0600`)
   SQLite database at `/tmp/opencode/deployments/<name>.otel.db` with bounded
   retention (default 50,000 spans / 50,000 logs). The backend exports via
   `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` with `OTEL_BSP_SCHEDULE_DELAY=100`
   and `OTEL_BLRP_SCHEDULE_DELAY=100` for sub-200ms visibility. An optional
   `--otlp-forward <url>` (or `PLANRS_OTEL_FORWARD`) asynchronously tees OTLP
   batches to an external viewer (e.g., Grafana LGTM, Aspire Dashboard, Jaeger).
4. **Dev-only frontend telemetry bridge.**
   When `PLANRS_AGENT_OTEL_URL` is set in Vite dev mode, `web/vite.config.ts`
   mounts a dev-only `/__agent_otel` proxy to the preview's OTLP sink. A
   dev-only client helper (`import.meta.env.DEV`, dead-code-eliminated in
   production builds) propagates W3C `traceparent` on same-origin `/api/`
   requests and reports console warnings/errors, unhandled errors, Long
   Animation Frames (with style/layout breakdown), and Event Timing / INP
   subparts using `fetchLater()` (with `keepalive`/`sendBeacon` fallback).
5. **Token-efficient progressive-disclosure query surface (`agent-env.sh`).**
   `web/scripts/agent-otel.ts` opens `<name>.otel.db` read-only directly from
   disk (working inside no-network sandboxes) and serves:
   - `mark`: prints a monotonic sequence cursor for action-scoped windows.
   - `inspect [digest]` (L0): 1-line clean verdict or compact anomaly summary.
   - `inspect <aspect>` (L1): domain lenses (`errors`, `http`, `sql`, `auth`,
     `ws`, `crdt`, `cache`, `automation`, `plugins`, `audit`, `frontend`) with
     fingerprinted error clustering, automatic N+1 SQL detection, and idle-tick
     filtering.
   - `inspect trace <prefix>` (L2): folded waterfall with inclusive/self time,
     critical-path markers, collapsed repeated sibling spans, noise-stripped
     attributes, and interleaved warn/error logs.
   - `inspect span <prefix>` / `inspect query "<SELECT>"` (L3): targeted raw
     escape hatch (`PRAGMA query_only = ON`, row-capped).
   - `inspect baseline save <name>` / `inspect diff <name>`: before/after delta
     tables.
   - `agent-env.sh run -- <cmd>` and automatic 1-line `telemetry:` footers on
     `shot` and `blocks`.
   - A thin read-only stdio MCP wrapper (`scripts/agent-otel-mcp.sh` /
     `web/scripts/agent-otel-mcp.ts`) registered in `.opencode/opencode.json`
     for MCP-capable harnesses.

## Consequences

- **Positive** — Every agent harness (Antigravity, OpenCode, headless CLI) gets
  instant, isolated, sandbox-safe access to traces, waterfalls, SQL timings,
  ReBAC denials, WebSocket/CRDT latencies, logs, and browser diagnostics in
  ~40–300 tokens per check, with zero extra container overhead or third-party
  binaries. Exercises the real OTLP pipeline on every preview.
- **Negative** — Adds `opentelemetry-http` plus `http-json`/`http-proto`
  features on `opentelemetry-otlp` in `Cargo.toml` and one lightweight Bun
  process per running preview (~25 MiB RAM).
- **Invariants** — Existing `NFR-OBS-002`, `NFR-OIDC-002`, `NFR-BLOB-002`, and
  `NFR-UNFURL-003` redaction rules remain intact; telemetry DB files are `0600`
  and removed on `agent-env.sh down` and reaper cleanup; production web builds
  ship zero dev telemetry code; default OTLP protocol stays `grpc`.
- **Follow-up** — Add OpenTelemetry `metrics` instrumentation (document cache
  hit/eviction rates, SQLx pool wait, active WebSocket counts) to feed the
  existing `/v1/metrics` endpoint of the local sink.

## Alternatives considered

- **In-process JSONL file exporter in `src/telemetry.rs`** — Zero extra
  processes, but bypasses real OTLP export and does not naturally ingest
  frontend/browser/Playwright signals into one correlated store.
- **External local binaries (`waggle`, `otelite`)** — Zero server changes, but
  adds an external binary install step and lacks `planrs`-specific lenses,
  N+1/idle-tick folding, and unified preview log correlation.
- **Per-worktree container stacks (`grafana/otel-lgtm`, Jaeger, Aspire)** —
  Heavy RAM/startup cost per concurrent worktree, offline image-pull fragility,
  and HTTP query endpoints blocked inside no-network sandboxes. Supported
  instead via optional `--otlp-forward`.

## Code anchors

- `Cargo.toml`, `src/telemetry.rs` — OTLP protocol selection, `traceresponse`,
  and `Server-Timing` headers (`NFR-OBS-003`, `NFR-OBS-004`).
- `src/controller/graphql.rs`, `src/controller/ws_protocol.rs`,
  `src/controller/ws_session.rs`, `src/adapters/document_cache.rs`,
  `src/controller/automations.rs` — span enrichments (`NFR-OBS-005`).
- `web/scripts/agent-otel.ts`, `web/scripts/agent-otel-mcp.ts`,
  `scripts/agent-otel-mcp.sh`, `scripts/agent-env.sh`, `.opencode/opencode.json`
  — local OTLP SQLite receiver, progressive-disclosure CLI, and MCP adapter.
- `web/vite.config.ts`, `web/src/lib/api/devTelemetry.ts`, `web/src/main.ts` —
  dev-only browser telemetry bridge and `traceparent` propagation.
- `src/telemetry.rs` tests, `src/controller/tests/tracing.rs`,
  `web/scripts/agent-otel.test.ts`, `scripts/agent-otel.test.sh` — automated
  verification.
