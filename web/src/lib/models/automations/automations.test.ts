import { beforeAll, describe, expect, it } from 'vitest'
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

const launch: AutomationHandle = {
  kind: 'list',
  block: 'b1',
  fields: {
    checked: { name: 'done', type: 'boolean' },
    label: { name: 'title', type: 'string' },
  },
  source: {
    kind: 'checklist',
    label: 'Launch',
    block: 'b1',
    fields: { checked: 'checked', label: 'label' },
  },
}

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

function countTicks(): AutomationDraft {
  const draft = newAutomationDraft('a1')
  draft.name = 'Count ticks'
  for (const handle of [task, count, status])
    addVariable(draft, variable(handle))
  draft.when = [{ kind: 'changed', target: 'write_spec.checked' }]
  draft.conditions = ['write_spec.checked && status != "Done"']
  draft.actions = [
    { kind: 'set', target: 'ticked', value: 'ticked + 1' },
    {
      kind: 'set',
      target: 'write_spec.label',
      value: 'write_spec.label + " (done)"',
    },
  ]
  return draft
}

function analyze(draft: AutomationDraft): AutomationReport {
  return draftReport(
    draft,
    JSON.parse(
      analyzeAutomation(
        JSON.stringify(automationFromDraft(draft)),
        '',
        '{}',
        '{}',
      ),
    ) as AutomationReport,
  )
}

function check(
  expression: string,
  env: Record<string, DslType>,
  expected: DslType | null,
): Checked {
  return JSON.parse(
    checkExpression(expression, JSON.stringify(env), JSON.stringify(expected)),
  ) as Checked
}

function complete(
  expression: string,
  cursor: number,
  env: Record<string, DslType>,
): Completion[] {
  return JSON.parse(
    completeExpression(expression, cursor, JSON.stringify(env), 'null'),
  ) as Completion[]
}

