/**
 * Token-efficient progressive-disclosure query engine (L0–L3) for `planrs`
 * ephemeral telemetry (DR-0088).
 *
 * Every read opens `/tmp/opencode/deployments/<name>.otel.db` in read-only WAL
 * mode so queries work inside no-network agent sandboxes and never contend
 * with the live OTLP receiver.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { fingerprintMessage, openTelemetryDb } from './store'

export const ASPECT_NAMES = [
  'digest',
  'errors',
  'http',
  'sql',
  'auth',
  'ws',
  'crdt',
  'cache',
  'automation',
  'plugins',
  'audit',
  'frontend',
  'traces',
  'logs',
  'metrics',
] as const

export type AspectQuery = (typeof ASPECT_NAMES)[number]

export interface PreviewLogFiles {
  vite?: string
  pg?: string
  session?: string
  shot?: string
  backend?: string
}

export interface QueryOptions {
  since?: string
  limit?: number
  minMs?: number
  route?: string
  status?: string
  trace?: string
  level?: string
  target?: string
  source?: string
  grep?: string
  span?: string
  aspect?: string
  includeIdle?: boolean
  raw?: boolean
  allLogs?: boolean
  json?: boolean
  previewLogs?: PreviewLogFiles
}

export interface SinceFilter {
  minSeq: number
  minTsUs: number
  label: string
}

interface SpanRow {
  seq: number
  trace_id: string
  span_id: string
  parent_span_id: string
  name: string
  aspect: string
  service: string
  kind: string
  start_us: number
  end_us: number
  duration_ms: number
  is_error: number
  is_idle: number
  http_method: string
  http_route: string
  http_status: number
  graphql_op: string
  graphql_errors: number
  db_summary: string
  db_rows: number
  allowed: number | null
  bytes: number
  ws_kind: string
  document_id: string
  attrs_json: string
  events_json: string
}

interface TraceRow {
  trace_id: string
  first_seq: number
  last_seq: number
  start_us: number
  end_us: number
  duration_ms: number
  root_name: string
  service: string
  aspect: string
  route: string
  http_method: string
  http_status: number
  graphql_op: string
  has_error: number
  is_idle: number
  span_count: number
  db_count: number
  db_ms: number
  crdt_ms: number
  auth_ms: number
  ws_kind: string
  max_dup_sql: number
}

interface LogRow {
  seq: number
  ts_us: number
  source: string
  service: string
  severity_num: number
  severity: string
  target: string
  trace_id: string
  span_id: string
  fingerprint: string
  body: string
  attrs_json: string
}

interface PlainLogAnomaly {
  source: string
  severity: string
  line: string
}

const BOILERPLATE_ATTRS = new Set([
  'otel.kind',
  'db.system.name',
  'service.name',
  'thread.id',
  'thread.name',
  'code.filepath',
  'code.lineno',
  'code.namespace',
  'user_agent.original',
  'busy_ns',
  'idle_ns',
])

const N_PLUS_ONE_THRESHOLD = 4
const SLOW_SQL_MS = 50
const SLOW_TRACE_MS = 250
const HEAVY_LOAF_MS = 100

export function shortId(id: string): string {
  return id ? id.slice(0, 8) : ''
}

export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1) return `${ms.toFixed(2)}ms`
  if (ms < 100) return `${ms.toFixed(1)}ms`
  return `${Math.round(ms)}ms`
}

export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MiB`
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  )
  return sorted[idx] ?? 0
}

export function parseSince(since: string | undefined): SinceFilter {
  if (!since || since.trim() === '') {
    return { minSeq: 0, minTsUs: 0, label: 'all' }
  }
  const trimmed = since.trim().replace(/^#/, '')
  if (/^\d+$/.test(trimmed)) {
    const seq = Number(trimmed)
    return { minSeq: seq, minTsUs: 0, label: `since #${seq}` }
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/)
  if (match) {
    const amount = Number(match[1])
    const unit = match[2]
    const mult =
      unit === 'ms'
        ? 1
        : unit === 's'
          ? 1_000
          : unit === 'm'
            ? 60_000
            : 3_600_000
    const cutoffMs = Date.now() - amount * mult
    return {
      minSeq: 0,
      minTsUs: Math.max(0, Math.trunc(cutoffMs * 1_000)),
      label: `last ${trimmed}`,
    }
  }
  throw new Error(
    `Invalid --since value ${JSON.stringify(since)} (expected cursor number like 412 or duration like 30s, 5m)`,
  )
}

export function currentMark(db: DatabaseSync): number {
  const row = db
    .prepare(`
      SELECT MAX(m) AS seq FROM (
        SELECT COALESCE(MAX(seq), 0) AS m FROM spans
        UNION ALL
        SELECT COALESCE(MAX(seq), 0) AS m FROM logs
        UNION ALL
        SELECT COALESCE(MAX(seq), 0) AS m FROM metrics
      )
    `)
    .get() as { seq: number | null }
  return row.seq ?? 0
}

function severityMinNum(level: string | undefined): number {
  switch ((level ?? '').trim().toUpperCase()) {
    case 'TRACE':
      return 1
    case 'DEBUG':
      return 5
    case 'INFO':
      return 9
    case 'WARN':
    case 'WARNING':
      return 13
    case 'ERROR':
    case 'ERR':
      return 17
    case 'FATAL':
      return 21
    default:
      return 0
  }
}

function buildTraceLabel(t: TraceRow): string {
  if (t.route) {
    const op = t.graphql_op ? ` [${t.graphql_op}]` : ''
    const method = t.http_method ? `${t.http_method} ` : ''
    return `${method}${t.route}${op}`
  }
  if (t.ws_kind) return `${t.root_name}(${t.ws_kind})`
  return t.root_name || t.aspect
}

function scanPlainLogErrors(
  previewLogs: PreviewLogFiles | undefined,
  sinceTsUs: number,
): PlainLogAnomaly[] {
  if (!previewLogs) return []
  const anomalies: PlainLogAnomaly[] = []
  const sources: Array<[string, string | undefined]> = [
    ['vite', previewLogs.vite],
    ['pg', previewLogs.pg],
    ['session', previewLogs.session],
    ['shot', previewLogs.shot],
  ]
  const cutoffMs = sinceTsUs > 0 ? sinceTsUs / 1_000 : 0

  for (const [source, path] of sources) {
    if (!path || !existsSync(path)) continue
    try {
      const st = statSync(path)
      if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue
      const content = readFileSync(path, 'utf8')
      const lines = content.split('\n').slice(-200)
      for (const raw of lines) {
        const line = raw.trim()
        if (!line) continue
        if (
          source === 'pg' &&
          /\b(ERROR|FATAL|PANIC):/.test(line) &&
          !line.includes('database system is ready')
        ) {
          anomalies.push({ source, severity: 'ERROR', line: line.slice(0, 180) })
        } else if (
          source === 'vite' &&
          (/\[vite\].*(error|failed)/i.test(line) ||
            /Pre-transform error|Internal server error|SyntaxError|TypeError/i.test(
              line,
            ))
        ) {
          anomalies.push({ source, severity: 'ERROR', line: line.slice(0, 180) })
        } else if (
          source === 'shot' &&
          /(console\.error:|pageerror:|failed:)/i.test(line)
        ) {
          anomalies.push({ source, severity: 'ERROR', line: line.slice(0, 180) })
        } else if (source === 'session' && /^failed:/i.test(line)) {
          anomalies.push({ source, severity: 'ERROR', line: line.slice(0, 180) })
        }
      }
    } catch {
      // Best-effort log file inspection.
    }
  }
  return anomalies
}

function sinceWhereTraces(f: SinceFilter, includeIdle: boolean): {
  sql: string
  params: SQLInputValue[]
} {
  const parts: string[] = []
  const params: SQLInputValue[] = []
  if (f.minSeq > 0) {
    parts.push('last_seq > ?')
    params.push(f.minSeq)
  }
  if (f.minTsUs > 0) {
    parts.push('end_us >= ?')
    params.push(f.minTsUs)
  }
  if (!includeIdle) {
    parts.push('is_idle = 0')
  }
  return {
    sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    params,
  }
}

function sinceWhereSpans(
  f: SinceFilter,
  includeIdle: boolean,
  extra: string[] = [],
  extraParams: SQLInputValue[] = [],
): { sql: string; params: SQLInputValue[] } {
  const parts = [...extra]
  const params = [...extraParams]
  if (f.minSeq > 0) {
    parts.push('seq > ?')
    params.push(f.minSeq)
  }
  if (f.minTsUs > 0) {
    parts.push('end_us >= ?')
    params.push(f.minTsUs)
  }
  if (!includeIdle) {
    parts.push('is_idle = 0')
  }
  return {
    sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    params,
  }
}

function sinceWhereLogs(
  f: SinceFilter,
  extra: string[] = [],
  extraParams: SQLInputValue[] = [],
): { sql: string; params: SQLInputValue[] } {
  const parts = [...extra]
  const params = [...extraParams]
  if (f.minSeq > 0) {
    parts.push('seq > ?')
    params.push(f.minSeq)
  }
  if (f.minTsUs > 0) {
    parts.push('ts_us >= ?')
    params.push(f.minTsUs)
  }
  return {
    sql: parts.length > 0 ? `WHERE ${parts.join(' AND ')}` : '',
    params,
  }
}

interface DigestSummary {
  window: string
  mark: number
  traces: number
  p95Ms: number
  maxMs: number
  slowestTrace: string
  sqlCount: number
  sqlMaxMs: number
  errorLogs: number
  warnLogs: number
  http4xx: number
  http5xx: number
  authDenied: number
  nPlusOneTraces: Array<{ traceId: string; label: string; maxDup: number }>
  slowSqlTraces: Array<{ traceId: string; summary: string; durationMs: number }>
  browserErrors: number
  heavyLoafs: number
  plainLogErrors: PlainLogAnomaly[]
  topErrors: Array<{
    count: number
    severity: string
    source: string
    target: string
    body: string
    traceId: string
  }>
}

function computeDigest(db: DatabaseSync, options: QueryOptions): DigestSummary {
  const f = parseSince(options.since)
  const includeIdle = options.includeIdle === true
  const tw = sinceWhereTraces(f, includeIdle)
  const traces = db
    .prepare(`SELECT * FROM traces ${tw.sql} ORDER BY duration_ms DESC`)
    .all(...tw.params) as unknown as TraceRow[]

  const requestTraces = traces.filter((t) => t.root_name !== 'websocket.session')
  const durations = requestTraces
    .map((t) => t.duration_ms)
    .sort((a, b) => a - b)
  const p95Ms = percentile(durations, 95)
  const maxMs = durations.length > 0 ? durations[durations.length - 1] : 0
  const slowest = requestTraces[0]

  const swSql = sinceWhereSpans(f, true, ["name = 'db.query'"])
  const sqlStats = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(MAX(duration_ms), 0) AS max_ms FROM spans ${swSql.sql}`,
    )
    .get(...swSql.params) as { n: number; max_ms: number }

  const slowSqlRows = db
    .prepare(
      `SELECT trace_id, db_summary, duration_ms FROM spans ${swSql.sql} ${swSql.sql ? 'AND' : 'WHERE'} duration_ms >= ? ORDER BY duration_ms DESC LIMIT 3`,
    )
    .all(...swSql.params, SLOW_SQL_MS) as Array<{
    trace_id: string
    db_summary: string
    duration_ms: number
  }>

  const swAuth = sinceWhereSpans(f, true, ['allowed = 0'])
  const authDenied = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM spans ${swAuth.sql}`)
      .get(...swAuth.params) as { n: number }
  ).n

  const swLoaf = sinceWhereSpans(f, true, [
    "name = 'browser.loaf'",
    'duration_ms >= ?',
  ], [HEAVY_LOAF_MS])
  const heavyLoafs = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM spans ${swLoaf.sql}`)
      .get(...swLoaf.params) as { n: number }
  ).n

  const lw = sinceWhereLogs(f)
  const logCounts = db
    .prepare(`
      SELECT
        SUM(CASE WHEN severity_num >= 17 THEN 1 ELSE 0 END) AS errs,
        SUM(CASE WHEN severity_num >= 13 AND severity_num < 17 THEN 1 ELSE 0 END) AS warns,
        SUM(CASE WHEN source = 'browser' AND severity_num >= 17 THEN 1 ELSE 0 END) AS browser_errs
      FROM logs ${lw.sql}
    `)
    .get(...lw.params) as {
    errs: number | null
    warns: number | null
    browser_errs: number | null
  }

  const lwErr = sinceWhereLogs(f, ['severity_num >= 13'])
  const topErrRows = db
    .prepare(`
      SELECT COUNT(*) AS count, MAX(severity) AS severity,
             MAX(source) AS source, target,
             MAX(body) AS body, MAX(trace_id) AS trace_id
      FROM logs ${lwErr.sql}
      GROUP BY fingerprint
      ORDER BY MAX(severity_num) DESC, count DESC
      LIMIT 5
    `)
    .all(...lwErr.params) as Array<{
    count: number
    severity: string
    source: string
    target: string
    body: string
    trace_id: string
  }>

  let http4xx = 0
  let http5xx = 0
  const nPlusOneTraces: Array<{
    traceId: string
    label: string
    maxDup: number
  }> = []
  for (const t of traces) {
    if (t.http_status >= 500) http5xx += 1
    else if (t.http_status >= 400) http4xx += 1
    if (t.max_dup_sql >= N_PLUS_ONE_THRESHOLD && nPlusOneTraces.length < 3) {
      nPlusOneTraces.push({
        traceId: t.trace_id,
        label: buildTraceLabel(t),
        maxDup: t.max_dup_sql,
      })
    }
  }

  const plainLogErrors = scanPlainLogErrors(options.previewLogs, f.minTsUs)

  return {
    window: f.label,
    mark: currentMark(db),
    traces: traces.length,
    p95Ms,
    maxMs,
    slowestTrace: slowest ? `${shortId(slowest.trace_id)} ${buildTraceLabel(slowest)}` : '',
    sqlCount: sqlStats.n,
    sqlMaxMs: sqlStats.max_ms,
    errorLogs: logCounts.errs ?? 0,
    warnLogs: logCounts.warns ?? 0,
    http4xx,
    http5xx,
    authDenied,
    nPlusOneTraces,
    slowSqlTraces: slowSqlRows.map((r) => ({
      traceId: r.trace_id,
      summary: r.db_summary,
      durationMs: r.duration_ms,
    })),
    browserErrors: logCounts.browser_errs ?? 0,
    heavyLoafs,
    plainLogErrors,
    topErrors: topErrRows.map((r) => ({
      count: r.count,
      severity: r.severity,
      source: r.source,
      target: r.target,
      body: r.body,
      traceId: r.trace_id,
    })),
  }
}

export function formatDigest(db: DatabaseSync, options: QueryOptions): string {
  const d = computeDigest(db, options)
  if (options.json) return JSON.stringify(d, null, 2)

  const anomalies: string[] = []
  if (d.http5xx > 0) anomalies.push(`${d.http5xx}× 5xx`)
  if (d.http4xx > 0) anomalies.push(`${d.http4xx}× 4xx`)
  if (d.errorLogs > 0) anomalies.push(`${d.errorLogs} err`)
  if (d.warnLogs > 0) anomalies.push(`${d.warnLogs} warn`)
  if (d.browserErrors > 0) anomalies.push(`${d.browserErrors} console err`)
  if (d.plainLogErrors.length > 0) {
    anomalies.push(`${d.plainLogErrors.length} preview-log err`)
  }
  if (d.nPlusOneTraces.length > 0) {
    anomalies.push(`${d.nPlusOneTraces.length} N+1 sql`)
  }
  if (d.slowSqlTraces.length > 0) {
    anomalies.push(`${d.slowSqlTraces.length} slow sql`)
  }
  if (d.authDenied > 0) anomalies.push(`${d.authDenied} auth denied`)
  if (d.heavyLoafs > 0) anomalies.push(`${d.heavyLoafs} heavy frames`)
  if (d.maxMs >= SLOW_TRACE_MS) {
    anomalies.push(`slow trace ${fmtMs(d.maxMs)}`)
  }

  if (anomalies.length === 0) {
    return `ok (${d.window}, mark #${d.mark}): ${d.traces} traces (p95 ${fmtMs(d.p95Ms)}, max ${fmtMs(d.maxMs)}), ${d.sqlCount} sql (max ${fmtMs(d.sqlMaxMs)}), 0 err, 0 warn, 0 anomalies`
  }

  const lines: string[] = [
    `digest (${d.window}, mark #${d.mark}): ${d.traces} traces (p95 ${fmtMs(d.p95Ms)}, max ${fmtMs(d.maxMs)}), ${d.sqlCount} sql (max ${fmtMs(d.sqlMaxMs)})`,
    `anomalies: ${anomalies.join(', ')}`,
  ]
  for (const err of d.topErrors.slice(0, 3)) {
    const tr = err.traceId ? ` trace=${shortId(err.traceId)}` : ''
    lines.push(
      `  ${err.count}× [${err.severity} ${err.source}/${err.target}] ${err.body.slice(0, 120)}${tr}`,
    )
  }
  for (const n1 of d.nPlusOneTraces) {
    lines.push(
      `  !N+1 ${n1.maxDup}× repeated sql in ${shortId(n1.traceId)} (${n1.label})`,
    )
  }
  for (const s of d.slowSqlTraces.slice(0, 2)) {
    lines.push(
      `  slow-sql ${fmtMs(s.durationMs)} ${s.summary.slice(0, 80)} trace=${shortId(s.traceId)}`,
    )
  }
  for (const pe of d.plainLogErrors.slice(0, 2)) {
    lines.push(`  [${pe.severity} ${pe.source}.log] ${pe.line.slice(0, 120)}`)
  }

  const sinceArg = options.since ? ` --since ${options.since}` : ''
  const nextCmd =
    d.errorLogs > 0 || d.http5xx > 0 || d.http4xx > 0
      ? `agent-env.sh inspect errors${sinceArg}`
      : d.nPlusOneTraces.length > 0 || d.slowSqlTraces.length > 0
        ? `agent-env.sh inspect sql${sinceArg}`
        : d.authDenied > 0
          ? `agent-env.sh inspect auth${sinceArg}`
          : d.heavyLoafs > 0 || d.browserErrors > 0
            ? `agent-env.sh inspect frontend${sinceArg}`
            : d.slowestTrace
              ? `agent-env.sh inspect trace ${d.slowestTrace.split(' ')[0]}`
              : `agent-env.sh inspect http${sinceArg}`
  lines.push(`next: bash scripts/${nextCmd}`)
  return lines.join('\n')
}

export function formatFooter(db: DatabaseSync, options: QueryOptions): string {
  const d = computeDigest(db, options)
  const issues: string[] = []
  if (d.http5xx > 0) issues.push(`${d.http5xx}× 5xx`)
  if (d.http4xx > 0) issues.push(`${d.http4xx}× 4xx`)
  if (d.errorLogs > 0) issues.push(`${d.errorLogs} err`)
  if (d.warnLogs > 0) issues.push(`${d.warnLogs} warn`)
  if (d.plainLogErrors.length > 0) {
    issues.push(`${d.plainLogErrors.length} log err`)
  }
  if (d.nPlusOneTraces.length > 0) {
    issues.push(`${d.nPlusOneTraces.length} N+1`)
  }
  if (d.slowSqlTraces.length > 0) {
    issues.push(`${d.slowSqlTraces.length} slow sql`)
  }
  if (d.authDenied > 0) issues.push(`${d.authDenied} auth denied`)
  const sinceTag = options.since ? `since #${options.since}` : `mark #${d.mark}`
  if (issues.length === 0) {
    return `telemetry: ok (${d.traces} traces, max ${fmtMs(d.maxMs)}, ${d.sqlCount} sql, 0 err, 0 warn) [${sinceTag}]`
  }
  const drill = options.since
    ? `bash scripts/agent-env.sh inspect digest --since ${options.since}`
    : 'bash scripts/agent-env.sh inspect digest'
  return `telemetry: ${issues.join(', ')} (${d.traces} traces, max ${fmtMs(d.maxMs)}) [${sinceTag}] — ${drill}`
}

function formatErrors(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  const lw = sinceWhereLogs(f, ['severity_num >= 13'])
  const clusters = db
    .prepare(`
      SELECT COUNT(*) AS count, MAX(severity_num) AS sev_num, MAX(severity) AS severity,
             MAX(source) AS source, target, MAX(body) AS body,
             MAX(trace_id) AS sample_trace, MAX(seq) AS last_seq
      FROM logs ${lw.sql}
      GROUP BY fingerprint
      ORDER BY sev_num DESC, count DESC, last_seq DESC
      LIMIT ?
    `)
    .all(...lw.params, limit) as Array<{
    count: number
    severity: string
    source: string
    target: string
    body: string
    sample_trace: string
  }>

  const tw = sinceWhereTraces(f, true)
  const errTraces = db
    .prepare(`
      SELECT * FROM traces ${tw.sql} ${tw.sql ? 'AND' : 'WHERE'} (has_error = 1 OR http_status >= 400)
      ORDER BY last_seq DESC LIMIT ?
    `)
    .all(...tw.params, limit) as unknown as TraceRow[]

  const plainErrors = scanPlainLogErrors(options.previewLogs, f.minTsUs)

  if (options.json) {
    return JSON.stringify(
      { window: f.label, clusters, errorTraces: errTraces, plainErrors },
      null,
      2,
    )
  }

  if (
    clusters.length === 0 &&
    errTraces.length === 0 &&
    plainErrors.length === 0
  ) {
    return `errors (${f.label}): none`
  }

  const lines: string[] = [`errors (${f.label}):`]
  if (errTraces.length > 0) {
    lines.push('  error/4xx/5xx traces:')
    for (const t of errTraces) {
      const st = t.http_status ? ` status=${t.http_status}` : ' ERROR'
      lines.push(
        `    ${shortId(t.trace_id)}  ${buildTraceLabel(t)}${st}  ${fmtMs(t.duration_ms)}  db=${t.db_count}(${fmtMs(t.db_ms)})`,
      )
    }
  }
  if (clusters.length > 0) {
    lines.push('  clustered warn/error logs:')
    for (const c of clusters) {
      const tr = c.sample_trace ? ` trace=${shortId(c.sample_trace)}` : ''
      lines.push(
        `    ${c.count}× [${c.severity} ${c.source}/${c.target}] ${c.body.slice(0, 140)}${tr}`,
      )
    }
  }
  if (plainErrors.length > 0) {
    const grouped = new Map<string, { count: number; sample: PlainLogAnomaly }>()
    for (const pe of plainErrors) {
      const fp = fingerprintMessage(pe.source, pe.line)
      const cur = grouped.get(fp)
      if (cur) cur.count += 1
      else grouped.set(fp, { count: 1, sample: pe })
    }
    lines.push('  preview log files:')
    for (const { count, sample } of [...grouped.values()].slice(0, limit)) {
      lines.push(
        `    ${count}× [${sample.severity} ${sample.source}.log] ${sample.line.slice(0, 140)}`,
      )
    }
  }
  return lines.join('\n')
}

function formatHttp(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  const tw = sinceWhereTraces(f, true)
  const extra: string[] = ["route != ''"]
  const params: SQLInputValue[] = [...tw.params]
  if (options.route) {
    extra.push('route LIKE ?')
    params.push(`%${options.route}%`)
  }
  if (options.minMs) {
    extra.push('duration_ms >= ?')
    params.push(options.minMs)
  }
  const where = tw.sql
    ? `${tw.sql} AND ${extra.join(' AND ')}`
    : `WHERE ${extra.join(' AND ')}`

  const rows = db
    .prepare(`SELECT * FROM traces ${where} ORDER BY last_seq DESC`)
    .all(...params) as unknown as TraceRow[]

  const groups = new Map<
    string,
    {
      label: string
      durations: number[]
      dbSum: number
      crdtSum: number
      s4xx: number
      s5xx: number
      slowestTrace: string
      slowestMs: number
    }
  >()

  for (const r of rows) {
    const label = buildTraceLabel(r)
    let g = groups.get(label)
    if (!g) {
      g = {
        label,
        durations: [],
        dbSum: 0,
        crdtSum: 0,
        s4xx: 0,
        s5xx: 0,
        slowestTrace: r.trace_id,
        slowestMs: r.duration_ms,
      }
      groups.set(label, g)
    }
    g.durations.push(r.duration_ms)
    g.dbSum += r.db_ms
    g.crdtSum += r.crdt_ms
    if (r.http_status >= 500) g.s5xx += 1
    else if (r.http_status >= 400) g.s4xx += 1
    if (r.duration_ms > g.slowestMs) {
      g.slowestMs = r.duration_ms
      g.slowestTrace = r.trace_id
    }
  }

  const ranked = [...groups.values()]
    .map((g) => {
      g.durations.sort((a, b) => a - b)
      const n = g.durations.length
      return {
        label: g.label,
        n,
        p50: percentile(g.durations, 50),
        p95: percentile(g.durations, 95),
        max: g.durations[n - 1] ?? 0,
        avgDb: g.dbSum / n,
        avgCrdt: g.crdtSum / n,
        s4xx: g.s4xx,
        s5xx: g.s5xx,
        slowestTrace: g.slowestTrace,
      }
    })
    .sort((a, b) => b.p95 - a.p95 || b.n - a.n)

  if (options.json) {
    return JSON.stringify(
      { window: f.label, totalRequests: rows.length, routes: ranked.slice(0, limit) },
      null,
      2,
    )
  }
  if (ranked.length === 0) return `http (${f.label}): no HTTP traces`

  const lines = [
    `http (${f.label}, ${rows.length} reqs, showing ${Math.min(limit, ranked.length)}/${ranked.length} routes by p95):`,
  ]
  for (const r of ranked.slice(0, limit)) {
    const errs =
      r.s5xx || r.s4xx ? ` err=${r.s4xx}×4xx/${r.s5xx}×5xx` : ''
    const parts = [`db~${fmtMs(r.avgDb)}`]
    if (r.avgCrdt > 0) parts.push(`crdt~${fmtMs(r.avgCrdt)}`)
    lines.push(
      `  ${r.label}  n=${r.n}  p50=${fmtMs(r.p50)} p95=${fmtMs(r.p95)} max=${fmtMs(r.max)}  (${parts.join(', ')})${errs}  slowest=${shortId(r.slowestTrace)}`,
    )
  }
  return lines.join('\n')
}

function formatSql(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  const extra = ["name = 'db.query'"]
  const extraParams: SQLInputValue[] = []
  if (options.trace) {
    extra.push('trace_id LIKE ?')
    extraParams.push(`${options.trace.toLowerCase()}%`)
  }
  if (options.minMs) {
    extra.push('duration_ms >= ?')
    extraParams.push(options.minMs)
  }
  const sw = sinceWhereSpans(f, true, extra, extraParams)
  const rows = db
    .prepare(
      `SELECT trace_id, span_id, db_summary, duration_ms, db_rows FROM spans ${sw.sql}`,
    )
    .all(...sw.params) as Array<{
    trace_id: string
    span_id: string
    db_summary: string
    duration_ms: number
    db_rows: number
  }>

  const bySummary = new Map<
    string,
    {
      summary: string
      durations: number[]
      totalMs: number
      totalRows: number
      slowestTrace: string
      slowestMs: number
    }
  >()
  const perTraceSummary = new Map<
    string,
    { traceId: string; summary: string; count: number; totalMs: number }
  >()

  for (const r of rows) {
    const summary = r.db_summary || '(unnamed query)'
    let g = bySummary.get(summary)
    if (!g) {
      g = {
        summary,
        durations: [],
        totalMs: 0,
        totalRows: 0,
        slowestTrace: r.trace_id,
        slowestMs: r.duration_ms,
      }
      bySummary.set(summary, g)
    }
    g.durations.push(r.duration_ms)
    g.totalMs += r.duration_ms
    g.totalRows += r.db_rows
    if (r.duration_ms > g.slowestMs) {
      g.slowestMs = r.duration_ms
      g.slowestTrace = r.trace_id
    }

    const key = `${r.trace_id}|${summary}`
    const pt = perTraceSummary.get(key)
    if (pt) {
      pt.count += 1
      pt.totalMs += r.duration_ms
    } else {
      perTraceSummary.set(key, {
        traceId: r.trace_id,
        summary,
        count: 1,
        totalMs: r.duration_ms,
      })
    }
  }

  const ranked = [...bySummary.values()]
    .map((g) => {
      g.durations.sort((a, b) => a - b)
      const n = g.durations.length
      return {
        summary: g.summary,
        n,
        totalMs: g.totalMs,
        p95: percentile(g.durations, 95),
        max: g.durations[n - 1] ?? 0,
        avgRows: Math.round((g.totalRows / n) * 10) / 10,
        slowestTrace: g.slowestTrace,
      }
    })
    .sort((a, b) => b.totalMs - a.totalMs)

  const nPlusOnes = [...perTraceSummary.values()]
    .filter((entry) => entry.count >= N_PLUS_ONE_THRESHOLD)
    .sort((a, b) => b.count - a.count || b.totalMs - a.totalMs)
    .slice(0, 8)

  if (options.json) {
    return JSON.stringify(
      {
        window: f.label,
        totalQueries: rows.length,
        queries: ranked.slice(0, limit),
        nPlusOnes,
      },
      null,
      2,
    )
  }
  if (rows.length === 0) return `sql (${f.label}): no db.query spans`

  const totalDbMs = rows.reduce((acc, r) => acc + r.duration_ms, 0)
  const lines = [
    `sql (${f.label}, ${rows.length} queries, total ${fmtMs(totalDbMs)}, showing ${Math.min(limit, ranked.length)}/${ranked.length} by total time):`,
  ]
  for (const q of ranked.slice(0, limit)) {
    lines.push(
      `  n=${q.n}  tot=${fmtMs(q.totalMs)} p95=${fmtMs(q.p95)} max=${fmtMs(q.max)} rows~${q.avgRows}  ${q.summary.slice(0, 88)}  slowest=${shortId(q.slowestTrace)}`,
    )
  }
  if (nPlusOnes.length > 0) {
    lines.push('  potential N+1 (repeated query in one trace):')
    for (const n1 of nPlusOnes) {
      lines.push(
        `    !${n1.count}× (${fmtMs(n1.totalMs)}) ${n1.summary.slice(0, 80)}  trace=${shortId(n1.traceId)}`,
      )
    }
  }
  return lines.join('\n')
}

function formatGroupedAspect(
  db: DatabaseSync,
  aspect: string,
  options: QueryOptions,
  extraLines?: (rows: SpanRow[]) => string[],
): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  const includeIdle = options.includeIdle === true
  const extra = ['aspect = ?']
  const extraParams: SQLInputValue[] = [aspect]
  if (options.minMs) {
    extra.push('duration_ms >= ?')
    extraParams.push(options.minMs)
  }
  if (options.trace) {
    extra.push('trace_id LIKE ?')
    extraParams.push(`${options.trace.toLowerCase()}%`)
  }
  const sw = sinceWhereSpans(f, includeIdle, extra, extraParams)
  const rows = db
    .prepare(`SELECT * FROM spans ${sw.sql} ORDER BY seq DESC`)
    .all(...sw.params) as unknown as SpanRow[]

  const groups = new Map<
    string,
    {
      key: string
      durations: number[]
      bytes: number[]
      errors: number
      denied: number
      slowestTrace: string
      slowestMs: number
    }
  >()
  for (const r of rows) {
    const key = r.ws_kind ? `${r.name}(${r.ws_kind})` : r.name
    let g = groups.get(key)
    if (!g) {
      g = {
        key,
        durations: [],
        bytes: [],
        errors: 0,
        denied: 0,
        slowestTrace: r.trace_id,
        slowestMs: r.duration_ms,
      }
      groups.set(key, g)
    }
    g.durations.push(r.duration_ms)
    if (r.bytes > 0) g.bytes.push(r.bytes)
    if (r.is_error) g.errors += 1
    if (r.allowed === 0) g.denied += 1
    if (r.duration_ms > g.slowestMs) {
      g.slowestMs = r.duration_ms
      g.slowestTrace = r.trace_id
    }
  }

  const ranked = [...groups.values()]
    .map((g) => {
      g.durations.sort((a, b) => a - b)
      g.bytes.sort((a, b) => a - b)
      const n = g.durations.length
      return {
        name: g.key,
        n,
        p50: percentile(g.durations, 50),
        p95: percentile(g.durations, 95),
        max: g.durations[n - 1] ?? 0,
        bytesP95: g.bytes.length > 0 ? percentile(g.bytes, 95) : 0,
        errors: g.errors,
        denied: g.denied,
        slowestTrace: g.slowestTrace,
      }
    })
    .sort((a, b) => b.p95 - a.p95 || b.n - a.n)

  if (options.json) {
    return JSON.stringify(
      { window: f.label, aspect, totalSpans: rows.length, spans: ranked.slice(0, limit) },
      null,
      2,
    )
  }

  const lines: string[] = [
    `${aspect} (${f.label}, ${rows.length} spans${includeIdle ? ' incl. idle' : ''}):`,
  ]
  if (rows.length === 0) {
    lines.push('  (no spans)')
  } else {
    for (const r of ranked.slice(0, limit)) {
      const extras: string[] = []
      if (r.bytesP95 > 0) extras.push(`p95=${fmtBytes(r.bytesP95)}`)
      if (r.denied > 0) extras.push(`denied=${r.denied}`)
      if (r.errors > 0) extras.push(`err=${r.errors}`)
      const suffix = extras.length > 0 ? `  [${extras.join(', ')}]` : ''
      lines.push(
        `  ${r.name}  n=${r.n}  p50=${fmtMs(r.p50)} p95=${fmtMs(r.p95)} max=${fmtMs(r.max)}${suffix}  slowest=${shortId(r.slowestTrace)}`,
      )
    }
  }
  if (extraLines) {
    lines.push(...extraLines(rows))
  }
  return lines.join('\n')
}

function formatAuth(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  return formatGroupedAspect(db, 'auth', options, (rows) => {
    const out: string[] = []
    const denials = rows.filter((r) => r.allowed === 0).slice(0, limit)
    if (denials.length > 0) {
      out.push('  denials (allowed=false):')
      for (const d of denials) {
        const attrs = safeJsonObj(d.attrs_json)
        const target =
          String(attrs.folder ?? attrs.document ?? attrs.object ?? d.document_id ?? '')
        out.push(
          `    ${shortId(d.trace_id)}  ${d.name}  target=${target || '-'}  ${fmtMs(d.duration_ms)}`,
        )
      }
    }
    const lw = sinceWhereLogs(f, ["target IN ('session', 'audit')"])
    const sessionLogs = db
      .prepare(`SELECT * FROM logs ${lw.sql} ORDER BY seq DESC LIMIT ?`)
      .all(...lw.params, Math.min(limit, 8)) as unknown as LogRow[]
    if (sessionLogs.length > 0) {
      out.push('  recent session/audit events:')
      for (const l of sessionLogs) {
        const tr = l.trace_id ? ` trace=${shortId(l.trace_id)}` : ''
        out.push(
          `    [${l.severity} ${l.target}] ${l.body.slice(0, 120)}${tr}`,
        )
      }
    }
    return out
  })
}

function formatPlugins(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  return formatGroupedAspect(db, 'plugins', options, () => {
    const lw = sinceWhereLogs(f, ["target = 'planrs::plugin'"])
    const logs = db
      .prepare(`SELECT * FROM logs ${lw.sql} ORDER BY seq DESC LIMIT ?`)
      .all(...lw.params, limit) as unknown as LogRow[]
    if (logs.length === 0) return []
    const out = ['  plugin logs (planrs::plugin):']
    for (const l of logs) {
      const attrs = safeJsonObj(l.attrs_json)
      const plugin = attrs.plugin ? ` plugin=${String(attrs.plugin)}` : ''
      const source = attrs.source ? ` src=${String(attrs.source)}` : ''
      out.push(
        `    [${l.severity}]${plugin}${source} ${l.body.slice(0, 120)}`,
      )
    }
    return out
  })
}

function formatAudit(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 20
  const lw = sinceWhereLogs(f, ["target = 'audit'"])
  const rows = db
    .prepare(`SELECT * FROM logs ${lw.sql} ORDER BY seq DESC LIMIT ?`)
    .all(...lw.params, limit) as unknown as LogRow[]
  if (options.json) return JSON.stringify({ window: f.label, audit: rows }, null, 2)
  if (rows.length === 0) return `audit (${f.label}): no audit events`
  const lines = [`audit (${f.label}, showing ${rows.length} newest):`]
  for (const r of rows.reverse()) {
    const attrs = compactAttrPairs(safeJsonObj(r.attrs_json), false)
    const tr = r.trace_id ? ` trace=${shortId(r.trace_id)}` : ''
    lines.push(
      `  #${r.seq} [${r.severity}] ${r.body.slice(0, 100)}${attrs ? ` (${attrs})` : ''}${tr}`,
    )
  }
  return lines.join('\n')
}

function formatFrontend(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  return formatGroupedAspect(db, 'frontend', options, (rows) => {
    const out: string[] = []
    const loafs = rows
      .filter((r) => r.name === 'browser.loaf')
      .sort((a, b) => b.duration_ms - a.duration_ms)
      .slice(0, 5)
    if (loafs.length > 0) {
      out.push('  heaviest long animation frames:')
      for (const l of loafs) {
        const attrs = safeJsonObj(l.attrs_json)
        const script = String(attrs['loaf.top_script'] ?? '-')
        const style = attrs['loaf.style_ms'] ?? attrs['loaf.style_layout_ms']
        const layout = attrs['loaf.layout_ms']
        const parts = [`${fmtMs(l.duration_ms)}`]
        if (style !== undefined) parts.push(`style=${fmtMs(Number(style))}`)
        if (layout !== undefined) parts.push(`layout=${fmtMs(Number(layout))}`)
        out.push(`    ${parts.join(' ')}  script=${script}`)
      }
    }
    const lw = sinceWhereLogs(f, ["source = 'browser'"])
    const browserLogs = db
      .prepare(`SELECT * FROM logs ${lw.sql} ORDER BY seq DESC LIMIT ?`)
      .all(...lw.params, limit) as unknown as LogRow[]
    if (browserLogs.length > 0) {
      out.push('  browser console/error events:')
      for (const l of browserLogs) {
        const tr = l.trace_id ? ` trace=${shortId(l.trace_id)}` : ''
        out.push(`    [${l.severity} ${l.target}] ${l.body.slice(0, 140)}${tr}`)
      }
    }
    const plain = scanPlainLogErrors(
      { vite: options.previewLogs?.vite, shot: options.previewLogs?.shot },
      f.minTsUs,
    )
    if (plain.length > 0) {
      out.push('  vite/shot log errors:')
      for (const p of plain.slice(0, 5)) {
        out.push(`    [${p.source}.log] ${p.line.slice(0, 140)}`)
      }
    }
    return out
  })
}

function formatTracesList(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 15
  const includeIdle = options.includeIdle === true
  const tw = sinceWhereTraces(f, includeIdle)
  const extra: string[] = []
  const params: SQLInputValue[] = [...tw.params]
  if (options.route) {
    extra.push('route LIKE ?')
    params.push(`%${options.route}%`)
  }
  if (options.aspect) {
    extra.push('aspect = ?')
    params.push(options.aspect)
  }
  if (options.minMs) {
    extra.push('duration_ms >= ?')
    params.push(options.minMs)
  }
  if (options.status === '5xx') {
    extra.push('http_status >= 500')
  } else if (options.status === '4xx') {
    extra.push('http_status >= 400 AND http_status < 500')
  } else if (options.status === 'err') {
    extra.push('(has_error = 1 OR http_status >= 400)')
  } else if (options.status && /^\d{3}$/.test(options.status)) {
    extra.push('http_status = ?')
    params.push(Number(options.status))
  }
  if (options.span) {
    extra.push(
      'trace_id IN (SELECT DISTINCT trace_id FROM spans WHERE name LIKE ?)',
    )
    params.push(`%${options.span}%`)
  }

  const where =
    extra.length > 0
      ? tw.sql
        ? `${tw.sql} AND ${extra.join(' AND ')}`
        : `WHERE ${extra.join(' AND ')}`
      : tw.sql

  const total = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM traces ${where}`)
      .get(...params) as { n: number }
  ).n
  const rows = db
    .prepare(`SELECT * FROM traces ${where} ORDER BY last_seq DESC LIMIT ?`)
    .all(...params, limit) as unknown as TraceRow[]

  if (options.json) {
    return JSON.stringify({ window: f.label, total, traces: rows }, null, 2)
  }
  if (rows.length === 0) return `traces (${f.label}): none`

  const lines = [
    `traces (${f.label}, showing ${rows.length}/${total}${total > rows.length ? '; narrow with --since/--route/--min-ms/--status' : ''}):`,
  ]
  for (const t of rows) {
    const status = t.http_status
      ? ` ${t.http_status}`
      : t.has_error
        ? ' ERR'
        : ''
    const n1 = t.max_dup_sql >= N_PLUS_ONE_THRESHOLD ? ` [!N+1:${t.max_dup_sql}×]` : ''
    const dbPart = t.db_count > 0 ? ` db=${t.db_count}(${fmtMs(t.db_ms)})` : ''
    const crdtPart = t.crdt_ms > 0 ? ` crdt=${fmtMs(t.crdt_ms)}` : ''
    lines.push(
      `  ${shortId(t.trace_id)}  ${fmtMs(t.duration_ms).padStart(7)}  ${buildTraceLabel(t)}${status}  spans=${t.span_count}${dbPart}${crdtPart}${n1}`,
    )
  }
  return lines.join('\n')
}

function formatLogsList(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 25
  const extra: string[] = []
  const params: SQLInputValue[] = []

  const minSev = severityMinNum(options.level)
  if (minSev > 0) {
    extra.push('l.severity_num >= ?')
    params.push(minSev)
  }
  if (options.trace) {
    extra.push('l.trace_id LIKE ?')
    params.push(`${options.trace.toLowerCase()}%`)
  }
  if (options.target) {
    extra.push('l.target LIKE ?')
    params.push(`%${options.target}%`)
  }
  if (options.source) {
    extra.push('l.source = ?')
    params.push(options.source)
  }
  if (f.minSeq > 0) {
    extra.push('l.seq > ?')
    params.push(f.minSeq)
  }
  if (f.minTsUs > 0) {
    extra.push('l.ts_us >= ?')
    params.push(f.minTsUs)
  }

  let rows: LogRow[]
  if (options.grep) {
    const ftsQuery = `"${options.grep.replaceAll('"', '""')}"`
    const where = extra.length > 0 ? `AND ${extra.join(' AND ')}` : ''
    rows = db
      .prepare(`
        SELECT l.* FROM logs l
        JOIN logs_fts f ON f.rowid = l.seq
        WHERE logs_fts MATCH ? ${where}
        ORDER BY l.seq DESC LIMIT ?
      `)
      .all(ftsQuery, ...params, limit) as unknown as LogRow[]
  } else {
    const where = extra.length > 0 ? `WHERE ${extra.join(' AND ')}` : ''
    rows = db
      .prepare(`SELECT l.* FROM logs l ${where} ORDER BY l.seq DESC LIMIT ?`)
      .all(...params, limit) as unknown as LogRow[]
  }

  if (options.json) return JSON.stringify({ window: f.label, logs: rows }, null, 2)
  if (rows.length === 0) return `logs (${f.label}): none`

  const lines = [`logs (${f.label}, showing ${rows.length} newest):`]
  for (const l of rows.reverse()) {
    const tr = l.trace_id ? ` trace=${shortId(l.trace_id)}` : ''
    lines.push(
      `  #${l.seq} [${l.severity} ${l.source}/${l.target}] ${l.body.slice(0, 160)}${tr}`,
    )
  }
  return lines.join('\n')
}

function formatMetrics(db: DatabaseSync, options: QueryOptions): string {
  const f = parseSince(options.since)
  const limit = options.limit ?? 20
  const extra: string[] = []
  const params: SQLInputValue[] = []
  if (f.minSeq > 0) {
    extra.push('seq > ?')
    params.push(f.minSeq)
  }
  if (f.minTsUs > 0) {
    extra.push('ts_us >= ?')
    params.push(f.minTsUs)
  }
  const where = extra.length > 0 ? `WHERE ${extra.join(' AND ')}` : ''
  const rows = db
    .prepare(`
      SELECT name, unit, COUNT(*) AS n, MIN(value) AS min_v, MAX(value) AS max_v,
             AVG(value) AS avg_v
      FROM metrics ${where}
      GROUP BY name, unit
      ORDER BY n DESC LIMIT ?
    `)
    .all(...params, limit) as Array<{
    name: string
    unit: string
    n: number
    min_v: number
    max_v: number
    avg_v: number
  }>
  if (options.json) return JSON.stringify({ window: f.label, metrics: rows }, null, 2)
  if (rows.length === 0) return `metrics (${f.label}): none`
  const lines = [`metrics (${f.label}, ${rows.length} series):`]
  for (const m of rows) {
    const u = m.unit ? ` ${m.unit}` : ''
    lines.push(
      `  ${m.name}  n=${m.n}  min=${m.min_v.toFixed(2)}${u} avg=${m.avg_v.toFixed(2)}${u} max=${m.max_v.toFixed(2)}${u}`,
    )
  }
  return lines.join('\n')
}

export function formatAspect(
  db: DatabaseSync,
  aspect: AspectQuery,
  options: QueryOptions,
): string {
  switch (aspect) {
    case 'digest':
      return formatDigest(db, options)
    case 'errors':
      return formatErrors(db, options)
    case 'http':
      return formatHttp(db, options)
    case 'sql':
      return formatSql(db, options)
    case 'auth':
      return formatAuth(db, options)
    case 'ws':
      return formatGroupedAspect(db, 'ws', options)
    case 'crdt':
      return formatGroupedAspect(db, 'crdt', options)
    case 'cache':
      return formatGroupedAspect(db, 'cache', options)
    case 'automation':
      return formatGroupedAspect(db, 'automation', options)
    case 'plugins':
      return formatPlugins(db, options)
    case 'audit':
      return formatAudit(db, options)
    case 'frontend':
      return formatFrontend(db, options)
    case 'traces':
      return formatTracesList(db, options)
    case 'logs':
      return formatLogsList(db, options)
    case 'metrics':
      return formatMetrics(db, options)
  }
}

function safeJsonObj(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function compactAttrPairs(
  attrs: Record<string, unknown>,
  raw: boolean,
): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(attrs)) {
    if (!raw && BOILERPLATE_ATTRS.has(k)) continue
    if (!raw && (k === 'db.statement' || k === 'url.path')) continue
    if (v === '' || v === null || v === undefined) continue
    const str =
      typeof v === 'string'
        ? v.length > 60 && !raw
          ? `${v.slice(0, 57)}…`
          : v
        : JSON.stringify(v)
    parts.push(`${k}=${str}`)
    if (!raw && parts.length >= 5) break
  }
  return parts.join(' ')
}

/** Merge overlapping [start, end] intervals to compute accurate self-time. */
function mergedIntervalDurationMs(
  intervals: Array<[number, number]>,
  parentStart: number,
  parentEnd: number,
): number {
  if (intervals.length === 0) return 0
  const clamped = intervals
    .map(([s, e]): [number, number] => [
      Math.max(parentStart, s),
      Math.min(parentEnd, e),
    ])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0])
  if (clamped.length === 0) return 0
  let totalUs = 0
  let curS = clamped[0][0]
  let curE = clamped[0][1]
  for (let i = 1; i < clamped.length; i += 1) {
    const [s, e] = clamped[i]
    if (s <= curE) {
      if (e > curE) curE = e
    } else {
      totalUs += curE - curS
      curS = s
      curE = e
    }
  }
  totalUs += curE - curS
  return totalUs / 1_000
}

