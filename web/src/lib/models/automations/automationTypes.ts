/**
 * Core automation IR types, handles, slots, plugin catalog contracts,
 * diagnostics, runs, and naming helpers (DR-0062, DR-0063, `FR-AUTO`).
 */

import { type PropertyType, propertyEntry } from '@/lib/models/page/properties'

/** The type of a stored value an automation uses: a property type (FR-PROP). */
export type ValueType = PropertyType

/**
 * The type of an expression, as the DSL's checker knows it (DR-0063): a
 * value type, a list with its items' type, an object with typed fields,
 * nothing (`()`), or anything (not known).
 */
export type DslType =
  | {
      type:
        | Exclude<ValueType, 'list' | 'date'>
        | 'time'
        | 'duration'
        | 'any'
        | 'nothing'
    }
  | { type: 'list'; item?: DslType }
  | { type: 'record'; fields: Record<string, DslType> }

interface PluginParam {
  name: string
  type: DslType
  about?: string
}

/** A plugin's function as automations call it (FR-PLUGIN-071). */
export interface PluginFunction {
  name: string
  wit_name: string
  kind: 'query' | 'command'
  about?: string
  params: PluginParam[]
  returns: DslType
  fields?: Record<string, string>
}

/** A typed trigger event emitted by a plugin's background activity (FR-PLUGIN-090, FR-PLUGIN-099, FR-AUTO-275). */
export interface PluginTrigger {
  name: string
  wit_name: string
  about?: string
  /** Typed input parameters subscribed by automations (FR-PLUGIN-099). */
  params: PluginParam[]
  payload: DslType
  fields?: Record<string, string>
}

interface CatalogPlugin {
  id: string
  name: string
  summary?: string
  functions: PluginFunction[]
  /** Typed triggers emitted by the installation's persistent background activity (FR-PLUGIN-092). */
  triggers: PluginTrigger[]
}

/** What automations may call (FR-PLUGIN-070, FR-AUTO-130). */
export interface PluginCatalog {
  plugins: CatalogPlugin[]
}

/**
 * One stored value: a property of the page or of another document, or a
 * field of a block of the page (DR-0066).
 */
export interface Slot {
  name: string
  /** Another document (a linked page); none for the page itself. */
  document?: string
  /**
   * A block of the page whose field `name` is (DR-0066, DR-0060 stage 3):
   * an entry's `checked` or `label`, or a table row's column cell. Never with
   * `document`; with `path` only for a nested dictionary inside a typed cell.
   */
  block?: string
  type?: ValueType
  item_type?: ValueType
  /**
   * The keys, from the property in, of a value inside dictionaries
   * (DR-0065, FR-AUTO-076): `['owner', 'email']`. None for the property.
   */
  path?: string[]
  /**
   * A table row's cell in `map:fields` (DR-0060 stage 3): stored as a typed
   * property value rather than a bare checklist entry field.
   */
  typed?: boolean
}

/**
 * What the editor picked a variable as, kept with the automation for the
 * editor alone: nothing that checks or runs an automation reads it.
 */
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
  /** How people read it: `Status`, `Tasks › Write spec`. */
  label: string
  /** The block it is of: a table, a checklist, comments, a poll. */
  block?: string
  /** A field's label, by the field's name: a column's name. */
  fields?: Record<string, string>
  /** A table list's field's column, by the field's name (DR-0065). */
  columns?: Record<string, string>
}

/**
 * A variable of an automation: one value (`status`), or an object with
 * named values (`task.checked`, `task.label`).
 */
export type AutomationHandle =
  | ({ kind: 'property'; source?: ValueSource } & Slot)
  | { kind: 'object'; fields: Record<string, Slot>; source?: ValueSource }
  /**
   * A whole checklist or table (DR-0065): a list of objects, its members
   * looked up when it runs; `fields` names each field's property in a
   * member.
   */
  | {
      kind: 'list'
      block: string
      /**
       * Its members are the entry or row blocks inside `block` in the page,
       * each field a field of that block (DR-0066, DR-0060 stage 3); otherwise
       * documents of their own.
       */
      in_page?: boolean
      fields: Record<string, Slot>
      source?: ValueSource
    }

/** How a change fires: any change, or a list or dictionary gaining or losing an item or key. */
export type ChangeKind = 'changed' | 'added' | 'removed'

/**
 * A schedule as the core stores it (DR-0064, FR-AUTO-069): exactly one of
 * an interval, a cron pattern, or a local date and time
 * (`YYYY-MM-DDTHH:MM`); the last two in an IANA time zone.
 */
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
  /** A Rhai expression. */
  value: string
}