describe('automation variables and drafts', () => {
  it('names variables, their types, and their paths', () => {
    const draft = countTicks()
    expect(draft.variables.map((entry) => entry.name)).toEqual([
      'write_spec',
      'ticked',
      'status',
    ])
    const types = {
      write_spec: {
        type: 'record',
        fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
      },
      ticked: { type: 'integer' },
      status: { type: 'string' },
    }
    expect(draftEnv(draft)).toEqual({
      ...types,
      old: { type: 'record', fields: types },
    })
    expect(
      draftPaths(draft).map((entry) => [entry.path, entry.label, entry.single]),
    ).toEqual([
      ['write_spec', 'Launch › Write spec', false],
      ['write_spec.checked', 'Launch › Write spec › checked', true],
      ['write_spec.label', 'Launch › Write spec › label', true],
      ['ticked', 'Ticked', true],
      ['status', 'Status', true],
    ])
    expect(typeLabel(handleType(task))).toBe(
      '{ checked: boolean, label: text }',
    )
    expect(variableDescription(task)).toBe(
      'Checklist entry · { checked: boolean, label: text }',
    )
    expect(typeLabel(handleType(log))).toBe('[]date')
    expect(addVariable(draft, variable(task))).toBe('write_spec')
    expect(draft.variables).toHaveLength(3)
  })
  it("names a list's type as [] and its item's", () => {
    expect(typeLabel({ type: 'list' })).toBe('[]anything')
    expect(typeLabel({ type: 'list', item: { type: 'integer' } })).toBe(
      '[]whole number',
    )
    expect(typeLabel({ type: 'list', item: { type: 'user' } })).toBe('[]user')
    expect(
      typeLabel({
        type: 'list',
        item: { type: 'list', item: { type: 'string' } },
      }),
    ).toBe('[][]text')
    expect(
      typeLabel({
        type: 'list',
        item: {
          type: 'record',
          fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
        },
      }),
    ).toBe('[]{ checked: boolean, label: text }')
    expect(
      typeLabel({
        type: 'record',
        fields: { tags: { type: 'list', item: { type: 'reference' } } },
      }),
    ).toBe('{ tags: []page }')
    const untyped: AutomationHandle = { ...log, item_type: undefined }
    expect(typeLabel(handleType(untyped))).toBe('[]anything')
    expect(variableDescription(untyped)).toBe('Page property · []anything')
    expect(typeLabel(handleType({ ...log, item_type: 'list' }))).toBe(
      '[][]anything',
    )
  })
  it('stores a draft and reads it back', () => {
    const draft = countTicks()
    draft.when.push({
      kind: 'schedule',
      mode: 'interval',
      every: '2',
      unit: 'hours',
    })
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
  it("offers the ways a change can fire by the value's type", () => {
    const draft = countTicks()
    addVariable(draft, variable(log))
    expect(changeKinds(draft, 'status')).toEqual([
      { value: 'changed', label: 'changes' },
    ])
    expect(changeKinds(draft, 'log').map((kind) => kind.label)).toEqual([
      'changes',
      'gets an item',
      'loses an item',
    ])
    draft.when = [{ kind: 'added', target: 'log' }]
    expect(automationFromDraft(draft).when).toEqual([
      { kind: 'added', handle: 'log' },
    ])
    expect(draftFromAutomation('a1', automationFromDraft(draft)).when).toEqual(
      draft.when,
    )
  })
  it('tells what an action must give by what it writes', () => {
    const draft = countTicks()
    addVariable(draft, variable(log))
    expect(actionExpectedType(draft, draft.actions[0])).toEqual({
      type: 'integer',
    })
    expect(
      actionExpectedType(draft, { kind: 'set', target: 'log', value: '' }),
    ).toEqual({
      type: 'list',
      item: { type: 'time' },
    })
    expect(
      actionExpectedType(draft, { kind: 'append', target: 'log', value: '' }),
    ).toEqual({
      type: 'time',
    })
    expect(
      actionExpectedType(draft, {
        kind: 'set',
        target: 'write_spec',
        value: '',
      }),
    ).toBeNull()
  })
  it('tells a value inside a dictionary from the dictionary', () => {
    const meta: AutomationHandle = {
      kind: 'property',
      name: 'Meta',
      type: 'dict',
    }
    const owner: AutomationHandle = { ...meta, type: 'string', path: ['owner'] }
    expect(variableKey(meta)).not.toBe(variableKey(owner))
    expect(handleSlots(owner)[0].slot.path).toEqual(['owner'])
    const automation = {
      name: 'x',
      enabled: true,
      context: {
        owner: {
          ...owner,
          source: { kind: 'property' as const, label: 'Meta › owner' },
        },
      },
      when: [],
      if: [],
      then: [],
    }
    expect(
      locationLabels(automation, [
        { property: 'Meta', path: ['owner'] },
        { property: 'Meta', path: ['stage'] },
      ]),
    ).toEqual(['Meta › owner', 'Meta › stage'])
  })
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
    expect(analyze(draft).problems).toEqual([])
    expect(renameVariable(draft, 0, 'status')).toMatch(/already names/)
    expect(renameVariable(draft, 0, '2nd')).toMatch(/is no name/)
    expect(renameVariable(draft, 0, 'today')).toMatch(/keeps for itself/)
    expect(draft.variables[0].name).toBe('task')
    expect(draft.conditions).toEqual(['task.checked && status != "Done"'])
  })

  it('renames the name only, not text, fields, or functions', () => {
    const rename = (expression: string) =>
      renameInExpression(expression, 'count', 'total')
    expect(rename('count + 1')).toBe('total + 1')
    expect(rename('"count" + count')).toBe('"count" + total')
    expect(rename('"a \\"count\\" b" != count')).toBe(
      '"a \\"count\\" b" != total',
    )
    expect(rename('row.count + count')).toBe('row.count + total')
    expect(rename('count(log) > count')).toBe('count(log) > total')
    expect(rename('log.count() > count')).toBe('log.count() > total')
    expect(rename('recount + count_2 + count')).toBe(
      'recount + count_2 + total',
    )
    const template = '`count: ${count + 1} of ${row.count}`'
    expect(rename(template)).toBe(template.replace('${count', '${total'))
    expect(rename('count // count')).toBe('total // count')
    expect(rename('count /* count */ > 0..count')).toBe(
      'total /* count */ > 0..total',
    )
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
          {
            kind: 'set',
            target: 'task.label',
            value: 'task.label + " (" + status + ")"',
          },
        ],
      },
    ]
    return draft
  }
  it('gives the writes of a For each its item', () => {
    const draft = closeOpen()
    const [each] = draft.actions
    if (each.kind !== 'for_each') throw new Error('no For each')
    expect(typeLabel(handleType(launch))).toBe(
      '[]{ checked: boolean, label: text }',
    )
    expect(forEachPaths(draft, each).map((entry) => entry.path)).toEqual([
      'task.checked',
      'task.label',
      'status',
    ])
    expect(forEachEnv(draft, each).task).toEqual({
      type: 'record',
      fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
    })
    expect(actionExpectedType(draft, each.writes[0], each)).toEqual({
      type: 'boolean',
    })
    expect(
      draftPaths(draft).filter((entry) => entry.path.startsWith('tasks')),
    ).toMatchObject([
      { path: 'tasks', single: false },
      { path: 'tasks.checked', single: false },
      { path: 'tasks.label', single: false },
    ])
  })
  it('is stored, renamed, and checked by the core', () => {
    const draft = closeOpen()
    const automation = automationFromDraft(draft)
    expect(automation.then[0]).toEqual({
      kind: 'for_each',
      list: 'tasks.filter(|t| !t.checked)',
      item: 'task',
      then: [
        { kind: 'set', handle: 'task.checked', value: 'true' },
        {
          kind: 'set',
          handle: 'task.label',
          value: 'task.label + " (" + status + ")"',
        },
      ],
    })
    expect(draftFromAutomation('a4', automation).actions).toEqual(draft.actions)
    const report = analyze(draft)
    expect(report.problems).toEqual([])
    expect(report.listing).toContain(
      'for task in tasks.filter(|t| !t.checked) {',
    )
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
    each.writes[0].value = '"yes"'
    expect(analyze(draft).problems).toMatchObject([
      {
        part: 'action',
        index: 0,
        message: 'in each item, This gives text; a boolean is needed',
      },
    ])
  })
})