/** L2: Folded waterfall for one trace_id prefix with self-time, critical path, and inline logs. */
export function formatTrace(
  db: DatabaseSync,
  tracePrefix: string,
  options: QueryOptions = {},
): string {
  const prefix = tracePrefix.trim().toLowerCase()
  if (!prefix) throw new Error('trace id or prefix is required')

  const matches = db
    .prepare('SELECT trace_id FROM traces WHERE trace_id LIKE ? ORDER BY last_seq DESC LIMIT 5')
    .all(`${prefix}%`) as Array<{ trace_id: string }>

  if (matches.length === 0) {
    return `trace ${prefix}: not found`
  }
  if (matches.length > 1 && matches[0].trace_id !== prefix) {
    return `trace prefix '${prefix}' is ambiguous (${matches.map((m) => m.trace_id).join(', ')}); pass more hex characters`
  }

  const traceId = matches[0].trace_id
  const traceRow = db
    .prepare('SELECT * FROM traces WHERE trace_id = ?')
    .get(traceId) as unknown as TraceRow
  const spans = db
    .prepare(
      'SELECT * FROM spans WHERE trace_id = ? ORDER BY start_us ASC, seq ASC',
    )
    .all(traceId) as unknown as SpanRow[]
  const logs = db
    .prepare(
      'SELECT * FROM logs WHERE trace_id = ? ORDER BY ts_us ASC, seq ASC',
    )
    .all(traceId) as unknown as LogRow[]

  if (options.json) {
    return JSON.stringify({ trace: traceRow, spans, logs }, null, 2)
  }

  const byId = new Map<string, SpanRow>()
  const children = new Map<string, SpanRow[]>()
  for (const s of spans) {
    byId.set(s.span_id, s)
  }
  const roots: SpanRow[] = []
  for (const s of spans) {
    if (s.parent_span_id && byId.has(s.parent_span_id)) {
      const list = children.get(s.parent_span_id) ?? []
      list.push(s)
      children.set(s.parent_span_id, list)
    } else {
      roots.push(s)
    }
  }

  // Mark critical path: root + heaviest direct child recursively.
  const critical = new Set<string>()
  const markCritical = (node: SpanRow): void => {
    critical.add(node.span_id)
    const kids = children.get(node.span_id) ?? []
    if (kids.length === 0) return
    let heaviest = kids[0]
    for (const k of kids) {
      if (k.duration_ms > heaviest.duration_ms) heaviest = k
    }
    if (heaviest.duration_ms > 0) markCritical(heaviest)
  }
  if (roots.length > 0) {
    let mainRoot = roots[0]
    for (const r of roots) {
      if (r.duration_ms > mainRoot.duration_ms) mainRoot = r
    }
    markCritical(mainRoot)
  }

  const traceStartUs = traceRow.start_us
  const logsBySpan = new Map<string, LogRow[]>()
  const orphanLogs: LogRow[] = []
  for (const l of logs) {
    if (!options.allLogs && l.severity_num < 13) continue
    if (l.span_id && byId.has(l.span_id)) {
      const list = logsBySpan.get(l.span_id) ?? []
      list.push(l)
      logsBySpan.set(l.span_id, list)
    } else {
      orphanLogs.push(l)
    }
  }

  const statusPart = traceRow.http_status
    ? ` status=${traceRow.http_status}`
    : traceRow.has_error
      ? ' status=ERROR'
      : ''
  const lines: string[] = [
    `trace ${traceId}  total=${fmtMs(traceRow.duration_ms)}  spans=${traceRow.span_count}  db=${traceRow.db_count}(${fmtMs(traceRow.db_ms)})  logs=${logs.length}${statusPart}`,
  ]

  const spanHeadline = (s: SpanRow): string => {
    if (s.name === 'http.server.request') {
      return `${s.name} ${s.http_method} ${s.http_route}`
    }
    if (s.name === 'graphql.request' && s.graphql_op) {
      return `${s.name} op=${s.graphql_op}`
    }
    if (s.name === 'db.query' && s.db_summary) {
      return `${s.name} [${s.db_summary.slice(0, 72)}]`
    }
    if (s.ws_kind) {
      return `${s.name}(${s.ws_kind})`
    }
    return s.name
  }

  const hasErrorOrLogs = (s: SpanRow): boolean => {
    if (s.is_error || (logsBySpan.get(s.span_id)?.length ?? 0) > 0) return true
    for (const k of children.get(s.span_id) ?? []) {
      if (hasErrorOrLogs(k)) return true
    }
    return false
  }

  const subtreeShapeCache = new Map<string, string>()
  const subtreeShape = (s: SpanRow): string => {
    const cached = subtreeShapeCache.get(s.span_id)
    if (cached !== undefined) return cached
    const base = `${s.name}|${s.db_summary}|${s.ws_kind}|${s.http_route}`
    const kids = children.get(s.span_id) ?? []
    const shape =
      kids.length === 0
        ? base
        : `${base}(${kids.map((k) => subtreeShape(k)).join(',')})`
    subtreeShapeCache.set(s.span_id, shape)
    return shape
  }

  const collectSubtreeStats = (
    s: SpanRow,
  ): { rows: number; denied: number; dbCount: number } => {
    let rows = s.db_rows
    let denied = s.allowed === 0 ? 1 : 0
    let dbCount = s.name === 'db.query' ? 1 : 0
    for (const k of children.get(s.span_id) ?? []) {
      const sub = collectSubtreeStats(k)
      rows += sub.rows
      denied += sub.denied
      dbCount += sub.dbCount
    }
    return { rows, denied, dbCount }
  }

  const summarizeSubtreeChain = (s: SpanRow): string => {
    const chain: string[] = [spanHeadline(s)]
    let cur = s
    while (chain.length < 4) {
      const kids = children.get(cur.span_id) ?? []
      if (kids.length !== 1) break
      cur = kids[0]
      chain.push(spanHeadline(cur))
    }
    return chain.join(' -> ')
  }

  const foldKey = (s: SpanRow): string => {
    if (options.raw || hasErrorOrLogs(s)) return s.span_id
    return subtreeShape(s)
  }

  const renderList = (nodes: SpanRow[], depth: number): void => {
    const indent = '  '.repeat(depth)
    // Group sibling spans with identical error-free subtree shapes to compress
    // repetitive loops / N+1 patterns (e.g. batch CRDT & ReBAC checks).
    const groups: Array<{ key: string; items: SpanRow[] }> = []
    const byKey = new Map<string, { key: string; items: SpanRow[] }>()
    for (const node of nodes) {
      const k = foldKey(node)
      const existing = byKey.get(k)
      if (existing) {
        existing.items.push(node)
      } else {
        const g = { key: k, items: [node] }
        byKey.set(k, g)
        groups.push(g)
      }
    }

    for (const g of groups) {
      if (g.items.length >= 2) {
        const first = g.items[0]
        const offsetMs = Math.max(0, (first.start_us - traceStartUs) / 1_000)
        const totalMs = g.items.reduce((a, b) => a + b.duration_ms, 0)
        const maxMs = Math.max(...g.items.map((x) => x.duration_ms))
        let totalRows = 0
        let denied = 0
        let totalDb = 0
        for (const item of g.items) {
          const st = collectSubtreeStats(item)
          totalRows += st.rows
          denied += st.denied
          totalDb += st.dbCount
        }
        const extras: string[] = [
          `total=${fmtMs(totalMs)}`,
          `max=${fmtMs(maxMs)}`,
        ]
        if (totalRows > 0) extras.push(`rows=${totalRows}`)
        if (denied > 0) extras.push(`denied=${denied}/${g.items.length}`)
        if (totalDb >= N_PLUS_ONE_THRESHOLD) {
          extras.push('[!N+1]')
        }
        lines.push(
          `${indent}+${fmtMs(offsetMs)}  ×${g.items.length} ${summarizeSubtreeChain(first)}  ${extras.join(' ')}`,
        )
        continue
      }

      const s = g.items[0]
      const offsetMs = Math.max(0, (s.start_us - traceStartUs) / 1_000)
      const kids = children.get(s.span_id) ?? []
      const childMs = mergedIntervalDurationMs(
        kids.map((k) => [k.start_us, k.end_us]),
        s.start_us,
        s.end_us,
      )
      const selfMs = Math.max(0, s.duration_ms - childMs)
      const star = critical.has(s.span_id) ? '*' : ' '
      const attrs = safeJsonObj(s.attrs_json)
      const details: string[] = []
      if (s.http_status) details.push(`status=${s.http_status}`)
      if (s.graphql_errors > 0) details.push(`gql_err=${s.graphql_errors}`)
      if (s.db_rows > 0) details.push(`rows=${s.db_rows}`)
      if (s.allowed !== null) details.push(`allowed=${s.allowed === 1}`)
      if (s.bytes > 0) details.push(`bytes=${fmtBytes(s.bytes)}`)
      if (s.is_error) details.push('ERROR')
      if (options.raw) {
        const extraAttr = compactAttrPairs(attrs, true)
        if (extraAttr) details.push(extraAttr)
      }
      const timing =
        kids.length > 0
          ? `${fmtMs(s.duration_ms)} (self ${fmtMs(selfMs)})`
          : fmtMs(s.duration_ms)
      const suffix = details.length > 0 ? `  ${details.join(' ')}` : ''
      lines.push(
        `${indent}+${fmtMs(offsetMs)} ${star}${spanHeadline(s)}  ${timing}${suffix}  [${shortId(s.span_id)}]`,
      )

      for (const l of logsBySpan.get(s.span_id) ?? []) {
        const logOff = Math.max(0, (l.ts_us - traceStartUs) / 1_000)
        lines.push(
          `${indent}  [${l.severity} +${fmtMs(logOff)} ${l.target}] ${l.body.slice(0, 140)}`,
        )
      }

      if (kids.length > 0) {
        renderList(kids, depth + 1)
      }
    }
  }

  renderList(roots, 0)
  for (const l of orphanLogs) {
    const logOff = Math.max(0, (l.ts_us - traceStartUs) / 1_000)
    lines.push(
      `[${l.severity} +${fmtMs(logOff)} ${l.source}/${l.target}] ${l.body.slice(0, 140)}`,
    )
  }
  return lines.join('\n')
}

