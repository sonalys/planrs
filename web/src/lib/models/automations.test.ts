import { beforeAll, describe, expect, it } from 'vitest'
import { analyzeAutomation, initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  type AutomationDraft,
  type AutomationReport,
  automationFromDraft,
  conditionBlock,
  conditionExpression,
  describeRun,
  draftFromAutomation,
  draftReport,
  handleNameFor,
  parseAutomationRuns,
  parseAutomations,
  problemsOf,
  rhaiString,
  scheduleLabel,
  valueBlock,
  valueExpression,
} from './automations'

/*
 * Requirements (DR-0062): the visual editor builds an automation as data
 * whose conditions and values are Rhai expressions (FR-AUTO-031), reads a
 * stored automation back as the blocks that wrote it, and hands it to the
 * core, which analyses it (FR-AUTO-004–FR-AUTO-008) and runs it on the
 * device's own writes in the same update (FR-AUTO-010, FR-AUTO-014,
 * FR-AUTO-015).
 */

beforeAll(async () => {
  await initWasm()
})

function markDone(): AutomationDraft {
  return {
    id: 'a1',
    name: 'Mark done',
    enabled: true,
    context: [
      { name: 'progress', property: 'Progress' },
      { name: 'status', property: 'Status' },
      { name: 'log', property: 'Log' },
    ],
    when: [{ kind: 'changed', handle: 'progress' }],
    conditions: [
      {
        mode: 'compare',
        handle: 'progress',
        operator: '>=',
        value: { mode: 'number', text: '100' },
      },
      {
        mode: 'compare',
        handle: 'status',
        operator: '!=',
        value: { mode: 'text', text: 'Done "now"\n' },
      },
    ],
    actions: [
      { kind: 'set', handle: 'status', value: { mode: 'text', text: 'Done' } },
      { kind: 'append', handle: 'log', value: { mode: 'today' } },
    ],
  }
}

function analyze(draft: AutomationDraft): AutomationReport {
  return JSON.parse(
    analyzeAutomation(JSON.stringify(automationFromDraft(draft))),
  ) as AutomationReport
}

describe('automation blocks', () => {
  // FR-AUTO-031: blocks write Rhai, and a stored automation reads back as
  // the blocks that wrote it.
  it('writes Rhai for each block and reads it back', () => {
    const draft = markDone()
    const automation = automationFromDraft(draft)
    expect(automation.if).toEqual([
      'progress >= 100',
      'status != "Done \\"now\\"\\n"',
    ])
    expect(automation.then).toEqual([
      { kind: 'set', handle: 'status', value: '"Done"' },
      { kind: 'append', handle: 'log', value: 'today' },
    ])
    expect(draftFromAutomation('a1', automation)).toEqual(draft)
  })

  it('keeps an expression it cannot read as a block', () => {
    expect(conditionBlock('progress > 3 && status == "x"', ['progress'])).toEqual({
      mode: 'expression',
      expression: 'progress > 3 && status == "x"',
    })
    expect(conditionBlock('other == 1', ['progress']).mode).toBe('expression')
    expect(valueBlock('progress + 1')).toEqual({
      mode: 'expression',
      expression: 'progress + 1',
    })
    expect(valueBlock('()')).toEqual({ mode: 'nothing' })
    expect(valueBlock('false')).toEqual({ mode: 'boolean', value: false })
    // A number that is none is written as typed, for the core to refuse.
    expect(valueExpression({ mode: 'number', text: 'twelve' })).toBe('twelve')
    expect(valueExpression({ mode: 'number', text: ' ' })).toBe('')
    expect(
      conditionExpression({
        mode: 'compare',
        handle: 'done',
        operator: '==',
        value: { mode: 'boolean', value: true },
      }),
    ).toBe('done == true')
  })

  it('escapes text as a Rhai string', () => {
    expect(rhaiString('a\\b"c\td\u0001')).toBe('"a\\\\b\\"c\\td\\x01"')
    expect(valueBlock(rhaiString('a\\b"c\td\u0001'))).toEqual({
      mode: 'text',
      text: 'a\\b"c\td\u0001',
    })
  })

  it('names a value after its property', () => {
    expect(handleNameFor('Due date', [])).toBe('due_date')
    expect(handleNameFor('Due date', ['due_date'])).toBe('due_date_2')
    expect(handleNameFor('2nd try', [])).toBe('_2nd_try')
    expect(handleNameFor('Ünïcode!', [])).toBe('unicode')
    expect(handleNameFor('today', [])).toBe('today_value')
    expect(handleNameFor('***', [])).toBe('value')
  })

  it('says how often a schedule runs', () => {
    expect(scheduleLabel(1)).toBe('every minute')
    expect(scheduleLabel(15)).toBe('every 15 minutes')
    expect(scheduleLabel(120)).toBe('every 2 hours')
    expect(scheduleLabel(1440)).toBe('every day')
  })
})