/**
 * Writes in each item of a list (DR-0065, FR-AUTO-083): `list` is a list
 * variable or what `filter` keeps of it; `then` writes the item's fields
 * (`task.checked`) or other values, its values reading the item.
 */
interface AutomationForEach {
  kind: 'for_each'
  list: string
  item: string
  then: AutomationWrite[]
}

/**
 * Calls a plugin's command (DR-0073, DR-0095, FR-AUTO-131, FR-AUTO-132):
 * `value` is one call referencing the installation by UUID; the actions after
 * it read its answer by `as`, typed as the command's result.
 */
interface AutomationCall {
  kind: 'call'
  value: string
  as?: string
}

export type AutomationAction =
  | AutomationWrite
  | AutomationForEach
  | AutomationCall

/** Execution parallelism policy for overlapping triggers (`FR-AUTO-274`, DR-0091). */
export type ConcurrencyPolicy = 'single' | 'parallel' | 'abort_previous'

/** Normalizes any persisted or draft concurrency value to a valid policy (`single` default). */
export function normalizeConcurrencyPolicy(raw: unknown): ConcurrencyPolicy {
  if (raw === 'parallel' || raw === 'abort_previous') return raw
  return 'single'
}

export interface Automation {
  name: string
  enabled: boolean
  /** Optional execution parallelism policy (`single` default, `FR-AUTO-274`). */
  concurrency?: ConcurrencyPolicy
  context: Record<string, AutomationHandle>
  when: AutomationTrigger[]
  /** Rhai expressions that must all be `true`. */
  if: string[]
  then: AutomationAction[]
  /**
   * Stored shape 2 (DR-0071, DR-0074): its rules, each expression an
   * expression document. Read beside shape 1, and written by no editor
   * until DR-0074's package P4; the core derives its values and WHEN.
   */
  rules?: unknown[]
  /** Optional named acyclic helper functions for shape 2 (DR-0078). */
  functions?: unknown[]
}

/** Whether `automation` is stored with rules (stored shape 2). */
export function hasRules(automation: Automation): boolean {
  return Array.isArray(automation.rules)
}

/**
 * The names the app knows the values an automation reads by, each
 * generated name to its current name (DR-0074 decision 9, FR-AUTO-225),
 * from the handles the core resolved for them: a property by its name, a
 * list, row, cell, or entry by its label, and a table's column by its
 * current display name (never its column id).
 */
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

/**
 * Where a value is, as the core names it: a property (`document`: none
 * for the page's own), a field of a block of the page (`block`, DR-0066),
 * or the property or field in every member of a list (`list`, DR-0065;
 * with no `property`, what the list holds: its entries got and lost).
 */
interface Location {
  document?: string
  /** A block of the page whose field `property` is (DR-0066). */
  block?: string
  property: string
  /** The keys of a value inside the property (FR-AUTO-076). */
  path?: string[]
  /** The block whose list's members hold the value (DR-0065, DR-0066). */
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
  /** The blocks whose lists it uses (DR-0065). */
  lists?: string[]
  /** The own-page poll block IDs with a `#Poll.deadline` trigger (`DR-0102`, `FR-AUTO-306`). */
  poll_deadlines?: string[]
}

type AutomationPart =
  | { part: 'definition' }
  /** A rule's header (DR-0071), the rule named by `rule`. */
  | { part: 'header' }
  | { part: 'context' | 'trigger' | 'condition' | 'action'; index: number }

export type AutomationProblem = AutomationPart & {
  message: string
  /** The rule it is in, of an automation stored with rules (DR-0071). */
  rule?: number
  /** The helper function it is in, when stored with functions (DR-0078). */
  function?: string
  /** Where in the part's document a run's failure comes from (FR-AUTO-174). */
  positions?: { start: number; end: number }
  /**
   * Shown as the writer builds the automation, not only once a save is
   * tried: it keeps one automation from running another (FR-AUTO-064).
   */
  live?: boolean
  /** Visual canvas node ID when a client-side FlowGraph check targets a specific node (DR-0076). */
  nodeId?: string
}

/** What the core says of an automation without running it (FR-AUTO-004–008). */
export interface AutomationReport {
  analysis: AutomationAnalysis | null
  problems: AutomationProblem[]
  listing: string | null
  /**
   * An automation stored with rules this version does not read: written
   * by a newer version of the app (FR-AUTO-208) or damaged (FR-AUTO-215).
   * It is kept as stored and never runs.
   */
  unread?: 'newer' | 'damaged'
}

