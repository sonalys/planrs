import {
  type ScheduleBlock,
  scheduleFromTrigger,
  scheduleProblem,
  scheduleTrigger,
} from './automationSchedule'
import {
  type Automation,
  type AutomationAction,
  type AutomationHandle,
  type AutomationProblem,
  type AutomationReport,
  type ChangeKind,
  type DslType,
  handleNameFor,
  handleType,
  type PageVariable,
  RESERVED,
  slotType,
  variableKey,
} from './automationTypes'

type TriggerBlock = { kind: ChangeKind; target: string } | ScheduleBlock

interface WriteBlock {
  kind: 'set' | 'append'

  target: string

  value: string
}

export interface ForEachBlock {
  kind: 'for_each'

  list: string

  item: string

  writes: WriteBlock[]
}

interface CallBlock {
  kind: 'call'
  value: string
  as: string
}

type ActionBlock = WriteBlock | ForEachBlock | CallBlock

interface DraftVariable {
  name: string
  handle: AutomationHandle
}

export interface AutomationDraft {
  id: string
  name: string
  enabled: boolean

  variables: DraftVariable[]
  when: TriggerBlock[]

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

export function renameInExpression(
  expression: string,
  from: string,
  to: string,
): string {
  let out = ''
  let index = 0
  const length = expression.length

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

function eachList(
  draft: AutomationDraft,
  each: ForEachBlock,
): Extract<AutomationHandle, { kind: 'list' }> | null {
  const root = /^[\s(]*([A-Za-z_][A-Za-z0-9_]*)/.exec(each.list)?.[1]
  const handle = root ? draftContext(draft)[root] : undefined
  return handle?.kind === 'list' ? handle : null
}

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

function draftContext(
  draft: AutomationDraft,
): Record<string, AutomationHandle> {
  const context: Record<string, AutomationHandle> = {}
  for (const { name, handle } of draft.variables) context[name.trim()] = handle
  return context
}

export function draftEnv(draft: AutomationDraft): Record<string, DslType> {
  const env: Record<string, DslType> = {}
  for (const [name, handle] of Object.entries(draftContext(draft)))
    env[name] = handleType(handle)
  env.old = { type: 'record', fields: { ...env } }
  return env
}

interface PathOption {
  path: string
  label: string
  type: DslType

  single: boolean
}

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

export function actionExpectedType(
  draft: AutomationDraft,
  action: ActionBlock,
  each?: ForEachBlock,
): DslType | null {
  if (action.kind === 'for_each' || action.kind === 'call') return null
  const paths = each ? forEachPaths(draft, each) : draftPaths(draft)
  const target = paths.find(
    (entry) => entry.path === action.target && entry.single,
  )
  if (!target || target.type.type === 'any') return null
  if (action.kind === 'set') {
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
