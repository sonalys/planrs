// DR-0076 (FR-AUTO-230, FR-AUTO-231, FR-AUTO-232):
// End-to-end compile -> WASM canonical XML & analysis -> decompile -> re-compile
// round-trip tests covering triggers, schedules, conditions, Filter Rows,
// Stage 3 `#Table.#Col.changed` & `#Table.#Col.<agg>()` pipelines, For-Each,
// Set Value / Template / If-Else / Clear, Append, Plugin Call, arbitrary Rhai
// lossless fallback, and persisted `ui` coordinates + Tidy.
import { beforeAll, describe, expect, it } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  analyzeAutomation,
  automationColumnName,
  declarePage,
  expressionPmFromXml,
  expressionXmlFromPm,
  initWasm,
  parseSnapshot,
  propertiesById,
  setPluginCatalog,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import {
  type AutomationHandle,
  type AutomationReport,
  automationLabels,
  type PageVariable,
  parseAutomationRuns,
  scheduleFromTrigger,
} from './automations'
import {
  compileFlowToRules,
  compileHeaderToXml,
  compileSlotToXml,
} from './flowCompile'
import { decompileHeader, decompileRulesToFlow } from './flowDecompile'
import {
  type AggregateOp,
  addNodeToLane,
  createEmptyFlowGraph,
  type FlowGraph,
  setNodePosition,
  type TriggerEvent,
  tidyFlowLayout,
  updateNode,
} from './flowGraph'
import { newRowId, newSectionId } from './ids'
import {
  automationFromRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
} from './rulesDraft'

const DOC = '0190a000-0000-7000-8000-000000000001'
const PROP_STATUS = '0190a000-0000-7000-8000-000000000010'
const PROP_PROGRESS = '0190a000-0000-7000-8000-000000000011'
const PROP_TOTAL = '0190a000-0000-7000-8000-000000000012'
const PROP_TAGS = '0190a000-0000-7000-8000-000000000013'
const PROP_DUE = '0190a000-0000-7000-8000-000000000014'
const PROP_OWNER = '0190a000-0000-7000-8000-000000000015'
const PROP_META = '0190a000-0000-7000-8000-000000000016'
const TABLE_EXPENSES = '0190a000-0000-7000-8000-00000000b001'
const COL_AMOUNT = '0190a000-0000-7000-8000-00000000c001'
const COL_CATEGORY = '0190a000-0000-7000-8000-00000000c002'
const CHECKLIST_TASKS = '0190a000-0000-7000-8000-00000000b002'
const USER_ADA = '0190a000-0000-7000-8000-00000000a001'

function must<T>(value: T | null | undefined): T {
  expect(value).not.toBeNull()
  expect(value).not.toBeUndefined()
  return value as T
}

function vProp(propId: string): string {
  return `v_${DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`
}
function vBlock(blockId: string): string {
  return `v_${DOC.replaceAll('-', '_')}_blk_${blockId.replaceAll('-', '_')}`
}

/** Verifies an emitted `<expression v="1">` XML is 100% canonical in Rust WASM `planrs-richtext`. */
function assertCanonicalWasmXml(xml: string): void {
  if (xml === '') return
  const pm = expressionPmFromXml(xml)
  expect(pm, `expected valid XML: ${xml}`).toHaveProperty('doc')
  if (!('doc' in pm)) return
  const round = expressionXmlFromPm(pm.doc)
  expect(round, `expected canonical round-trip: ${xml}`).toHaveProperty('xml')
  if ('xml' in round) {
    expect(round.xml).toBe(xml)
  }
}

function assertAllDraftXmlCanonical(draft: RulesDraft): void {
  for (const rule of draft.rules) {
    assertCanonicalWasmXml(rule.on)
    for (const cond of rule.if) assertCanonicalWasmXml(cond)
    const walk = (actions: RulesDraft['rules'][number]['actions']): void => {
      for (const act of actions) {
        if (act.kind === 'for_each') {
          assertCanonicalWasmXml(act.list)
          walk(act.actions)
        } else {
          assertCanonicalWasmXml(act.value)
        }
      }
    }
    walk(rule.actions)
  }
}