/** L3: Full raw attributes, SQL statement, and events for a single span prefix. */
export function formatSpan(
  db: DatabaseSync,
  spanPrefix: string,
  options: QueryOptions = {},
): string {
  const prefix = spanPrefix.trim().toLowerCase()
  if (!prefix) throw new Error('span id or prefix is required')
  const matches = db
    .prepare('SELECT * FROM spans WHERE span_id LIKE ? ORDER BY seq DESC LIMIT 5')
    .all(`${prefix}%`) as unknown as SpanRow[]
  if (matches.length === 0) return `span ${prefix}: not found`
  if (matches.length > 1 && matches[0].span_id !== prefix) {
    return `span prefix '${prefix}' is ambiguous (${matches.map((m) => m.span_id).join(', ')})`
  }
  const s = matches[0]
  const attrs = safeJsonObj(s.attrs_json)
  let events: unknown = []
  try {
    events = JSON.parse(s.events_json)
  } catch {
    events = []
  }
  if (options.json) {
    return JSON.stringify({ ...s, attrs, events }, null, 2)
  }
  const lines = [
    `span ${s.span_id} (trace ${s.trace_id}, parent ${s.parent_span_id || 'root'})`,
    `name=${s.name}  aspect=${s.aspect}  service=${s.service}  duration=${fmtMs(s.duration_ms)}  error=${s.is_error === 1}`,
    `attrs: ${JSON.stringify(attrs, null, 2)}`,
  ]
  if (Array.isArray(events) && events.length > 0) {
    lines.push(`events: ${JSON.stringify(events, null, 2)}`)
  }
  return lines.join('\n')
}

