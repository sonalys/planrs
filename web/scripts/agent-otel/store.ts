/**
 * Ephemeral SQLite WAL + FTS5 storage and OTLP/HTTP JSON ingestion for
 * `scripts/agent-env.sh` (DR-0088).
 *
 * Uses Node's built-in `node:sqlite` (`DatabaseSync`), which runs natively in
 * both Bun and Node 22+ with zero external dependencies. Hot `planrs` fields
 * are promoted to indexed columns on ingest so L0/L1/L2 agent queries run in
 * milliseconds directly against the read-only DB file (including inside
 * no-network sandboxes).
 */

import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type Aspect =
  | 'http'
  | 'sql'
  | 'auth'
  | 'ws'
  | 'crdt'
  | 'cache'
  | 'automation'
  | 'plugins'
  | 'audit'
  | 'frontend'
  | 'other'

export interface OtlpAnyValue {
  stringValue?: string
  intValue?: string | number
  doubleValue?: number
  boolValue?: boolean
  bytesValue?: string
  arrayValue?: { values?: OtlpAnyValue[] }
  kvlistValue?: { values?: OtlpKeyValue[] }
}

export interface OtlpKeyValue {
  key?: string
  value?: OtlpAnyValue
}

export interface OtlpSpanEvent {
  timeUnixNano?: string | number
  name?: string
  attributes?: OtlpKeyValue[]
}

export interface OtlpSpan {
  traceId?: string
  spanId?: string
  parentSpanId?: string
  name?: string
  kind?: number | string
  startTimeUnixNano?: string | number
  endTimeUnixNano?: string | number
  attributes?: OtlpKeyValue[]
  events?: OtlpSpanEvent[]
  status?: { code?: number | string; message?: string }
}

export interface OtlpTraceRequest {
  resourceSpans?: Array<{
    resource?: { attributes?: OtlpKeyValue[] }
    scopeSpans?: Array<{
      scope?: { name?: string }
      spans?: OtlpSpan[]
    }>
  }>
}

export interface OtlpLogRecord {
  timeUnixNano?: string | number
  observedTimeUnixNano?: string | number
  severityNumber?: number
  severityText?: string
  body?: OtlpAnyValue
  attributes?: OtlpKeyValue[]
  traceId?: string
  spanId?: string
}

export interface OtlpLogRequest {
  resourceLogs?: Array<{
    resource?: { attributes?: OtlpKeyValue[] }
    scopeLogs?: Array<{
      scope?: { name?: string }
      logRecords?: OtlpLogRecord[]
    }>
  }>
}

export interface OtlpMetricRequest {
  resourceMetrics?: Array<{
    resource?: { attributes?: OtlpKeyValue[] }
    scopeMetrics?: Array<{
      metrics?: Array<{
        name?: string
        unit?: string
        sum?: { dataPoints?: OtlpNumberDataPoint[] }
        gauge?: { dataPoints?: OtlpNumberDataPoint[] }
        histogram?: {
          dataPoints?: Array<{
            timeUnixNano?: string | number
            sum?: number
            count?: string | number
            attributes?: OtlpKeyValue[]
          }>
        }
      }>
    }>
  }>
}

