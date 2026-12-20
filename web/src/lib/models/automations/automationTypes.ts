import { type PropertyType, propertyEntry } from '@/lib/models/page/properties'
import type { AutomationTriggerSubscription } from './triggerCatalog'

export type ValueType = PropertyType

export type DslType =
  | {
      type:
        | Exclude<ValueType, 'list' | 'date'>
        | 'time'
        | 'duration'
        | 'any'
        | 'nothing'
    }
  | { type: 'list'; item?: DslType; unordered?: boolean }
  | { type: 'record'; fields: Record<string, DslType> }

interface PluginParam {
  name: string
  type: DslType
  about?: string
}

export interface PluginFunction {
  name: string
  wit_name: string
  kind: 'query' | 'command'
  about?: string
  params: PluginParam[]
  returns: DslType
  fields?: Record<string, string>
}

export interface PluginTrigger {
  name: string
  wit_name: string
  about?: string

  params: PluginParam[]
  payload: DslType
  fields?: Record<string, string>
}

interface CatalogPlugin {
  id: string
  name: string
  summary?: string
  functions: PluginFunction[]

  triggers: PluginTrigger[]
}

export interface PluginCatalog {
  plugins: CatalogPlugin[]
}

export interface Slot {
  name: string

  document?: string

  block?: string
  type?: ValueType
  item_type?: ValueType

  path?: string[]

  typed?: boolean
}

interface ValueSource {
  kind:
    | 'property'
    | 'cell'
    | 'row'
    | 'entry'
    | 'checklist'
    | 'table'
    | 'comments'
    | 'poll'
    | 'poll_field'
    | 'recurring'
    | 'recurring_task'
    | 'recurring_task_field'

  label: string

  block?: string

  fields?: Record<string, string>

  columns?: Record<string, string>
}

export type AutomationHandle =
  | ({ kind: 'property'; source?: ValueSource } & Slot)
  | { kind: 'object'; fields: Record<string, Slot>; source?: ValueSource }
  | {
      kind: 'list'
      block: string

      in_page?: boolean
      fields: Record<string, Slot>
      source?: ValueSource
    }

export type ChangeKind = 'changed' | 'added' | 'removed'

export type ScheduleTrigger = { kind: 'schedule' } & (
  | {
      every_minutes: number
      cron?: undefined
      at?: undefined
      time_zone?: undefined
    }
  | {
      cron: string
      time_zone: string
      every_minutes?: undefined
      at?: undefined
    }
  | {
      at: string
      time_zone: string
      every_minutes?: undefined
      cron?: undefined
    }
)

type AutomationTrigger = { kind: ChangeKind; handle: string } | ScheduleTrigger

interface AutomationWrite {
  kind: 'set' | 'append'
  handle: string

  value: string
}

interface AutomationForEach {
  kind: 'for_each'
  list: string
  item: string
  then: AutomationWrite[]
}

interface AutomationCall {
  kind: 'call'
  value: string
  as?: string
}

export type AutomationAction =
  | AutomationWrite
  | AutomationForEach
  | AutomationCall

export type ConcurrencyPolicy = 'single' | 'parallel' | 'abort_previous'

export function normalizeConcurrencyPolicy(raw: unknown): ConcurrencyPolicy {
  if (raw === 'parallel' || raw === 'abort_previous') return raw
  return 'single'
}

export interface Automation {
  name: string
  enabled: boolean

  concurrency?: ConcurrencyPolicy
  context: Record<string, AutomationHandle>
  when: AutomationTrigger[]

  if: string[]
  then: AutomationAction[]

  rules?: unknown[]

  functions?: unknown[]
}

export function hasRules(automation: Automation): boolean {
  return Array.isArray(automation.rules)
}

export function automationLabels(
  handles: Record<string, AutomationHandle>,
): Record<string, string> {
  const labels: Record<string, string> = {}
  for (const [name, handle] of Object.entries(handles)) {
    if (handle.kind === 'property') {
      if (handle.source?.kind === 'cell' || handle.typed) {
        const base = handle.source?.label?.trim() || 'Column'
        labels[name] = handle.path?.length
          ? [base, ...handle.path].join(' › ')
          : base
      } else {
        labels[name] =
          handle.source?.label?.trim() ||
          [handle.name, ...(handle.path ?? [])].join(' › ')
      }
      continue
    }
    if (handle.source?.label) labels[name] = handle.source.label
    for (const field of Object.keys(handle.fields)) {
      if (field.startsWith('v_col_')) {
        const label = handle.source?.fields?.[field]?.trim()
        labels[field] = label || 'Column'
      }
    }
  }
  return labels
}

interface Location {
  document?: string

  block?: string
  property: string