/** L3: Strictly read-only, bounded SQLite query escape hatch. */
export function runReadOnlySql(
  db: DatabaseSync,
  sql: string,
  options: QueryOptions = {},
): string {
  const trimmed = sql.trim()
  if (!/^(SELECT|WITH|EXPLAIN)\b/i.test(trimmed)) {
    throw new Error('Only read-only SELECT / WITH / EXPLAIN queries are allowed')
  }
  const maxRows = Math.min(200, Math.max(1, options.limit ?? 50))
  const allRows = db.prepare(trimmed).all() as Array<Record<string, unknown>>
  const truncated = allRows.length > maxRows
  const rows = truncated ? allRows.slice(0, maxRows) : allRows
  if (options.json) {
    return JSON.stringify({ rows, total: allRows.length, truncated }, null, 2)
  }
  if (rows.length === 0) return '(0 rows)'
  const cols = Object.keys(rows[0])
  const lines = [cols.join('\t')]
  for (const row of rows) {
    lines.push(
      cols
        .map((c) => {
          const val = row[c]
          if (val === null || val === undefined) return ''
          const s = typeof val === 'string' ? val : JSON.stringify(val)
          return s.length > 100 ? `${s.slice(0, 97)}…` : s
        })
        .join('\t'),
    )
  }
  if (truncated) {
    lines.push(`… showing ${rows.length}/${allRows.length} rows (use --limit)`)
  }
  return lines.join('\n')
}