describe('automations in the core', () => {
  // FR-AUTO-004, FR-AUTO-005, FR-AUTO-008
  it('analyses what the blocks build', () => {
    const report = analyze(markDone())
    expect(report.problems).toEqual([])
    expect(report.analysis).toMatchObject({
      runs_offline: true,
      needs_server: false,
      watches: ['Progress'],
      writes: ['Log', 'Status'],
    })
    expect(report.listing).toContain('if (progress >= 100) && (status != ')
  })

  // FR-AUTO-007, FR-AUTO-032: every problem is named with its part.
  it('names each problem by the part it is about', () => {
    const draft = markDone()
    draft.name = ''
    draft.when = [{ kind: 'schedule', minutes: '0' }]
    draft.conditions = [{ mode: 'expression', expression: 'loop { }' }]
    const report = analyze(draft)
    expect(report.analysis).toBeNull()
    expect(problemsOf(report, 'definition')).toEqual(['needs a name'])
    expect(problemsOf(report, 'trigger', 0)).toHaveLength(1)
    expect(problemsOf(report, 'condition', 0)).toHaveLength(1)
    expect(problemsOf(report, 'condition', 1)).toEqual([])
  })

  // FR-AUTO-032: a problem of a value shows on its row, whatever order the
  // rows were added in, and a name two rows share is a problem.
  it('names the row of a value with a problem, and a name used twice', () => {
    const draft = markDone()
    draft.context = [
      { name: 'zeta', property: 'Z' },
      { name: 'alpha', property: 'folder' },
      { name: 'zeta', property: 'Y' },
    ]
    draft.when = [{ kind: 'changed', handle: 'alpha' }]
    draft.conditions = []
    draft.actions = [{ kind: 'set', handle: 'zeta', value: { mode: 'number', text: '1' } }]
    const report = draftReport(draft, analyze(draft))
    expect(report.analysis).toBeNull()
    expect(problemsOf(report, 'context', 1)[0]).toMatch(/folder/)
    expect(problemsOf(report, 'context', 0)).toEqual([])
    expect(problemsOf(report, 'context', 2)).toEqual(["'zeta' already names value 1"])
  })

  it('refuses an empty number instead of clearing the value', () => {
    const draft = markDone()
    draft.actions = [{ kind: 'set', handle: 'status', value: { mode: 'number', text: '' } }]
    expect(problemsOf(analyze(draft), 'action', 0)).toEqual(['is empty'])
  })

  it('reports an automation this version does not understand', () => {
    const report = JSON.parse(
      analyzeAutomation(JSON.stringify({ name: 'x', when: [{ kind: 'webhook' }] })),
    ) as AutomationReport
    expect(report.listing).toBeNull()
    expect(report.problems[0].part).toBe('definition')
  })

  // FR-AUTO-010, FR-AUTO-014, FR-AUTO-015: a property the replica writes
  // runs the automation that watches it in the same update, and the run is
  // reported once.
  it('runs on the replica in the update of the change', () => {
    const page = new WasmCrdtDocument()
    page.setAutomation('a1', JSON.stringify(automationFromDraft(markDone())))
    expect(parseAutomations(page.automations()).map(([id]) => id)).toEqual(['a1'])
    page.takeAutomationRuns()

    const update = page.setProperty('Progress', JSON.stringify({ type: 'integer', value: 100 }))
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toEqual([
      { automation: 'a1', name: 'Mark done', result: 'ran', changed: ['Status', 'Log'] },
    ])
    expect(describeRun(runs[0])).toBe('Automation “Mark done” changed Status, Log')
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([])

    // Another device that receives the update holds the change and what
    // the automation wrote, and runs nothing itself.
    const other = new WasmCrdtDocument()
    other.applyUpdate(update)
    const properties = (JSON.parse(other.snapshot()) as { properties: Record<string, unknown> })
      .properties
    expect(properties.Status).toEqual({ type: 'string', value: 'Done' })
    expect(properties.Log).toMatchObject({ type: 'list' })
    expect(parseAutomationRuns(other.takeAutomationRuns())).toEqual([])
  })

  // FR-AUTO-007: the replica refuses an automation that cannot run.
  it('refuses to store an automation with problems', () => {
    const page = new WasmCrdtDocument()
    const draft = markDone()
    draft.conditions = [{ mode: 'expression', expression: 'while true {}' }]
    expect(() =>
      page.setAutomation('a1', JSON.stringify(automationFromDraft(draft))),
    ).toThrow(/invalid automation/)
    expect(parseAutomations(page.automations())).toEqual([])
  })

  it('says nothing of a run that skipped or changed nothing', () => {
    expect(
      describeRun({ automation: 'a', name: 'A', result: 'skipped', condition: 0 }),
    ).toBeNull()
    expect(describeRun({ automation: 'a', name: 'A', result: 'ran', changed: [] })).toBeNull()
    expect(
      describeRun({ automation: 'a', name: 'A', result: 'failed', message: 'boom' }),
    ).toBe('Automation “A” failed: boom')
    expect(parseAutomationRuns('not json')).toEqual([])
    expect(parseAutomations('[1]')).toEqual([])
  })
})