/** What one rule of a run came to (DR-0071, FR-AUTO-202). */
export interface RuleRun {
  rule: number
  /** The condition that did not hold; none when it ran. */
  skipped?: number
  writes: unknown[]
}

/** One run the core made (FR-AUTO-015). */

type AutomationRun = { automation: string; name: string } & (
  | { result: 'ran'; changed: string[] }
  | { result: 'skipped'; condition: number }
  | { result: 'failed'; message: string }
  /** An automation stored with rules, by rule (FR-AUTO-202). */
  | { result: 'rules'; rules: RuleRun[]; changed: string[] }
)

/** What the server says of a scheduled automation (FR-AUTO-025, FR-AUTO-069). */
export interface AutomationServerStatus {
  automation: string
  /** Its shortest interval; none when no schedule of it is an interval. */
  every_minutes: number | null
  /** When it runs next; none when no time of its schedules is left. */
  next_run_at: string | null
  last_run_at: string | null
  last_result: unknown
  /** Why the server does not run it (a time zone it does not know). */
  schedule_error?: string | null
  /** When the server learnt it: its intervals count from it (FR-AUTO-068). */
  anchor_at?: string | null
  /** Plugin trigger event names registered for this automation. */
  plugin_triggers?: string[]
}

/**
 * What the server says of a schedule as it is built (FR-AUTO-070): its next
 * times (UTC instants; none left for a date that has passed), or why it
 * cannot read it.
 */
export type SchedulePreview = { next: string[] } | { error: string }

// ---------------------------------------------------------------------------
// Variables and their types
// ---------------------------------------------------------------------------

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
}

/** The type a stored property has, as the page reads it (FR-PROP). */
export function storedValueType(stored: unknown): ValueType {
  return propertyEntry(stored).type
}

/** The type an expression reads a slot as. */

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

/** The type an expression reads one value of `type` as: a date is a time. */
function valueDslType(type: Exclude<ValueType, 'list'>): DslType {
  return type === 'date' ? { type: 'time' } : { type }
}

/** The type an expression reads a variable as. */
export function handleType(handle: AutomationHandle): DslType {
  if (handle.kind === 'property') return slotType(handle)
  const fields: Record<string, DslType> = {}
  for (const [name, slot] of Object.entries(handle.fields))
    fields[name] = slotType(slot)
  const record: DslType = { type: 'record', fields }
  return handle.kind === 'list' ? { type: 'list', item: record } : record
}

/**
 * A type in words, as the checker's messages say it; a list `[]` and its
 * item's, `[]anything` when that is not known (FR-AUTO-100).
 */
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

/**
 * Every value a variable holds, with the field it is; none for a list,
 * whose values are its members', looked up when it runs.
 */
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

/** The variable's name and the field of a path (`status`, `task.checked`). */
function splitPath(path: string): { name: string; field: string | null } {
  const dot = path.indexOf('.')
  return dot < 0
    ? { name: path.trim(), field: null }
    : { name: path.slice(0, dot).trim(), field: path.slice(dot + 1).trim() }
}

/** The values a path names in `context`: every field for an object whole. */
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

/**
 * Whether an automation uses a value of another document: a list of other
 * documents, or a value one names (a checklist of the page is the page's,
 * DR-0066; one of its entries may still point at a page when it runs).
 */
export function usesOtherDocuments(automation: Automation): boolean {
  return Object.values(automation.context ?? {}).some(
    (handle) =>
      (handle.kind === 'list' && !handle.in_page) ||
      handleSlots(handle).some(({ slot }) => !!slot.document),
  )
}

/**
 * A variable of the open page an automation may use (FR-AUTO-040): what it
 * is, and the handle the automation keeps for it.
 */
export interface PageVariable {
  /** Where it is, to tell two apart. */
  key: string
  label: string
  /** One line for a picker: `Checklist entry · { checked, label }`. */
  description: string
  /**
   * Where a picker finds it, from the top down: `['Properties']`,
   * `['Tasks', 'Write spec']` (a table, then its row).
   */
  path: string[]
  /** What it is called there: `Status`, `Whole row`, a column's name. */
  name: string
  /**
   * A short look at what it holds, to tell it apart while picking; never
   * kept with the automation (FR-AUTO-054).
   */
  preview?: string
  /** The same for each step of `path`. */
  hints?: string[]
  /**
   * What a single value holds now, as a look of at most 40 characters
   * (FR-AUTO-054, FR-AUTO-093); none for a value that holds more.
   */
  value?: string
  /**
   * The checklist or table of the page it lies in, and where in it, for
   * the picker to draw that block with it marked (FR-AUTO-098); never kept
   * with the automation.
   */
  place?: ValuePlace
  /**
   * Its value as stored, for the picker to draw as the page's property
   * table does (FR-AUTO-099): the value itself, or, for a value inside a
   * dictionary, the dictionary holding it and its key; never kept with the
   * automation.
   */
  drawn?: { value: unknown; key?: string }
  handle: AutomationHandle
}

