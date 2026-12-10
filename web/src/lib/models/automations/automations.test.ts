import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  analyzeAutomation,
  automationFunctions,
  checkExpression,
  completeExpression,
  initWasm,
  runAutomation,
  scheduleNextRuns,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type AutomationDraft,
  type AutomationHandle,
  type AutomationReport,
  type Checked,
  type Completion,
  type DslFunction,
  type DslType,
  type PageVariable,
  type ScheduleBlock,
  type ScheduleTrigger,
  actionExpectedType,
  addVariable,
  automationFromDraft,
  automationLabels,
  changeKinds,
  describeRun,
  draftEnv,
  draftFromAutomation,
  draftPaths,
  draftReport,
  forEachEnv,
  forEachPaths,
  handleNameFor,
  handleType,
  identifierFor,
  handleSlots,
  locationLabels,
  newAutomationDraft,
  parseAutomationRuns,
  parseAutomations,
  problemsOf,
  renameInExpression,
  renameVariable,
  formatRunTime,
  scheduleDescription,
  scheduleFromTrigger,
  scheduleInMode,
  scheduleLabel,
  scheduleMinutes,
  scheduleProblem,
  scheduleTrigger,
  slotsAt,
  typeLabel,
  usesOtherDocuments,
  variableDescription,
  variableKey,
} from './automations'
import { removeEntryLabels } from '@/lib/collab/entryLabels.svelte'

/*
 * Requirements (DR-0062, DR-0063): an automation's variables are typed
 * values of the page, objects included (FR-AUTO-040, FR-AUTO-045); its
 * conditions and written values are expressions the core's language
 * service types, checks, and completes (FR-AUTO-046–FR-AUTO-048,
 * FR-AUTO-050); the core runs inside a write the automations that use only
 * the page's properties (FR-AUTO-010, FR-AUTO-014) and the device runs
 * beside it the ones that use other documents (FR-AUTO-041, FR-AUTO-044).
 */

beforeAll(async () => {
  await initWasm()
})

const status: AutomationHandle = {
  kind: 'property',
  name: 'Status',
  type: 'string',
  source: { kind: 'property', label: 'Status' },
}
const count: AutomationHandle = {
  kind: 'property',
  name: 'Ticked',
  type: 'integer',
  source: { kind: 'property', label: 'Ticked' },
}
const log: AutomationHandle = {
  kind: 'property',
  name: 'Log',
  type: 'list',
  item_type: 'date',
  source: { kind: 'property', label: 'Log' },
}
/** A checklist whole: its entries, looked up when it runs (DR-0065). */
const launch: AutomationHandle = {
  kind: 'list',
  block: 'b1',
  fields: {
    checked: { name: 'done', type: 'boolean' },
    label: { name: 'title', type: 'string' },
  },
  source: { kind: 'checklist', label: 'Launch', block: 'b1', fields: { checked: 'checked', label: 'label' } },
}
/** A checklist entry: its tick and its label, in the entry's document. */
const task: AutomationHandle = {
  kind: 'object',
  fields: {
    checked: { name: 'done', document: 'e1', type: 'boolean' },
    label: { name: 'title', document: 'e1', type: 'string' },
  },
  source: {
    kind: 'entry',
    label: 'Launch › Write spec',
    block: 'b1',
    fields: { checked: 'checked', label: 'label' },
  },
}

function variable(handle: AutomationHandle): PageVariable {
  return {
    key: variableKey(handle),
    label: handle.source?.label ?? '',
    description: variableDescription(handle),
    path: handle.kind === 'object' ? ['Checklist: Launch'] : ['Properties'],
    name: handle.source?.label.split(' › ').at(-1) ?? '',
    handle,
  }
}

/** When the entry is ticked, count it and stamp the status. */
function countTicks(): AutomationDraft {
  const draft = newAutomationDraft('a1')
  draft.name = 'Count ticks'
  for (const handle of [task, count, status]) addVariable(draft, variable(handle))
  draft.when = [{ kind: 'changed', target: 'write_spec.checked' }]
  draft.conditions = ['write_spec.checked && status != "Done"']
  draft.actions = [
    { kind: 'set', target: 'ticked', value: 'ticked + 1' },
    { kind: 'set', target: 'write_spec.label', value: 'write_spec.label + " (done)"' },
  ]
  return draft
}

function analyze(draft: AutomationDraft): AutomationReport {
  return draftReport(
    draft,
    JSON.parse(analyzeAutomation(JSON.stringify(automationFromDraft(draft)), '', '{}', '{}')) as AutomationReport,
  )
}

function check(expression: string, env: Record<string, DslType>, expected: DslType | null): Checked {
  return JSON.parse(
    checkExpression(expression, JSON.stringify(env), JSON.stringify(expected)),
  ) as Checked
}

function complete(expression: string, cursor: number, env: Record<string, DslType>): Completion[] {
  return JSON.parse(
    completeExpression(expression, cursor, JSON.stringify(env), 'null'),
  ) as Completion[]
}