interface BaselineSnapshot {
  window: string
  routes: Record<string, { n: number; p50: number; p95: number; sqlPerReq: number }>
  spans: Record<string, { n: number; p50: number; p95: number }>
  sql: Record<string, { n: number; totalMs: number; p95: number }>
}

function buildBaselineSnapshot(
  db: DatabaseSync,
  options: QueryOptions,
): BaselineSnapshot {
  const f = parseSince(options.since)
  const tw = sinceWhereTraces(f, false)
  const traces = db
    .prepare(`SELECT * FROM traces ${tw.sql}`)
    .all(...tw.params) as unknown as TraceRow[]

  const routeMap = new Map<string, { durs: number[]; dbCount: number }>()
  for (const t of traces) {
    if (!t.route) continue
    const label = buildTraceLabel(t)
    const cur = routeMap.get(label) ?? { durs: [], dbCount: 0 }
    cur.durs.push(t.duration_ms)
    cur.dbCount += t.db_count
    routeMap.set(label, cur)
  }
  const routes: BaselineSnapshot['routes'] = {}
  for (const [label, v] of routeMap) {
    v.durs.sort((a, b) => a - b)
    routes[label] = {
      n: v.durs.length,
      p50: percentile(v.durs, 50),
      p95: percentile(v.durs, 95),
      sqlPerReq: v.dbCount / v.durs.length,
    }
  }

  const sw = sinceWhereSpans(f, false)
  const spansRows = db
    .prepare(`SELECT name, duration_ms, db_summary FROM spans ${sw.sql}`)
    .all(...sw.params) as Array<{
    name: string
    duration_ms: number
    db_summary: string
  }>
  const spanMap = new Map<string, number[]>()
  const sqlMap = new Map<string, number[]>()
  for (const s of spansRows) {
    const arr = spanMap.get(s.name) ?? []
    arr.push(s.duration_ms)
    spanMap.set(s.name, arr)
    if (s.name === 'db.query' && s.db_summary) {
      const sarr = sqlMap.get(s.db_summary) ?? []
      sarr.push(s.duration_ms)
      sqlMap.set(s.db_summary, sarr)
    }
  }

  const spans: BaselineSnapshot['spans'] = {}
  for (const [name, durs] of spanMap) {
    durs.sort((a, b) => a - b)
    spans[name] = {
      n: durs.length,
      p50: percentile(durs, 50),
      p95: percentile(durs, 95),
    }
  }
  const sql: BaselineSnapshot['sql'] = {}
  for (const [summary, durs] of sqlMap) {
    durs.sort((a, b) => a - b)
    sql[summary] = {
      n: durs.length,
      totalMs: durs.reduce((a, b) => a + b, 0),
      p95: percentile(durs, 95),
    }
  }

  return { window: f.label, routes, spans, sql }
}