  path?: string[]

  list?: string
}

interface AutomationAnalysis {
  runs_offline: boolean
  needs_server: boolean
  every_minutes: number | null
  watches: Location[]
  reads: Location[]
  writes: Location[]
  documents: string[]

  lists?: string[]

  trigger_subscriptions?: AutomationTriggerSubscription[]
}

type AutomationPart =
  | { part: 'definition' }
  | { part: 'header' }
  | { part: 'context' | 'trigger' | 'condition' | 'action'; index: number }

export type AutomationProblem = AutomationPart & {
  message: string

  rule?: number

  function?: string

  positions?: { start: number; end: number }

  live?: boolean

  nodeId?: string
}

export interface AutomationReport {
  analysis: AutomationAnalysis | null
  problems: AutomationProblem[]
  listing: string | null

  unread?: 'newer' | 'damaged'
}

export interface EmittedNotification {
  title: string
  body?: string
  recipients?: string[]
  document_id?: string | null
  block_id?: string | null
  property?: string | null
  action_label?: string | null
}

export interface RuleRun {
  rule: number

  skipped?: number
  writes: unknown[]
  notifications?: EmittedNotification[]
}

export type AutomationRun = { automation: string; name: string } & (
  | { result: 'ran'; changed: string[] }
  | { result: 'skipped'; condition: number }
  | { result: 'failed'; message: string }
  | {
      result: 'rules'
      rules: RuleRun[]
      changed: string[]
      notifications?: EmittedNotification[]
    }
)

export interface AutomationServerStatus {
  automation: string

  every_minutes: number | null

  next_run_at: string | null
  last_run_at: string | null
  last_result: unknown

  schedule_error?: string | null

  anchor_at?: string | null

  plugin_triggers?: string[]
}

export type SchedulePreview = { next: string[] } | { error: string }

const VALUE_TYPE_LABELS: Record<ValueType, string> = {
  string: 'text',
  url: 'link',
  reference: 'page',
  user: 'user',
  integer: 'whole number',
  float: 'number',
  boolean: 'boolean',
  date: 'date',
  list: 'list',
  dict: 'dictionary',
  coordinates: 'place',
  color: 'colour',
  enum: 'enum',
}

export function storedValueType(stored: unknown): ValueType {
  return propertyEntry(stored).type
}

export function slotType(slot: Slot): DslType {
  if (!slot.type) return { type: 'any' }
  return slot.type === 'list'
    ? {
        type: 'list',
        ...(slot.item_type
          ? {
              item:
                slot.item_type === 'list'
                  ? { type: 'list' }
                  : valueDslType(slot.item_type),
            }
          : {}),
      }
    : valueDslType(slot.type)
}

function valueDslType(type: Exclude<ValueType, 'list'>): DslType {
  return type === 'date' ? { type: 'time' } : { type }
}

export function handleType(handle: AutomationHandle): DslType {
  if (handle.kind === 'property') return slotType(handle)
  const fields: Record<string, DslType> = {}
  for (const [name, slot] of Object.entries(handle.fields))
    fields[name] = slotType(slot)
  const record: DslType = { type: 'record', fields }
  if (handle.kind !== 'list') return record
  const unordered =
    handle.source?.kind === 'table' ||
    Object.keys(handle.fields).some((key) => key.startsWith('v_col_')) ||
    Object.values(handle.fields).some((slot) => slot.typed === true)
  return unordered
    ? { type: 'list', item: record, unordered: true }
    : { type: 'list', item: record }
}

export function typeLabel(type: DslType): string {
  switch (type.type) {
    case 'any':
      return 'anything'
    case 'nothing':
      return 'nothing'
    case 'record':
      return `{ ${Object.entries(type.fields)
        .map(([name, field]) => `${name}: ${typeLabel(field)}`)
        .join(', ')} }`
    case 'list':
      return `[]${type.item ? typeLabel(type.item) : 'anything'}`
    case 'time':
      return 'date'
    case 'duration':
      return 'duration'
    default:
      return VALUE_TYPE_LABELS[type.type]
  }
}

export function handleSlots(
  handle: AutomationHandle,
): Array<{ field: string | null; slot: Slot }> {
  if (handle.kind === 'list') return []
  if (handle.kind === 'property') {
    const { name, document, block, type, item_type, path, typed } = handle
    return [
      {
        field: null,
        slot: {
          name,
          document,
          ...(block ? { block } : {}),
          type,
          item_type,
          ...(path?.length ? { path } : {}),
          ...(typed ? { typed } : {}),
        },
      },
    ]
  }
  return Object.entries(handle.fields).map(([field, slot]) => ({ field, slot }))
}