describe('automation variables and drafts', () => {
  // FR-AUTO-040, FR-AUTO-045: a variable is one value or an object, each
  // value with its type, named by a path.
  it('names variables, their types, and their paths', () => {
    const draft = countTicks()
    expect(draft.variables.map((entry) => entry.name)).toEqual(['write_spec', 'ticked', 'status'])
    const types = {
      write_spec: {
        type: 'record',
        fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
      },
      ticked: { type: 'integer' },
      status: { type: 'string' },
    }
    // FR-AUTO-053: `old` holds each of them as it was before the change.
    expect(draftEnv(draft)).toEqual({ ...types, old: { type: 'record', fields: types } })
    expect(draftPaths(draft).map((entry) => [entry.path, entry.label, entry.single])).toEqual([
      ['write_spec', 'Launch › Write spec', false],
      ['write_spec.checked', 'Launch › Write spec › checked', true],
      ['write_spec.label', 'Launch › Write spec › label', true],
      ['ticked', 'Ticked', true],
      ['status', 'Status', true],
    ])
    expect(typeLabel(handleType(task))).toBe('{ checked: boolean, label: text }')
    expect(variableDescription(task)).toBe('Checklist entry · { checked: boolean, label: text }')
    expect(typeLabel(handleType(log))).toBe('[]date')
    // Adding the same value again uses the name it has.
    expect(addVariable(draft, variable(task))).toBe('write_spec')
    expect(draft.variables).toHaveLength(3)
  })

  // FR-AUTO-100: a list's type reads `[]` and its item's, with no article:
  // a list of objects, a list of lists, `[]anything` when its items' type
  // is not known.
  it("names a list's type as [] and its item's", () => {
    expect(typeLabel({ type: 'list' })).toBe('[]anything')
    expect(typeLabel({ type: 'list', item: { type: 'integer' } })).toBe('[]whole number')
    expect(typeLabel({ type: 'list', item: { type: 'user' } })).toBe('[]user')
    expect(typeLabel({ type: 'list', item: { type: 'list', item: { type: 'string' } } })).toBe('[][]text')
    expect(
      typeLabel({
        type: 'list',
        item: { type: 'record', fields: { checked: { type: 'boolean' }, label: { type: 'string' } } },
      }),
    ).toBe('[]{ checked: boolean, label: text }')
    expect(typeLabel({ type: 'record', fields: { tags: { type: 'list', item: { type: 'reference' } } } })).toBe(
      '{ tags: []page }',
    )
    // A stored list whose items' type is not known, and one of lists.
    const untyped: AutomationHandle = { ...log, item_type: undefined }
    expect(typeLabel(handleType(untyped))).toBe('[]anything')
    expect(variableDescription(untyped)).toBe('Page property · []anything')
    expect(typeLabel(handleType({ ...log, item_type: 'list' }))).toBe('[][]anything')
  })

  // FR-AUTO-031: the draft is the stored automation, and back.
  it('stores a draft and reads it back', () => {
    const draft = countTicks()
    draft.when.push({ kind: 'schedule', mode: 'interval', every: '2', unit: 'hours' })
    const automation = automationFromDraft(draft)
    expect(automation.context.write_spec).toEqual(task)
    expect(automation.when).toEqual([
      { kind: 'changed', handle: 'write_spec.checked' },
      { kind: 'schedule', every_minutes: 120 },
    ])
    expect(automation.if).toEqual(['write_spec.checked && status != "Done"'])
    expect(automation.then[1]).toEqual({
      kind: 'set',
      handle: 'write_spec.label',
      value: 'write_spec.label + " (done)"',
    })
    const read = draftFromAutomation('a1', automation)
    expect(read).toEqual(draft)
    expect(scheduleMinutes({ every: '1.5', unit: 'hours' })).toBe(0)
    expect(scheduleMinutes({ every: '3', unit: 'days' })).toBe(4320)
  })

  // FR-AUTO-056: only a list or a dictionary gets and loses items.
  it('offers the ways a change can fire by the value\'s type', () => {
    const draft = countTicks()
    addVariable(draft, variable(log))
    expect(changeKinds(draft, 'status')).toEqual([{ value: 'changed', label: 'changes' }])
    expect(changeKinds(draft, 'log').map((kind) => kind.label)).toEqual([
      'changes',
      'gets an item',
      'loses an item',
    ])
    draft.when = [{ kind: 'added', target: 'log' }]
    expect(automationFromDraft(draft).when).toEqual([{ kind: 'added', handle: 'log' }])
    expect(draftFromAutomation('a1', automationFromDraft(draft)).when).toEqual(draft.when)
  })

  // FR-AUTO-072: a list's item type is a type of its own (a date a time).
  it('tells what an action must give by what it writes', () => {
    const draft = countTicks()
    addVariable(draft, variable(log))
    expect(actionExpectedType(draft, draft.actions[0])).toEqual({ type: 'integer' })
    expect(actionExpectedType(draft, { kind: 'set', target: 'log', value: '' })).toEqual({
      type: 'list',
      item: { type: 'time' },
    })
    // A date is a time (FR-AUTO-058).
    expect(actionExpectedType(draft, { kind: 'append', target: 'log', value: '' })).toEqual({
      type: 'time',
    })
    // An object whole is not one value.
    expect(actionExpectedType(draft, { kind: 'set', target: 'write_spec', value: '' })).toBeNull()
  })

  // FR-AUTO-076: a value inside a dictionary is told apart by its keys.
  it('tells a value inside a dictionary from the dictionary', () => {
    const meta: AutomationHandle = { kind: 'property', name: 'Meta', type: 'dict' }
    const owner: AutomationHandle = { ...meta, type: 'string', path: ['owner'] }
    expect(variableKey(meta)).not.toBe(variableKey(owner))
    expect(handleSlots(owner)[0].slot.path).toEqual(['owner'])
    const automation = {
      name: 'x',
      enabled: true,
      context: { owner: { ...owner, source: { kind: 'property' as const, label: 'Meta › owner' } } },
      when: [],
      if: [],
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
      then: [],
    }
    expect(
      locationLabels(automation, [
        { property: 'Meta', path: ['owner'] },
        { property: 'Meta', path: ['stage'] },
      ]),
    ).toEqual(['Meta › owner', 'Meta › stage'])
  })

  // FR-AUTO-052: renaming a value renames it wherever the automation
  // names it, and nowhere else.
  it('renames a value in triggers, conditions, and actions', () => {
    const draft = countTicks()
    draft.when.push({ kind: 'changed', target: 'write_spec' })
    expect(renameVariable(draft, 0, 'task')).toBeNull()
    expect(draft.variables[0].name).toBe('task')
    expect(draft.when).toEqual([
      { kind: 'changed', target: 'task.checked' },
      { kind: 'changed', target: 'task' },
    ])
    expect(draft.conditions).toEqual(['task.checked && status != "Done"'])
    expect(draft.actions[1]).toEqual({
      kind: 'set',
      target: 'task.label',
      value: 'task.label + " (done)"',
    })
    // The renamed names hold. (Watching the whole entry watches the label
    // it writes: the page's core refuses that on saving, FR-AUTO-063.)
    expect(analyze(draft).problems).toEqual([])

    // A name that cannot be used changes nothing.
    expect(renameVariable(draft, 0, 'status')).toMatch(/already names/)
    expect(renameVariable(draft, 0, '2nd')).toMatch(/is no name/)
    expect(renameVariable(draft, 0, 'today')).toMatch(/keeps for itself/)
    expect(draft.variables[0].name).toBe('task')
    expect(draft.conditions).toEqual(['task.checked && status != "Done"'])
  })

  it('renames the name only, not text, fields, or functions', () => {
    const rename = (expression: string) => renameInExpression(expression, 'count', 'total')
    expect(rename('count + 1')).toBe('total + 1')
    expect(rename('"count" + count')).toBe('"count" + total')
    expect(rename('"a \\"count\\" b" != count')).toBe('"a \\"count\\" b" != total')
    expect(rename('row.count + count')).toBe('row.count + total')
    expect(rename('count(log) > count')).toBe('count(log) > total')
    expect(rename('log.count() > count')).toBe('log.count() > total')
    expect(rename('recount + count_2 + count')).toBe('recount + count_2 + total')
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a Rhai template string, as text.
    const template = '`count: ${count + 1} of ${row.count}`'
    expect(rename(template)).toBe(template.replace('${count', '${total'))
    expect(rename('count // count')).toBe('total // count')
    expect(rename('count /* count */ > 0..count')).toBe('total /* count */ > 0..total')
    expect(rename('1count')).toBe('1count')
  })

  it('makes names expressions can use', () => {
    expect(handleNameFor('Tasks › Write spec', [])).toBe('write_spec')
    expect(handleNameFor('Due date', ['due_date'])).toBe('due_date_2')
    expect(identifierFor('2nd try')).toBe('_2nd_try')
    expect(identifierFor('Ünïcode!')).toBe('unicode')
    expect(identifierFor('today')).toBe('today_value')
    expect(identifierFor('***')).toBe('value')
  })

  it('says how often a schedule runs', () => {
    expect(scheduleLabel(1)).toBe('every minute')
    expect(scheduleLabel(15)).toBe('every 15 minutes')
    expect(scheduleLabel(120)).toBe('every 2 hours')
    expect(scheduleLabel(1440)).toBe('every day')
  })
})

