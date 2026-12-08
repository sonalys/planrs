/**
 * Document automations (DR-0062, DR-0063, `FR-AUTO`): what an automation is
 * as the core stores it, the variables it reads (a page's properties, its
 * tables' cells and rows, its checklists' entries, each with its type), and
 * the draft the editor holds. Conditions and written values are expressions
 * of the automation DSL (Rhai): the core's language service types, checks,
 * and completes them (`checkExpression`, `completeExpression`); this module
 * only builds and reads the automation around them.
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

interface CatalogPlugin {
  alias: string
  name: string
  summary?: string
  functions: PluginFunction[]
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
  kind: 'property' | 'cell' | 'row' | 'entry' | 'checklist' | 'table'
  /** How people read it: `Status`, `Tasks › Write spec`. */
  label: string
  /** The block it is of: a table, a checklist. */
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
 * Calls a plugin's command (DR-0073, FR-AUTO-131, FR-AUTO-132): `value` is
 * one call `alias.function(…)`; the actions after it read its answer by
 * `as`, typed as the command's result.
 */
interface AutomationCall {
  kind: 'call'
  value: string
  as?: string
}

type AutomationAction = AutomationWrite | AutomationForEach | AutomationCall

export interface Automation {
  name: string
  enabled: boolean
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
}