function analyzeWithPageHandles(draft: RulesDraft): AutomationReport {
  const auto = automationFromRulesDraft(draft)
  const handles = {
    [vProp(PROP_STATUS)]: { kind: 'property', name: 'Status', type: 'string' },
    [vProp(PROP_PROGRESS)]: {
      kind: 'property',
      name: 'Progress',
      type: 'integer',
    },
    [vProp(PROP_TOTAL)]: { kind: 'property', name: 'Total', type: 'float' },
    [vProp(PROP_TAGS)]: {
      kind: 'property',
      name: 'Tags',
      type: 'list',
      item_type: 'string',
    },
    [vProp(PROP_DUE)]: { kind: 'property', name: 'Due', type: 'date' },
    [vProp(PROP_OWNER)]: { kind: 'property', name: 'Owner', type: 'user' },
    [vProp(PROP_META)]: { kind: 'property', name: 'Meta', type: 'dict' },
    [vBlock(CHECKLIST_TASKS)]: {
      kind: 'list',
      block: CHECKLIST_TASKS,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
    },
  }
  return JSON.parse(
    analyzeAutomation(
      JSON.stringify(auto),
      DOC,
      JSON.stringify(handles),
      JSON.stringify({}),
      JSON.stringify([]),
    ),
  ) as AutomationReport
}

beforeAll(async () => {
  await initWasm()
})