function splitPath(path: string): { name: string; field: string | null } {
  const dot = path.indexOf('.')
  return dot < 0
    ? { name: path.trim(), field: null }
    : { name: path.slice(0, dot).trim(), field: path.slice(dot + 1).trim() }
}

export function slotsAt(
  context: Record<string, AutomationHandle>,
  path: string,
): Slot[] {
  const { name, field } = splitPath(path)
  const handle = context[name]
  if (!handle) return []
  return handleSlots(handle)
    .filter((entry) => field === null || entry.field === field)
    .map((entry) => entry.slot)
}

export function usesOtherDocuments(automation: Automation): boolean {
  return Object.values(automation.context ?? {}).some(
    (handle) =>
      (handle.kind === 'list' && !handle.in_page) ||
      handleSlots(handle).some(({ slot }) => !!slot.document),
  )
}

export interface PageVariable {
  key: string
  label: string

  description: string

  path: string[]

  name: string

  preview?: string

  hints?: string[]

  value?: string

  place?: ValuePlace

  drawn?: { value: unknown; key?: string }
  handle: AutomationHandle
}

export interface ValuePlace {
  block: string

  entry?: string

  field?:
    | 'checked'
    | 'label'
    | 'question'
    | 'multiple'
    | 'deadline'
    | 'closed'
    | 'total_votes'
    | 'voter_count'
    | 'voters'
    | 'options'
    | 'id'
    | 'block_id'
    | 'title'
    | 'status'
    | 'assignee'
    | 'next_assignee'
    | 'due_at'
    | 'completed_count'
    | 'last_completed_by'
    | 'last_completed_at'
    | 'schedule'
    | 'schedule_mode'
    | 'rotation_mode'
    | 'pool_mode'
    | 'assignees'
    | 'rotate_after'
    | 'history'

  row?: string

  column?: string
}

const SOURCE_KIND_LABELS: Record<ValueSource['kind'], string> = {
  property: 'Page property',
  cell: 'Table cell',
  row: 'Table row',
  entry: 'Checklist entry',
  checklist: 'Checklist',
  table: 'Table',
  comments: 'Comments',
  poll: 'Poll',
  poll_field: 'Poll field',
  recurring: 'Recurring tasks',
  recurring_task: 'Recurring task',
  recurring_task_field: 'Recurring task field',
}

export function variableDescription(handle: AutomationHandle): string {
  const kind = SOURCE_KIND_LABELS[handle.source?.kind ?? 'property']
  return `${kind} · ${typeLabel(handleType(handle))}`
}

export function variableKey(handle: AutomationHandle): string {
  if (handle.kind === 'list') return `list=${handle.block}`
  return handleSlots(handle)
    .map(
      ({ field, slot }) =>
        `${field ?? ''}=${slot.block ? `#${slot.block}` : (slot.document ?? '')}|${slot.name}${slot.path?.length ? `|${JSON.stringify(slot.path)}` : ''}`,
    )
    .join('&')
}

export interface Diagnostic {
  from: number
  to: number
  severity: 'error' | 'warning'
  message: string
}

export interface Checked {
  type: DslType

  type_name: string

  understood: boolean
  diagnostics: Diagnostic[]
}

export interface Completion {
  label: string
  kind: 'value' | 'field' | 'function' | 'keyword'

  detail: string

  info: string
  insert: string
  from: number
  to: number
}

export interface DslFunction {
  id: string
  name: string
  form: 'call' | 'infix' | 'prefix'
  label: string
  about: string
  params: Array<{ name: string; type: string }>
  returns: string
}

const RHAI_KEYWORDS = new Set([
  'true',
  'false',
  'let',
  'const',
  'if',
  'else',
  'switch',
  'do',
  'while',
  'until',
  'loop',
  'for',
  'in',
  'return',
  'throw',
  'try',
  'catch',
  'break',
  'continue',
  'fn',
  'private',
  'import',
  'export',
  'as',
  'this',
  'Fn',
  'call',
  'curry',
  'type_of',
  'print',
  'debug',
  'eval',
  'is_def_var',
  'is_def_fn',
  'is_shared',
  'var',
  'static',
  'shared',
  'with',
  'is',
  'goto',
  'exit',
  'match',
  'case',
  'public',
  'protected',
  'new',
  'use',
  'module',
  'package',
  'super',
  'spawn',
  'thread',
  'go',
  'sync',
  'async',
  'await',
  'yield',
  'default',
  'void',
  'null',
  'nil',
])

const BINDING_GLOBALS = new Set([
  'now',
  'today',
  'trigger',
  'old',
  'time',
  'global',
])

export const RESERVED = new Set([...RHAI_KEYWORDS, ...BINDING_GLOBALS])

