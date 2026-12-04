/**
 * Document automations (DR-0062, DR-0063, `FR-AUTO`): what an automation is
 * as the core stores it, the variables it reads (a page's properties, its
 * tables' cells and rows, its checklists' entries, each with its type), and
 * the draft the editor holds. Conditions and written values are expressions
 * of the automation DSL (Rhai): the core's language service types, checks,
 * and completes them (`checkExpression`, `completeExpression`); this module
 * only builds and reads the automation around them.
 */

import { type PropertyType, propertyEntry } from './properties'

/** The type of a stored value an automation uses: a property type (FR-PROP). */
export type ValueType = PropertyType

/**
 * The type of an expression, as the DSL's checker knows it (DR-0063): a
 * value type, a list with its items' type, an object with typed fields,
 * nothing (`()`), or anything (not known).
 */
export type DslType =
  | { type: Exclude<ValueType, 'list' | 'date'> | 'time' | 'duration' | 'any' | 'nothing' }
  | { type: 'list'; item?: ValueType }
  | { type: 'record'; fields: Record<string, DslType> }

/** One stored value: a property of the page or of another document. */
export interface Slot {
  name: string
  /** Another document (a table row, a checklist entry); none for the page. */
  document?: string
  type?: ValueType
  item_type?: ValueType
}

/**
 * What the editor picked a variable as, kept with the automation for the
 * editor alone: nothing that checks or runs an automation reads it.
 */
interface ValueSource {
  kind: 'property' | 'cell' | 'row' | 'entry'
  /** How people read it: `Status`, `Tasks › Write spec`. */
  label: string
  /** The block it is of: a table, a checklist. */
  block?: string
  /** A field's label, by the field's name: a column's name. */
  fields?: Record<string, string>
}

/**
 * A variable of an automation: one value (`status`), or an object with
 * named values (`task.checked`, `task.label`).
 */
export type AutomationHandle =
  | ({ kind: 'property'; source?: ValueSource } & Slot)
  | { kind: 'object'; fields: Record<string, Slot>; source?: ValueSource }

/** How a change fires: any change, or a list or dictionary gaining or losing an item or key. */
export type ChangeKind = 'changed' | 'added' | 'removed'

type AutomationTrigger =
  | { kind: ChangeKind; handle: string }
  | { kind: 'schedule'; every_minutes: number }

interface AutomationAction {
  kind: 'set' | 'append'
  handle: string
  /** A Rhai expression. */
  value: string
}

export interface Automation {
  name: string
  enabled: boolean
  context: Record<string, AutomationHandle>
  when: AutomationTrigger[]
  /** Rhai expressions that must all be `true`. */
  if: string[]
  then: AutomationAction[]
}

interface Location {
  document?: string
  property: string
}

interface AutomationAnalysis {
  runs_offline: boolean
  needs_server: boolean
  every_minutes: number | null
  watches: Location[]
  reads: Location[]
  writes: Location[]
  documents: string[]
}

export type AutomationPart =
  | { part: 'definition' }
  | { part: 'context' | 'trigger' | 'condition' | 'action'; index: number }

export type AutomationProblem = AutomationPart & {
  message: string
  /**
   * Shown as the writer builds the automation, not only once a save is
   * tried: it keeps one automation from running another (FR-AUTO-064).
   */
  live?: boolean
}

/** What the core says of an automation without running it (FR-AUTO-004–008). */
export interface AutomationReport {
  analysis: AutomationAnalysis | null
  problems: AutomationProblem[]
  listing: string | null
}

/** One run the core made (FR-AUTO-015). */
export type AutomationRun = { automation: string; name: string } & (
  | { result: 'ran'; changed: string[] }
  | { result: 'skipped'; condition: number }
  | { result: 'failed'; message: string }
)

/** What the server says of a scheduled automation (FR-AUTO-025). */
export interface AutomationServerStatus {
  automation: string
  every_minutes: number
  next_run_at: string
  last_run_at: string | null
  last_result: unknown
}

// ---------------------------------------------------------------------------
// Variables and their types
// ---------------------------------------------------------------------------

const VALUE_TYPE_LABELS: Record<ValueType, string> = {
  string: 'text',
  url: 'link',
  reference: 'page',
  user: 'member',
  integer: 'whole number',
  float: 'number',
  boolean: 'yes or no',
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
    ? { type: 'list', ...(slot.item_type ? { item: slot.item_type } : {}) }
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
  for (const [name, slot] of Object.entries(handle.fields)) fields[name] = slotType(slot)
  return { type: 'record', fields }
}

/** A type in words, as the checker's messages say it. */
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
      return type.item ? `list of ${VALUE_TYPE_LABELS[type.item]}` : 'list'
    case 'time':
      return 'date'
    case 'duration':
      return 'duration'
    default:
      return VALUE_TYPE_LABELS[type.type]
  }
}

