/**
 * Document automations (DR-0062, `FR-AUTO`): what an automation is as the
 * core stores it, the visual blocks the editor builds it from, and the Rhai
 * expressions those blocks write. The core (`analyzeAutomation`, the
 * replica's `setAutomation`) decides whether an automation can run; this
 * module only builds and reads it.
 */

interface AutomationHandle {
  kind: 'property'
  name: string
}

type AutomationTrigger =
  | { kind: 'changed'; handle: string }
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

interface AutomationAnalysis {
  runs_offline: boolean
  needs_server: boolean
  every_minutes: number | null
  watches: string[]
  reads: string[]
  writes: string[]
}

export type AutomationPart =
  | { part: 'definition' }
  | { part: 'context' | 'trigger' | 'condition' | 'action'; index: number }

export type AutomationProblem = AutomationPart & { message: string }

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

export const MIN_SCHEDULE_MINUTES = 1
export const MAX_SCHEDULE_MINUTES = 525_600

// ---------------------------------------------------------------------------
// Visual blocks
// ---------------------------------------------------------------------------

export const COMPARE_OPERATORS = ['==', '!=', '>', '>=', '<', '<='] as const
export type CompareOperator = (typeof COMPARE_OPERATORS)[number]

export const OPERATOR_LABELS: Record<CompareOperator, string> = {
  '==': 'is',
  '!=': 'is not',
  '>': 'is more than',
  '>=': 'is at least',
  '<': 'is less than',
  '<=': 'is at most',
}

/** A value a block writes or compares with. */
export type ValueBlock =
  | { mode: 'text'; text: string }
  | { mode: 'number'; text: string }
  | { mode: 'boolean'; value: boolean }
  | { mode: 'today' }
  | { mode: 'nothing' }
  | { mode: 'expression'; expression: string }

export type ValueMode = ValueBlock['mode']

export const VALUE_MODE_LABELS: Record<ValueMode, string> = {
  text: 'Text',
  number: 'Number',
  boolean: 'Yes / no',
  today: "Today's date",
  nothing: 'Nothing (clear)',
  expression: 'Rhai expression',
}

export type ConditionBlock =
  | { mode: 'compare'; handle: string; operator: CompareOperator; value: ValueBlock }
  | { mode: 'expression'; expression: string }

export interface ActionBlock {
  kind: 'set' | 'append'
  handle: string
  value: ValueBlock
}

export type TriggerBlock =
  | { kind: 'changed'; handle: string }
  | { kind: 'schedule'; minutes: string }

interface ContextRow {
  name: string
  property: string
}

/** An automation as the editor holds it while it is changed. */
export interface AutomationDraft {
  id: string
  name: string
  enabled: boolean
  context: ContextRow[]
  when: TriggerBlock[]
  conditions: ConditionBlock[]
  actions: ActionBlock[]
}

/** A Rhai string literal holding `text` exactly. */
export function rhaiString(text: string): string {
  let out = '"'
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (char === '\\') out += '\\\\'
    else if (char === '"') out += '\\"'
    else if (char === '\n') out += '\\n'
    else if (char === '\r') out += '\\r'
    else if (char === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f)
      out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += char
  }
  return `${out}"`
}

/** The text a Rhai string literal holds, or `null` when it is none. */
function parseRhaiString(literal: string): string | null {
  if (!/^"(?:[^"\\]|\\.)*"$/s.test(literal)) return null
  let out = ''
  const body = literal.slice(1, -1)
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char !== '\\') {
      out += char
      continue
    }
    const next = body[index + 1]
    index += 1
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === '\\' || next === '"' || next === "'") out += next
    else if (next === 'x') {
      const hex = body.slice(index + 1, index + 3)
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null
      out += String.fromCodePoint(Number.parseInt(hex, 16))
      index += 2
    } else return null
  }
  return out
}

const NUMBER = /^-?\d+(?:\.\d+)?$/

/** The Rhai expression of a value block. A number that is no number is `()`. */
export function valueExpression(block: ValueBlock): string {
  switch (block.mode) {
    case 'text':
      return rhaiString(block.text)
    case 'number':
      // Written as typed: what is no number is refused by the core, never
      // stored as nothing.
      return block.text.trim()
    case 'boolean':
      return block.value ? 'true' : 'false'
    case 'today':
      return 'today'
    case 'nothing':
      return '()'
    case 'expression':
      return block.expression
  }
}

/** The value block an expression reads as: a literal it holds, or itself. */
export function valueBlock(expression: string): ValueBlock {
  const trimmed = expression.trim()
  const text = parseRhaiString(trimmed)
  if (text !== null) return { mode: 'text', text }
  if (NUMBER.test(trimmed)) return { mode: 'number', text: trimmed }
  if (trimmed === 'true' || trimmed === 'false')
    return { mode: 'boolean', value: trimmed === 'true' }
  if (trimmed === 'today') return { mode: 'today' }
  if (trimmed === '()') return { mode: 'nothing' }
  return { mode: 'expression', expression }
}