describe('automations in the core', () => {
  it('analyses an automation that uses another document', () => {
    const draft = countTicks()
    const automation = automationFromDraft(draft)
    const report = analyze(draft)
    expect(report.problems).toEqual([])
    expect(report.analysis).toMatchObject({
      runs_offline: true,
      needs_server: false,
      documents: ['e1'],
    })
    expect(locationLabels(automation, report.analysis?.watches ?? [])).toEqual([
      'Launch › Write spec › checked',
    ])
    expect(
      locationLabels(automation, report.analysis?.writes ?? []).sort(),
    ).toEqual(['Launch › Write spec › label', 'Ticked'])
    expect(usesOtherDocuments(automation)).toBe(true)
    expect(
      slotsAt(automation.context, 'write_spec').map((slot) => slot.name),
    ).toEqual(['done', 'title'])
    expect(report.listing).toContain(
      'let write_spec = value("Launch › Write spec");',
    )
  })
  it('names each problem by the part it is about', () => {
    const draft = countTicks()
    draft.name = ''
    draft.when = [
      { kind: 'schedule', mode: 'interval', every: '5', unit: 'minutes' },
    ]
    const report = analyze(draft)
    expect(report.analysis).toBeNull()
    expect(problemsOf(report, 'definition')).toEqual(['needs a name'])
    expect(problemsOf(report, 'trigger', 0)[0]).toMatch(
      /schedule can use only this page/,
    )

    draft.variables[2].name = 'write_spec'
    expect(problemsOf(analyze(draft), 'context', 2)).toEqual([
      "'write_spec' already names value 1",
    ])

    draft.when = [
      { kind: 'schedule', mode: 'interval', every: '0', unit: 'minutes' },
    ]
    expect(problemsOf(analyze(draft), 'trigger', 0)).toEqual([
      'needs how often, in whole units',
    ])
  })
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
    expect(parseAutomations(page.automations()).map(([id]) => id)).toEqual([
      'a1',
    ])
    page.takeAutomationRuns()

    const update = page.setProperty(
      'Ticked',
      JSON.stringify({ type: 'integer', value: 3 }),
    )
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toEqual([
      {
        automation: 'a1',
        name: 'Mark done',
        result: 'ran',
        changed: ['Status'],
      },
    ])
    expect(describeRun(runs[0])).toBe('Automation “Mark done” changed Status')
    expect(JSON.parse(page.takeLocalChanges())).toEqual({
      properties: { Ticked: null },
    })

    const other = new WasmCrdtDocument()
    other.applyUpdate(update)
    const properties = (
      JSON.parse(other.snapshot()) as { properties: Record<string, unknown> }
    ).properties
    expect(properties.Status).toEqual({ type: 'string', value: 'Done' })
    expect(parseAutomationRuns(other.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(other.takeLocalChanges())).toEqual({})
  })
  it('runs an automation across documents beside the write', () => {
    const automation = automationFromDraft(countTicks())
    const page = new WasmCrdtDocument()
    page.setAutomation('a1', JSON.stringify(automation))
    page.setProperty(
      'Status',
      JSON.stringify({ type: 'string', value: 'Doing' }),
    )
    page.takeLocalChanges()
    const entry = new WasmCrdtDocument()
    entry.setProperty('title', JSON.stringify('Write spec'))
    entry.takeLocalChanges()
    entry.setProperty('done', JSON.stringify({ type: 'boolean', value: true }))
    expect(JSON.parse(entry.takeLocalChanges())).toEqual({
      properties: { done: null },
    })
    expect(parseAutomationRuns(entry.takeAutomationRuns())).toEqual([])

    const properties = (document: WasmCrdtDocument) =>
      (
        JSON.parse(document.snapshot()) as {
          properties: Record<string, unknown>
        }
      ).properties
    const stored = [
      {
        document: 'e1',
        property: 'done',
        value: properties(entry).done ?? null,
        changed: true,
        old: null,
      },
      {
        document: 'e1',
        property: 'title',
        value: properties(entry).title ?? null,
      },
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
        Date.UTC(2026, 11, 4),
        '',
        '{}',
        '{}',
      ),
    ) as {
      outcome: string
      writes: Array<{ document?: string; property: string; value: unknown }>
    }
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

    page.applyAutomationWrites(
      JSON.stringify(report.writes.filter((write) => !write.document)),
    )
    entry.applyAutomationWrites(
      JSON.stringify(
        report.writes
          .filter((write) => write.document === 'e1')
          .map(({ property, value }) => ({ property, value })),
      ),
    )
    expect(properties(page).Ticked).toEqual({ type: 'integer', value: 1 })
    expect(properties(entry).title).toBe('Write spec (done)')
    expect(JSON.parse(page.takeLocalChanges())).toEqual({})
    expect(JSON.parse(entry.takeLocalChanges())).toEqual({})
    expect(() =>
      page.applyAutomationWrites(JSON.stringify(report.writes)),
    ).toThrow()
  })
  it("runs a checklist of the page inside the write, the editor's change too", () => {
    const tasks: AutomationHandle = {
      kind: 'list',
      block: 'list',
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: { kind: 'checklist', label: 'Tasks' },
    }
    const progress = {
      name: 'Progress',
      enabled: true,
      context: {
        tasks,
        progress: {
          kind: 'property' as const,
          name: 'Progress',
          type: 'integer' as const,
        },
      },
      when: [{ kind: 'changed' as const, handle: 'tasks.checked' }],
      if: [],
      then: [
        {
          kind: 'set' as const,
          handle: 'progress',
          value: 'tasks.count(|t| t.checked) * 100 / max(tasks.count(), 1)',
        },
      ],
    }
    const welcome = {
      name: 'Welcome',
      enabled: true,
      context: {
        tasks,
        note: {
          kind: 'property' as const,
          name: 'Note',
          type: 'string' as const,
        },
      },
      when: [
        { kind: 'added' as const, handle: 'tasks' },
        { kind: 'removed' as const, handle: 'tasks' },
      ],
      if: [],
      then: [
        {
          kind: 'set' as const,
          handle: 'note',
          value:
            '`${trigger.kind} ${(trigger.added + trigger.removed)[0].label}`',
        },
      ],
    }
    expect(usesOtherDocuments(progress)).toBe(false)
    const analysed = (automation: unknown) =>
      (
        JSON.parse(
          analyzeAutomation(JSON.stringify(automation), '', '{}', '{}'),
        ) as AutomationReport
      ).analysis
    expect(locationLabels(welcome, analysed(welcome)?.watches ?? [])).toEqual([
      'Tasks',
    ])
    expect(locationLabels(progress, analysed(progress)?.watches ?? [])).toEqual(
      ['Tasks › checked'],
    )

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
    const ticked = page.setBlockFields('e1', JSON.stringify({ checked: true }))
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([
      {
        automation: 'a1',
        name: 'Progress',
        result: 'ran',
        changed: ['Progress'],
      },
    ])
    expect(JSON.parse(page.takeLocalChanges())).toEqual({
      fields: { e1: { checked: false } },
    })
    const reader = new WasmCrdtDocument()
    reader.applyUpdate(page.encodeState())
    expect(parseAutomationRuns(reader.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(reader.takeLocalChanges())).toEqual({})
    expect(ticked.length).toBeGreaterThan(2)
    const twin = new WasmCrdtDocument()
    twin.applyUpdate(page.encodeState())

    const written = page.applyEditorBlockOps(
      JSON.stringify([{ op: 'removeTrees', ids: ['e2'] }]),
      true,
    )
    expect(written.length).toBeGreaterThan(2)
    expect(
      parseAutomationRuns(page.takeAutomationRuns()).map(
        (run) => run.automation,
      ),
    ).toEqual(['a1', 'a2'])
    expect(
      (JSON.parse(page.snapshot()) as { properties: Record<string, unknown> })
        .properties.Note,
    ).toEqual({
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

    twin.mergeTrustedUpdate(written)
    expect(parseAutomationRuns(twin.takeAutomationRuns())).toEqual([])
    expect(JSON.parse(twin.takeLocalChanges())).toEqual({})
  })
  it('runs a checklist of the page on the device, with its members before', () => {
    const tasks: AutomationHandle = {
      kind: 'list',
      block: 'list',
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: { kind: 'checklist', label: 'Tasks' },
    }
    const welcome = {
      name: 'Welcome',
      enabled: true,
      context: {
        tasks,
        note: {
          kind: 'property' as const,
          name: 'Note',
          type: 'string' as const,
        },
      },
      when: [{ kind: 'removed' as const, handle: 'tasks' }],
      if: [],
      then: [
        {
          kind: 'set' as const,
          handle: 'note',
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
      { block: 'e1', property: 'label', value: 'Plan' },
      {
        block: 'e2',
        property: 'checked',
        value: null,
        changed: true,
        old: true,
      },
      {
        block: 'e2',
        property: 'label',
        value: null,
        changed: true,
        old: 'Build & test',
      },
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
          0,
          '',
          '{}',
          '{}',
        ),
      ) as { outcome: string; writes?: unknown[] }
    expect(run({ tasks: [own('e1'), own('e2'), own('e3')] })).toMatchObject({
      outcome: 'ran',
      writes: [
        {
          property: 'Note',
          value: { type: 'string', value: 'Build & test of 3' },
        },
      ],
      trace: {
        v: 1,
        origin: 'client',
        status: 'ran',
      },
    })
    expect(run({})).toEqual({ outcome: 'idle' })
  })

  it('says nothing of a run that skipped or changed nothing', () => {
    expect(
      describeRun({
        automation: 'a',
        name: 'A',
        result: 'skipped',
        condition: 0,
      }),
    ).toBeNull()
    expect(
      describeRun({ automation: 'a', name: 'A', result: 'ran', changed: [] }),
    ).toBeNull()
    expect(
      describeRun({
        automation: 'a',
        name: 'A',
        result: 'failed',
        message: 'boom',
      }),
    ).toBe('Automation “A” failed: boom')
    expect(parseAutomationRuns('not json')).toEqual([])
    expect(parseAutomations('[1]')).toEqual([])
  })
})

describe('the expression language', () => {
  const env = draftEnv(countTicks())
  it('lists its functions with their types', () => {
    const functions = JSON.parse(automationFunctions()) as DslFunction[]
    const contains = functions.find((entry) => entry.id === 'contains')
    expect(contains).toMatchObject({
      name: 'contains',
      form: 'call',
      returns: 'boolean',
      params: [{ type: 'text' }, { type: 'text' }],
    })
    expect(functions.find((entry) => entry.name === '&&')).toMatchObject({
      form: 'infix',
    })
    expect(new Set(functions.map((entry) => entry.id)).size).toBe(
      functions.length,
    )
  })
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
    expect(check('write_spec.label.length()', env, null).type).toEqual({
      type: 'integer',
    })
    expect(check('write_spec', env, null).type).toEqual(env.write_spec)
  })
  it('reads a template as text and the code in it as code', () => {
    const done = check(`\`😀 \${status} at \${ticked}\``, env, {
      type: 'string',
    })
    expect(done).toMatchObject({
      understood: true,
      type: { type: 'string' },
      diagnostics: [],
    })
    const expression = `\`😀 \${ nope } \${[status]}\``
    const found = check(expression, env, null)
    expect(
      found.diagnostics.map(({ from, to, severity }) => [
        expression.slice(from, to),
        severity,
      ]),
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
  it("names a list's type as [] and its item's", () => {
    const tags = check('[status]', env, { type: 'integer' })
    expect(tags.type_name).toBe('[]text')
    expect(tags.diagnostics[0].message).toBe(
      'This gives []text; a whole number is needed',
    )
    expect(check('[[status]]', env, null).type_name).toBe('[][]text')
    expect(check('[write_spec]', env, null).type_name).toBe('[]object')
    expect(check('ticked', env, { type: 'list' }).diagnostics[0].message).toBe(
      'This gives a whole number; []anything is needed',
    )
  })
  it('says what is wrong and where', () => {
    const missing = check('write_spec.done', env, null)
    expect(missing.diagnostics).toHaveLength(1)
    expect(missing.diagnostics[0]).toMatchObject({ severity: 'error' })
    expect(
      'write_spec.done'.slice(
        missing.diagnostics[0].from,
        missing.diagnostics[0].to,
      ),
    ).toContain('done')
    expect(check('nope == 1', env, null).diagnostics[0]).toMatchObject({
      severity: 'error',
      from: 0,
      to: 4,
    })
    expect(check('status.count()', env, null).diagnostics[0].severity).toBe(
      'error',
    )
    expect(
      check('ticked + 1', env, { type: 'boolean' }).diagnostics[0].severity,
    ).toBe('error')
    expect(
      check('ticked + 1', env, { type: 'string' }).diagnostics[0].severity,
    ).toBe('error')
    expect(check('ticked + 1', env, { type: 'integer' }).diagnostics).toEqual(
      [],
    )
    expect(check('ticked +', env, null).diagnostics[0].severity).toBe('error')
  })
  it('offers what can be written at a place', () => {
    const top = complete('', 0, env).map((entry) => entry.label)
    expect(top).toEqual(
      expect.arrayContaining(['write_spec', 'ticked', 'status', 'today']),
    )

    const fields = complete('write_spec.', 11, env)
    expect(
      fields.slice(0, 2).map((entry) => [entry.label, entry.kind]),
    ).toEqual([
      ['checked', 'field'],
      ['label', 'field'],
    ])

    const text = complete('status.', 7, env).map((entry) => entry.label)
    expect(text).toEqual(
      expect.arrayContaining(['contains', 'lower', 'length', 'is_empty']),
    )
    expect(text).not.toContain('count')

    const narrowed = complete('status.con', 10, env)
    expect(narrowed[0]).toMatchObject({
      label: 'contains',
      kind: 'function',
      from: 7,
      to: 10,
    })
    expect(narrowed[0].insert).toBe('contains(')
    expect(complete('"in a str', 9, env)).toEqual([])
  })
  it('offers the list functions with their types', () => {
    const receiver = '[ticked, 2].'
    const offered = complete(receiver, receiver.length, env)
    expect(offered.find((entry) => entry.label === 'sum')).toMatchObject({
      kind: 'function',
      detail: '→ a whole number',
      insert: 'sum()',
    })
    expect(offered.find((entry) => entry.label === 'take')?.detail).toBe(
      'a whole number → []whole number',
    )
    expect(check('[ticked, 2.5].max()', env, null).type).toEqual({
      type: 'float',
    })
    expect(check('[status].sum()', env, null).diagnostics[0].severity).toBe(
      'error',
    )
  })
  it('offers append, append_all, and join with their types', () => {
    const receiver = '[status].'
    const offered = complete(receiver, receiver.length, env)
    expect(offered.find((entry) => entry.label === 'append')).toMatchObject({
      kind: 'function',
      detail: 'text, … → []text',
      insert: 'append(',
    })
    expect(offered.find((entry) => entry.label === 'append_all')?.detail).toBe(
      '[]text → []text',
    )
    expect(offered.find((entry) => entry.label === 'join')?.detail).toBe(
      'text → text',
    )
    const numbers = '[ticked, 2].'
    const forNumbers = complete(numbers, numbers.length, env).map(
      (entry) => entry.label,
    )
    expect(forNumbers).toContain('append')
    expect(forNumbers).not.toContain('join')
    expect(
      check('[status].append("a", "b").join(", ")', env, null),
    ).toMatchObject({
      type: { type: 'string' },
      diagnostics: [],
    })
    expect(
      check('[ticked].join(", ")', env, null).diagnostics[0].message,
    ).toContain('.map(|x| text(x))')
  })
  it('names a user by their id and finds them in a list', () => {
    const ana = '0b7e3f4a-9c2d-4e1f-8a6b-5c4d3e2f1a0b'
    const functions = JSON.parse(automationFunctions()) as DslFunction[]
    expect(functions.find((entry) => entry.id === 'user')).toMatchObject({
      name: 'user',
      form: 'call',
      returns: 'user',
      params: [{ name: 'id', type: 'text' }],
    })
    expect(
      functions.find((entry) => entry.id === 'contains_item'),
    ).toMatchObject({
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
      expect(
        check(condition, people, { type: 'boolean' }).diagnostics,
        condition,
      ).toEqual([])
    }
    const malformed = 'owner == user("Ana")'
    const [problem] = check(malformed, people, null).diagnostics
    expect(problem.message).toBe(
      "‘Ana’ is no user's id: type @ and pick a user",
    )
    expect(malformed.slice(problem.from, problem.to)).toBe('"Ana"')
    const offered = JSON.parse(
      completeExpression(
        '',
        0,
        JSON.stringify(people),
        JSON.stringify({ type: 'user' }),
      ),
    ) as Completion[]
    expect(offered[0]).toMatchObject({ label: 'user', insert: 'user(' })
    expect(
      complete('status.', 7, people).map((entry) => entry.label),
    ).not.toContain('user')
  })
  it('reads the value before the change as old', () => {
    expect(
      check('old.status != status && !old.write_spec.checked', env, {
        type: 'boolean',
      }).diagnostics,
    ).toEqual([])
    expect(
      check('old.ticked.contains("x")', env, null).diagnostics[0].severity,
    ).toBe('error')
    expect(complete('old.', 4, env).map((entry) => entry.label)).toEqual(
      expect.arrayContaining(['status', 'ticked', 'write_spec']),
    )
    const draft = newAutomationDraft('a1')
    draft.name = 'Note the step'
    addVariable(draft, variable(status))
    addVariable(draft, variable(count))
    draft.when = [{ kind: 'changed', target: 'status' }]
    draft.conditions = ['old.status == "Draft"']
    draft.actions = [
      {
        kind: 'set',
        target: 'ticked',
        value: 'old.status.length() + status.length()',
      },
    ]
    const page = new WasmCrdtDocument()
    page.setProperty(
      'Status',
      JSON.stringify({ type: 'string', value: 'Draft' }),
    )
    page.setAutomation('a1', JSON.stringify(automationFromDraft(draft)))
    page.takeLocalChanges()
    page.setProperty(
      'Status',
      JSON.stringify({ type: 'string', value: 'Ready' }),
    )
    expect(JSON.parse(page.takeLocalChanges())).toEqual({
      properties: { Status: { type: 'string', value: 'Draft' } },
    })
    const properties = (
      JSON.parse(page.snapshot()) as { properties: Record<string, unknown> }
    ).properties
    expect(properties.Ticked).toEqual({ type: 'integer', value: 10 })
  })
  it('refuses a type error and runs with a missing value', () => {
    const draft = countTicks()
    draft.conditions = ['status - 1']
    expect(problemsOf(analyze(draft), 'condition', 0).length).toBeGreaterThan(0)
    draft.conditions = ['write_spec.checked']
    draft.actions = [{ kind: 'set', target: 'ticked', value: '"three"' }]
    expect(problemsOf(analyze(draft), 'action', 0).length).toBeGreaterThan(0)

    const page = new WasmCrdtDocument()
    expect(() =>
      page.setAutomation('a1', JSON.stringify(automationFromDraft(draft))),
    ).toThrow(/invalid automation/)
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
        0,
        '',
        '{}',
        '{}',
      ),
    ) as {
      outcome: string
      writes: Array<{ property: string; value: unknown }>
    }
    expect(report.outcome).toBe('ran')
    expect(report.writes[0]).toEqual({
      property: 'Ticked',
      value: { type: 'integer', value: 1 },
    })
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
      {
        kind: 'schedule',
        mode: 'weekly',
        days: [1, 3],
        time: '09:30',
        time_zone: BERLIN,
      },
      { kind: 'schedule', cron: '30 9 * * 1,3', time_zone: BERLIN },
      'Mon, Wed at 09:30 (Europe/Berlin)',
    ],
    [
      {
        kind: 'schedule',
        mode: 'weekly',
        days: [1, 2, 3, 4, 5],
        time: '08:00',
        time_zone: 'UTC',
      },
      { kind: 'schedule', cron: '0 8 * * 1-5', time_zone: 'UTC' },
      'weekdays at 08:00 (UTC)',
    ],
    [
      {
        kind: 'schedule',
        mode: 'monthly',
        day: 'L',
        time: '18:00',
        time_zone: 'UTC',
      },
      { kind: 'schedule', cron: '0 18 L * *', time_zone: 'UTC' },
      'on the last day of each month at 18:00 (UTC)',
    ],
    [
      {
        kind: 'schedule',
        mode: 'once',
        date: '2027-01-15',
        time: '10:00',
        time_zone: BERLIN,
      },
      { kind: 'schedule', at: '2027-01-15T10:00', time_zone: BERLIN },
      'once on 15 Jan 2027 at 10:00 (Europe/Berlin)',
    ],
    [
      { kind: 'schedule', mode: 'cron', cron: '0 */2 * * *', time_zone: 'UTC' },
      { kind: 'schedule', cron: '0 */2 * * *', time_zone: 'UTC' },
      'cron 0 */2 * * * (UTC)',
    ],
  ]
  it('stores each way of scheduling as the core reads it, and reads it back', () => {
    for (const [block, trigger, words] of blocks) {
      expect(scheduleTrigger(block)).toEqual(trigger)
      expect(scheduleFromTrigger(trigger)).toEqual(block)
      expect(scheduleDescription(trigger)).toBe(words)
      expect(scheduleProblem(block)).toBeNull()
      const draft = newAutomationDraft('a1')
      draft.name = 'Log'
      draft.variables.push({
        name: 'log',
        handle: {
          kind: 'property',
          name: 'Log',
          type: 'list',
          item_type: 'string',
        },
      })
      draft.when = [block]
      draft.actions = [{ kind: 'append', target: 'log', value: '"ran"' }]
      expect(analyze(draft).problems).toEqual([])
      expect(automationFromDraft(draft).when).toEqual([trigger])
    }
    for (const cron of [
      '0 9 * 1 *',
      '0 9,17 * * *',
      '0 9 1 * 1',
      '00 9 * * *',
    ]) {
      expect(
        scheduleFromTrigger({ kind: 'schedule', cron, time_zone: 'UTC' }),
      ).toEqual({
        kind: 'schedule',
        mode: 'cron',
        cron,
        time_zone: 'UTC',
      })
    }
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'weekly',
        days: [],
        time: '09:00',
        time_zone: 'UTC',
      }),
    ).toBe('needs a day of the week')
  })
  it('keeps the time and the zone from one way of scheduling to another', () => {
    const daily: ScheduleBlock = {
      kind: 'schedule',
      mode: 'daily',
      time: '07:45',
      time_zone: BERLIN,
    }
    expect(scheduleInMode(daily, 'weekly')).toEqual({
      ...daily,
      mode: 'weekly',
      days: [1],
    })
    expect(scheduleInMode(daily, 'cron')).toEqual({
      kind: 'schedule',
      mode: 'cron',
      cron: '45 7 * * *',
      time_zone: BERLIN,
    })
    expect(
      scheduleInMode(
        {
          kind: 'schedule',
          mode: 'cron',
          cron: '0 6 * * 1-5',
          time_zone: 'UTC',
        },
        'weekly',
      ),
    ).toEqual({
      kind: 'schedule',
      mode: 'weekly',
      days: [1, 2, 3, 4, 5],
      time: '06:00',
      time_zone: 'UTC',
    })
    const once = scheduleInMode(daily, 'once', Date.UTC(2026, 11, 31, 23, 30))
    expect(once).toEqual({
      kind: 'schedule',
      mode: 'once',
      date: '2027-01-02',
      time: '07:45',
      time_zone: BERLIN,
    })
  })
  it('previews the next runs with the core', () => {
    const now = Date.UTC(2026, 11, 4, 7, 0)
    const runs = JSON.parse(
      scheduleNextRuns(
        JSON.stringify({
          kind: 'schedule',
          cron: '0 9 * * 1-5',
          time_zone: BERLIN,
        }),
        now,
        3,
      ),
    ) as { next: number[] }
    expect(runs.next.map((ms) => new Date(ms).toISOString())).toEqual([
      '2026-12-04T08:00:00.000Z',
      '2026-12-07T08:00:00.000Z',
      '2026-12-08T08:00:00.000Z',
    ])
    expect(formatRunTime('2026-12-07T08:00:00.000Z', BERLIN, now)).toMatch(
      /09:00/,
    )
    const unknown = JSON.parse(
      scheduleNextRuns(
        JSON.stringify({
          kind: 'schedule',
          cron: '0 9 * * *',
          time_zone: 'Mars/Olympus',
        }),
        now,
        3,
      ),
    ) as { error: string }
    expect(unknown.error).toContain("'Mars/Olympus' is not a time zone")
    const past = JSON.parse(
      scheduleNextRuns(
        JSON.stringify({
          kind: 'schedule',
          at: '2001-01-01T00:00',
          time_zone: 'UTC',
        }),
        now,
        3,
      ),
    ) as { next: number[] }
    expect(past.next).toEqual([])
  })
})