export function saveBaseline(
  dbPath: string,
  name: string,
  options: QueryOptions,
): string {
  const db = openTelemetryDb(dbPath, { readOnly: false })
  try {
    const snap = buildBaselineSnapshot(db, options)
    db.prepare(`
      INSERT INTO baselines (name, created_us, snapshot_json)
      VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET created_us = excluded.created_us, snapshot_json = excluded.snapshot_json
    `).run(name, Date.now() * 1_000, JSON.stringify(snap))
    return `saved baseline '${name}' (${snap.window}: ${Object.keys(snap.routes).length} routes, ${Object.keys(snap.spans).length} spans, ${Object.keys(snap.sql).length} sql)`
  } finally {
    db.close()
  }
}

function fmtDelta(before: number, after: number): string {
  if (before === 0) return after === 0 ? '0%' : '+new'
  const pct = ((after - before) / before) * 100
  const sign = pct > 0 ? '+' : ''
  return `${sign}${Math.round(pct)}%`
}

export function diffBaseline(
  db: DatabaseSync,
  name: string,
  options: QueryOptions,
): string {
  const row = db
    .prepare('SELECT snapshot_json FROM baselines WHERE name = ?')
    .get(name) as { snapshot_json?: string } | undefined
  if (!row?.snapshot_json) {
    return `baseline '${name}': not found`
  }
  const before = JSON.parse(row.snapshot_json) as BaselineSnapshot
  const after = buildBaselineSnapshot(db, options)

  if (options.json) {
    return JSON.stringify({ baseline: name, before, after }, null, 2)
  }

  const lines: string[] = [`diff vs '${name}' (${after.window}):`]
  const routeKeys = new Set([
    ...Object.keys(before.routes),
    ...Object.keys(after.routes),
  ])
  for (const k of [...routeKeys].slice(0, options.limit ?? 12)) {
    const b = before.routes[k]
    const a = after.routes[k]
    if (b && a) {
      lines.push(
        `  http ${k}  p95 ${fmtMs(b.p95)} -> ${fmtMs(a.p95)} (${fmtDelta(b.p95, a.p95)})  sql/req ${b.sqlPerReq.toFixed(1)} -> ${a.sqlPerReq.toFixed(1)} (${fmtDelta(b.sqlPerReq, a.sqlPerReq)})`,
      )
    } else if (a) {
      lines.push(`  http ${k}  [new] p95=${fmtMs(a.p95)} n=${a.n}`)
    }
  }

  const spanDeltas: Array<{ name: string; b: number; a: number; diff: number }> =
    []
  for (const [k, a] of Object.entries(after.spans)) {
    const b = before.spans[k]
    if (!b) continue
    spanDeltas.push({ name: k, b: b.p95, a: a.p95, diff: Math.abs(a.p95 - b.p95) })
  }
  spanDeltas.sort((x, y) => y.diff - x.diff)
  for (const d of spanDeltas.slice(0, 8)) {
    lines.push(
      `  span ${d.name}  p95 ${fmtMs(d.b)} -> ${fmtMs(d.a)} (${fmtDelta(d.b, d.a)})`,
    )
  }

  const sqlDeltas: Array<{
    summary: string
    bn: number
    an: number
    bt: number
    at: number
  }> = []
  for (const [k, a] of Object.entries(after.sql)) {
    const b = before.sql[k]
    if (!b) continue
    sqlDeltas.push({
      summary: k,
      bn: b.n,
      an: a.n,
      bt: b.totalMs,
      at: a.totalMs,
    })
  }
  sqlDeltas.sort((x, y) => Math.abs(y.at - y.bt) - Math.abs(x.at - x.bt))
  for (const d of sqlDeltas.slice(0, 6)) {
    lines.push(
      `  sql  ${d.summary.slice(0, 64)}  n ${d.bn}->${d.an}  tot ${fmtMs(d.bt)}->${fmtMs(d.at)} (${fmtDelta(d.bt, d.at)})`,
    )
  }

  if (lines.length === 1) lines.push('  (no overlapping routes/spans to diff)')
  return lines.join('\n')
}
