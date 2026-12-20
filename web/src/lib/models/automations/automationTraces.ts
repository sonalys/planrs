type TraceOrigin = 'client' | 'server'

export type TraceTriggerKind =
  | 'change'
  | 'schedule'
  | 'plugin'
  | 'formula'
  | 'poll_deadline'
  | 'recurring_due'
  | 'block_trigger'

export type TraceStatus = 'ran' | 'skipped' | 'failed'

export type TraceStepKind =
  | 'trigger'
  | 'read'
  | 'condition'
  | 'logic_gate'
  | 'transform'
  | 'plugin_query'
  | 'map_list'
  | 'filter_list'
  | 'set'
  | 'append'
  | 'call'
  | 'for_each'
  | 'invoke'
  | 'notify'
  | 'write'

export type TraceStepStatus = 'ok' | 'skipped' | 'error'

type TraceBranch = 'then' | 'else' | 'true' | 'false' | 'ran' | 'already_ran'

export interface TraceMeta {
  node_id: string
  kind?: string
  label?: string
}

export interface TraceStep {
  index: number
  node_id?: string
  kind: TraceStepKind
  label: string
  status: TraceStepStatus
  branch?: TraceBranch
  started_offset_us: number
  duration_us: number
  input?: unknown
  output?: unknown
  error?: string
}

export interface AutomationTrace {
  v: 1
  run_id: string
  automation_id: string
  origin: TraceOrigin
  trigger_kind: TraceTriggerKind
  status: TraceStatus
  started_at: number
  duration_us: number
  error?: string
  truncated?: boolean
  steps: TraceStep[]
}

export interface AutomationTraceSummary {
  automation_id: string
  last_run_at: number | null
  last_run_errored: boolean
  last_status: TraceStatus | null
  last_error: string | null
  traces: AutomationTrace[]
}

export type ConditionExprNode =
  | { op: 'leaf'; node_id: string; expr: string; label?: string }
  | {
      op: 'and' | 'or'
      node_id: string
      items: ConditionExpr[]
      label?: string
    }
  | { op: 'not'; node_id: string; item: ConditionExpr; label?: string }

export type ConditionExpr = string | ConditionExprNode

const MAX_TRACE_NODE_ID_BYTES = 128
const MAX_TRACE_KIND_BYTES = 64
export const MAX_TRACE_LABEL_BYTES = 256
export const MAX_CONDITION_EXPR_DEPTH = 16
export const MAX_CONDITION_EXPR_ITEMS = 32
export const MAX_CONDITION_EXPR_NODES = 128
const MAX_JS_TIMESTAMP_MS = 8_640_000_000_000_000

const VALID_ORIGINS = new Set<TraceOrigin>(['client', 'server'])
const VALID_TRIGGER_KINDS = new Set<TraceTriggerKind>([
  'change',
  'schedule',
  'plugin',
  'formula',
  'poll_deadline',
  'recurring_due',
  'block_trigger',
])
const VALID_STATUSES = new Set<TraceStatus>(['ran', 'skipped', 'failed'])
const VALID_STEP_KINDS = new Set<TraceStepKind>([
  'trigger',
  'read',
  'condition',
  'logic_gate',
  'transform',
  'plugin_query',
  'map_list',
  'filter_list',
  'set',
  'append',
  'call',
  'for_each',
  'invoke',
  'notify',
  'write',
])
const VALID_STEP_STATUSES = new Set<TraceStepStatus>(['ok', 'skipped', 'error'])
const VALID_BRANCHES = new Set<TraceBranch>([
  'then',
  'else',
  'true',
  'false',
  'ran',
  'already_ran',
])

const encoder = new TextEncoder()

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const clean = value.replaceAll('\0', '')
  if (encoder.encode(clean).length <= maxBytes) return clean
  let out = ''
  let used = 0
  for (const ch of clean) {
    const size = encoder.encode(ch).length
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out
}

export function sanitizeTraceMeta(raw: unknown): TraceMeta | undefined {
  if (!isRecord(raw) || typeof raw.node_id !== 'string') return undefined
  const nodeId = raw.node_id.trim()
  if (
    nodeId === '' ||
    nodeId.includes('\0') ||
    encoder.encode(nodeId).length > MAX_TRACE_NODE_ID_BYTES
  ) {
    return undefined
  }
  const meta: TraceMeta = { node_id: nodeId }
  if (typeof raw.kind === 'string') {
    const kind = truncateUtf8(raw.kind.trim(), MAX_TRACE_KIND_BYTES)
    if (kind !== '') meta.kind = kind
  }
  if (typeof raw.label === 'string') {
    const label = truncateUtf8(raw.label.trim(), MAX_TRACE_LABEL_BYTES)
    if (label !== '') meta.label = label
  }
  return meta
}