describe('table block handles and display labels (FR-AUTO-223, FR-AUTO-225)', () => {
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

  it('rejects positional ops on unsorted tables via WASM until explicitly sorted', () => {
    const colAmount = 'v_col_0190a000_0000_7000_8000_000000000001'
    const tableHandle: AutomationHandle = {
      kind: 'list',
      block: '0190a000-0000-7000-8000-000000000010',
      in_page: true,
      fields: {
        [colAmount]: {
          name: '0190a000-0000-7000-8000-000000000001',
          type: 'integer',
          typed: true,
        },
      },
      source: {
        kind: 'table',
        label: 'Budget',
        block: '0190a000-0000-7000-8000-000000000010',
      },
    }
    const checklistHandle: AutomationHandle = {
      kind: 'list',
      block: '0190a000-0000-7000-8000-000000000020',
      in_page: true,
      fields: {
        label: { name: 'label', type: 'string' },
        checked: { name: 'checked', type: 'boolean' },
      },
      source: {
        kind: 'checklist',
        label: 'Tasks',
        block: '0190a000-0000-7000-8000-000000000020',
      },
    }
    const tableEnv: Record<string, DslType> = {
      budget: handleType(tableHandle),
      tasks: handleType(checklistHandle),
    }
    expect(tableEnv.budget).toMatchObject({ type: 'list', unordered: true })
    expect(
      tableEnv.tasks.type === 'list' ? tableEnv.tasks.unordered : undefined,
    ).toBeUndefined()

    for (const expr of [
      'budget.first()',
      'budget.last()',
      'budget.nth(0)',
      'budget.take(2)',
      'budget.skip(1)',
      'budget.reverse()',
      `budget.${colAmount}.first()`,
    ]) {
      const result = check(expr, tableEnv, null)
      expect(result.diagnostics.length, expr).toBe(1)
      expect(result.diagnostics[0].severity, expr).toBe('error')
    }

    expect(
      check(`budget.sort_by(|r| r.${colAmount}).first()`, tableEnv, null)
        .diagnostics,
    ).toEqual([])
    expect(
      check(`budget.${colAmount}.sort().first()`, tableEnv, null).diagnostics,
    ).toEqual([])
    expect(check('tasks.first()', tableEnv, null).diagnostics).toEqual([])

    const tableMembers = complete('budget.', 7, tableEnv).map((c) => c.label)
    for (const name of ['first', 'last', 'nth', 'take', 'skip', 'reverse']) {
      expect(tableMembers).not.toContain(name)
    }
    expect(tableMembers).toContain('sort_by')
    expect(tableMembers).toContain('count')

    const sortedExpr = `budget.sort_by(|r| r.${colAmount}).`
    const sortedMembers = complete(
      sortedExpr,
      sortedExpr.length,
      tableEnv,
    ).map((c) => c.label)
    expect(sortedMembers).toContain('first')
    expect(sortedMembers).toContain('last')
  })
})