/** The Rhai expression of a condition block. */
export function conditionExpression(block: ConditionBlock): string {
  if (block.mode === 'expression') return block.expression
  return `${block.handle} ${block.operator} ${valueExpression(block.value)}`
}

const COMPARISON = /^([A-Za-z_]\w*)\s*(==|!=|>=|<=|>|<)\s*(.+)$/s

/**
 * The block a condition reads as: a comparison of a value of the context
 * with a literal, as the editor writes one, or the expression itself.
 */
export function conditionBlock(
  expression: string,
  handles: readonly string[],
): ConditionBlock {
  const match = COMPARISON.exec(expression.trim())
  if (match && handles.includes(match[1])) {
    const value = valueBlock(match[3])
    if (value.mode !== 'expression') {
      return {
        mode: 'compare',
        handle: match[1],
        operator: match[2] as CompareOperator,
        value,
      }
    }
  }
  return { mode: 'expression', expression }
}

/** A name for an expression to use for a property, not among `taken`. */
export function handleNameFor(property: string, taken: readonly string[]): string {
  const base =
    property
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^(\d)/, '_$1')
      .slice(0, 48) || 'value'
  const reserved = new Set(['now', 'today', 'trigger', 'true', 'false', 'if', 'else', 'in', 'fn'])
  let name = reserved.has(base) ? `${base}_value` : base
  for (let suffix = 2; taken.includes(name); suffix += 1) name = `${base}_${suffix}`
  return name
}

export function newAutomationDraft(id: string): AutomationDraft {
  return {
    id,
    name: '',
    enabled: true,
    context: [],
    when: [],
    conditions: [],
    actions: [],
  }
}

/** The draft of a stored automation, its expressions read back as blocks. */
export function draftFromAutomation(id: string, automation: Automation): AutomationDraft {
  const context = Object.entries(automation.context ?? {}).map(([name, handle]) => ({
    name,
    property: handle.name,
  }))
  const handles = context.map((row) => row.name)
  return {
    id,
    name: automation.name,
    enabled: automation.enabled !== false,
    context,
    when: (automation.when ?? []).map((trigger) =>
      trigger.kind === 'changed'
        ? { kind: 'changed', handle: trigger.handle }
        : { kind: 'schedule', minutes: String(trigger.every_minutes) },
    ),
    conditions: (automation.if ?? []).map((condition) => conditionBlock(condition, handles)),
    actions: (automation.then ?? []).map((action) => ({
      kind: action.kind,
      handle: action.handle,
      value: valueBlock(action.value),
    })),
  }
}

/** The automation a draft stands for, as the core stores it. */
export function automationFromDraft(draft: AutomationDraft): Automation {
  const context: Record<string, AutomationHandle> = {}
  for (const row of draft.context) {
    context[row.name.trim()] = { kind: 'property', name: row.property.trim() }
  }
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    context,
    when: draft.when.map((trigger) =>
      trigger.kind === 'changed'
        ? { kind: 'changed', handle: trigger.handle }
        : {
            kind: 'schedule',
            every_minutes: Number.parseInt(trigger.minutes, 10) || 0,
          },
    ),
    if: draft.conditions.map(conditionExpression),
    // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
    then: draft.actions.map((action) => ({
      kind: action.kind,
      handle: action.handle,
      value: valueExpression(action.value),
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
 * The core's report of a draft, as the editor shows it: a problem of the
 * context names its row (the core counts values in name order, the editor
 * in the order they were added), and a name two rows share is a problem of
 * the second (the stored automation keeps one value per name).
 */
export function draftReport(
  draft: AutomationDraft,
  report: AutomationReport,
): AutomationReport {
  const names = [...new Set(draft.context.map((row) => row.name.trim()))].sort()
  const problems: AutomationProblem[] = report.problems.map((problem) => {
    if (problem.part !== 'context') return problem
    const name = names[problem.index]
    const row = draft.context.findIndex((entry) => entry.name.trim() === name)
    return { ...problem, index: row < 0 ? problem.index : row }
  })
  const seen = new Map<string, number>()
  draft.context.forEach((row, index) => {
    const name = row.name.trim()
    const first = seen.get(name)
    if (first === undefined) seen.set(name, index)
    else
      problems.push({
        part: 'context',
        index,
        message: `'${name}' already names value ${first + 1}`,
      })
  })
  return {
    ...report,
    analysis: problems.length > 0 ? null : report.analysis,
    problems,
  }
}

/** Where a problem is, in words, for the summary of a failed save. */
export function partLabel(problem: AutomationProblem): string {
  switch (problem.part) {
    case 'definition':
      return 'Automation'
    case 'context':
      return `Value ${problem.index + 1}`
    case 'trigger':
      return `Trigger ${problem.index + 1}`
    case 'condition':
      return `Condition ${problem.index + 1}`
    case 'action':
      return `Action ${problem.index + 1}`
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