export function isConditionExprNode(
  value: unknown,
): value is ConditionExprNode {
  if (!isRecord(value)) return false
  if (typeof value.node_id !== 'string') return false
  if (value.op === 'leaf') return typeof value.expr === 'string'
  if (value.op === 'and' || value.op === 'or') return Array.isArray(value.items)
  if (value.op === 'not') return value.item !== undefined
  return false
}

export function conditionExprXmlValues(expr: ConditionExpr): string[] {
  if (typeof expr === 'string') return [expr]
  if (expr.op === 'leaf') return [expr.expr]
  if (expr.op === 'not') return conditionExprXmlValues(expr.item)
  return expr.items.flatMap(conditionExprXmlValues)
}

function unwrapExpressionInner(xml: string): string {
  const trimmed = xml.trim()
  if (trimmed === '' || trimmed === '<expression v="1"/>') return ''
  const match = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(trimmed)
  return match &&
    !match[1].includes('<expression') &&
    !match[1].includes('</expression>')
    ? match[1].trim()
    : trimmed
}

function flattenConditionInner(expr: ConditionExpr): string {
  if (typeof expr === 'string') return unwrapExpressionInner(expr)
  if (expr.op === 'leaf') return unwrapExpressionInner(expr.expr)
  if (expr.op === 'not') {
    const inner = flattenConditionInner(expr.item)
    return inner === '' ? '' : `!(${inner})`
  }
  const op = expr.op === 'and' ? ' &amp;&amp; ' : ' || '
  const parts = expr.items
    .map((item) => {
      const inner = flattenConditionInner(item)
      if (inner === '') return ''
      const needsParens =
        typeof item !== 'string' &&
        (item.op === 'and' || item.op === 'or') &&
        item.op !== expr.op
      return needsParens ? `(${inner})` : inner
    })
    .filter((part) => part !== '')
  return parts.join(op)
}

export function flattenConditionExprToXml(expr: ConditionExpr): string {
  if (typeof expr === 'string') return expr
  if (expr.op === 'leaf') return expr.expr
  const inner = flattenConditionInner(expr)
  return inner === '' ? '' : `<expression v="1">${inner}</expression>`
}

export function emptyTraceSummary(
  automationId: string,
): AutomationTraceSummary {
  return {
    automation_id: automationId,
    last_run_at: null,
    last_run_errored: false,
    last_status: null,
    last_error: null,
    traces: [],
  }
}

function parseTraceStep(raw: unknown, fallbackIndex: number): TraceStep | null {
  if (!isRecord(raw)) return null
  if (
    typeof raw.kind !== 'string' ||
    !VALID_STEP_KINDS.has(raw.kind as TraceStepKind)
  ) {
    return null
  }
  if (
    typeof raw.status !== 'string' ||
    !VALID_STEP_STATUSES.has(raw.status as TraceStepStatus)
  ) {
    return null
  }
  const step: TraceStep = {
    index:
      typeof raw.index === 'number' && Number.isFinite(raw.index)
        ? raw.index
        : fallbackIndex,
    kind: raw.kind as TraceStepKind,
    label: typeof raw.label === 'string' ? raw.label : '',
    status: raw.status as TraceStepStatus,
    started_offset_us:
      typeof raw.started_offset_us === 'number' &&
      Number.isFinite(raw.started_offset_us) &&
      raw.started_offset_us >= 0
        ? raw.started_offset_us
        : 0,
    duration_us:
      typeof raw.duration_us === 'number' &&
      Number.isFinite(raw.duration_us) &&
      raw.duration_us >= 0
        ? raw.duration_us
        : 0,
  }
  if (typeof raw.node_id === 'string' && raw.node_id !== '') {
    step.node_id = raw.node_id
  }
  if (
    typeof raw.branch === 'string' &&
    VALID_BRANCHES.has(raw.branch as TraceBranch)
  ) {
    step.branch = raw.branch as TraceBranch
  }
  if (Object.hasOwn(raw, 'input') && raw.input !== undefined) {
    step.input = raw.input
  }
  if (Object.hasOwn(raw, 'output') && raw.output !== undefined) {
    step.output = raw.output
  }
  if (typeof raw.error === 'string' && raw.error !== '') {
    step.error = raw.error
  }
  return step
}