describe('For each', () => {
  /** Ticks every open entry of the checklist and logs it. */
  function closeOpen(): AutomationDraft {
    const draft = newAutomationDraft('a4')
    draft.name = 'Close open tasks'
    addVariable(draft, variable(launch))
    renameVariable(draft, 0, 'tasks')
    addVariable(draft, variable(status))
    draft.when = [{ kind: 'changed', target: 'status' }]
    draft.actions = [
      {
        kind: 'for_each',
        list: 'tasks.filter(|t| !t.checked)',
        item: 'task',
        writes: [
          { kind: 'set', target: 'task.checked', value: 'true' },
          { kind: 'set', target: 'task.label', value: 'task.label + " (" + status + ")"' },
        ],
      },
    ]
    return draft
  }

  // FR-AUTO-081, FR-AUTO-083: a list's type, and a For each's item with
  // its fields, offered where its writes are written.
  it('gives the writes of a For each its item', () => {
    const draft = closeOpen()
    const [each] = draft.actions
    if (each.kind !== 'for_each') throw new Error('no For each')
    expect(typeLabel(handleType(launch))).toBe('[]{ checked: boolean, label: text }')
    expect(forEachPaths(draft, each).map((entry) => entry.path)).toEqual([
      'task.checked',
      'task.label',
      'status',
    ])
    expect(forEachEnv(draft, each).task).toEqual({
      type: 'record',
      fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
    })
    expect(actionExpectedType(draft, each.writes[0], each)).toEqual({ type: 'boolean' })
    // A list and its fields are watched, never written whole.
    expect(draftPaths(draft).filter((entry) => entry.path.startsWith('tasks'))).toMatchObject([
      { path: 'tasks', single: false },
      { path: 'tasks.checked', single: false },
      { path: 'tasks.label', single: false },
    ])
  })

  // FR-AUTO-083, FR-AUTO-052: stored as the core reads it, read back, and
  // renamed with the values it uses; the core accepts it and lists it.
  it('is stored, renamed, and checked by the core', () => {
    const draft = closeOpen()
    const automation = automationFromDraft(draft)
    expect(automation.then[0]).toEqual({
      kind: 'for_each',
      list: 'tasks.filter(|t| !t.checked)',
      item: 'task',
      // biome-ignore lint/suspicious/noThenProperty: a For each's stored THEN list (DR-0065); an array is no thenable.
      then: [
        { kind: 'set', handle: 'task.checked', value: 'true' },
        { kind: 'set', handle: 'task.label', value: 'task.label + " (" + status + ")"' },
      ],
    })
    expect(draftFromAutomation('a4', automation).actions).toEqual(draft.actions)
    const report = analyze(draft)
    expect(report.problems).toEqual([])
    expect(report.listing).toContain('for task in tasks.filter(|t| !t.checked) {')
    expect(report.analysis?.lists).toEqual(['b1'])

    renameVariable(draft, 0, 'todo')
    renameVariable(draft, 1, 'state')
    const [each] = draft.actions
    if (each.kind !== 'for_each') throw new Error('no For each')
    expect(each.list).toBe('todo.filter(|t| !t.checked)')
    expect(each.writes[1]).toEqual({
      kind: 'set',
      target: 'task.label',
      value: 'task.label + " (" + state + ")"',
    })
    // A write of the wrong type in an item is the For each's problem.
    each.writes[0].value = '"yes"'
    expect(analyze(draft).problems).toMatchObject([
      { part: 'action', index: 0, message: 'in each item, This gives text; a boolean is needed' },
    ])
  })
})