describe('flowCompile + flowDecompile round-trips with Rust WASM (FR-AUTO-231, FR-AUTO-232)', () => {
  it('round-trips value trigger, AND/OR conditions, typed literals, and passes Rust WASM analysis with ui coords', () => {
    let g = createEmptyFlowGraph('auto-1', 'rules')
    g.name = 'Close when done'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: PROP_STATUS },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const c1 = must(addNodeToLane(g, 0, 'condition'))
    g = updateNode(c1.graph, c1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            group: {
              combinator: 'and',
              rows: [
                {
                  kind: 'compare',
                  id: 'row-0',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: PROP_STATUS },
                    },
                  },
                  operator: 'eq',
                  right: {
                    kind: 'literal',
                    valueType: 'string',
                    value: 'Done',
                  },
                },
                {
                  kind: 'compare',
                  id: 'row-1',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: PROP_PROGRESS },
                    },
                  },
                  operator: 'lt',
                  right: { kind: 'literal', valueType: 'integer', value: 100 },
                },
              ],
            },
          }
        : n,
    )
    const a1 = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(a1.graph, a1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'integer', value: 100 },
          }
        : n,
    )
    const a2 = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(a2.graph, a2.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_DUE },
            value: { kind: 'literal', valueType: 'date', value: '2026-12-24' },
          }
        : n,
    )
    const a3 = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(a3.graph, a3.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_OWNER },
            value: { kind: 'literal', valueType: 'user', value: USER_ADA },
          }
        : n,
    )
    const a4 = must(addNodeToLane(g, 0, 'append'))
    g = updateNode(a4.graph, a4.nodeId, (n) =>
      n.kind === 'append'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TAGS },
            value: { kind: 'literal', valueType: 'string', value: 'completed' },
          }
        : n,
    )
    g = setNodePosition(g, 'r0:trigger', { x: 64, y: 120 })
    g = setNodePosition(g, 'r0:act:0', { x: 640.5, y: 120 })

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)

    // Real Rust WASM analyzes the compiled shape-2 automation (WITH ui) cleanly!
    const reportWithUi = analyzeWithPageHandles(compiled)
    expect(reportWithUi.unread).toBeUndefined()
    expect(reportWithUi.problems).toEqual([])
    expect(reportWithUi.analysis?.runs_offline).toBe(true)

    // Identical analysis after Tidy removes `ui` (`FR-AUTO-043`, `FR-AUTO-231`)!
    const tidied = compileFlowToRules(tidyFlowLayout(g))
    expect(tidied.ui).toBeUndefined()
    const reportNoUi = analyzeWithPageHandles(tidied)
    expect(reportNoUi.analysis).toEqual(reportWithUi.analysis)

    // Stored automation round-trip preserves `ui` and recompiles identically!
    const stored = automationFromRulesDraft(compiled)
    const restoredDraft = rulesDraftFromAutomation('auto-1', stored)
    expect(restoredDraft.ui).toEqual({
      nodes: {
        'r0:trigger': { x: 64, y: 120 },
        'r0:act:0': { x: 640.5, y: 120 },
      },
    })
    const rehydrated = decompileRulesToFlow(restoredDraft)
    expect(rehydrated.ui).toEqual(restoredDraft.ui)
    expect(compileFlowToRules(rehydrated)).toEqual(compiled)
  })

  it('round-trips all schedule modes (interval, daily, weekly, monthly, once, cron) cleanly', () => {
    const schedules = [
      scheduleFromTrigger({ kind: 'schedule', every_minutes: 60 }),
      scheduleFromTrigger({ kind: 'schedule', every_minutes: 1440 }),
      scheduleFromTrigger({
        kind: 'schedule',
        cron: '0 9 * * *',
        time_zone: 'UTC',
      }),
      scheduleFromTrigger({
        kind: 'schedule',
        cron: '30 8 * * 1-5',
        time_zone: 'Europe/Paris',
      }),
      scheduleFromTrigger({
        kind: 'schedule',
        cron: '0 10 L * *',
        time_zone: 'America/New_York',
      }),
      scheduleFromTrigger({
        kind: 'schedule',
        at: '2027-01-15T10:00',
        time_zone: 'Europe/Lisbon',
      }),
    ]
    for (const schedule of schedules) {
      const xml = compileHeaderToXml([{ kind: 'schedule', schedule }])
      assertCanonicalWasmXml(xml)
      const back = decompileHeader(xml)
      expect(back).toHaveLength(1)
      expect(back[0].kind).toBe('schedule')
      expect(compileHeaderToXml(back)).toBe(xml)
    }
  })

  it('round-trips Stage 3 column changed trigger, checklist field trigger, and dict key trigger (FR-AUTO-226)', () => {
    const events: TriggerEvent[] = [
      {
        kind: 'value_change' as const,
        attrs: { doc: DOC, block: TABLE_EXPENSES },
        column: COL_AMOUNT,
        event: 'changed' as const,
      },
      {
        kind: 'value_change' as const,
        attrs: { doc: DOC, block: CHECKLIST_TASKS },
        field: 'checked',
        event: 'changed' as const,
      },
      {
        kind: 'value_change' as const,
        attrs: { doc: DOC, property: PROP_META },
        keys: ['owner', 'email'],
        event: 'changed' as const,
      },
    ]
    const xml = compileHeaderToXml(events)
    assertCanonicalWasmXml(xml)
    expect(xml).toContain(`<column id="${COL_AMOUNT}"/>.changed`)
    expect(xml).toContain('.checked.changed')
    expect(xml).toContain('.owner.email.changed')

    const parsed = decompileHeader(xml)
    expect(parsed).toEqual(events)
  })

  it('round-trips Filter Rows + all Stage 3 column aggregations into chained Transform nodes (FR-AUTO-227)', () => {
    const ops: Array<{ op: AggregateOp; param?: string | number }> = [
      { op: 'sum' },
      { op: 'avg' },
      { op: 'min' },
      { op: 'max' },
      { op: 'median' },
      { op: 'percentile', param: 90 },
      { op: 'count' },
      { op: 'unique' },
      { op: 'join', param: ', ' },
      { op: 'first' },
      { op: 'last' },
      { op: 'sort' },
      { op: 'reverse' },
      { op: 'take', param: 5 },
      { op: 'all' },
      { op: 'any' },
    ]

    for (const { op, param } of ops) {
      let g = createEmptyFlowGraph(`agg-${op}`, 'rules')
      g.name = `Aggregate ${op}`
      g = updateNode(g, 'r0:trigger', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                  column: COL_AMOUNT,
                  event: 'changed',
                },
              ],
            }
          : n,
      )
      const filter = must(addNodeToLane(g, 0, 'filter_rows'))
      g = updateNode(filter.graph, filter.nodeId, (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'filter_rows',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                },
                itemName: 'row',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'row-0',
                      left: {
                        kind: 'ref',
                        ref: {
                          kind: 'item_field',
                          item: 'row',
                          column: COL_CATEGORY,
                        },
                      },
                      operator: 'eq',
                      right: {
                        kind: 'literal',
                        valueType: 'string',
                        value: 'Travel',
                      },
                    },
                  ],
                },
              },
            }
          : n,
      )
      const agg = must(addNodeToLane(g, 0, 'column_aggregate'))
      g = updateNode(agg.graph, agg.nodeId, (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: filter.nodeId },
                column: COL_AMOUNT,
                op,
                ...(param !== undefined ? { param } : {}),
              },
            }
          : n,
      )
      const set = must(addNodeToLane(g, 0, 'set'))
      g = updateNode(set.graph, set.nodeId, (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TOTAL },
              value: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: agg.nodeId },
              },
            }
          : n,
      )

      const compiled = compileFlowToRules(g)
      assertAllDraftXmlCanonical(compiled)

      // Decompiling extracts BOTH chained transforms (Filter Rows -> Column Aggregate) with data-flow edge!
      const restored = decompileRulesToFlow(compiled)
      expect(restored.lanes[0].transformNodeIds).toHaveLength(2)
      expect(
        restored.edges.some(
          (e) => e.kind === 'data' && e.toNodeId === 'r0:act:0',
        ),
      ).toBe(true)
      expect(compileFlowToRules(restored)).toEqual(compiled)
    }
  })

  it('round-trips For-Each loop, Template Pill input, If/Else Value, Clear (), and Plugin Call', () => {
    let g = createEmptyFlowGraph('rich-1', 'rules')
    g.name = 'Rich actions'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: scheduleFromTrigger({
                  kind: 'schedule',
                  cron: '0 9 * * *',
                  time_zone: 'UTC',
                }),
              },
            ],
          }
        : n,
    )

    // 1. Plugin Call action (`as: "msg"`)
    const call = must(addNodeToLane(g, 0, 'call'))
    g = updateNode(call.graph, call.nodeId, (n) =>
      n.kind === 'call'
        ? {
            ...n,
            pluginAlias: 'slack',
            functionName: 'post',
            args: [
              { kind: 'literal', valueType: 'string', value: '#ops' },
              {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_STATUS },
                },
              },
            ],
            as: 'msg',
          }
        : n,
    )

    // 2. Visual Template referencing page value + call result field (`FR-AUTO-216`)
    const tplSet = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(tplSet.graph, tplSet.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_STATUS },
            value: {
              kind: 'template',
              segments: [
                { kind: 'text', text: 'Posted ' },
                {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: DOC, property: PROP_STATUS },
                  },
                },
                { kind: 'text', text: ' (' },
                {
                  kind: 'ref',
                  ref: { kind: 'call_result', alias: 'msg', field: 'ts' },
                },
                { kind: 'text', text: ')' },
              ],
            },
          }
        : n,
    )

    // 3. If / Else conditional value (avoids FR-AUTO-198)
    const condSet = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(condSet.graph, condSet.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: {
              kind: 'conditional',
              condition: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'row-0',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_STATUS },
                      },
                    },
                    operator: 'eq',
                    right: {
                      kind: 'literal',
                      valueType: 'string',
                      value: 'Done',
                    },
                  },
                ],
              },
              whenTrue: { kind: 'literal', valueType: 'integer', value: 100 },
              whenFalse: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : n,
    )

    // 4. Clear value `()`
    const clearSet = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(clearSet.graph, clearSet.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_DUE },
            value: { kind: 'clear' },
          }
        : n,
    )

    // 5. For-Each over checklist setting `item.checked = true`
    const loop = must(addNodeToLane(g, 0, 'for_each'))
    g = updateNode(loop.graph, loop.nodeId, (n) =>
      n.kind === 'for_each'
        ? {
            ...n,
            item: 't',
            list: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: DOC, block: CHECKLIST_TASKS },
              },
            },
          }
        : n,
    )
    const inner = must(
      addNodeToLane(g, 0, 'set', { parentLoopId: loop.nodeId }),
    )
    g = updateNode(inner.graph, inner.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { item: { field: 'checked' } },
            value: { kind: 'literal', valueType: 'boolean', value: true },
          }
        : n,
    )

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    expect(compiled.rules[0].actions[0]).toMatchObject({
      kind: 'call',
      as: 'msg',
    })
    expect(compiled.rules[0].actions[1]).toMatchObject({
      kind: 'set',
      value: expect.stringContaining('<template>Posted '),
    })

    // Round-trip through stored JSON (`automationFromRulesDraft` -> `rulesDraftFromAutomation`) + decompile!
    const stored = automationFromRulesDraft(compiled)
    const backDraft = rulesDraftFromAutomation('rich-1', stored)
    const rehydrated = decompileRulesToFlow(backDraft)
    expect(rehydrated.nodes['r0:act:0']?.kind).toBe('call')
    expect(rehydrated.nodes['r0:act:1']?.kind).toBe('set')
    expect(rehydrated.nodes['r0:act:2']?.kind).toBe('set')
    expect(rehydrated.nodes['r0:act:3']?.kind).toBe('set')
    expect(rehydrated.nodes['r0:act:4']?.kind).toBe('for_each')
    expect(compileFlowToRules(rehydrated)).toEqual(compiled)
  })

  it('preserves arbitrary hand-written Rhai losslessly via Expression fallback, and handles Formula mode', () => {
    const customXml = `<expression v="1">let x = <value doc="${DOC}" property="${PROP_PROGRESS}"/> * 2; x + 1</expression>`
    const customCondXml = `<expression v="1">(<value doc="${DOC}" property="${PROP_PROGRESS}"/> % 2) == 0 &amp;&amp; (<value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;A&quot; || <value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;B&quot;)</expression>`
    const draft: RulesDraft = {
      id: 'custom-1',
      name: 'Handwritten Rhai',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
          if: [customCondXml],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TOTAL },
              value: customXml,
            },
          ],
        },
      ],
    }

    assertAllDraftXmlCanonical(draft)
    const graph: FlowGraph = decompileRulesToFlow(draft)
    const actNode = graph.nodes['r0:act:0']
    expect(actNode?.kind).toBe('set')
    if (actNode?.kind === 'set') {
      expect(actNode.value).toEqual({ kind: 'expr', xml: customXml })
    }
    expect(compileFlowToRules(graph)).toEqual(draft)

    // Formula mode round-trip (`on: ''`, assignments only)
    const formulaDraft: RulesDraft = {
      id: 'formula-1',
      name: 'Auto total',
      enabled: true,
      rules: [
        {
          on: '',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TOTAL },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/></expression>`,
            },
          ],
        },
      ],
    }
    const formulaGraph = decompileRulesToFlow(formulaDraft, undefined, [
      'Progress',
    ])
    expect(formulaGraph.mode).toBe('formula')
    expect(formulaGraph.nodes['r0:trigger']?.kind).toBe('formula_source')
    expect(compileFlowToRules(formulaGraph)).toEqual(formulaDraft)

    // Empty template produces canonical `<expression v="1"><template/></expression>`
    const emptyTplXml = compileSlotToXml(
      { kind: 'template', segments: [] },
      formulaGraph,
      0,
    )
    assertCanonicalWasmXml(emptyTplXml)
    expect(emptyTplXml).toBe('<expression v="1"><template/></expression>')
  })

  it('round-trips math and date_calc transform nodes back into visual Transform cards', () => {
    let g = createEmptyFlowGraph('calc-1', 'rules')
    g.name = 'Date & rounding'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: PROP_DUE },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const dateTx = must(addNodeToLane(g, 0, 'date_calc'))
    g = updateNode(dateTx.graph, dateTx.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'date_calc',
              op: 'add_days',
              base: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_DUE },
                },
              },
              amount: { kind: 'literal', valueType: 'integer', value: 7 },
            },
          }
        : n,
    )
    const mathTx = must(addNodeToLane(g, 0, 'math'))
    g = updateNode(mathTx.graph, mathTx.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'math',
              op: 'round',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_TOTAL },
                },
              },
            },
          }
        : n,
    )
    const s1 = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(s1.graph, s1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_DUE },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: dateTx.nodeId },
            },
          }
        : n,
    )
    const s2 = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(s2.graph, s2.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: mathTx.nodeId },
            },
          }
        : n,
    )

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    const restored = decompileRulesToFlow(compiled)
    expect(restored.lanes[0].transformNodeIds).toHaveLength(2)
    expect(compileFlowToRules(restored)).toEqual(compiled)
  })

  it('compiles checklist field aggregations via .map(), binary math, templates in code, rawXml Plugin Calls, and list_contains cleanly in WASM', () => {
    // 1. Checklist field aggregation (`#Tasks.map(|entry| entry.label).join(", ")` & `checked` count)
    // passes real Rust WASM `analyzeAutomation` with 0 problems and round-trips to `column_aggregate`.
    let g = createEmptyFlowGraph('chk-agg', 'rules')
    g.name = 'Checklist summary'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: CHECKLIST_TASKS },
                field: 'checked',
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const joinTx = must(addNodeToLane(g, 0, 'column_aggregate'))
    g = updateNode(joinTx.graph, joinTx.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'column_aggregate',
              source: {
                kind: 'page_value',
                attrs: { doc: DOC, block: CHECKLIST_TASKS },
              },
              field: 'label',
              op: 'join',
              param: ', ',
            },
          }
        : n,
    )
    const countTx = must(addNodeToLane(g, 0, 'column_aggregate'))
    g = updateNode(countTx.graph, countTx.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'column_aggregate',
              source: {
                kind: 'page_value',
                attrs: { doc: DOC, block: CHECKLIST_TASKS },
              },
              field: 'checked',
              op: 'count',
            },
          }
        : n,
    )
    const binMathTx = must(addNodeToLane(g, 0, 'math'))
    g = updateNode(binMathTx.graph, binMathTx.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'math',
              op: 'mul',
              left: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: countTx.nodeId },
              },
              right: { kind: 'literal', valueType: 'integer', value: 10 },
            },
          }
        : n,
    )
    const setStatus = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(setStatus.graph, setStatus.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_STATUS },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: joinTx.nodeId },
            },
          }
        : n,
    )
    const setProg = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(setProg.graph, setProg.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: binMathTx.nodeId },
            },
          }
        : n,
    )

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    const report = analyzeWithPageHandles(compiled)
    expect(report.problems).toEqual([])
    const restored = decompileRulesToFlow(compiled)
    expect(restored.lanes[0].transformNodeIds).toHaveLength(3)
    expect(
      Object.values(restored.nodes).some(
        (n) =>
          n.kind === 'transform' &&
          n.config.kind === 'math' &&
          n.config.op === 'mul',
      ),
    ).toBe(true)
    expect(compileFlowToRules(restored)).toEqual(compiled)

    // 2. Templates inside code context (If/Else with backtick, `${x}`, `\r`, leading `\n`, `\` before pill,
    // AND an `expr` slot holding a `<template>` doc) compile cleanly and pass real Rust WASM analysis!
    let tplGraph = createEmptyFlowGraph('tpl-code', 'rules')
    tplGraph.name = 'Escaped template in If/Else'
    tplGraph = updateNode(tplGraph, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: PROP_PROGRESS },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const tplCondSet = must(addNodeToLane(tplGraph, 0, 'set'))
    tplGraph = updateNode(tplCondSet.graph, tplCondSet.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_STATUS },
            value: {
              kind: 'conditional',
              condition: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'row-0',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_PROGRESS },
                      },
                    },
                    operator: 'gte',
                    right: {
                      kind: 'literal',
                      valueType: 'integer',
                      value: 100,
                    },
                  },
                ],
              },
              whenTrue: {
                kind: 'template',
                segments: [
                  { kind: 'text', text: `\nWIP \`test\` ${'$'}{x} path\\` },
                  {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: PROP_PROGRESS },
                    },
                  },
                  { kind: 'text', text: '\rend' },
                ],
              },
              whenFalse: {
                kind: 'expr',
                xml: `<expression v="1"><template>Open: <value doc="${DOC}" property="${PROP_PROGRESS}"/></template></expression>`,
              },
            },
          }
        : n,
    )
    const tplCompiled = compileFlowToRules(tplGraph)
    assertAllDraftXmlCanonical(tplCompiled)
    const tplReport = analyzeWithPageHandles(tplCompiled)
    expect(tplReport.problems).toEqual([])

    // 3. Plugin Call with `rawXml` set alongside `pluginAlias`/`functionName` preserves `rawXml`!
    let callGraph = createEmptyFlowGraph('call-raw', 'rules')
    callGraph.name = 'Custom call expr'
    const callNode = must(addNodeToLane(callGraph, 0, 'call'))
    const rawCallXml =
      '<expression v="1">slack.post(&quot;#alerts&quot;, &quot;hi&quot;)</expression>'
    callGraph = updateNode(callNode.graph, callNode.nodeId, (n) =>
      n.kind === 'call'
        ? {
            ...n,
            pluginAlias: 'slack',
            functionName: 'post',
            args: [{ kind: 'literal', valueType: 'string', value: '#ignored' }],
            rawXml: rawCallXml,
            as: 'res',
          }
        : n,
    )
    expect(compileFlowToRules(callGraph).rules[0].actions[0]).toEqual({
      kind: 'call',
      value: rawCallXml,
      as: 'res',
    })

    // 4. `#Tags.contains("urgent")` decompiles to `list_contains` (not `contains`) when `values` knows Tags is a list!
    const tagsVar: PageVariable = {
      key: 'prop:tags',
      label: 'Tags',
      description: 'Page property · []text',
      path: ['Properties'],
      name: 'Tags',
      handle: {
        kind: 'property',
        name: 'Tags',
        type: 'list',
        item_type: 'string',
        source: { kind: 'property', label: 'Tags' },
      },
    }
    const listValues: ExpressionValues = {
      variables: [tagsVar],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: PROP_TAGS },
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          key: tagsVar.key,
        },
      ],
      columns: [],
    }
    const listCondDraft: RulesDraft = {
      id: 'list-cond',
      name: 'List contains',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_TAGS}"/>.added</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_TAGS}"/>.contains(&quot;urgent&quot;)</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">&quot;Escalated&quot;</expression>',
            },
          ],
        },
      ],
    }
    const decompiledList = decompileRulesToFlow(listCondDraft, listValues)
    const condNode = decompiledList.nodes['r0:cond:0']
    expect(condNode?.kind).toBe('condition')
    if (condNode?.kind === 'condition') {
      const row = condNode.group.rows[0]
      expect(row?.kind).toBe('compare')
      if (row?.kind === 'compare') {
        expect(row.operator).toBe('list_contains')
      }
    }
    expect(
      analyzeWithPageHandles(compileFlowToRules(decompiledList)).problems,
    ).toEqual([])
  })

  it('scheduled shape-2 Plugin Call passes real WASM analyzeAutomation, binds its answer, and refuses incomplete transforms', () => {
    setPluginCatalog(
      JSON.stringify({
        plugins: [
          {
            alias: 'slack',
            name: 'Slack',
            functions: [
              {
                name: 'post',
                wit_name: 'post',
                kind: 'command',
                about: 'Post a message to a channel',
                params: [
                  { name: 'channel', type: { type: 'string' } },
                  { name: 'text', type: { type: 'string' } },
                ],
                returns: {
                  type: 'record',
                  fields: { ts: { type: 'string' } },
                },
              },
            ],
          },
        ],
      }),
    )

    let g = createEmptyFlowGraph('sched-call', 'rules')
    g.name = 'Morning Slack summary'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: scheduleFromTrigger({
                  kind: 'schedule',
                  every_minutes: 1440,
                }),
              },
            ],
          }
        : n,
    )
    const call = must(addNodeToLane(g, 0, 'call'))
    g = updateNode(call.graph, call.nodeId, (n) =>
      n.kind === 'call'
        ? {
            ...n,
            pluginAlias: 'slack',
            functionName: 'post',
            args: [
              { kind: 'literal', valueType: 'string', value: '#ops' },
              { kind: 'literal', valueType: 'string', value: 'Morning check' },
            ],
            as: 'reply',
          }
        : n,
    )
    const set = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(set.graph, set.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_STATUS },
            value: {
              kind: 'ref',
              ref: { kind: 'call_result', alias: 'reply', field: 'ts' },
            },
          }
        : n,
    )

    const compiled = compileFlowToRules(g)
    const report = analyzeWithPageHandles(compiled)
    expect(report.problems).toEqual([])
    expect(report.analysis?.needs_server).toBe(true)
    expect(report.analysis?.runs_offline).toBe(false)

    // Incomplete Filter Rows predicate must NOT silently compile to unfiltered source
    let incomplete = createEmptyFlowGraph('incomplete-filter', 'rules')
    incomplete.name = 'Bad filter'
    incomplete = updateNode(incomplete, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: PROP_STATUS },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const filter = must(addNodeToLane(incomplete, 0, 'filter_rows'))
    incomplete = updateNode(filter.graph, filter.nodeId, (n) =>
      n.kind === 'transform' && n.config.kind === 'filter_rows'
        ? {
            ...n,
            config: {
              ...n.config,
              source: {
                kind: 'page_value',
                attrs: { doc: DOC, block: CHECKLIST_TASKS },
              },
              predicate: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'r0',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'item_field',
                        item: 'row',
                        field: 'checked',
                      },
                    },
                    operator: 'is_true',
                    right: { kind: 'empty' },
                  },
                  {
                    kind: 'compare',
                    id: 'r1',
                    left: {
                      kind: 'ref',
                      ref: { kind: 'item_field', item: 'row', field: 'label' },
                    },
                    operator: 'eq',
                    right: { kind: 'empty' },
                  },
                ],
              },
            },
          }
        : n,
    )
    const loop = must(addNodeToLane(incomplete, 0, 'for_each'))
    incomplete = updateNode(loop.graph, loop.nodeId, (n) =>
      n.kind === 'for_each'
        ? {
            ...n,
            list: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: filter.nodeId },
            },
          }
        : n,
    )
    const badReport = analyzeWithPageHandles(compileFlowToRules(incomplete))
    expect(badReport.problems.length).toBeGreaterThan(0)
  })

  // FR-AUTO-223, FR-AUTO-225, FR-AUTO-226, FR-AUTO-227, FR-AUTO-231:
  // End-to-end live Stage 3 CRDT block table (`table` + `column` + `row` blocks
  // in a real WasmCrdtDocument) compiled from a Flow Canvas `#Table.#Col.changed`
  // + `#Table.#Amount.sum()` graph, analyzed with native `automationHandles()`,
  // and executed automatically inside the Rust CRDT write on row cell edits.
  it('runs a Stage 3 CRDT block table #Table.#Col.changed + #Table.#Amount.sum() flow natively in WasmCrdtDocument', () => {
    const page = new WasmCrdtDocument()
    const headingId = newSectionId()
    const row1 = newRowId()
    const row2 = newRowId()
    const integer = (value: number) => ({ type: 'integer', value })

    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Total', integer(0))
    const totalId = must(
      propertiesById(page).find((prop) => prop.name === 'Total')?.id,
    )

    page.setPageBlocks(
      JSON.stringify([
        { id: headingId, type: 'heading', level: 2, value: '<p>Expenses</p>' },
        { id: TABLE_EXPENSES, type: 'table' },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: COL_AMOUNT,
            type: 'column',
            name: 'Amount',
            columnType: 'integer',
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: COL_CATEGORY,
            type: 'column',
            name: 'Category',
            columnType: 'string',
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: row1,
            type: 'row',
            [COL_AMOUNT]: integer(40),
            [COL_CATEGORY]: { type: 'string', value: 'Travel' },
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: row2,
            type: 'row',
            [COL_AMOUNT]: integer(15),
            [COL_CATEGORY]: { type: 'string', value: 'Meals' },
          },
          parent: TABLE_EXPENSES,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    // Build DR-0076 FlowGraph: #Expenses.#Amount.changed -> #Expenses.#Amount.sum() -> set Total
    let g = createEmptyFlowGraph('live-table-sum', 'rules')
    g.name = 'Sum expenses'
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: TABLE_EXPENSES },
                column: COL_AMOUNT,
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const agg = must(addNodeToLane(g, 0, 'column_aggregate'))
    g = updateNode(agg.graph, agg.nodeId, (n) =>
      n.kind === 'transform'
        ? {
            ...n,
            config: {
              kind: 'column_aggregate',
              source: {
                kind: 'page_value',
                attrs: { doc: DOC, block: TABLE_EXPENSES },
              },
              column: COL_AMOUNT,
              op: 'sum',
            },
          }
        : n,
    )
    const set = must(addNodeToLane(g, 0, 'set'))
    g = updateNode(set.graph, set.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: totalId },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: agg.nodeId },
            },
          }
        : n,
    )

    // 1. Canonical XML compilation + lossless Flow Canvas decompile round-trip.
    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    const rehydrated = decompileRulesToFlow(compiled)
    expect(rehydrated.lanes[0].transformNodeIds).toHaveLength(1)
    expect(compileFlowToRules(rehydrated)).toEqual(compiled)

    // 2. Native Rust CRDT handle resolution + display labels + WASM analysis (zero sidecar).
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const tableHandle = handles[vBlock(TABLE_EXPENSES)]
    const amountKey = automationColumnName(COL_AMOUNT)
    expect(tableHandle).toMatchObject({
      kind: 'list',
      block: TABLE_EXPENSES,
      in_page: true,
      source: { kind: 'table' },
    })
    if (tableHandle?.kind === 'list') {
      expect(tableHandle.fields[amountKey]).toMatchObject({
        name: COL_AMOUNT,
        type: 'integer',
        typed: true,
      })
    }
    const labels = automationLabels(handles)
    expect(labels[amountKey]).toBe('Amount')
    expect(Object.values(labels).join(' ')).not.toContain(COL_AMOUNT)
    expect(Object.values(labels).join(' ')).not.toContain('v_col_')

    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(stored),
        DOC,
        JSON.stringify(handles),
        JSON.stringify(labels),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    expect(report.analysis?.runs_offline).toBe(true)
    expect(report.analysis?.needs_server).toBe(false)
    expect(report.analysis?.watches).toContainEqual({
      list: TABLE_EXPENSES,
      property: COL_AMOUNT,
    })

    // 3. Save on the real CRDT page & verify editing Amount triggers native execution.
    page.setAutomation('live-table-sum', JSON.stringify(stored))
    page.takeAutomationRuns()
    page.takeLocalChanges()

    page.setBlockFields(row1, JSON.stringify({ [COL_AMOUNT]: integer(85) }))
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      automation: 'live-table-sum',
      result: 'rules',
    })
    expect(parseSnapshot(page).properties.Total).toEqual(integer(100))

    // 4. Editing an unwatched column does not fire `#Table.#Amount.changed`.
    page.setBlockFields(
      row1,
      JSON.stringify({ [COL_CATEGORY]: { type: 'string', value: 'Flights' } }),
    )
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([])
    expect(parseSnapshot(page).properties.Total).toEqual(integer(100))
  })
})