/** Where a value lies in a checklist, table, comments, or poll block of the page (FR-AUTO-098, DR-0102). */
export interface ValuePlace {
  /** The block of the page. */
  block: string
  /** An entry, as its checklist's preview names it: its block, or its document. */
  entry?: string
  /** One of the entry's or poll's fields (`checked`, `label`, `closed`, `question`, …). */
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
  /** A row, by its block id. */
  row?: string
  /** One of the row's cells, by its column. */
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
}

/** The line a picker shows under a variable's label. */
export function variableDescription(handle: AutomationHandle): string {
  const kind = SOURCE_KIND_LABELS[handle.source?.kind ?? 'property']
  return `${kind} · ${typeLabel(handleType(handle))}`
}

/**
 * Where a variable's values are, to tell two variables apart: a field of a
 * block of the page (`#block`, DR-0066) is not the property of that name.
 */
export function variableKey(handle: AutomationHandle): string {
  if (handle.kind === 'list') return `list=${handle.block}`
  return handleSlots(handle)
    .map(
      ({ field, slot }) =>
        `${field ?? ''}=${slot.block ? `#${slot.block}` : (slot.document ?? '')}|${slot.name}${slot.path?.length ? `|${JSON.stringify(slot.path)}` : ''}`,
    )
    .join('&')
}

// ---------------------------------------------------------------------------
// The language service's answers (DR-0063)
// ---------------------------------------------------------------------------

/** Something the checker says of a part of an expression, by UTF-16 offsets. */
export interface Diagnostic {
  from: number
  to: number
  severity: 'error' | 'warning'
  message: string
}

/** What the checker found of an expression (FR-AUTO-047). */
export interface Checked {
  type: DslType
  /** The type in words: "a boolean", "a whole number". */
  type_name: string
  /** Whether the checker read all of it; Rhai beyond it is not typed. */
  understood: boolean
  diagnostics: Diagnostic[]
}

/** One thing that can be written at a cursor (FR-AUTO-048). */
export interface Completion {
  label: string
  kind: 'value' | 'field' | 'function' | 'keyword'
  /** Its types in a line: `text → a boolean`. */
  detail: string
  /** One sentence on what it does. */
  info: string
  insert: string
  from: number
  to: number
}

/** One function or operator of the DSL: `[types in] → name → [type out]`. */
export interface DslFunction {
  id: string
  name: string
  form: 'call' | 'infix' | 'prefix'
  label: string
  about: string
  params: Array<{ name: string; type: string }>
  returns: string
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const RESERVED = new Set([
  'now',
  'today',
  'trigger',
  'old',
  'time',
  'true',
  'false',
  'if',
  'else',
  'in',
  'fn',
  'let',
  'const',
  'for',
  'while',
  'loop',
  'do',
  'until',
  'switch',
  'return',
  'throw',
  'try',
  'catch',
  'break',
  'continue',
  'default',
  'match',
  'case',
  'null',
  'is',
  'new',
  'module',
  'package',
  'public',
  'private',
  'static',
  'use',
  'with',
  'this',
  'global',
  'import',
  'export',
  'as',
  'go',
  'var',
  'void',
  'nil',
  'shared',
  'sync',
  'async',
  'await',
  'yield',
  'goto',
  'exit',
  'spawn',
  'thread',
  'super',
  'protected',
])

/** A name an expression can use, made of `label`, not among `taken`. */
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

/** A name for a variable, from the last part of its label. */
export function handleNameFor(label: string, taken: readonly string[]): string {
  return identifierFor(label.split('›').at(-1) ?? label, taken)
}

/** Reads the automations a document holds, skipping what is no object. */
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

/** The labels of the values an automation names at `locations`. */
export function locationLabels(
  automation: Automation,
  locations: readonly Location[],
  /** The values an automation with rules reads, as the core resolved them (it stores none). */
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
        // What the list holds: the entries or rows it gets and loses (DR-0066, DR-0060).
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

/** What a run did, in one sentence for a notice (FR-AUTO-034). */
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

/** Reads the runs the core reports, skipping what it does not understand. */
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

/** Where a problem is, in words, for the summary of a failed save. */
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

/** The problems of one part, for the editor to show next to it. */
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