interface OtlpNumberDataPoint {
  timeUnixNano?: string | number
  asInt?: string | number
  asDouble?: number
  attributes?: OtlpKeyValue[]
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spans (
  seq INTEGER PRIMARY KEY,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  aspect TEXT NOT NULL,
  service TEXT NOT NULL DEFAULT 'planrs',
  kind TEXT NOT NULL DEFAULT '',
  start_us INTEGER NOT NULL,
  end_us INTEGER NOT NULL,
  duration_ms REAL NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  is_idle INTEGER NOT NULL DEFAULT 0,
  http_method TEXT NOT NULL DEFAULT '',
  http_route TEXT NOT NULL DEFAULT '',
  http_status INTEGER NOT NULL DEFAULT 0,
  graphql_op TEXT NOT NULL DEFAULT '',
  graphql_errors INTEGER NOT NULL DEFAULT 0,
  db_summary TEXT NOT NULL DEFAULT '',
  db_rows INTEGER NOT NULL DEFAULT 0,
  allowed INTEGER,
  bytes INTEGER NOT NULL DEFAULT 0,
  ws_kind TEXT NOT NULL DEFAULT '',
  document_id TEXT NOT NULL DEFAULT '',
  attrs_json TEXT NOT NULL DEFAULT '{}',
  events_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_spans_trace ON spans(trace_id, start_us);
CREATE INDEX IF NOT EXISTS idx_spans_span_id ON spans(span_id);
CREATE INDEX IF NOT EXISTS idx_spans_aspect_seq ON spans(aspect, seq);
CREATE INDEX IF NOT EXISTS idx_spans_name_seq ON spans(name, seq);
CREATE INDEX IF NOT EXISTS idx_spans_error_seq ON spans(is_error, seq);
CREATE INDEX IF NOT EXISTS idx_spans_db_summary ON spans(db_summary) WHERE db_summary != '';

CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT PRIMARY KEY,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  start_us INTEGER NOT NULL,
  end_us INTEGER NOT NULL,
  duration_ms REAL NOT NULL,
  root_name TEXT NOT NULL DEFAULT '',
  service TEXT NOT NULL DEFAULT 'planrs',
  aspect TEXT NOT NULL DEFAULT 'other',
  route TEXT NOT NULL DEFAULT '',
  http_method TEXT NOT NULL DEFAULT '',
  http_status INTEGER NOT NULL DEFAULT 0,
  graphql_op TEXT NOT NULL DEFAULT '',
  has_error INTEGER NOT NULL DEFAULT 0,
  is_idle INTEGER NOT NULL DEFAULT 0,
  span_count INTEGER NOT NULL DEFAULT 0,
  db_count INTEGER NOT NULL DEFAULT 0,
  db_ms REAL NOT NULL DEFAULT 0,
  crdt_ms REAL NOT NULL DEFAULT 0,
  auth_ms REAL NOT NULL DEFAULT 0,
  ws_kind TEXT NOT NULL DEFAULT '',
  max_dup_sql INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_traces_last_seq ON traces(last_seq DESC);
CREATE INDEX IF NOT EXISTS idx_traces_duration ON traces(duration_ms DESC);
CREATE INDEX IF NOT EXISTS idx_traces_error ON traces(has_error, last_seq DESC);

CREATE TABLE IF NOT EXISTS logs (
  seq INTEGER PRIMARY KEY,
  ts_us INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'backend',
  service TEXT NOT NULL DEFAULT 'planrs',
  severity_num INTEGER NOT NULL DEFAULT 9,
  severity TEXT NOT NULL DEFAULT 'INFO',
  target TEXT NOT NULL DEFAULT '',
  trace_id TEXT NOT NULL DEFAULT '',
  span_id TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  attrs_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_logs_trace ON logs(trace_id, ts_us) WHERE trace_id != '';
CREATE INDEX IF NOT EXISTS idx_logs_severity_seq ON logs(severity_num, seq);
CREATE INDEX IF NOT EXISTS idx_logs_target_seq ON logs(target, seq);
CREATE INDEX IF NOT EXISTS idx_logs_fingerprint ON logs(fingerprint, seq);

CREATE VIRTUAL TABLE IF NOT EXISTS logs_fts USING fts5(
  body,
  target,
  content='logs',
  content_rowid='seq'
);

CREATE TRIGGER IF NOT EXISTS logs_ai AFTER INSERT ON logs BEGIN
  INSERT INTO logs_fts(rowid, body, target) VALUES (new.seq, new.body, new.target);
END;

CREATE TRIGGER IF NOT EXISTS logs_ad AFTER DELETE ON logs BEGIN
  INSERT INTO logs_fts(logs_fts, rowid, body, target) VALUES ('delete', old.seq, old.body, old.target);
END;

CREATE TABLE IF NOT EXISTS metrics (
  seq INTEGER PRIMARY KEY,
  ts_us INTEGER NOT NULL,
  service TEXT NOT NULL DEFAULT 'planrs',
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  value REAL NOT NULL,
  attrs_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_metrics_name_seq ON metrics(name, seq);

CREATE TABLE IF NOT EXISTS baselines (
  name TEXT PRIMARY KEY,
  created_us INTEGER NOT NULL,
  snapshot_json TEXT NOT NULL
);
`

export function openTelemetryDb(
  dbPath: string,
  options: { readOnly?: boolean } = {},
): DatabaseSync {
  const readOnly = options.readOnly === true
  if (!readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const existed = existsSync(dbPath)
  const db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : {})
  if (readOnly) {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;')
    return db
  }
  db.exec(SCHEMA_SQL)
  if (!existed) {
    try {
      chmodSync(dbPath, 0o600)
    } catch {
      // Best-effort owner-only permissions on systems that support chmod.
    }
  }
  return db
}

/** Normalize an OTLP hex or base64 trace/span ID into lowercase hex. */
export function normalizeOtlpId(raw: unknown, expectedBytes: number): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const expectedHexLen = expectedBytes * 2
  if (
    trimmed.length === expectedHexLen &&
    /^[0-9a-fA-F]+$/.test(trimmed)
  ) {
    const lower = trimmed.toLowerCase()
    return /^0+$/.test(lower) ? '' : lower
  }
  // Standard OTLP JSON may encode bytes as base64 in some SDKs.
  try {
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.length === expectedBytes) {
      const hex = decoded.toString('hex')
      return /^0+$/.test(hex) ? '' : hex
    }
  } catch {
    // Ignore invalid base64.
  }
  return trimmed.toLowerCase()
}

export function flattenAnyValue(value: OtlpAnyValue | undefined): unknown {
  if (!value || typeof value !== 'object') return undefined
  if (typeof value.stringValue === 'string') return value.stringValue
  if (value.intValue !== undefined) {
    const num = Number(value.intValue)
    return Number.isSafeInteger(num) ? num : String(value.intValue)
  }
  if (typeof value.doubleValue === 'number') return value.doubleValue
  if (typeof value.boolValue === 'boolean') return value.boolValue
  if (typeof value.bytesValue === 'string') return value.bytesValue
  if (value.arrayValue?.values) {
    return value.arrayValue.values.map((item) => flattenAnyValue(item))
  }
  if (value.kvlistValue?.values) {
    return flattenAttributes(value.kvlistValue.values)
  }
  return undefined
}

export function flattenAttributes(
  list: OtlpKeyValue[] | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!Array.isArray(list)) return out
  for (const entry of list) {
    if (!entry || typeof entry.key !== 'string') continue
    const val = flattenAnyValue(entry.value)
    if (val !== undefined) out[entry.key] = val
  }
  return out
}

/** Parse an OTLP nanosecond timestamp with exact BigInt precision. */
function parseUnixNano(raw: string | number | undefined): bigint {
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const val = BigInt(raw)
    if (val > 0n) return val
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return BigInt(Math.trunc(raw))
  }
  return BigInt(Date.now()) * 1_000_000n
}

/** Convert Unix nanoseconds to JS-safe integer microseconds (~1.7e15 < MAX_SAFE_INTEGER). */
function nsToUs(ns: bigint): number {
  return Number(ns / 1_000n)
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  return ''
}

function asNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function parseBoolNullable(value: unknown): number | null {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value === 'true') return 1
  if (value === 'false') return 0
  return null
}

function isErrorStatus(status: OtlpSpan['status'], httpStatus: number): boolean {
  if (httpStatus >= 500) return true
  if (!status) return false
  if (status.code === 2 || status.code === 'STATUS_CODE_ERROR') return true
  return false
}

export function normalizeSpanKind(kind: number | string | undefined): string {
  if (typeof kind === 'string') {
    return kind.replace(/^SPAN_KIND_/, '').toLowerCase()
  }
  switch (kind) {
    case 1:
      return 'internal'
    case 2:
      return 'server'
    case 3:
      return 'client'
    case 4:
      return 'producer'
    case 5:
      return 'consumer'
    default:
      return ''
  }
}

/** Classify a span into one of `planrs`'s token-efficient aspect lenses. */
export function classifyAspect(
  name: string,
  service: string,
  attrs: Record<string, unknown>,
): Aspect {
  if (service === 'planrs-web' || name.startsWith('browser.') || name.startsWith('web.')) {
    return 'frontend'
  }
  if (
    name === 'db.query' ||
    asString(attrs['db.system.name']) === 'postgresql' ||
    asString(attrs['db.query.summary']) !== ''
  ) {
    return 'sql'
  }
  if (
    name.startsWith('rebac.') ||
    name.startsWith('authz.') ||
    name === 'http.login' ||
    name === 'http.logout'
  ) {
    return 'auth'
  }
  if (name.startsWith('crdt.')) return 'crdt'
  if (name === 'websocket.session' || name.startsWith('ws.')) return 'ws'
  if (name.startsWith('document_cache.')) return 'cache'
  if (
    name.startsWith('automations.') ||
    name === 'maintenance.tick' ||
    name === 'http.list_automations'
  ) {
    return 'automation'
  }
  if (name.includes('plugin')) return 'plugins'
  if (
    name === 'http.server.request' ||
    name === 'graphql.request' ||
    name.startsWith('http.')
  ) {
    return 'http'
  }
  return 'other'
}

/** Identify periodic idle background ticks so L0/L1 views hide them by default. */
export function isIdleBackgroundSpan(
  name: string,
  attrs: Record<string, unknown>,
  isError: boolean,
): boolean {
  if (isError) return false
  if (name === 'document_cache.flush') {
    return asNumber(attrs.written) === 0 && asNumber(attrs.failed) === 0
  }
  if (name === 'automations.tick') {
    return (
      asNumber(attrs.claimed) === 0 &&
      asNumber(attrs.stored) === 0 &&
      asNumber(attrs.failed) === 0
    )
  }
  return false
}

/**
 * Normalize a log/error message for incident clustering by replacing UUIDs,
 * long hex IDs, numbers, and quoted dynamic fragments.
 */
export function fingerprintMessage(target: string, body: string): string {
  const normalized = body
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<uuid>',
    )
    .replace(/\b[0-9a-f]{16,64}\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?(?:ms|us|ns|s|B|KiB|MiB)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  return `${target}|${normalized}`
}

export function normalizeSeverity(
  severityNumber: number | undefined,
  severityText: string | undefined,
): { num: number; text: string } {
  const text = (severityText ?? '').trim().toUpperCase()
  if (typeof severityNumber === 'number' && severityNumber > 0) {
    const label =
      text ||
      (severityNumber >= 21
        ? 'FATAL'
        : severityNumber >= 17
          ? 'ERROR'
          : severityNumber >= 13
            ? 'WARN'
            : severityNumber >= 9
              ? 'INFO'
              : severityNumber >= 5
                ? 'DEBUG'
                : 'TRACE')
    return { num: severityNumber, text: label }
  }
  switch (text) {
    case 'FATAL':
    case 'CRITICAL':
      return { num: 21, text: 'FATAL' }
    case 'ERROR':
    case 'ERR':
      return { num: 17, text: 'ERROR' }
    case 'WARN':
    case 'WARNING':
      return { num: 13, text: 'WARN' }
    case 'DEBUG':
      return { num: 5, text: 'DEBUG' }
    case 'TRACE':
      return { num: 1, text: 'TRACE' }
    default:
      return { num: 9, text: text || 'INFO' }
  }
}

export interface StoreWriterOptions {
  maxSpans?: number
  maxLogs?: number
  maxMetrics?: number
}

export class TelemetryStore {
  private readonly db: DatabaseSync
  private readonly maxSpans: number
  private readonly maxLogs: number
  private readonly maxMetrics: number
  private seq: number
  private writesSincePrune = 0

  constructor(db: DatabaseSync, options: StoreWriterOptions = {}) {
    this.db = db
    this.maxSpans = options.maxSpans ?? 50_000
    this.maxLogs = options.maxLogs ?? 50_000
    this.maxMetrics = options.maxMetrics ?? 25_000
    this.seq = this.loadMaxSeq()
  }

  private loadMaxSeq(): number {
    const metaRow = this.db
      .prepare("SELECT value FROM meta WHERE key = 'seq'")
      .get() as { value?: string } | undefined
    const metaSeq = metaRow?.value ? Number(metaRow.value) : 0
    const spanRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM spans')
      .get() as { m: number }
    const logRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM logs')
      .get() as { m: number }
    const metricRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM metrics')
      .get() as { m: number }
    return Math.max(metaSeq, spanRow.m, logRow.m, metricRow.m)
  }

  private nextSeq(): number {
    this.seq += 1
    return this.seq
  }

  private persistSeq(): void {
    this.db
      .prepare(
        "INSERT INTO meta(key, value) VALUES ('seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(this.seq))
  }

  ingestTraces(payload: OtlpTraceRequest): number {
    const resourceSpans = payload.resourceSpans ?? []
    if (resourceSpans.length === 0) return 0

    const insertSpan = this.db.prepare(`
      INSERT INTO spans (
        seq, trace_id, span_id, parent_span_id, name, aspect, service, kind,
        start_us, end_us, duration_ms, is_error, is_idle,
        http_method, http_route, http_status, graphql_op, graphql_errors,
        db_summary, db_rows, allowed, bytes, ws_kind, document_id,
        attrs_json, events_json
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?
      )
    `)

    const touchedTraces = new Set<string>()
    let count = 0

    this.db.exec('BEGIN')
    try {
      for (const rs of resourceSpans) {
        const resourceAttrs = flattenAttributes(rs.resource?.attributes)
        const service = asString(resourceAttrs['service.name']) || 'planrs'
        for (const ss of rs.scopeSpans ?? []) {
          for (const span of ss.spans ?? []) {
            const traceId = normalizeOtlpId(span.traceId, 16)
            const spanId = normalizeOtlpId(span.spanId, 8)
            if (!traceId || !spanId) continue
            const parentSpanId = normalizeOtlpId(span.parentSpanId, 8)
            const name = span.name || 'unnamed'
            const attrs = flattenAttributes(span.attributes)
            const startNs = parseUnixNano(span.startTimeUnixNano)
            let endNs = parseUnixNano(span.endTimeUnixNano)
            if (endNs < startNs) endNs = startNs
            const startUs = nsToUs(startNs)
            const endUs = nsToUs(endNs)
            const durationMs = Number(endNs - startNs) / 1_000_000
            const httpMethod = asString(attrs['http.request.method'])
            const httpRoute =
              asString(attrs['http.route']) || asString(attrs['url.path'])
            const httpStatus = Math.trunc(
              asNumber(attrs['http.response.status_code']),
            )
            const graphqlOp = asString(attrs['graphql.operation.name'])
            const graphqlErrors = Math.trunc(
              asNumber(attrs['graphql.errors.count']),
            )
            const dbSummary = asString(attrs['db.query.summary'])
            const dbRows = Math.trunc(
              asNumber(attrs['db.response.returned_rows']) ||
                asNumber(attrs['db.rows_affected']),
            )
            const allowed = parseBoolNullable(attrs.allowed)
            const bytes = Math.trunc(asNumber(attrs.bytes))
            const wsKind =
              name === 'ws.message' || name === 'ws.event'
                ? asString(attrs.kind)
                : ''
            const documentId = asString(attrs.document_id)
            const isError =
              isErrorStatus(span.status, httpStatus) ||
              (attrs['error.type'] !== undefined &&
                asString(attrs['error.type']) !== '' &&
                httpStatus >= 500)
            const isIdle = isIdleBackgroundSpan(name, attrs, isError)
            const aspect = classifyAspect(name, service, attrs)
            const kind =
              normalizeSpanKind(span.kind) || asString(attrs['otel.kind'])
            const events = (span.events ?? []).map((ev) => ({
              ts_us: nsToUs(parseUnixNano(ev.timeUnixNano)),
              name: ev.name ?? '',
              attrs: flattenAttributes(ev.attributes),
            }))

            const seq = this.nextSeq()
            insertSpan.run(
              seq,
              traceId,
              spanId,
              parentSpanId,
              name,
              aspect,
              service,
              kind,
              startUs,
              endUs,
              durationMs,
              isError ? 1 : 0,
              isIdle ? 1 : 0,
              httpMethod,
              httpRoute,
              httpStatus,
              graphqlOp,
              graphqlErrors,
              dbSummary,
              dbRows,
              allowed,
              bytes,
              wsKind,
              documentId,
              JSON.stringify(attrs),
              events.length > 0 ? JSON.stringify(events) : '[]',
            )
            touchedTraces.add(traceId)
            count += 1
          }
        }
      }

      for (const traceId of touchedTraces) {
        this.rebuildTraceRollup(traceId)
      }
      if (count > 0) this.persistSeq()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    this.writesSincePrune += count
    this.maybePrune()
    return count
  }

  private rebuildTraceRollup(traceId: string): void {
    const rows = this.db
      .prepare(`
        SELECT seq, span_id, parent_span_id, name, aspect, service,
               start_us, end_us, duration_ms, is_error, is_idle,
               http_method, http_route, http_status, graphql_op,
               db_summary, ws_kind
        FROM spans
        WHERE trace_id = ?
        ORDER BY start_us ASC, seq ASC
      `)
      .all(traceId) as Array<{
      seq: number
      span_id: string
      parent_span_id: string
      name: string
      aspect: string
      service: string
      start_us: number
      end_us: number
      duration_ms: number
      is_error: number
      is_idle: number
      http_method: string
      http_route: string
      http_status: number
      graphql_op: string
      db_summary: string
      ws_kind: string
    }>

    if (rows.length === 0) return

    const spanIds = new Set(rows.map((r) => r.span_id))
    const root =
      rows.find((r) => !r.parent_span_id || !spanIds.has(r.parent_span_id)) ??
      rows[0]

    let firstSeq = rows[0].seq
    let lastSeq = rows[0].seq
    let startUs = rows[0].start_us
    let endUs = rows[0].end_us
    let hasError = 0
    let route = ''
    let httpMethod = ''
    let httpStatus = 0
    let graphqlOp = ''
    let wsKind = ''
    let dbCount = 0
    let dbMs = 0
    let crdtMs = 0
    let authMs = 0
    const sqlCounts = new Map<string, number>()

    for (const r of rows) {
      if (r.seq < firstSeq) firstSeq = r.seq
      if (r.seq > lastSeq) lastSeq = r.seq
      if (r.start_us < startUs) startUs = r.start_us
      if (r.end_us > endUs) endUs = r.end_us
      if (r.is_error || r.http_status >= 400) hasError = 1
      if (!route && r.http_route) route = r.http_route
      if (!httpMethod && r.http_method) httpMethod = r.http_method
      if (!httpStatus && r.http_status) httpStatus = r.http_status
      if (!graphqlOp && r.graphql_op) graphqlOp = r.graphql_op
      if (!wsKind && r.ws_kind) wsKind = r.ws_kind
      if (r.name === 'db.query') {
        dbCount += 1
        dbMs += r.duration_ms
        if (r.db_summary) {
          sqlCounts.set(r.db_summary, (sqlCounts.get(r.db_summary) ?? 0) + 1)
        }
      }
      if (r.aspect === 'crdt') crdtMs += r.duration_ms
      if (r.aspect === 'auth') authMs += r.duration_ms
    }

    // A background tick trace (e.g. idle automations.tick or document_cache.flush)
    // is idle whenever its root span reported zero work and no error occurred.
    const isIdle = root.is_idle === 1 && hasError === 0 ? 1 : 0

    let maxDupSql = 0
    for (const n of sqlCounts.values()) {
      if (n > maxDupSql) maxDupSql = n
    }

    const durationMs = Math.max(
      root.duration_ms,
      Math.max(0, (endUs - startUs) / 1_000),
    )

    this.db
      .prepare(`
        INSERT INTO traces (
          trace_id, first_seq, last_seq, start_us, end_us, duration_ms,
          root_name, service, aspect, route, http_method, http_status,
          graphql_op, has_error, is_idle, span_count,
          db_count, db_ms, crdt_ms, auth_ms, ws_kind, max_dup_sql
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(trace_id) DO UPDATE SET
          first_seq = excluded.first_seq,
          last_seq = excluded.last_seq,
          start_us = excluded.start_us,
          end_us = excluded.end_us,
          duration_ms = excluded.duration_ms,
          root_name = excluded.root_name,
          service = excluded.service,
          aspect = excluded.aspect,
          route = excluded.route,
          http_method = excluded.http_method,
          http_status = excluded.http_status,
          graphql_op = excluded.graphql_op,
          has_error = excluded.has_error,
          is_idle = excluded.is_idle,
          span_count = excluded.span_count,
          db_count = excluded.db_count,
          db_ms = excluded.db_ms,
          crdt_ms = excluded.crdt_ms,
          auth_ms = excluded.auth_ms,
          ws_kind = excluded.ws_kind,
          max_dup_sql = excluded.max_dup_sql
      `)
      .run(
        traceId,
        firstSeq,
        lastSeq,
        startUs,
        endUs,
        durationMs,
        root.name,
        root.service,
        root.aspect,
        route,
        httpMethod,
        httpStatus,
        graphqlOp,
        hasError,
        isIdle,
        rows.length,
        dbCount,
        dbMs,
        crdtMs,
        authMs,
        wsKind,
        maxDupSql,
      )
  }

  ingestLogs(payload: OtlpLogRequest): number {
    const resourceLogs = payload.resourceLogs ?? []
    if (resourceLogs.length === 0) return 0

    const insertLog = this.db.prepare(`
      INSERT INTO logs (
        seq, ts_us, source, service, severity_num, severity,
        target, trace_id, span_id, fingerprint, body, attrs_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)

    let count = 0
    this.db.exec('BEGIN')
    try {
      for (const rl of resourceLogs) {
        const resourceAttrs = flattenAttributes(rl.resource?.attributes)
        const service = asString(resourceAttrs['service.name']) || 'planrs'
        const defaultSource = service === 'planrs-web' ? 'browser' : 'backend'
        for (const sl of rl.scopeLogs ?? []) {
          const scopeName = sl.scope?.name ?? ''
          for (const rec of sl.logRecords ?? []) {
            const attrs = flattenAttributes(rec.attributes)
            const tsUs = nsToUs(
              parseUnixNano(rec.timeUnixNano || rec.observedTimeUnixNano),
            )
            const sev = normalizeSeverity(rec.severityNumber, rec.severityText)
            const target =
              asString(attrs.target) ||
              asString(attrs['code.namespace']) ||
              scopeName ||
              defaultSource
            const source = asString(attrs['planrs.source']) || defaultSource
            const traceId = normalizeOtlpId(rec.traceId, 16)
            const spanId = normalizeOtlpId(rec.spanId, 8)
            const rawBody = flattenAnyValue(rec.body)
            const body =
              typeof rawBody === 'string'
                ? rawBody
                : rawBody !== undefined
                  ? JSON.stringify(rawBody)
                  : asString(attrs.message) || asString(attrs.summary)
            const fingerprint = fingerprintMessage(target, body)
            const seq = this.nextSeq()
            insertLog.run(
              seq,
              tsUs,
              source,
              service,
              sev.num,
              sev.text,
              target,
              traceId,
              spanId,
              fingerprint,
              body,
              JSON.stringify(attrs),
            )
            count += 1
          }
        }
      }
      if (count > 0) this.persistSeq()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    this.writesSincePrune += count
    this.maybePrune()
    return count
  }

  ingestMetrics(payload: OtlpMetricRequest): number {
    const resourceMetrics = payload.resourceMetrics ?? []
    if (resourceMetrics.length === 0) return 0

    const insertMetric = this.db.prepare(`
      INSERT INTO metrics (seq, ts_us, service, name, unit, value, attrs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)

    let count = 0
    this.db.exec('BEGIN')
    try {
      for (const rm of resourceMetrics) {
        const resourceAttrs = flattenAttributes(rm.resource?.attributes)
        const service = asString(resourceAttrs['service.name']) || 'planrs'
        for (const sm of rm.scopeMetrics ?? []) {
          for (const metric of sm.metrics ?? []) {
            const name = metric.name ?? 'unnamed'
            const unit = metric.unit ?? ''
            const points: Array<{
              ts: number
              val: number
              attrs: Record<string, unknown>
            }> = []
            for (const dp of metric.sum?.dataPoints ?? []) {
              points.push({
                ts: nsToUs(parseUnixNano(dp.timeUnixNano)),
                val:
                  dp.asDouble !== undefined ? dp.asDouble : asNumber(dp.asInt),
                attrs: flattenAttributes(dp.attributes),
              })
            }
            for (const dp of metric.gauge?.dataPoints ?? []) {
              points.push({
                ts: nsToUs(parseUnixNano(dp.timeUnixNano)),
                val:
                  dp.asDouble !== undefined ? dp.asDouble : asNumber(dp.asInt),
                attrs: flattenAttributes(dp.attributes),
              })
            }
            for (const dp of metric.histogram?.dataPoints ?? []) {
              points.push({
                ts: nsToUs(parseUnixNano(dp.timeUnixNano)),
                val: dp.sum ?? asNumber(dp.count),
                attrs: {
                  ...flattenAttributes(dp.attributes),
                  count: asNumber(dp.count),
                },
              })
            }
            for (const pt of points) {
              const seq = this.nextSeq()
              insertMetric.run(
                seq,
                pt.ts,
                service,
                name,
                unit,
                pt.val,
                JSON.stringify(pt.attrs),
              )
              count += 1
            }
          }
        }
      }
      if (count > 0) this.persistSeq()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

    this.writesSincePrune += count
    this.maybePrune()
    return count
  }

  private maybePrune(): void {
    if (this.writesSincePrune < 500) return
    this.writesSincePrune = 0
    this.prune()
  }

  prune(): void {
    const spanCount = (
      this.db.prepare('SELECT COUNT(*) AS n FROM spans').get() as { n: number }
    ).n
    if (spanCount > this.maxSpans) {
      const excess = spanCount - this.maxSpans
      this.db
        .prepare(
          'DELETE FROM spans WHERE seq IN (SELECT seq FROM spans ORDER BY seq ASC LIMIT ?)',
        )
        .run(excess)
      this.db
        .prepare(
          'DELETE FROM traces WHERE trace_id NOT IN (SELECT DISTINCT trace_id FROM spans)',
        )
        .run()
    }
    const logCount = (
      this.db.prepare('SELECT COUNT(*) AS n FROM logs').get() as { n: number }
    ).n
    if (logCount > this.maxLogs) {
      const excess = logCount - this.maxLogs
      this.db
        .prepare(
          'DELETE FROM logs WHERE seq IN (SELECT seq FROM logs ORDER BY seq ASC LIMIT ?)',
        )
        .run(excess)
    }
    const metricCount = (
      this.db.prepare('SELECT COUNT(*) AS n FROM metrics').get() as {
        n: number
      }
    ).n
    if (metricCount > this.maxMetrics) {
      const excess = metricCount - this.maxMetrics
      this.db
        .prepare(
          'DELETE FROM metrics WHERE seq IN (SELECT seq FROM metrics ORDER BY seq ASC LIMIT ?)',
        )
        .run(excess)
    }
  }
}