/** Every value a variable holds, with the field it is. */
export function handleSlots(handle: AutomationHandle): Array<{ field: string | null; slot: Slot }> {
  if (handle.kind === 'property') {
    const { name, document, type, item_type } = handle
    return [{ field: null, slot: { name, document, type, item_type } }]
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
export function slotsAt(context: Record<string, AutomationHandle>, path: string): Slot[] {
  const { name, field } = splitPath(path)
  const handle = context[name]
  if (!handle) return []
  return handleSlots(handle)
    .filter((entry) => field === null || entry.field === field)
    .map((entry) => entry.slot)
}

/** Whether an automation uses a value of another document. */
export function usesOtherDocuments(automation: Automation): boolean {
  return Object.values(automation.context ?? {}).some((handle) =>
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
  handle: AutomationHandle
}

/** One step of a picker that goes down a page's values (FR-AUTO-051). */
export interface PickerLevel {
  /** What lies below, each opened to go further down. */
  groups: Array<{ name: string; count: number; hint?: string }>
  /** What can be picked here. */
  variables: PageVariable[]
}

/**
 * What a picker shows at `trail`: the groups below it and the variables
 * that lie there. With a `query`, every variable below `trail` that
 * matches it, whatever its depth.
 */
export function pickerLevel(
  variables: readonly PageVariable[],
  trail: readonly string[],
  query = '',
): PickerLevel {
  const below = variables.filter((variable) =>
    trail.every((step, index) => variable.path[index] === step),
  )
  const needle = query.trim().toLowerCase()
  if (needle !== '') {
    return {
      groups: [],
      variables: below.filter((variable) =>
        `${variable.label} ${variable.description} ${variable.preview ?? ''} ${(variable.hints ?? []).join(' ')}`
          .toLowerCase()
          .includes(needle),
      ),
    }
  }
  const groups = new Map<string, { count: number; hint?: string }>()
  for (const variable of below) {
    const step = variable.path[trail.length]
    if (step === undefined) continue
    const group = groups.get(step) ?? { count: 0, hint: variable.hints?.[trail.length] }
    group.count += 1
    groups.set(step, group)
  }
  return {
    groups: [...groups].map(([name, group]) => ({ name, ...group })),
    variables: below.filter((variable) => variable.path.length === trail.length),
  }
}

const SOURCE_KIND_LABELS: Record<ValueSource['kind'], string> = {
  property: 'Page property',
  cell: 'Table cell',
  row: 'Table row',
  entry: 'Checklist entry',
}

/** The line a picker shows under a variable's label. */
export function variableDescription(handle: AutomationHandle): string {
  const kind = SOURCE_KIND_LABELS[handle.source?.kind ?? 'property']
  return `${kind} · ${typeLabel(handleType(handle))}`
}

/** Where a variable's values are, to tell two variables apart. */
export function variableKey(handle: AutomationHandle): string {
  return handleSlots(handle)
    .map(({ field, slot }) => `${field ?? ''}=${slot.document ?? ''}|${slot.name}`)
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
  /** The type in words: "yes or no", "a whole number". */
  type_name: string
  /** Whether the checker read all of it; Rhai beyond it is not typed. */
  understood: boolean
  diagnostics: Diagnostic[]
}

/** One thing that can be written at a cursor (FR-AUTO-048). */
export interface Completion {
  label: string
  kind: 'value' | 'field' | 'function' | 'keyword'
  /** Its types in a line: `text → yes or no`. */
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

/** A run of an expression's text, marked when a diagnostic covers it. */
export interface TextSegment {
  text: string
  severity: 'error' | 'warning' | null
}

/**
 * An expression's text cut where diagnostics start and end, each piece
 * with the worst diagnostic that covers it: what a browser without custom
 * highlights underlines piece by piece.
 */
export function diagnosticSegments(text: string, diagnostics: readonly Diagnostic[]): TextSegment[] {
  const cuts = new Set([0, text.length])
  for (const { from, to } of diagnostics) {
    cuts.add(Math.max(0, Math.min(text.length, from)))
    cuts.add(Math.max(0, Math.min(text.length, to)))
  }
  const points = [...cuts].sort((left, right) => left - right)
  const segments: TextSegment[] = []
  for (let index = 0; index + 1 < points.length; index += 1) {
    const [start, end] = [points[index], points[index + 1]]
    const covering = diagnostics.filter((entry) => entry.from < end && entry.to > start)
    segments.push({
      text: text.slice(start, end),
      severity: covering.some((entry) => entry.severity === 'error')
        ? 'error'
        : covering.length > 0
          ? 'warning'
          : null,
    })
  }
  return segments
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const RESERVED = new Set([
  'now', 'today', 'trigger', 'old', 'time', 'true', 'false', 'if', 'else', 'in', 'fn', 'let', 'const',
  'for', 'while', 'loop', 'do', 'until', 'switch', 'return', 'throw', 'try', 'catch',
  'break', 'continue', 'default', 'match', 'case', 'null', 'is', 'new', 'module',
  'package', 'public', 'private', 'static', 'use', 'with', 'this', 'global', 'import',
  'export', 'as', 'go', 'var', 'void', 'nil', 'shared', 'sync', 'async', 'await', 'yield',
  'goto', 'exit', 'spawn', 'thread', 'super', 'protected',
])

/** A name an expression can use, made of `label`, not among `taken`. */
export function identifierFor(label: string, taken: readonly string[] = []): string {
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
  for (let suffix = 2; taken.includes(name); suffix += 1) name = `${safe}_${suffix}`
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

const UNIT_MINUTES: Record<ScheduleUnit, number> = { minutes: 1, hours: 60, days: 1440 }

export type TriggerBlock =
  | { kind: ChangeKind; target: string }
  | { kind: 'schedule'; every: string; unit: ScheduleUnit }

export interface ActionBlock {
  kind: 'set' | 'append'
  /** The path of the value it writes: `status`, `task.checked`. */
  target: string
  /** An expression of the DSL. */
  value: string
}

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
  /** Expressions of the DSL that must all be yes. */
  conditions: string[]
  actions: ActionBlock[]
}

export function newAutomationDraft(id: string): AutomationDraft {
  return { id, name: '', enabled: true, variables: [], when: [], conditions: [], actions: [] }
}

/**
 * Adds a page variable to the draft, unless it is there, and returns the
 * name the draft calls it by.
 */
export function addVariable(draft: AutomationDraft, variable: PageVariable): string {
  const found = draft.variables.find((entry) => variableKey(entry.handle) === variable.key)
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
export function renameInExpression(expression: string, from: string, to: string): string {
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
      const word = /^[0-9][0-9A-Za-z_]*/.exec(expression.slice(index))?.[0] ?? char
      out += word
      index += word.length
    } else if (/[A-Za-z_]/.test(char)) {
      const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression.slice(index))?.[0] ?? char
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
export function renameVariable(draft: AutomationDraft, index: number, next: string): string | null {
  const variable = draft.variables[index]
  const name = next.trim()
  if (!variable || name === variable.name) return null
  if (!IDENTIFIER.test(name))
    return `‘${name}’ is no name: letters, digits, and _, not first a digit`
  if (RESERVED.has(name)) return `‘${name}’ is a word the language keeps for itself`
  if (draft.variables.some((entry, other) => other !== index && entry.name.trim() === name))
    return `‘${name}’ already names another value`
  const old = variable.name
  variable.name = name
  if (!IDENTIFIER.test(old)) return null
  const path = (target: string): string =>
    target === old ? name : target.startsWith(`${old}.`) ? name + target.slice(old.length) : target
  for (const trigger of draft.when) if (trigger.kind !== 'schedule') trigger.target = path(trigger.target)
  draft.conditions = draft.conditions.map((condition) => renameInExpression(condition, old, name))
  for (const action of draft.actions) {
    action.target = path(action.target)
    action.value = renameInExpression(action.value, old, name)
  }
  return null
}

/** The context a draft's variables make, by name; a later name wins. */
function draftContext(draft: AutomationDraft): Record<string, AutomationHandle> {
  const context: Record<string, AutomationHandle> = {}
  for (const { name, handle } of draft.variables) context[name.trim()] = handle
  return context
}

/** The names a draft's expressions may use, with their types. */
export function draftEnv(draft: AutomationDraft): Record<string, DslType> {
  const env: Record<string, DslType> = {}
  for (const [name, handle] of Object.entries(draftContext(draft))) env[name] = handleType(handle)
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
    paths.push({ path: name, label, type: handleType(handle), single: handle.kind === 'property' })
    if (handle.kind !== 'object') continue
    for (const [field, slot] of Object.entries(handle.fields)) {
      paths.push({
        path: `${name}.${field}`,
        label: `${label} › ${handle.source?.fields?.[field] ?? field}`,
        type: slotType(slot),
        single: true,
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
  const type = draftPaths(draft).find((entry) => entry.path === path && entry.single)?.type.type
  const kinds: Array<{ value: ChangeKind; label: string }> = [{ value: 'changed', label: 'changes' }]
  if (type === 'list')
    kinds.push({ value: 'added', label: 'gets an item' }, { value: 'removed', label: 'loses an item' })
  if (type === 'dict')
    kinds.push({ value: 'added', label: 'gets a key' }, { value: 'removed', label: 'loses a key' })
  return kinds
}

/** The type an action's value must give: the target's, or a list's items'. */
export function actionExpectedType(draft: AutomationDraft, action: ActionBlock): DslType | null {
  const target = draftPaths(draft).find((entry) => entry.path === action.target && entry.single)
  if (!target || target.type.type === 'any') return null
  if (action.kind === 'set') {
    // Links, colours, pages, members, places, and dictionaries are written
    // as text or objects: the write decides whether the value fits.
    const loose = ['url', 'color', 'reference', 'user', 'coordinates', 'dict']
    return loose.includes(target.type.type) ? null : target.type
  }
  if (target.type.type === 'list' && target.type.item && target.type.item !== 'list')
    return valueDslType(target.type.item)
  return null
}

/** Reads a stored trigger's schedule back in the largest unit it fills. */
function scheduleBlock(minutes: number): TriggerBlock {
  if (minutes % UNIT_MINUTES.days === 0)
    return { kind: 'schedule', every: String(minutes / UNIT_MINUTES.days), unit: 'days' }
  if (minutes % UNIT_MINUTES.hours === 0)
    return { kind: 'schedule', every: String(minutes / UNIT_MINUTES.hours), unit: 'hours' }
  return { kind: 'schedule', every: String(minutes), unit: 'minutes' }
}

/** The minutes a schedule block runs every; 0 when it says none. */
export function scheduleMinutes(block: Extract<TriggerBlock, { kind: 'schedule' }>): number {
  const every = Number(block.every)
  return Number.isInteger(every) && every > 0 ? every * UNIT_MINUTES[block.unit] : 0
}

/** The draft of a stored automation. */
export function draftFromAutomation(id: string, automation: Automation): AutomationDraft {
  return {
    id,
    name: automation.name,
    enabled: automation.enabled !== false,
    variables: Object.entries(automation.context ?? {}).map(([name, handle]) => ({ name, handle })),
    when: (automation.when ?? []).map((trigger) =>
      trigger.kind === 'schedule'
        ? scheduleBlock(trigger.every_minutes)
        : { kind: trigger.kind, target: trigger.handle },
    ),
    conditions: [...(automation.if ?? [])],
    actions: (automation.then ?? []).map((action) => ({
      kind: action.kind,
      target: action.handle,
      value: action.value,
    })),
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
        ? { kind: 'schedule', every_minutes: scheduleMinutes(trigger) }
        : { kind: trigger.kind, handle: trigger.target },
    ),
    if: draft.conditions.map((condition) => condition.trim()),
    // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
    then: draft.actions.map((action) => ({
      kind: action.kind,
      handle: action.target,
      value: action.value.trim(),
    })),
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
export function locationLabels(automation: Automation, locations: readonly Location[]): string[] {
  return locations.map((location) => {
    for (const handle of Object.values(automation.context ?? {})) {
      for (const { field, slot } of handleSlots(handle)) {
        if (slot.name !== location.property || (slot.document ?? undefined) !== location.document)
          continue
        const label = handle.source?.label ?? location.property
        return field ? `${label} › ${handle.source?.fields?.[field] ?? field}` : label
      }
    }
    return location.property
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
        ['ran', 'skipped', 'failed'].includes((run as { result?: unknown }).result as string),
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
export function draftReport(draft: AutomationDraft, report: AutomationReport): AutomationReport {
  const names = [...new Set(draft.variables.map((entry) => entry.name.trim()))].sort()
  const problems: AutomationProblem[] = report.problems.map((problem) => {
    if (problem.part !== 'context') return problem
    const row = draft.variables.findIndex((entry) => entry.name.trim() === names[problem.index])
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
    if (block.kind === 'schedule' && scheduleMinutes(block) === 0) {
      for (let at = problems.length - 1; at >= 0; at -= 1) {
        const other = problems[at]
        if (other.part === 'trigger' && other.index === index) problems.splice(at, 1)
      }
      problems.push({ part: 'trigger', index, message: 'needs how often, in whole units' })
    }
  })
  return { ...report, analysis: problems.length > 0 ? null : report.analysis, problems }
}

/** Where a problem is, in words, for the summary of a failed save. */
export function partLabel(problem: AutomationProblem): string {
  switch (problem.part) {
    case 'definition':
      return 'Automation'
    case 'context':
      return `Value ${problem.index + 1}`
    case 'trigger':
      return `When ${problem.index + 1}`
    case 'condition':
      return `If ${problem.index + 1}`
    case 'action':
      return `Then ${problem.index + 1}`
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
        (index === undefined || ('index' in problem && problem.index === index)),
    )
    .map((problem) => problem.message)
}