const RHAI_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function isValidRhaiIdentifier(raw: string): boolean {
  return (
    RHAI_IDENTIFIER_RE.test(raw) &&
    !raw.startsWith('__') &&
    !RHAI_KEYWORDS.has(raw)
  )
}

export function isValidRhaiBindingName(raw: string): boolean {
  return isValidRhaiIdentifier(raw) && !BINDING_GLOBALS.has(raw)
}

export function identifierFor(
  label: string,
  taken: readonly string[] = [],
): string {
  const base =
    label
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, '_$1')
      .slice(0, 24)
      .replace(/_+$/, '') || 'value'
  const safe = RESERVED.has(base) ? `${base}_value` : base
  let name = safe
  for (let suffix = 2; taken.includes(name); suffix += 1)
    name = `${safe}_${suffix}`
  return name
}

export function handleNameFor(label: string, taken: readonly string[]): string {
  return identifierFor(label.split('›').at(-1) ?? label, taken)
}

export function parseAutomations(json: string): Array<[string, Automation]> {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  return Object.entries(parsed as Record<string, unknown>)
    .filter((entry): entry is [string, Automation] => {
      const value = entry[1]
      return !!value && typeof value === 'object' && !Array.isArray(value)
    })
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
}

export function locationLabels(
  automation: Automation,
  locations: readonly Location[],

  values?: Record<string, AutomationHandle>,
): string[] {
  const fieldLabel = (handle: AutomationHandle, field: string): string =>
    handle.source?.fields?.[field]?.trim() ||
    (field.startsWith('v_col_') ||
    handle.source?.kind === 'table' ||
    handle.source?.kind === 'row'
      ? 'Column'
      : field)
  return locations.map((location) => {
    for (const handle of Object.values(values ?? automation.context ?? {})) {
      if (handle.kind === 'list') {
        if (
          location.list === undefined ||
          handle.block.trim() !== location.list
        )
          continue
        const label = handle.source?.label ?? handle.block
        if (location.property === '') return label
        const field = Object.entries(handle.fields).find(
          ([, slot]) => slot.name === location.property,
        )?.[0]
        if (field) return `${label} › ${fieldLabel(handle, field)}`
        continue
      }
      for (const { field, slot } of handleSlots(handle)) {
        if (
          location.list !== undefined ||
          slot.name !== location.property ||
          (slot.document ?? undefined) !== location.document ||
          (slot.block?.trim() || undefined) !== location.block ||
          JSON.stringify(slot.path ?? []) !==
            JSON.stringify(location.path ?? [])
        )
          continue
        const label =
          handle.source?.label?.trim() ||
          (handle.source?.kind === 'cell' || slot.typed
            ? 'Column'
            : location.property)
        return field ? `${label} › ${fieldLabel(handle, field)}` : label
      }
    }
    return [location.property, ...(location.path ?? [])].join(' › ')
  })
}

export function describeRun(run: AutomationRun): string | null {
  const name = run.name || 'An automation'
  switch (run.result) {
    case 'ran':
    case 'rules':
      return run.changed.length > 0
        ? `Automation “${name}” changed ${run.changed.join(', ')}`
        : null
    case 'skipped':
      return null
    case 'failed':
      return `Automation “${name}” failed: ${run.message}`
  }
}

export function parseAutomationRuns(json: string): AutomationRun[] {
  try {
    const parsed: unknown = JSON.parse(json)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (run): run is AutomationRun =>
        !!run &&
        typeof run === 'object' &&
        typeof (run as { automation?: unknown }).automation === 'string' &&
        ['ran', 'skipped', 'failed', 'rules'].includes(
          (run as { result?: unknown }).result as string,
        ),
    )
  } catch {
    return []
  }
}

export function partLabel(problem: AutomationProblem): string {
  const rule = problem.rule === undefined ? '' : `Rule ${problem.rule + 1} · `
  switch (problem.part) {
    case 'definition':
      return problem.rule === undefined
        ? 'Automation'
        : `Rule ${problem.rule + 1}`
    case 'header':
      return `${rule}On`
    case 'context':
      return `Value ${problem.index + 1}`
    case 'trigger':
      return `When ${problem.index + 1}`
    case 'condition':
      return `${rule}If ${problem.index + 1}`
    case 'action':
      return `${rule}Then ${problem.index + 1}`
  }
}

export function problemsOf(
  report: AutomationReport | null,
  part: AutomationPart['part'],
  index?: number,
): string[] {
  if (!report) return []
  return report.problems
    .filter(
      (problem) =>
        problem.part === part &&
        (index === undefined ||
          ('index' in problem && problem.index === index)),
    )
    .map((problem) => problem.message)
}