export type AutomationPart =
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
export type AutomationRun = { automation: string; name: string } & (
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
function slotType(slot: Slot): DslType {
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

/** Where a value lies in a checklist or a table of the page (FR-AUTO-098). */
export interface ValuePlace {
  /** The checklist or table: a block of the page. */
  block: string
  /** An entry, as its checklist's preview names it: its block, or its document. */
  entry?: string
  /** One of the entry's fields. */
  field?: 'checked' | 'label'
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

const RESERVED = new Set([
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

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export type ScheduleUnit = 'minutes' | 'hours' | 'days'

const UNIT_MINUTES: Record<ScheduleUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
}

/** How the editor builds a schedule (FR-AUTO-070). */
export type ScheduleMode =
  | 'interval'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'once'
  | 'cron'

/**
 * A schedule as the editor holds it: one way of building it, with that
 * way's fields (FR-AUTO-070). All but the interval run in an IANA time
 * zone. A time is `HH:MM`, a date `YYYY-MM-DD`, a day of the week 0
 * (Sunday) to 6 (Saturday), and a day of the month `1`–`31` or `L`, its
 * last. Every day, the days of a week, and a day of a month are stored as
 * cron patterns (DR-0064).
 */
export type ScheduleBlock = { kind: 'schedule' } & (
  | { mode: 'interval'; every: string; unit: ScheduleUnit }
  | { mode: 'daily'; time: string; time_zone: string }
  | { mode: 'weekly'; days: number[]; time: string; time_zone: string }
  | { mode: 'monthly'; day: string; time: string; time_zone: string }
  | { mode: 'once'; date: string; time: string; time_zone: string }
  | { mode: 'cron'; cron: string; time_zone: string }
)

type TriggerBlock = { kind: ChangeKind; target: string } | ScheduleBlock

interface WriteBlock {
  kind: 'set' | 'append'
  /** The path of the value it writes: `status`, `task.checked`. */
  target: string
  /** An expression of the DSL. */
  value: string
}

/** A For each as the editor holds it (FR-AUTO-083). */
export interface ForEachBlock {
  kind: 'for_each'
  /** The list it goes through: a list variable, or what `filter` keeps. */
  list: string
  /** The name its writes call the item by. */
  item: string
  /** What it writes in each item; stored as its `then`. */
  writes: WriteBlock[]
}

/** A Call action as the editor holds it (FR-AUTO-131); `as` empty for none. */
interface CallBlock {
  kind: 'call'
  value: string
  as: string
}

export type ActionBlock = WriteBlock | ForEachBlock | CallBlock

interface DraftVariable {
  name: string
  handle: AutomationHandle
}

/** An automation as the editor holds it while it is changed. */
export interface AutomationDraft {
  id: string
  name: string
  enabled: boolean
  /** Its knowledge base: the variables its expressions may read. */
  variables: DraftVariable[]
  when: TriggerBlock[]
  /** Expressions of the DSL that must all be true. */
  conditions: string[]
  actions: ActionBlock[]
}

export function newAutomationDraft(id: string): AutomationDraft {
  return {
    id,
    name: '',
    enabled: true,
    variables: [],
    when: [],
    conditions: [],
    actions: [],
  }
}

/**
 * Adds a page variable to the draft, unless it is there, and returns the
 * name the draft calls it by.
 */
export function addVariable(
  draft: AutomationDraft,
  variable: PageVariable,
): string {
  const found = draft.variables.find(
    (entry) => variableKey(entry.handle) === variable.key,
  )
  if (found) return found.name
  const name = handleNameFor(
    variable.label,
    draft.variables.map((entry) => entry.name),
  )
  draft.variables.push({ name, handle: variable.handle })
  return name
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * `expression` with the variable `from` called `to` (FR-AUTO-052). Only the
 * name itself is changed: not text in a string, a comment, a field after a
 * `.`, or a function called by that name; inside a template string, only
 * what is in `${…}`.
 */
export function renameInExpression(
  expression: string,
  from: string,
  to: string,
): string {
  let out = ''
  let index = 0
  const length = expression.length
  /** Copies a quoted literal that ends at `quote`, escapes included. */
  const quoted = (quote: string): void => {
    out += expression[index]
    index += 1
    while (index < length) {
      const char = expression[index]
      out += char
      index += 1
      if (char === '\\' && index < length) {
        out += expression[index]
        index += 1
      } else if (char === quote) return
    }
  }
  while (index < length) {
    const char = expression[index]
    const next = expression[index + 1]
    if (char === '"' || char === "'") quoted(char)
    else if (char === '`') {
      out += char
      index += 1
      while (index < length) {
        if (expression[index] === '`') {
          out += '`'
          index += 1
          // A doubled backtick is one inside the text.
          if (expression[index] !== '`') break
          out += '`'
          index += 1
        } else if (expression[index] === '$' && expression[index + 1] === '{') {
          let depth = 1
          let end = index + 2
          while (end < length && depth > 0) {
            if (expression[end] === '{') depth += 1
            else if (expression[end] === '}') depth -= 1
            end += 1
          }
          const inner = expression.slice(index + 2, depth === 0 ? end - 1 : end)
          out += `\${${renameInExpression(inner, from, to)}${depth === 0 ? '}' : ''}`
          index = end
        } else {
          out += expression[index]
          index += 1
        }
      }
    } else if (char === '/' && next === '/') {
      const end = expression.indexOf('\n', index)
      out += expression.slice(index, end < 0 ? length : end)
      index = end < 0 ? length : end
    } else if (char === '/' && next === '*') {
      const end = expression.indexOf('*/', index + 2)
      out += expression.slice(index, end < 0 ? length : end + 2)
      index = end < 0 ? length : end + 2
    } else if (/[0-9]/.test(char)) {
      const word =
        /^[0-9][0-9A-Za-z_]*/.exec(expression.slice(index))?.[0] ?? char
      out += word
      index += word.length
    } else if (/[A-Za-z_]/.test(char)) {
      const word =
        /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression.slice(index))?.[0] ?? char
      index += word.length
      const before = out.trimEnd()
      const field = before.endsWith('.') && !before.endsWith('..')
      const called = expression.slice(index).trimStart().startsWith('(')
      out += word === from && !field && !called ? to : word
    } else {
      out += char
      index += 1
    }
  }
  return out
}

/**
 * Calls the draft's variable at `index` by `next`, in its triggers,
 * conditions, and actions too (FR-AUTO-052). A name that cannot be used
 * changes nothing and is answered with why.
 */
export function renameVariable(
  draft: AutomationDraft,
  index: number,
  next: string,
): string | null {
  const variable = draft.variables[index]
  const name = next.trim()
  if (!variable || name === variable.name) return null
  if (!IDENTIFIER.test(name))
    return `‘${name}’ is no name: letters, digits, and _, not first a digit`
  if (RESERVED.has(name))
    return `‘${name}’ is a word the language keeps for itself`
  if (
    draft.variables.some(
      (entry, other) => other !== index && entry.name.trim() === name,
    )
  )
    return `‘${name}’ already names another value`
  const old = variable.name
  variable.name = name
  if (!IDENTIFIER.test(old)) return null
  const path = (target: string): string =>
    target === old
      ? name
      : target.startsWith(`${old}.`)
        ? name + target.slice(old.length)
        : target
  for (const trigger of draft.when)
    if (trigger.kind !== 'schedule') trigger.target = path(trigger.target)
  draft.conditions = draft.conditions.map((condition) =>
    renameInExpression(condition, old, name),
  )
  for (const action of draft.actions) {
    if (action.kind === 'for_each') {
      action.list = renameInExpression(action.list, old, name)
      // The item's own fields keep its name.
      for (const write of action.writes) {
        if (
          write.target !== action.item &&
          !write.target.startsWith(`${action.item}.`)
        )
          write.target = path(write.target)
        write.value = renameInExpression(write.value, old, name)
      }
      continue
    }
    if (action.kind === 'call') {
      action.value = renameInExpression(action.value, old, name)
      continue
    }
    action.target = path(action.target)
    action.value = renameInExpression(action.value, old, name)
  }
  return null
}

/** The list variable a For each's list starts from, when it names one. */
function eachList(
  draft: AutomationDraft,
  each: ForEachBlock,
): Extract<AutomationHandle, { kind: 'list' }> | null {
  // As the core reads it: the name a `filter` chain starts from.
  const root = /^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/.exec(each.list)?.[1]
  const handle = root ? draftContext(draft)[root] : undefined
  return handle?.kind === 'list' ? handle : null
}

/**
 * The names a For each's writes may use (FR-AUTO-083): the draft's, and
 * the item, an object of the list's fields.
 */
export function forEachEnv(
  draft: AutomationDraft,
  each: ForEachBlock,
): Record<string, DslType> {
  const env = draftEnv(draft)
  const list = eachList(draft, each)
  const item = each.item.trim()
  if (item !== '') {
    const type = list ? handleType(list) : null
    env[item] = type?.type === 'list' && type.item ? type.item : { type: 'any' }
  }
  return env
}

/**
 * What a For each's writes may write (FR-AUTO-083): the item's fields,
 * then each single value of the draft.
 */
export function forEachPaths(
  draft: AutomationDraft,
  each: ForEachBlock,
): PathOption[] {
  const list = eachList(draft, each)
  const item = each.item.trim()
  const fields: PathOption[] =
    list && item !== ''
      ? Object.entries(list.fields).map(([field, slot]) => ({
          path: `${item}.${field}`,
          label: `${item} › ${list.source?.fields?.[field] ?? field}`,
          type: slotType(slot),
          single: true,
        }))
      : []
  return [...fields, ...draftPaths(draft).filter((entry) => entry.single)]
}

/** The context a draft's variables make, by name; a later name wins. */
function draftContext(
  draft: AutomationDraft,
): Record<string, AutomationHandle> {
  const context: Record<string, AutomationHandle> = {}
  for (const { name, handle } of draft.variables) context[name.trim()] = handle
  return context
}

/** The names a draft's expressions may use, with their types. */
export function draftEnv(draft: AutomationDraft): Record<string, DslType> {
  const env: Record<string, DslType> = {}
  for (const [name, handle] of Object.entries(draftContext(draft)))
    env[name] = handleType(handle)
  // FR-AUTO-053: each value as it was before the change that runs it.
  env.old = { type: 'record', fields: { ...env } }
  return env
}

/** One value a trigger or an action may name, by its path. */
export interface PathOption {
  path: string
  label: string
  type: DslType
  /** Whether it is one value (an action writes one value). */
  single: boolean
}

/** Every path a draft's variables offer: each variable, and each field. */
export function draftPaths(draft: AutomationDraft): PathOption[] {
  const paths: PathOption[] = []
  for (const { name, handle } of draft.variables) {
    const label = handle.source?.label ?? name
    paths.push({
      path: name,
      label,
      type: handleType(handle),
      single: handle.kind === 'property',
    })
    if (handle.kind === 'property') continue
    // A list's field is its field in every member: watched, never written
    // whole (DR-0065).
    for (const [field, slot] of Object.entries(handle.fields)) {
      paths.push({
        path: `${name}.${field}`,
        label: `${label} › ${handle.source?.fields?.[field] ?? field}`,
        type: slotType(slot),
        single: handle.kind === 'object',
      })
    }
  }
  return paths
}

/**
 * The ways a change to the value at `path` can fire (FR-AUTO-056): any
 * change, and for a list or a dictionary, getting or losing an item or key.
 */
export function changeKinds(
  draft: AutomationDraft,
  path: string,
): Array<{ value: ChangeKind; label: string }> {
  const type = draftPaths(draft).find(
    (entry) => entry.path === path && entry.single,
  )?.type.type
  const kinds: Array<{ value: ChangeKind; label: string }> = [
    { value: 'changed', label: 'changes' },
  ]
  if (type === 'list')
    kinds.push(
      { value: 'added', label: 'gets an item' },
      { value: 'removed', label: 'loses an item' },
    )
  if (type === 'dict')
    kinds.push(
      { value: 'added', label: 'gets a key' },
      { value: 'removed', label: 'loses a key' },
    )
  return kinds
}

/** The type an action's value must give: the target's, or a list's items'. */
export function actionExpectedType(
  draft: AutomationDraft,
  action: ActionBlock,
  each?: ForEachBlock,
): DslType | null {
  // A For each writes nothing itself: its writes have their types; a Call's
  // value is a command's call, whatever it gives (FR-AUTO-131).
  if (action.kind === 'for_each' || action.kind === 'call') return null
  const paths = each ? forEachPaths(draft, each) : draftPaths(draft)
  const target = paths.find(
    (entry) => entry.path === action.target && entry.single,
  )
  if (!target || target.type.type === 'any') return null
  if (action.kind === 'set') {
    // Links, colours, pages, members, places, and dictionaries are written
    // as text or objects: the write decides whether the value fits.
    const loose = ['url', 'color', 'reference', 'user', 'coordinates', 'dict']
    return loose.includes(target.type.type) ? null : target.type
  }
  if (
    target.type.type === 'list' &&
    target.type.item &&
    target.type.item.type !== 'list'
  )
    return target.type.item
  return null
}

/** Reads an interval back in the largest unit it fills. */
function intervalBlock(minutes: number): ScheduleBlock {
  if (minutes > 0 && minutes % UNIT_MINUTES.days === 0)
    return {
      kind: 'schedule',
      mode: 'interval',
      every: String(minutes / UNIT_MINUTES.days),
      unit: 'days',
    }
  if (minutes > 0 && minutes % UNIT_MINUTES.hours === 0)
    return {
      kind: 'schedule',
      mode: 'interval',
      every: String(minutes / UNIT_MINUTES.hours),
      unit: 'hours',
    }
  return {
    kind: 'schedule',
    mode: 'interval',
    every: String(minutes),
    unit: 'minutes',
  }
}

/** The minutes an interval runs every; 0 when it says none. */
export function scheduleMinutes(block: {
  every: string
  unit: ScheduleUnit
}): number {
  const every = Number(block.every)
  return Number.isInteger(every) && every > 0
    ? every * UNIT_MINUTES[block.unit]
    : 0
}

/** The writer's time zone, which a new schedule starts in (FR-AUTO-070). */
function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** A new schedule: every day at 09:00, in the writer's time zone. */
export function newScheduleBlock(
  timeZone: string = localTimeZone(),
): ScheduleBlock {
  return { kind: 'schedule', mode: 'daily', time: '09:00', time_zone: timeZone }
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/** The hour and minute of a `HH:MM` time, or `null` when it is none. */
function timeParts(time: string): { hour: number; minute: number } | null {
  const match = TIME.exec(time)
  return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null
}

/** Days of the week as cron writes them: in order, three or more in a row as a range. */
function dayList(days: readonly number[]): string {
  const sorted = [...new Set(days)]
    .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
    .sort((left, right) => left - right)
  const parts: string[] = []
  for (let start = 0; start < sorted.length; ) {
    let end = start
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1)
      end += 1
    if (end - start >= 2) parts.push(`${sorted[start]}-${sorted[end]}`)
    else for (let at = start; at <= end; at += 1) parts.push(String(sorted[at]))
    start = end + 1
  }
  return parts.join(',')
}

/** The days a cron day-of-week field names (7 is Sunday too), or `null`. */
function readDayList(field: string): number[] | null {
  const days = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^([0-7])(?:-([0-7]))?$/.exec(part)
    if (!match) return null
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    if (to < from) return null
    for (let day = from; day <= to; day += 1) days.add(day % 7)
  }
  return [...days].sort((left, right) => left - right)
}

type PresetBlock = Extract<
  ScheduleBlock,
  { mode: 'daily' | 'weekly' | 'monthly' }
>

/** The cron pattern a preset is stored as; empty without a time. */
function presetCron(block: PresetBlock): string {
  const time = timeParts(block.time)
  if (!time) return ''
  const at = `${time.minute} ${time.hour}`
  switch (block.mode) {
    case 'daily':
      return `${at} * * *`
    case 'weekly':
      return `${at} * * ${dayList(block.days)}`
    case 'monthly':
      return `${at} ${block.day} * *`
  }
}

const pad = (value: string): string => value.padStart(2, '0')

/**
 * The preset a stored cron pattern is, when the editor writes exactly that
 * pattern for it (DR-0064); `null` for any other pattern.
 */
function presetFromCron(pattern: string, timeZone: string): PresetBlock | null {
  const fields = pattern.split(' ')
  if (fields.length !== 5) return null
  const [minute, hour, day, month, weekday] = fields
  if (
    !/^([1-5]?\d)$/.test(minute) ||
    !/^(1?\d|2[0-3])$/.test(hour) ||
    month !== '*'
  )
    return null
  const time = `${pad(hour)}:${pad(minute)}`
  let block: PresetBlock | null = null
  if (day === '*' && weekday === '*')
    block = { kind: 'schedule', mode: 'daily', time, time_zone: timeZone }
  else if (day === '*') {
    const days = readDayList(weekday)
    if (days && days.length > 0)
      block = {
        kind: 'schedule',
        mode: 'weekly',
        days,
        time,
        time_zone: timeZone,
      }
  } else if (weekday === '*' && /^([1-9]|[12]\d|3[01]|L)$/.test(day))
    block = {
      kind: 'schedule',
      mode: 'monthly',
      day,
      time,
      time_zone: timeZone,
    }
  return block && presetCron(block) === pattern ? block : null
}

/** How the editor shows a stored schedule (FR-AUTO-070). */
export function scheduleFromTrigger(trigger: ScheduleTrigger): ScheduleBlock {
  if (typeof trigger.every_minutes === 'number')
    return intervalBlock(trigger.every_minutes)
  const zone = trigger.time_zone ?? ''
  if (typeof trigger.cron === 'string')
    return (
      presetFromCron(trigger.cron, zone) ?? {
        kind: 'schedule',
        mode: 'cron',
        cron: trigger.cron,
        time_zone: zone,
      }
    )
  if (typeof trigger.at === 'string') {
    const split = trigger.at.indexOf('T')
    return {
      kind: 'schedule',
      mode: 'once',
      date: split < 0 ? trigger.at : trigger.at.slice(0, split),
      time: split < 0 ? '' : trigger.at.slice(split + 1),
      time_zone: zone,
    }
  }
  return { kind: 'schedule', mode: 'interval', every: '', unit: 'hours' }
}

/** The schedule as the core stores it (DR-0064). */
export function scheduleTrigger(block: ScheduleBlock): ScheduleTrigger {
  switch (block.mode) {
    case 'interval':
      return { kind: 'schedule', every_minutes: scheduleMinutes(block) }
    case 'once':
      return {
        kind: 'schedule',
        at: `${block.date}T${block.time}`,
        time_zone: block.time_zone,
      }
    case 'cron':
      return {
        kind: 'schedule',
        cron: block.cron.trim(),
        time_zone: block.time_zone,
      }
    default:
      return {
        kind: 'schedule',
        cron: presetCron(block),
        time_zone: block.time_zone,
      }
  }
}

/** The date a day after `now` in `timeZone`, as `YYYY-MM-DD`. */
function tomorrowIn(timeZone: string, now: number): string {
  const at = now + 86_400_000
  try {
    // en-CA writes a date as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(at)
  } catch {
    return new Date(at).toISOString().slice(0, 10)
  }
}

/**
 * The schedule built another way, keeping what carries over: its time and
 * time zone, and a pattern's days and time when the pattern is that preset.
 */
export function scheduleInMode(
  block: ScheduleBlock,
  mode: ScheduleMode,
  now: number = Date.now(),
): ScheduleBlock {
  if (block.mode === mode) return block
  const read =
    block.mode === 'cron'
      ? presetFromCron(block.cron.trim(), block.time_zone)
      : null
  if (read?.mode === mode) return read
  const timeZone = block.mode === 'interval' ? localTimeZone() : block.time_zone
  const time =
    read?.time ??
    ('time' in block && timeParts(block.time) ? block.time : '09:00')
  switch (mode) {
    case 'interval':
      return { kind: 'schedule', mode, every: '1', unit: 'hours' }
    case 'daily':
      return { kind: 'schedule', mode, time, time_zone: timeZone }
    case 'weekly':
      return { kind: 'schedule', mode, days: [1], time, time_zone: timeZone }
    case 'monthly':
      return { kind: 'schedule', mode, day: '1', time, time_zone: timeZone }
    case 'once':
      return {
        kind: 'schedule',
        mode,
        date: tomorrowIn(timeZone, now),
        time,
        time_zone: timeZone,
      }
    case 'cron': {
      const preset: PresetBlock =
        block.mode === 'daily' ||
        block.mode === 'weekly' ||
        block.mode === 'monthly'
          ? block
          : { kind: 'schedule', mode: 'daily', time, time_zone: timeZone }
      return {
        kind: 'schedule',
        mode,
        cron: presetCron(preset),
        time_zone: timeZone,
      }
    }
  }
}

/** The days of the week, by their cron number. */
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
/** The order a week is read in. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const
/** Monday to Friday. */
export const WORKING_DAYS = [1, 2, 3, 4, 5] as const
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

/** The short name of a day of the week: `Mon`. */
export function weekdayName(day: number): string {
  return WEEKDAY_NAMES[day] ?? String(day)
}

function daysLabel(days: readonly number[]): string {
  const held = new Set(days.map((day) => day % 7))
  if (held.size === 0) return 'on no day'
  if (held.size === 7) return 'every day'
  if (
    held.size === WORKING_DAYS.length &&
    WORKING_DAYS.every((day) => held.has(day))
  )
    return 'weekdays'
  return WEEK_ORDER.filter((day) => held.has(day))
    .map(weekdayName)
    .join(', ')
}

/** A `YYYY-MM-DD` date as people read it: `15 Jan 2027`, wherever they are. */
function dateLabel(date: string): string {
  const match = DATE.exec(date)
  if (!match) return date || 'no date'
  return `${Number(match[3])} ${MONTH_NAMES[Number(match[2]) - 1] ?? match[2]} ${match[1]}`
}

/** When a schedule runs, in words (FR-AUTO-030, FR-AUTO-070). */
export function scheduleDescription(
  schedule: ScheduleTrigger | ScheduleBlock,
): string {
  const block = 'mode' in schedule ? schedule : scheduleFromTrigger(schedule)
  if (block.mode === 'interval') {
    const minutes = scheduleMinutes(block)
    return minutes > 0 ? scheduleLabel(minutes) : 'on a schedule'
  }
  const zone = block.time_zone.trim() ? ` (${block.time_zone.trim()})` : ''
  switch (block.mode) {
    case 'daily':
      return `every day at ${block.time}${zone}`
    case 'weekly':
      return `${daysLabel(block.days)} at ${block.time}${zone}`
    case 'monthly':
      return `${block.day === 'L' ? 'on the last day' : `on day ${block.day}`} of each month at ${block.time}${zone}`
    case 'once':
      return `once on ${dateLabel(block.date)} at ${block.time}${zone}`
    case 'cron':
      return `cron ${block.cron.trim()}${zone}`
  }
}

/**
 * A time the server runs a schedule (a UTC instant), as people read it in
 * the schedule's time zone (the browser's for an interval or a zone it does
 * not know): `Mon 7 Dec, 09:00`, with the year when it is not this one.
 */
export function formatRunTime(
  instant: string,
  timeZone?: string | null,
  now: number = Date.now(),
): string {
  const at = new Date(instant)
  if (Number.isNaN(at.getTime())) return instant
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }
  const format = (zone?: string) => {
    const year = (value: number) =>
      new Intl.DateTimeFormat('en', { year: 'numeric', timeZone: zone }).format(
        value,
      )
    return new Intl.DateTimeFormat(undefined, {
      ...options,
      ...(year(at.getTime()) === year(now) ? {} : { year: 'numeric' }),
      timeZone: zone,
    }).format(at)
  }
  try {
    return format(timeZone || undefined)
  } catch {
    // A time zone this browser does not know.
    return format()
  }
}

/** What keeps a schedule from being stored, before the core reads it. */
export function scheduleProblem(block: ScheduleBlock): string | null {
  switch (block.mode) {
    case 'interval':
      return scheduleMinutes(block) === 0
        ? 'needs how often, in whole units'
        : null
    case 'cron':
      return null
    default:
      if (!timeParts(block.time)) return 'needs a time'
      if (block.mode === 'weekly' && block.days.length === 0)
        return 'needs a day of the week'
      if (block.mode === 'once' && !DATE.test(block.date)) return 'needs a date'
      return null
  }
}

/** The draft of a stored automation. */
export function draftFromAutomation(
  id: string,
  automation: Automation,
): AutomationDraft {
  return {
    id,
    name: automation.name,
    enabled: automation.enabled !== false,
    variables: Object.entries(automation.context ?? {}).map(
      ([name, handle]) => ({ name, handle }),
    ),
    when: (automation.when ?? []).map((trigger) =>
      trigger.kind === 'schedule'
        ? scheduleFromTrigger(trigger)
        : { kind: trigger.kind, target: trigger.handle },
    ),
    conditions: [...(automation.if ?? [])],
    actions: (automation.then ?? []).map(
      (action): ActionBlock =>
        action.kind === 'call'
          ? { kind: 'call', value: action.value, as: action.as ?? '' }
          : action.kind === 'for_each'
            ? {
                kind: 'for_each',
                list: action.list,
                item: action.item,
                writes: action.then.map((write) => ({
                  kind: write.kind,
                  target: write.handle,
                  value: write.value,
                })),
              }
            : { kind: action.kind, target: action.handle, value: action.value },
    ),
  }
}

/** The automation a draft stands for, as the core stores it. */
export function automationFromDraft(draft: AutomationDraft): Automation {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    context: draftContext(draft),
    when: draft.when.map((trigger) =>
      trigger.kind === 'schedule'
        ? scheduleTrigger(trigger)
        : { kind: trigger.kind, handle: trigger.target },
    ),
    if: draft.conditions.map((condition) => condition.trim()),
    // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
    then: draft.actions.map(
      (action): AutomationAction =>
        action.kind === 'call'
          ? {
              kind: 'call',
              value: action.value.trim(),
              ...(action.as.trim() === '' ? {} : { as: action.as.trim() }),
            }
          : action.kind === 'for_each'
            ? {
                kind: 'for_each',
                list: action.list.trim(),
                item: action.item.trim(),
                // biome-ignore lint/suspicious/noThenProperty: a For each's stored THEN list (DR-0065); an array is no thenable.
                then: action.writes.map((write) => ({
                  kind: write.kind,
                  handle: write.target,
                  value: write.value.trim(),
                })),
              }
            : {
                kind: action.kind,
                handle: action.target,
                value: action.value.trim(),
              },
    ),
  }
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

/** How often a schedule runs, in words. */
export function scheduleLabel(minutes: number): string {
  if (minutes === 1) return 'every minute'
  if (minutes % 1440 === 0) {
    const days = minutes / 1440
    return days === 1 ? 'every day' : `every ${days} days`
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60
    return hours === 1 ? 'every hour' : `every ${hours} hours`
  }
  return `every ${minutes} minutes`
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

/**
 * The core's report of a draft, as the editor shows it. The core counts
 * variables in name order; the editor names a variable's problem by its
 * row. A name two variables share is a problem of the second (the stored
 * automation keeps one variable a name).
 */
export function draftReport(
  draft: AutomationDraft,
  report: AutomationReport,
): AutomationReport {
  const names = [
    ...new Set(draft.variables.map((entry) => entry.name.trim())),
  ].sort()
  const problems: AutomationProblem[] = report.problems.map((problem) => {
    if (problem.part !== 'context') return problem
    const row = draft.variables.findIndex(
      (entry) => entry.name.trim() === names[problem.index],
    )
    return { ...problem, index: row < 0 ? problem.index : row }
  })
  const seen = new Map<string, number>()
  draft.variables.forEach((entry, index) => {
    const name = entry.name.trim()
    const first = seen.get(name)
    if (first === undefined) seen.set(name, index)
    else
      problems.push({
        part: 'context',
        index,
        message: `'${name}' already names value ${first + 1}`,
      })
  })
  draft.when.forEach((block, index) => {
    const message = block.kind === 'schedule' ? scheduleProblem(block) : null
    if (message) {
      for (let at = problems.length - 1; at >= 0; at -= 1) {
        const other = problems[at]
        if (other.part === 'trigger' && other.index === index)
          problems.splice(at, 1)
      }
      problems.push({ part: 'trigger', index, message })
    }
  })
  return {
    ...report,
    analysis: problems.length > 0 ? null : report.analysis,
    problems,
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