function normalizeTimestampMs(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Math.abs(value) > MAX_JS_TIMESTAMP_MS
  ) {
    return null
  }
  return value
}

export function safeIsoTimestamp(ms: number): string {
  const valid = normalizeTimestampMs(ms)
  if (valid === null) return ''
  const date = new Date(valid)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString()
}

function parseAutomationTrace(raw: unknown): AutomationTrace | null {
  if (!isRecord(raw)) return null
  if (raw.v !== 1) return null
  if (typeof raw.run_id !== 'string') return null
  if (
    typeof raw.origin !== 'string' ||
    !VALID_ORIGINS.has(raw.origin as TraceOrigin)
  ) {
    return null
  }
  if (
    typeof raw.trigger_kind !== 'string' ||
    !VALID_TRIGGER_KINDS.has(raw.trigger_kind as TraceTriggerKind)
  ) {
    return null
  }
  if (
    typeof raw.status !== 'string' ||
    !VALID_STATUSES.has(raw.status as TraceStatus)
  ) {
    return null
  }
  const steps: TraceStep[] = Array.isArray(raw.steps)
    ? raw.steps
        .map((step, idx) => parseTraceStep(step, idx))
        .filter((step): step is TraceStep => step !== null)
    : []
  const trace: AutomationTrace = {
    v: 1,
    run_id: raw.run_id,
    automation_id:
      typeof raw.automation_id === 'string' ? raw.automation_id : '',
    origin: raw.origin as TraceOrigin,
    trigger_kind: raw.trigger_kind as TraceTriggerKind,
    status: raw.status as TraceStatus,
    started_at: normalizeTimestampMs(raw.started_at) ?? 0,
    duration_us:
      typeof raw.duration_us === 'number' &&
      Number.isFinite(raw.duration_us) &&
      raw.duration_us >= 0
        ? raw.duration_us
        : 0,
    steps,
  }
  if (typeof raw.error === 'string' && raw.error !== '') {
    trace.error = raw.error
  }
  if (raw.truncated === true) {
    trace.truncated = true
  }
  return trace
}

export function parseAutomationTraces(
  json: string,
): Record<string, AutomationTraceSummary> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return {}
  }
  if (!isRecord(parsed)) return {}
  const out: Record<string, AutomationTraceSummary> = {}
  for (const [automationId, entry] of Object.entries(parsed)) {
    if (!isRecord(entry)) continue
    const traces = Array.isArray(entry.traces)
      ? entry.traces
          .map(parseAutomationTrace)
          .filter((trace): trace is AutomationTrace => trace !== null)
      : []
    const lastRunAt =
      normalizeTimestampMs(entry.last_run_at) ?? traces[0]?.started_at ?? null
    const lastStatus =
      typeof entry.last_status === 'string' &&
      VALID_STATUSES.has(entry.last_status as TraceStatus)
        ? (entry.last_status as TraceStatus)
        : (traces[0]?.status ?? null)
    const lastError =
      typeof entry.last_error === 'string' && entry.last_error !== ''
        ? entry.last_error
        : (traces[0]?.error ?? null)
    const lastRunErrored =
      typeof entry.last_run_errored === 'boolean'
        ? entry.last_run_errored
        : lastStatus === 'failed'
    out[automationId] = {
      automation_id:
        typeof entry.automation_id === 'string' && entry.automation_id !== ''
          ? entry.automation_id
          : automationId,
      last_run_at: lastRunAt,
      last_run_errored: lastRunErrored,
      last_status: lastStatus,
      last_error: lastError,
      traces,
    }
  }
  return out
}

export function formatTraceDuration(durationUs: number): string {
  if (!Number.isFinite(durationUs) || durationUs <= 0) return '0 µs'
  if (durationUs < 1_000) return `${Math.max(1, Math.round(durationUs))} µs`
  const ms = durationUs / 1_000
  if (ms < 10) return `${ms.toFixed(1)} ms`
  if (ms < 1_000) return `${Math.round(ms)} ms`
  const s = ms / 1_000
  return `${s.toFixed(s < 10 ? 2 : 1)} s`
}

export function formatTraceOffset(offsetUs: number): string {
  if (!Number.isFinite(offsetUs) || offsetUs <= 0) return '+0 µs'
  return `+${formatTraceDuration(offsetUs)}`
}