describe('automations in the core', () => {
  // FR-AUTO-004, FR-AUTO-005, FR-AUTO-008, FR-AUTO-041
  it('analyses an automation that uses another document', () => {
    const draft = countTicks()
    const automation = automationFromDraft(draft)
    const report = analyze(draft)
    expect(report.problems).toEqual([])
    expect(report.analysis).toMatchObject({ runs_offline: true, needs_server: false, documents: ['e1'] })
    expect(locationLabels(automation, report.analysis?.watches ?? [])).toEqual([
      'Launch › Write spec › checked',
    ])
    expect(locationLabels(automation, report.analysis?.writes ?? []).sort()).toEqual([
      'Launch › Write spec › label',
      'Ticked',
    ])
    expect(usesOtherDocuments(automation)).toBe(true)
    expect(slotsAt(automation.context, 'write_spec').map((slot) => slot.name)).toEqual(['done', 'title'])
    expect(report.listing).toContain('let write_spec = value("Launch › Write spec");')
  })

  // FR-AUTO-007, FR-AUTO-032, FR-AUTO-042: every problem is named with
  // its part; a variable's by its row, whatever order they were added in.
  it('names each problem by the part it is about', () => {
    const draft = countTicks()
    draft.name = ''
    draft.when = [{ kind: 'schedule', mode: 'interval', every: '5', unit: 'minutes' }]
    const report = analyze(draft)
    expect(report.analysis).toBeNull()
    expect(problemsOf(report, 'definition')).toEqual(['needs a name'])
    // A schedule cannot use the entry's document.
    expect(problemsOf(report, 'trigger', 0)[0]).toMatch(/schedule can use only this page/)

    draft.variables[2].name = 'write_spec'
    expect(problemsOf(analyze(draft), 'context', 2)).toEqual([
      "'write_spec' already names value 1",
    ])

    draft.when = [{ kind: 'schedule', mode: 'interval', every: '0', unit: 'minutes' }]
    expect(problemsOf(analyze(draft), 'trigger', 0)).toEqual(['needs how often, in whole units'])
  })

  // FR-AUTO-010, FR-AUTO-014, FR-AUTO-015: an automation that uses only
  // the page's properties runs inside the write, in its update.
  it('runs a page-only automation in the update of the change', () => {
    const draft = newAutomationDraft('a1')
    draft.name = 'Mark done'
    addVariable(draft, variable(status))
    addVariable(draft, variable(count))
    draft.when = [{ kind: 'changed', target: 'ticked' }]
    draft.conditions = ['ticked >= 3']
    draft.actions = [{ kind: 'set', target: 'status', value: '"Done"' }]
    const page = new WasmCrdtDocument()
    page.setAutomation('a1', JSON.stringify(automationFromDraft(draft)))
    expect(parseAutomations(page.automations()).map(([id]) => id)).toEqual(['a1'])
    page.takeAutomationRuns()

    const update = page.setProperty('Ticked', JSON.stringify({ type: 'integer', value: 3 }))
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toEqual([{ automation: 'a1', name: 'Mark done', result: 'ran', changed: ['Status'] }])
    expect(describeRun(runs[0])).toBe('Automation “Mark done” changed Status')
    expect(JSON.parse(page.takeLocalChanges())).toEqual({ properties: { Ticked: null } })

    const other = new WasmCrdtDocument()
    other.applyUpdate(update)
    const properties = (JSON.parse(other.snapshot()) as { properties: Record<string, unknown> })
      .properties
    expect(properties.Status).toEqual({ type: 'string', value: 'Done' })
    expect(parseAutomationRuns(other.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(other.takeLocalChanges())).toEqual({})
  })

  // FR-AUTO-041, FR-AUTO-044, FR-AUTO-013: an automation that uses another
  // document is not run inside the write: the device runs it beside it,
  // each document written through its own copy, and nothing chains.
  it('runs an automation across documents beside the write', () => {
    const automation = automationFromDraft(countTicks())
    const page = new WasmCrdtDocument()
    page.setAutomation('a1', JSON.stringify(automation))
    page.setProperty('Status', JSON.stringify({ type: 'string', value: 'Doing' }))
    page.takeLocalChanges()
    const entry = new WasmCrdtDocument()
    entry.setProperty('title', JSON.stringify('Write spec'))
    entry.takeLocalChanges()

    // The member ticks the entry: its document says what changed, and the
    // page's core ran nothing by itself.
    entry.setProperty('done', JSON.stringify({ type: 'boolean', value: true }))
    expect(JSON.parse(entry.takeLocalChanges())).toEqual({ properties: { done: null } })
    expect(parseAutomationRuns(entry.takeAutomationRuns())).toEqual([])

    const properties = (document: WasmCrdtDocument) =>
      (JSON.parse(document.snapshot()) as { properties: Record<string, unknown> }).properties
    const stored = [
      // What the tick replaced: nothing was there before.
      { document: 'e1', property: 'done', value: properties(entry).done ?? null, changed: true, old: null },
      { document: 'e1', property: 'title', value: properties(entry).title ?? null },
      { property: 'Ticked', value: properties(page).Ticked ?? null },
      { property: 'Status', value: properties(page).Status ?? null },
    ]
    const report = JSON.parse(
      runAutomation(
        JSON.stringify(automation),
        JSON.stringify(stored),
        '{}',
        '{}',
        JSON.stringify({ kind: 'changed', handle: 'write_spec.checked' }),
        Date.UTC(2026, 11, 4), '', '{}', '{}',
      ),
    ) as { outcome: string; writes: Array<{ document?: string; property: string; value: unknown }> }
    expect(report).toMatchObject({
      outcome: 'ran',
      writes: [
        { property: 'Ticked', value: { type: 'integer', value: 1 } },
        { document: 'e1', property: 'title', value: 'Write spec (done)' },
      ],
      trace: {
        v: 1,
        origin: 'client',
        status: 'ran',
      },
    })

    page.applyAutomationWrites(JSON.stringify(report.writes.filter((write) => !write.document)))
    entry.applyAutomationWrites(
      JSON.stringify(
        report.writes
          .filter((write) => write.document === 'e1')
          .map(({ property, value }) => ({ property, value })),
      ),
    )
    expect(properties(page).Ticked).toEqual({ type: 'integer', value: 1 })
    expect(properties(entry).title).toBe('Write spec (done)')
    // What the automation wrote is no change of the device's: nothing more runs.
    expect(JSON.parse(page.takeLocalChanges())).toEqual({})
    expect(JSON.parse(entry.takeLocalChanges())).toEqual({})
    // A copy is written its own document's values only.
    expect(() => page.applyAutomationWrites(JSON.stringify(report.writes))).toThrow()
  })

  // FR-AUTO-010, FR-AUTO-041, FR-AUTO-086, FR-AUTO-087 (DR-0066): a
  // checklist of the page is a list of its entry blocks, run inside the
  // write; the editor's own change is merged as the device's and runs what
  // it fires, the same change from elsewhere nothing.
  it("runs a checklist of the page inside the write, the editor's change too", () => {
    const tasks: AutomationHandle = {
      kind: 'list',
      block: 'list',
      in_page: true,
      fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
      source: { kind: 'checklist', label: 'Tasks' },
    }
    const progress = {
      name: 'Progress',
      enabled: true,
      context: { tasks, progress: { kind: 'property' as const, name: 'Progress', type: 'integer' as const } },
      when: [{ kind: 'changed' as const, handle: 'tasks.checked' }],
      if: [],
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
      then: [
        { kind: 'set' as const, handle: 'progress', value: 'tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)' },
      ],
    }
    const welcome = {
      name: 'Welcome',
      enabled: true,
      context: { tasks, note: { kind: 'property' as const, name: 'Note', type: 'string' as const } },
      when: [
        { kind: 'added' as const, handle: 'tasks' },
        { kind: 'removed' as const, handle: 'tasks' },
      ],
      if: [],
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
      then: [
        {
          kind: 'set' as const,
          handle: 'note',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a Rhai template, not a JavaScript one.
          value: '`${trigger.kind} ${(trigger.added + trigger.removed)[0].label}`',
        },
      ],
    }
    expect(usesOtherDocuments(progress)).toBe(false)
    const analysed = (automation: unknown) =>
      (JSON.parse(analyzeAutomation(JSON.stringify(automation), '', '{}', '{}')) as AutomationReport).analysis
    expect(locationLabels(welcome, analysed(welcome)?.watches ?? [])).toEqual(['Tasks'])
    expect(locationLabels(progress, analysed(progress)?.watches ?? [])).toEqual(['Tasks › checked'])

    const page = new WasmCrdtDocument()
    page.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
    page.addBlocks(
      JSON.stringify(
        [
          ['e1', 'Plan', false],
          ['e2', 'Build', true],
          ['e3', 'Ship', false],
        ].map(([id, label, checked]) => ({
          block: { id, type: 'entry', label, checked, indent: 0 },
          parent: 'list',
        })),
      ),
    )
    page.setAutomation('a1', JSON.stringify(progress))
    page.setAutomation('a2', JSON.stringify(welcome))
    page.takeAutomationRuns()
    page.takeLocalChanges()

    // A tick: its field, its value before, and the write in its update.
    const ticked = page.setBlockFields('e1', JSON.stringify({ checked: true }))
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([
      { automation: 'a1', name: 'Progress', result: 'ran', changed: ['Progress'] },
    ])
    expect(JSON.parse(page.takeLocalChanges())).toEqual({ fields: { e1: { checked: false } } })
    const reader = new WasmCrdtDocument()
    reader.applyUpdate(page.encodeState())
    expect(parseAutomationRuns(reader.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(reader.takeLocalChanges())).toEqual({})
    expect(ticked.length).toBeGreaterThan(2)

    // The editor takes Build out with a deletion across sections.
    const editor = new Y.Doc()
    Y.applyUpdate(editor, page.encodeState())
    let removal: Uint8Array = new Uint8Array()
    editor.on('update', (update: Uint8Array) => {
      removal = update
    })
    editor.transact(() => {
      const order = editor.getArray<string>('list:display-order')
      order.delete(order.toArray().indexOf('e2'), 1)
      editor.getMap('map:blocks').delete('e2')
      editor.getMap('map:parents').delete('e2')
      for (const field of ['checked', 'indent']) editor.getMap('map:fields').delete(`e2|${field}`)
      // Its label goes with it, as the editor's deletion removes it.
      removeEntryLabels(editor, new Set(['e2']))
    })
    const twin = new WasmCrdtDocument()
    twin.applyUpdate(page.encodeState())

    const written = page.mergeLocalUpdate(removal)
    expect(written.length).toBeGreaterThan(2)
    expect(parseAutomationRuns(page.takeAutomationRuns()).map((run) => run.automation)).toEqual(['a1', 'a2'])
    expect((JSON.parse(page.snapshot()) as { properties: Record<string, unknown> }).properties.Note).toEqual({
      type: 'string',
      value: 'removed Build',
    })
    expect(JSON.parse(page.takeLocalChanges())).toEqual({
      fields: { e2: { checked: true, indent: 0 } },
      labels: { e2: 'Build' },
      inside: {
        list: [
          { id: 'e1', type: 'entry' },
          { id: 'e2', type: 'entry' },
          { id: 'e3', type: 'entry' },
        ],
      },
    })

    twin.mergeTrustedUpdate(removal)
    expect(parseAutomationRuns(twin.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(twin.takeLocalChanges())).toEqual({})
  })

  // FR-AUTO-044, FR-AUTO-086, FR-AUTO-040 (DR-0066): the device runs a
  // checklist of the page with its members now and as they were, an
  // entry's label read as the text it shows.
  it('runs a checklist of the page on the device, with its members before', () => {
    const tasks: AutomationHandle = {
      kind: 'list',
      block: 'list',
      in_page: true,
      fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
      source: { kind: 'checklist', label: 'Tasks' },
    }
    const welcome = {
      name: 'Welcome',
      enabled: true,
      context: { tasks, note: { kind: 'property' as const, name: 'Note', type: 'string' as const } },
      when: [{ kind: 'removed' as const, handle: 'tasks' }],
      if: [],
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
      then: [
        {
          kind: 'set' as const,
          handle: 'note',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: a Rhai template, not a JavaScript one.
          value: '`${trigger.removed[0].label} of ${old.tasks.count()}`',
        },
      ],
    }
    const own = (id: string) => ({
      checked: { name: 'checked', block: id, type: 'boolean' },
      label: { name: 'label', block: id, type: 'string' },
    })
    const stored = [
      { block: 'e1', property: 'checked', value: false },
      // An entry's label is the plain text of its label (DR-0068 (d)).
      { block: 'e1', property: 'label', value: 'Plan' },
      // Removed: nothing now, and what it held before the change.
      { block: 'e2', property: 'checked', value: null, changed: true, old: true },
      { block: 'e2', property: 'label', value: null, changed: true, old: 'Build & test' },
      { block: 'e3', property: 'checked', value: true },
      { block: 'e3', property: 'label', value: 'Release' },
    ]
    const run = (before: unknown) =>
      JSON.parse(
        runAutomation(
          JSON.stringify(welcome),
          JSON.stringify(stored),
          JSON.stringify({ tasks: [own('e1'), own('e3')] }),
          JSON.stringify(before),
          JSON.stringify({ kind: 'changed', handle: 'tasks' }),
          0, '', '{}', '{}',
        ),
      ) as { outcome: string; writes?: unknown[] }
    expect(run({ tasks: [own('e1'), own('e2'), own('e3')] })).toMatchObject({
      outcome: 'ran',
      writes: [
        { property: 'Note', value: { type: 'string', value: 'Build & test of 3' } },
      ],
      trace: {
        v: 1,
        origin: 'client',
        status: 'ran',
      },
    })
    // Without the members before, the list lost nothing.
    expect(run({})).toEqual({ outcome: 'idle' })
  })

  it('says nothing of a run that skipped or changed nothing', () => {
    expect(describeRun({ automation: 'a', name: 'A', result: 'skipped', condition: 0 })).toBeNull()
    expect(describeRun({ automation: 'a', name: 'A', result: 'ran', changed: [] })).toBeNull()
    expect(describeRun({ automation: 'a', name: 'A', result: 'failed', message: 'boom' })).toBe(
      'Automation “A” failed: boom',
    )
    expect(parseAutomationRuns('not json')).toEqual([])
    expect(parseAutomations('[1]')).toEqual([])
  })
})

describe('the expression language', () => {
  const env = draftEnv(countTicks())

  // FR-AUTO-046: one catalog, each entry with the types it takes and gives.
  it('lists its functions with their types', () => {
    const functions = JSON.parse(automationFunctions()) as DslFunction[]
    const contains = functions.find((entry) => entry.id === 'contains')
    expect(contains).toMatchObject({
      name: 'contains',
      form: 'call',
      returns: 'boolean',
      params: [{ type: 'text' }, { type: 'text' }],
    })
    expect(functions.find((entry) => entry.name === '&&')).toMatchObject({ form: 'infix' })
    expect(new Set(functions.map((entry) => entry.id)).size).toBe(functions.length)
  })

  // FR-AUTO-047: the type an expression gives, with and, or, and not, and
  // an object's fields.
  it('types an expression', () => {
    const condition = check(
      '(write_spec.checked || !status.contains("x")) && ticked + 1 >= 3',
      env,
      { type: 'boolean' },
    )
    expect(condition.diagnostics).toEqual([])
    expect(condition.understood).toBe(true)
    expect(condition.type).toEqual({ type: 'boolean' })
    expect(condition.type_name).toBe('a boolean')
    expect(check('write_spec.label.length()', env, null).type).toEqual({ type: 'integer' })
    expect(check('write_spec', env, null).type).toEqual(env.write_spec)
  })

  // FR-AUTO-119 (DR-0070): a template is text, each `${…}` in it checked
  // and completed as code, with positions in UTF-16 units across its parts.
  it('reads a template as text and the code in it as code', () => {
    const done = check(`\`😀 \${status} at \${ticked}\``, env, { type: 'string' })
    expect(done).toMatchObject({ understood: true, type: { type: 'string' }, diagnostics: [] })
    const expression = `\`😀 \${ nope } \${[status]}\``
    const found = check(expression, env, null)
    expect(
      found.diagnostics.map(({ from, to, severity }) => [expression.slice(from, to), severity]),
    ).toEqual([
      ['nope', 'error'],
      ['[status]', 'error'],
    ])
    expect(check(`"a \${nope}"`, env, null).diagnostics).toEqual([])
    const typing = `\`😀 \${write_spec.`
    const offered = complete(typing, typing.length, env)
    expect(offered.map((completion) => completion.label)).toContain('checked')
    expect(offered[0]).toMatchObject({ from: typing.length, to: typing.length })
  })

  // FR-AUTO-100: a list's type reads `[]` and its item's, with no
  // article, in what the checker gives and says.
  it("names a list's type as [] and its item's", () => {
    const tags = check('[status]', env, { type: 'integer' })
    expect(tags.type_name).toBe('[]text')
    expect(tags.diagnostics[0].message).toBe('This gives []text; a whole number is needed')
    expect(check('[[status]]', env, null).type_name).toBe('[][]text')
    expect(check('[write_spec]', env, null).type_name).toBe('[]object')
    expect(check('ticked', env, { type: 'list' }).diagnostics[0].message).toBe(
      'This gives a whole number; []anything is needed',
    )
  })

  // FR-AUTO-047: each problem with where it is.
  it('says what is wrong and where', () => {
    const missing = check('write_spec.done', env, null)
    expect(missing.diagnostics).toHaveLength(1)
    expect(missing.diagnostics[0]).toMatchObject({ severity: 'error' })
    expect('write_spec.done'.slice(missing.diagnostics[0].from, missing.diagnostics[0].to)).toContain(
      'done',
    )
    expect(check('nope == 1', env, null).diagnostics[0]).toMatchObject({
      severity: 'error',
      from: 0,
      to: 4,
    })
    expect(check('status.count()', env, null).diagnostics[0].severity).toBe('error')
    // A condition that gives neither true nor false; a number written to text.
    expect(check('ticked + 1', env, { type: 'boolean' }).diagnostics[0].severity).toBe('error')
    expect(check('ticked + 1', env, { type: 'string' }).diagnostics[0].severity).toBe('error')
    expect(check('ticked + 1', env, { type: 'integer' }).diagnostics).toEqual([])
    expect(check('ticked +', env, null).diagnostics[0].severity).toBe('error')
  })

  // FR-AUTO-048: names; after a `.`, an object's fields and the functions
  // that take the type before it.
  it('offers what can be written at a place', () => {
    const top = complete('', 0, env).map((entry) => entry.label)
    expect(top).toEqual(expect.arrayContaining(['write_spec', 'ticked', 'status', 'today']))

    const fields = complete('write_spec.', 11, env)
    expect(fields.slice(0, 2).map((entry) => [entry.label, entry.kind])).toEqual([
      ['checked', 'field'],
      ['label', 'field'],
    ])

    const text = complete('status.', 7, env).map((entry) => entry.label)
    expect(text).toEqual(expect.arrayContaining(['contains', 'lower', 'length', 'is_empty']))
    expect(text).not.toContain('count')

    const narrowed = complete('status.con', 10, env)
    expect(narrowed[0]).toMatchObject({ label: 'contains', kind: 'function', from: 7, to: 10 })
    expect(narrowed[0].insert).toBe('contains(')
    expect(complete('"in a str', 9, env)).toEqual([])
  })

  // FR-AUTO-101, FR-AUTO-105: after a list, its aggregates and the
  // functions that shape it, with the types they give, through WASM.
  it('offers the list functions with their types', () => {
    const receiver = '[ticked, 2].'
    const offered = complete(receiver, receiver.length, env)
    expect(offered.find((entry) => entry.label === 'sum')).toMatchObject({
      kind: 'function',
      detail: '→ a whole number',
      insert: 'sum()',
    })
    expect(offered.find((entry) => entry.label === 'take')?.detail).toBe('a whole number → []whole number')
    expect(check('[ticked, 2.5].max()', env, null).type).toEqual({ type: 'float' })
    expect(check('[status].sum()', env, null).diagnostics[0].severity).toBe('error')
  })

  // FR-AUTO-139–FR-AUTO-141: append offered with the list's item type,
  // append_all with its own, join only after a list of text, which a list
  // of other items is told how to reach, through WASM.
  it('offers append, append_all, and join with their types', () => {
    const receiver = '[status].'
    const offered = complete(receiver, receiver.length, env)
    expect(offered.find((entry) => entry.label === 'append')).toMatchObject({
      kind: 'function',
      detail: 'text, … → []text',
      insert: 'append(',
    })
    expect(offered.find((entry) => entry.label === 'append_all')?.detail).toBe('[]text → []text')
    expect(offered.find((entry) => entry.label === 'join')?.detail).toBe('text → text')
    const numbers = '[ticked, 2].'
    const forNumbers = complete(numbers, numbers.length, env).map((entry) => entry.label)
    expect(forNumbers).toContain('append')
    expect(forNumbers).not.toContain('join')
    expect(check('[status].append("a", "b").join(", ")', env, null)).toMatchObject({
      type: { type: 'string' },
      diagnostics: [],
    })
    expect(check('[ticked].join(", ")', env, null).diagnostics[0].message).toContain(
      '.map(|x| text(x))',
    )
  })

  // FR-AUTO-107, FR-AUTO-108: a user written by their id, refused at the
  // argument otherwise; users compared by id and a list's contains, and the
  // type named a user, through WASM.
  it('names a user by their id and finds them in a list', () => {
    const ana = '0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b'
    const functions = JSON.parse(automationFunctions()) as DslFunction[]
    expect(functions.find((entry) => entry.id === 'user')).toMatchObject({
      name: 'user',
      form: 'call',
      returns: 'user',
      params: [{ name: 'id', type: 'text' }],
    })
    expect(functions.find((entry) => entry.id === 'contains_item')).toMatchObject({
      name: 'contains',
      returns: 'boolean',
      params: [{ type: 'list' }, { type: 'item' }],
    })
    const people: Record<string, DslType> = {
      ...env,
      owner: { type: 'user' },
      assignees: { type: 'list', item: { type: 'user' } },
    }
    const written = `user("${ana}")`
    expect(check(written, people, { type: 'user' })).toMatchObject({
      type: { type: 'user' },
      type_name: 'a user',
      diagnostics: [],
    })
    for (const condition of [
      `owner == ${written}`,
      `owner != ${written}`,
      `assignees.has(${written})`,
      `!assignees.contains(${written})`,
      'assignees.contains(owner)',
      `().contains(${written})`,
    ]) {
      expect(check(condition, people, { type: 'boolean' }).diagnostics, condition).toEqual([])
    }
    const malformed = 'owner == user("Ana")'
    const [problem] = check(malformed, people, null).diagnostics
    expect(problem.message).toBe('‘Ana’ is no user\'s id: type @ and pick a user')
    expect(malformed.slice(problem.from, problem.to)).toBe('"Ana"')
    const offered = JSON.parse(
      completeExpression('', 0, JSON.stringify(people), JSON.stringify({ type: 'user' })),
    ) as Completion[]
    expect(offered[0]).toMatchObject({ label: 'user', insert: 'user(' })
    expect(complete('status.', 7, people).map((entry) => entry.label)).not.toContain('user')
  })

  // FR-AUTO-053: `old.<name>` is typed and completed like the value, and
  // a run reads what the change replaced.
  it('reads the value before the change as old', () => {
    expect(check('old.status != status && !old.write_spec.checked', env, { type: 'boolean' }).diagnostics).toEqual([])
    expect(check('old.ticked.contains("x")', env, null).diagnostics[0].severity).toBe('error')
    expect(complete('old.', 4, env).map((entry) => entry.label)).toEqual(
      expect.arrayContaining(['status', 'ticked', 'write_spec']),
    )
    const draft = newAutomationDraft('a1')
    draft.name = 'Note the step'
    addVariable(draft, variable(status))
    addVariable(draft, variable(count))
    draft.when = [{ kind: 'changed', target: 'status' }]
    draft.conditions = ['old.status == "Draft"']
    draft.actions = [{ kind: 'set', target: 'ticked', value: 'old.status.length() + status.length()' }]
    const page = new WasmCrdtDocument()
    page.setProperty('Status', JSON.stringify({ type: 'string', value: 'Draft' }))
    page.setAutomation('a1', JSON.stringify(automationFromDraft(draft)))
    page.takeLocalChanges()
    page.setProperty('Status', JSON.stringify({ type: 'string', value: 'Ready' }))
    expect(JSON.parse(page.takeLocalChanges())).toEqual({
      properties: { Status: { type: 'string', value: 'Draft' } },
    })
    const properties = (JSON.parse(page.snapshot()) as { properties: Record<string, unknown> })
      .properties
    expect(properties.Ticked).toEqual({ type: 'integer', value: 10 })
  })

  // FR-AUTO-050, FR-AUTO-046: a type error keeps an automation from being
  // written; a value that is not there fails no run.
  it('refuses a type error and runs with a missing value', () => {
    const draft = countTicks()
    // FR-AUTO-189: any value is a condition; one that fails to type is not.
    draft.conditions = ['status - 1']
    expect(problemsOf(analyze(draft), 'condition', 0).length).toBeGreaterThan(0)
    draft.conditions = ['write_spec.checked']
    draft.actions = [{ kind: 'set', target: 'ticked', value: '"three"' }]
    expect(problemsOf(analyze(draft), 'action', 0).length).toBeGreaterThan(0)

    const page = new WasmCrdtDocument()
    expect(() =>
      page.setAutomation('a1', JSON.stringify(automationFromDraft(draft))),
    ).toThrow(/invalid automation/)

    // Ticked is not there yet: nothing counts as zero, and the run goes on.
    const report = JSON.parse(
      runAutomation(
        JSON.stringify(automationFromDraft(countTicks())),
        JSON.stringify([
          {
            document: 'e1',
            property: 'done',
            value: { type: 'boolean', value: true },
            changed: true,
            old: null,
          },
        ]),
        '{}',
        '{}',
        JSON.stringify({ kind: 'changed', handle: 'write_spec.checked' }),
        0, '', '{}', '{}',
      ),
    ) as { outcome: string; writes: Array<{ property: string; value: unknown }> }
    expect(report.outcome).toBe('ran')
    expect(report.writes[0]).toEqual({ property: 'Ticked', value: { type: 'integer', value: 1 } })
  })
})

describe('schedules', () => {
  const BERLIN = 'Europe/Berlin'
  const blocks: Array<[ScheduleBlock, ScheduleTrigger, string]> = [
    [
      { kind: 'schedule', mode: 'interval', every: '2', unit: 'hours' },
      { kind: 'schedule', every_minutes: 120 },
      'every 2 hours',
    ],
    [
      { kind: 'schedule', mode: 'daily', time: '09:00', time_zone: BERLIN },
      { kind: 'schedule', cron: '0 9 * * *', time_zone: BERLIN },
      'every day at 09:00 (Europe/Berlin)',
    ],
    [
      { kind: 'schedule', mode: 'weekly', days: [1, 3], time: '09:30', time_zone: BERLIN },
      { kind: 'schedule', cron: '30 9 * * 1,3', time_zone: BERLIN },
      'Mon, Wed at 09:30 (Europe/Berlin)',
    ],
    [
      { kind: 'schedule', mode: 'weekly', days: [1, 2, 3, 4, 5], time: '08:00', time_zone: 'UTC' },
      { kind: 'schedule', cron: '0 8 * * 1-5', time_zone: 'UTC' },
      'weekdays at 08:00 (UTC)',
    ],
    [
      { kind: 'schedule', mode: 'monthly', day: 'L', time: '18:00', time_zone: 'UTC' },
      { kind: 'schedule', cron: '0 18 L * *', time_zone: 'UTC' },
      'on the last day of each month at 18:00 (UTC)',
    ],
    [
      { kind: 'schedule', mode: 'once', date: '2027-01-15', time: '10:00', time_zone: BERLIN },
      { kind: 'schedule', at: '2027-01-15T10:00', time_zone: BERLIN },
      'once on 15 Jan 2027 at 10:00 (Europe/Berlin)',
    ],
    [
      { kind: 'schedule', mode: 'cron', cron: '0 */2 * * *', time_zone: 'UTC' },
      { kind: 'schedule', cron: '0 */2 * * *', time_zone: 'UTC' },
      'cron 0 */2 * * * (UTC)',
    ],
  ]

  // FR-AUTO-070, FR-AUTO-031: each way of scheduling is stored as the core
  // reads it, read back as the same, and the core accepts it.
  it('stores each way of scheduling as the core reads it, and reads it back', () => {
    for (const [block, trigger, words] of blocks) {
      expect(scheduleTrigger(block)).toEqual(trigger)
      expect(scheduleFromTrigger(trigger)).toEqual(block)
      expect(scheduleDescription(trigger)).toBe(words)
      expect(scheduleProblem(block)).toBeNull()
      const draft = newAutomationDraft('a1')
      draft.name = 'Log'
      draft.variables.push({ name: 'log', handle: { kind: 'property', name: 'Log', type: 'list', item_type: 'string' } })
      draft.when = [block]
      draft.actions = [{ kind: 'append', target: 'log', value: '"ran"' }]
      expect(analyze(draft).problems).toEqual([])
      expect(automationFromDraft(draft).when).toEqual([trigger])
    }
    // A pattern no preset writes stays a pattern.
    for (const cron of ['0 9 * 1 *', '0 9,17 * * *', '0 9 1 * 1', '00 9 * * *']) {
      expect(scheduleFromTrigger({ kind: 'schedule', cron, time_zone: 'UTC' })).toEqual({
        kind: 'schedule',
        mode: 'cron',
        cron,
        time_zone: 'UTC',
      })
    }
    expect(scheduleProblem({ kind: 'schedule', mode: 'weekly', days: [], time: '09:00', time_zone: 'UTC' })).toBe(
      'needs a day of the week',
    )
  })

  // FR-AUTO-070: another way of scheduling keeps the time and the zone, and
  // a pattern that is a preset becomes that preset.
  it('keeps the time and the zone from one way of scheduling to another', () => {
    const daily: ScheduleBlock = { kind: 'schedule', mode: 'daily', time: '07:45', time_zone: BERLIN }
    expect(scheduleInMode(daily, 'weekly')).toEqual({ ...daily, mode: 'weekly', days: [1] })
    expect(scheduleInMode(daily, 'cron')).toEqual({
      kind: 'schedule',
      mode: 'cron',
      cron: '45 7 * * *',
      time_zone: BERLIN,
    })
    expect(
      scheduleInMode({ kind: 'schedule', mode: 'cron', cron: '0 6 * * 1-5', time_zone: 'UTC' }, 'weekly'),
    ).toEqual({ kind: 'schedule', mode: 'weekly', days: [1, 2, 3, 4, 5], time: '06:00', time_zone: 'UTC' })
    // 23:30 UTC on 31 December is 00:30 on 1 January in Berlin: tomorrow there.
    const once = scheduleInMode(daily, 'once', Date.UTC(2026, 11, 31, 23, 30))
    expect(once).toEqual({ kind: 'schedule', mode: 'once', date: '2027-01-02', time: '07:45', time_zone: BERLIN })
  })

  // FR-AUTO-070, DR-0064: the next runs come from the core, as the server
  // computes them, offline too; a zone the core does not know is said.
  it('previews the next runs with the core', () => {
    const now = Date.UTC(2026, 11, 4, 7, 0)
    const runs = JSON.parse(
      scheduleNextRuns(JSON.stringify({ kind: 'schedule', cron: '0 9 * * 1-5', time_zone: BERLIN }), now, 3),
    ) as { next: number[] }
    expect(runs.next.map((ms) => new Date(ms).toISOString())).toEqual([
      '2026-12-04T08:00:00.000Z',
      '2026-12-07T08:00:00.000Z',
      '2026-12-08T08:00:00.000Z',
    ])
    expect(formatRunTime('2026-12-07T08:00:00.000Z', BERLIN, now)).toMatch(/09:00/)
    const unknown = JSON.parse(
      scheduleNextRuns(JSON.stringify({ kind: 'schedule', cron: '0 9 * * *', time_zone: 'Mars/Olympus' }), now, 3),
    ) as { error: string }
    expect(unknown.error).toContain("'Mars/Olympus' is not a time zone")
    const past = JSON.parse(
      scheduleNextRuns(JSON.stringify({ kind: 'schedule', at: '2001-01-01T00:00', time_zone: 'UTC' }), now, 3),
    ) as { next: number[] }
    expect(past.next).toEqual([])
  })
})

describe('table block handles and display labels (FR-AUTO-223, FR-AUTO-225)', () => {
  // FR-AUTO-225: automationLabels and locationLabels use column display names
  // from source.fields (falling back to 'Column'), never raw column UUIDs.
  it('maps v_col_ fields and table cells to display names, never column UUIDs', () => {
    const tableId = '0190a000-0000-7000-8000-00000000b001'
    const rowId = '0190a000-0000-7000-8000-00000000b002'
    const colAmount = '0190a000-0000-7000-8000-00000000c001'
    const colUnnamed = '0190a000-0000-7000-8000-00000000c002'
    const amountKey = `v_col_${colAmount.replaceAll('-', '_')}`
    const unnamedKey = `v_col_${colUnnamed.replaceAll('-', '_')}`

    const tableHandle: AutomationHandle = {
      kind: 'list',
      block: tableId,
      in_page: true,
      fields: {
        [amountKey]: { name: colAmount, type: 'integer', typed: true },
        [unnamedKey]: { name: colUnnamed, type: 'string', typed: true },
      },
      source: {
        kind: 'table',
        label: 'Table: Budget',
        block: tableId,
        fields: { [amountKey]: 'Amount', [unnamedKey]: '' },
        columns: { [amountKey]: colAmount, [unnamedKey]: colUnnamed },
      },
    }
    const cellHandle: AutomationHandle = {
      kind: 'property',
      name: colUnnamed,
      block: rowId,
      type: 'string',
      typed: true,
      source: { kind: 'cell', label: '' },
    }
    const namedCellHandle: AutomationHandle = {
      kind: 'property',
      name: colAmount,
      block: rowId,
      type: 'integer',
      typed: true,
      source: { kind: 'cell', label: 'Budget › Row 1 › Amount' },
    }

    const labels = automationLabels({
      v_table: tableHandle,
      v_cell: cellHandle,
      v_named_cell: namedCellHandle,
    })
    expect(labels.v_table).toBe('Table: Budget')
    expect(labels[amountKey]).toBe('Amount')
    expect(labels[unnamedKey]).toBe('Column')
    expect(labels.v_cell).toBe('Column')
    expect(labels.v_named_cell).toBe('Budget › Row 1 › Amount')
    for (const label of Object.values(labels)) {
      expect(label).not.toContain(colAmount)
      expect(label).not.toContain(colUnnamed)
      expect(label).not.toContain('v_col_')
    }

    expect(handleSlots(namedCellHandle)).toEqual([
      {
        field: null,
        slot: {
          name: colAmount,
          document: undefined,
          block: rowId,
          type: 'integer',
          item_type: undefined,
          typed: true,
        },
      },
    ])

    const automation = {
      name: 'Budget total',
      enabled: true,
      context: { v_table: tableHandle, v_cell: cellHandle },
      when: [],
      if: [],
      // biome-ignore lint/suspicious/noThenProperty: stored THEN list (DR-0062).
      then: [],
    }
    expect(usesOtherDocuments(automation)).toBe(false)
    expect(
      locationLabels(automation, [
        { list: tableId, property: colAmount },
        { list: tableId, property: colUnnamed },
        { block: rowId, property: colUnnamed },
      ]),
    ).toEqual(['Table: Budget › Amount', 'Table: Budget › Column', 'Column'])
  })
})
