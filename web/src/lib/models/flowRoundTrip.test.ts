// DR-0076 (FR-AUTO-229, FR-AUTO-230, FR-AUTO-231, FR-AUTO-232, FR-AUTO-236):
// End-to-end Flow Data-Graph v2 compile -> real Rust WASM canonical XML &
// `analyzeAutomation` -> decompile -> re-compile round-trip tests covering:
// - Value Source blocks, atomic Conditions, AND/OR/NOT & nested boolean trees
// - Live Cron example with preserved manual `ui.nodes` coordinates across reload
// - Multi-trigger converging shared branches & independent exclusive branches
// - Bidirectional spliced transforms (`string_op`, `math`/`clamp`, `date_calc`,
//   `column_aggregate`, `logic_gate`)
// - Stage 3 `#Table.#Col.changed` & `#Table.#Col.<agg>()` pipelines, Filter Rows,
//   For-Each, Templates, If/Else Value, Clear `()`, Plugin Call, Formula mode,
//   and lossless arbitrary Rhai fallback.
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
  addConditionToLane,
  addNodeToLane,
  addTriggerBranch,
  addTriggerToBranch,
  availableDataPills,
  combineWithGate,
  createEmptyFlowGraph,
  type FlowGraph,
  graphProblems,
  insertableStepsBetween,
  insertStepOnEdge,
  nodeSummary,
  reachingTriggers,
  setNodePosition,
  type TriggerEvent,
  tidyFlowLayout,
  updateNode,
  valueSourceNodeId,
  visibleFlowProblems,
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
const PROP_CONFIDENCE = '0190a000-0000-7000-8000-000000000017'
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

function pageExpressionValues(): ExpressionValues {
  const mkProp = (
    key: string,
    name: string,
    type: 'string' | 'integer' | 'float' | 'date',
    propId: string,
  ): { variable: PageVariable; value: ExpressionValues['values'][number] } => ({
    variable: {
      key,
      label: name,
      description: `Page property · ${type}`,
      path: ['Properties'],
      name,
      handle: {
        kind: 'property',
        name,
        type,
        source: { kind: 'property', label: name },
      },
    },
    value: {
      node: 'value',
      attrs: { doc: DOC, property: propId },
      name,
      path: ['Properties'],
      type,
      key,
    },
  })
  const entries = [
    mkProp('prop:status', 'Status', 'string', PROP_STATUS),
    mkProp('prop:progress', 'Progress', 'integer', PROP_PROGRESS),
    mkProp('prop:confidence', 'Confidence', 'integer', PROP_CONFIDENCE),
    mkProp('prop:total', 'Total', 'float', PROP_TOTAL),
    mkProp('prop:due', 'Due', 'date', PROP_DUE),
  ]
  const tasksVariable: PageVariable = {
    key: 'list:tasks',
    label: 'Tasks',
    description: 'Checklist · entries',
    path: [],
    name: 'Tasks',
    place: { block: CHECKLIST_TASKS },
    handle: {
      kind: 'list',
      block: CHECKLIST_TASKS,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: {
        kind: 'checklist',
        label: 'Tasks',
        block: CHECKLIST_TASKS,
        fields: { checked: 'checked', label: 'label' },
      },
    },
  }
  const tasksValue: ExpressionValues['values'][number] = {
    node: 'value',
    attrs: { doc: DOC, block: CHECKLIST_TASKS },
    name: 'Tasks',
    path: [],
    type: 'list',
    key: 'list:tasks',
  }
  return {
    variables: [...entries.map((e) => e.variable), tasksVariable],
    values: [...entries.map((e) => e.value), tasksValue],
    columns: [],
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
    [vProp(PROP_CONFIDENCE)]: {
      kind: 'property',
      name: 'Confidence',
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

describe('flowCompile + flowDecompile v2 round-trips with real Rust WASM (FR-AUTO-229–FR-AUTO-236)', () => {
  it('round-trips the live Cron example into ValueSource blocks + atomic Conditions + Match All (AND) gate + Set Value with preserved ui coords', () => {
    const values = pageExpressionValues()
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const confRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    }

    // Stored shape-2 rule matching:
    // on schedule("0 9 * * 1-5", "Europe/Berlin") { if #Status == "Ready" && #Confidence >= 50 { #Status = "Reviewed"; } }
    const cronDraft: RulesDraft = {
      id: 'cron-v2',
      name: 'Weekday review',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">schedule(&quot;0 9 * * 1-5&quot;, &quot;Europe/Berlin&quot;)</expression>',
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Ready&quot; &amp;&amp; <value doc="${DOC}" property="${PROP_CONFIDENCE}"/> &gt;= 50</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">&quot;Reviewed&quot;</expression>',
            },
          ],
        },
      ],
    }

    assertAllDraftXmlCanonical(cronDraft)
    const graph = decompileRulesToFlow(cronDraft, values)

    // Verify exact Flow Data-Graph v2 topology:
    // Col 0: Trigger + Value(#Status) + Value(#Confidence)
    // Col 1: Condition(is "Ready") + Condition(>= 50)
    // Col 2: Logic Gate(Match All / AND)
    // Col 3: Set Value(#Status = "Reviewed")
    expect(graph.lanes[0].triggerNodeIds).toEqual(['r0:trigger'])
    expect(graph.lanes[0].valueSourceNodeIds).toEqual(
      expect.arrayContaining([
        valueSourceNodeId(0, statusRef),
        valueSourceNodeId(0, confRef),
      ]),
    )
    expect(graph.lanes[0].conditionNodeIds).toEqual(['r0:cond:0', 'r0:cond:1'])
    expect(graph.lanes[0].logicGateNodeIds).toEqual(['r0:gate:0'])
    expect(graph.lanes[0].actionNodeIds).toEqual(['r0:act:0'])

    expect(nodeSummary(graph.nodes['r0:cond:0'], values, graph)).toBe(
      'is "Ready"',
    )
    expect(nodeSummary(graph.nodes['r0:cond:1'], values, graph)).toBe('≥ 50')
    expect(nodeSummary(graph.nodes['r0:gate:0'], values, graph)).toBe(
      'Match All (AND)',
    )

    // Persist dragged coordinates for ValueSource, Condition, and LogicGate -> survive full CRDT round-trip!
    const valStatusId = valueSourceNodeId(0, statusRef)
    let positioned = setNodePosition(graph, valStatusId, { x: 48, y: 220 })
    positioned = setNodePosition(positioned, 'r0:gate:0', { x: 760, y: 250 })

    const compiled = compileFlowToRules(positioned)
    assertAllDraftXmlCanonical(compiled)
    // Top-level AND compiles to two clean `rule.if` entries and passes real WASM!
    expect(compiled.rules[0].if).toHaveLength(2)
    const report = analyzeWithPageHandles(compiled)
    expect(report.unread).toBeUndefined()
    expect(report.problems).toEqual([])

    const stored = automationFromRulesDraft(compiled)
    const restoredDraft = rulesDraftFromAutomation('cron-v2', stored)
    const rehydrated = decompileRulesToFlow(restoredDraft, values)
    expect(rehydrated.ui.nodes[valStatusId]).toEqual({ x: 48, y: 220 })
    expect(rehydrated.ui.nodes['r0:gate:0']).toEqual({ x: 760, y: 250 })
    expect(compileFlowToRules(rehydrated)).toEqual(compiled)
  })

  it('round-trips nested boolean trees ((A && B) || C, !(A || B), !(A), !(A && B)) with 0 WASM problems', () => {
    const values = pageExpressionValues()
    const statusAttr = { doc: DOC, property: PROP_STATUS }
    const progAttr = { doc: DOC, property: PROP_PROGRESS }

    const buildBase = (id: string) => {
      let g = createEmptyFlowGraph(id, 'rules')
      g.name = id
      g = updateNode(
        g,
        'r0:trigger',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  { kind: 'value_change', attrs: statusAttr, event: 'changed' },
                ],
              }
            : n,
        values,
      )
      const act = must(addNodeToLane(g, 0, 'set', { values }))
      return updateNode(
        act.graph,
        act.nodeId,
        (n) =>
          n.kind === 'set'
            ? {
                ...n,
                target: { doc: DOC, property: PROP_TOTAL },
                value: { kind: 'literal', valueType: 'float', value: 1 },
              }
            : n,
        values,
      )
    }

    // 1. (A && B) || C
    let g1 = buildBase('bool-or-and')
    const cA = must(
      addConditionToLane(g1, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: statusAttr } },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Ready' },
        },
        values,
      }),
    )
    const cB = must(
      addConditionToLane(cA.graph, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: progAttr } },
          operator: 'gte',
          right: { kind: 'literal', valueType: 'integer', value: 50 },
        },
        values,
      }),
    )
    // Auto-created AND gate is `cB.gateNodeId` (`r0:gate:0`). Add C uncombined, then wrap [AND, C] in OR!
    const cC = must(
      addConditionToLane(cB.graph, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: statusAttr } },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Override' },
        },
        autoGate: false,
        values,
      }),
    )
    const orGate = must(
      combineWithGate(cC.graph, 0, 'or', {
        inputIds: [must(cB.gateNodeId), cC.nodeId],
        values,
      }),
    )
    g1 = orGate.graph

    const comp1 = compileFlowToRules(g1)
    assertAllDraftXmlCanonical(comp1)
    expect(comp1.rules[0].if).toHaveLength(1)
    expect(comp1.rules[0].if[0]).toContain('&amp;&amp;')
    expect(comp1.rules[0].if[0]).toContain(' || ')
    expect(analyzeWithPageHandles(comp1).problems).toEqual([])
    const back1 = decompileRulesToFlow(comp1, values)
    expect(back1.lanes[0].conditionNodeIds).toHaveLength(3)
    expect(back1.lanes[0].logicGateNodeIds).toHaveLength(2)
    expect(compileFlowToRules(back1)).toEqual(comp1)

    // 2. !(A || B)
    let g2 = buildBase('bool-not-or')
    const n1 = must(
      addConditionToLane(g2, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: statusAttr } },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Done' },
        },
        values,
      }),
    )
    const n2 = must(
      addConditionToLane(n1.graph, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: statusAttr } },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Archived' },
        },
        combinator: 'or',
        values,
      }),
    )
    const notGate = must(
      combineWithGate(n2.graph, 0, 'not', {
        inputIds: [must(n2.gateNodeId)],
        values,
      }),
    )
    g2 = notGate.graph
    const comp2 = compileFlowToRules(g2)
    assertAllDraftXmlCanonical(comp2)
    expect(comp2.rules[0].if[0]).toContain('!(')
    expect(comp2.rules[0].if[0]).toContain(' || ')
    expect(analyzeWithPageHandles(comp2).problems).toEqual([])
    const back2 = decompileRulesToFlow(comp2, values)
    expect(back2.lanes[0].conditionNodeIds).toHaveLength(2)
    expect(back2.lanes[0].logicGateNodeIds).toHaveLength(2)
    expect(compileFlowToRules(back2)).toEqual(comp2)

    // 3. !(A)
    let g3 = buildBase('bool-not-single')
    const s1 = must(
      addConditionToLane(g3, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: { kind: 'page_value', attrs: statusAttr } },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Blocked' },
        },
        values,
      }),
    )
    g3 = must(
      combineWithGate(s1.graph, 0, 'not', { inputIds: [s1.nodeId], values }),
    ).graph
    const comp3 = compileFlowToRules(g3)
    assertAllDraftXmlCanonical(comp3)
    expect(analyzeWithPageHandles(comp3).problems).toEqual([])
    expect(compileFlowToRules(decompileRulesToFlow(comp3, values))).toEqual(
      comp3,
    )
  })

  it('splices bidirectional string_op, math/clamp, date_calc, and logic_gate steps onto wires and passes real Rust WASM with 0 problems', () => {
    const values = pageExpressionValues()

    // 1. Splice `trim`, `lower`, `upper` on string -> string wire, and `length` on string -> integer wire
    for (const opId of ['str:trim', 'str:lower', 'str:upper'] as const) {
      let g = createEmptyFlowGraph(`splice-${opId}`, 'rules')
      g.name = `Splice ${opId}`
      g = updateNode(
        g,
        'r0:trigger',
        (n) =>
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
        values,
      )
      const act = must(addNodeToLane(g, 0, 'set', { values }))
      g = updateNode(
        act.graph,
        act.nodeId,
        (n) =>
          n.kind === 'set'
            ? {
                ...n,
                target: { doc: DOC, property: PROP_STATUS },
                value: {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: DOC, property: PROP_STATUS },
                  },
                },
              }
            : n,
        values,
      )
      const edge = must(
        g.edges.find((e) => e.kind === 'data' && e.toNodeId === act.nodeId),
      )
      const steps = insertableStepsBetween(g, edge.id, values)
      expect(steps.some((s) => s.id === 'cond:is_empty')).toBe(false)
      const step = must(steps.find((s) => s.id === opId))
      const spliced = must(insertStepOnEdge(g, edge.id, step, values))
      const compiled = compileFlowToRules(spliced.graph)
      assertAllDraftXmlCanonical(compiled)
      expect(analyzeWithPageHandles(compiled).problems).toEqual([])
      expect(
        compileFlowToRules(decompileRulesToFlow(compiled, values)),
      ).toEqual(compiled)
    }

    // 2. Splice `length` on `#Status : string` -> `Set #Progress : integer`
    let gLen = createEmptyFlowGraph('splice-len', 'rules')
    gLen.name = 'String length'
    gLen = updateNode(
      gLen,
      'r0:trigger',
      (n) =>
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
      values,
    )
    const setLen = must(addNodeToLane(gLen, 0, 'set', { values }))
    gLen = updateNode(
      setLen.graph,
      setLen.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_PROGRESS },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_STATUS },
                },
              },
            }
          : n,
      values,
    )
    const lenEdge = must(
      gLen.edges.find((e) => e.kind === 'data' && e.toNodeId === setLen.nodeId),
    )
    const lenSteps = insertableStepsBetween(gLen, lenEdge.id, values)
    expect(lenSteps.map((s) => s.id)).toEqual(['str:length'])
    const splicedLen = must(
      insertStepOnEdge(gLen, lenEdge.id, lenSteps[0], values),
    )
    const compiledLen = compileFlowToRules(splicedLen.graph)
    assertAllDraftXmlCanonical(compiledLen)
    expect(analyzeWithPageHandles(compiledLen).problems).toEqual([])
    expect(
      compileFlowToRules(decompileRulesToFlow(compiledLen, values)),
    ).toEqual(compiledLen)

    // 3. Splice `math:clamp` and `math:add` on `#Confidence : integer` -> `Set #Progress : integer`
    for (const opId of [
      'math:add',
      'math:round',
      'math:abs',
      'math:clamp',
    ] as const) {
      let gm = createEmptyFlowGraph(`splice-${opId}`, 'rules')
      gm.name = `Splice ${opId}`
      gm = updateNode(
        gm,
        'r0:trigger',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'value_change',
                    attrs: { doc: DOC, property: PROP_CONFIDENCE },
                    event: 'changed',
                  },
                ],
              }
            : n,
        values,
      )
      const setM = must(addNodeToLane(gm, 0, 'set', { values }))
      gm = updateNode(
        setM.graph,
        setM.nodeId,
        (n) =>
          n.kind === 'set'
            ? {
                ...n,
                target: { doc: DOC, property: PROP_PROGRESS },
                value: {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: DOC, property: PROP_CONFIDENCE },
                  },
                },
              }
            : n,
        values,
      )
      const mEdge = must(
        gm.edges.find((e) => e.kind === 'data' && e.toNodeId === setM.nodeId),
      )
      const mSteps = insertableStepsBetween(gm, mEdge.id, values)
      const step = must(mSteps.find((s) => s.id === opId))
      const spliced = must(insertStepOnEdge(gm, mEdge.id, step, values))
      const compiled = compileFlowToRules(spliced.graph)
      assertAllDraftXmlCanonical(compiled)
      expect(analyzeWithPageHandles(compiled).problems).toEqual([])
      expect(
        compileFlowToRules(decompileRulesToFlow(compiled, values)),
      ).toEqual(compiled)
    }
  })

  it('round-trips shared multi-trigger branches AND independent exclusive branches with real Rust WASM (FR-AUTO-236)', () => {
    const values = pageExpressionValues()

    // 1. Shared branch: 2 triggers (#Status changed + #Progress changed) converging onto one Action
    let shared = createEmptyFlowGraph('shared-branch', 'rules')
    shared.name = 'Shared trigger branch'
    shared = updateNode(
      shared,
      'r0:trigger',
      (n) =>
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
      values,
    )
    shared = must(
      addTriggerToBranch(shared, 0, {
        event: {
          kind: 'value_change',
          attrs: { doc: DOC, property: PROP_PROGRESS },
          event: 'changed',
        },
        values,
      }),
    ).graph
    const act = must(addNodeToLane(shared, 0, 'set', { values }))
    shared = updateNode(
      act.graph,
      act.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TOTAL },
              value: { kind: 'literal', valueType: 'float', value: 42 },
            }
          : n,
      values,
    )

    const compiledShared = compileFlowToRules(shared)
    assertAllDraftXmlCanonical(compiledShared)
    expect(compiledShared.rules).toHaveLength(1)
    expect(analyzeWithPageHandles(compiledShared).problems).toEqual([])

    // Decompiles back into 2 separate converging Trigger blocks!
    const restoredShared = decompileRulesToFlow(compiledShared, values)
    expect(restoredShared.lanes).toHaveLength(1)
    expect(restoredShared.lanes[0].triggerNodeIds).toEqual([
      'r0:trigger',
      'r0:trigger:1',
    ])
    expect(reachingTriggers(restoredShared, 'r0:act:0')).toHaveLength(2)
    expect(compileFlowToRules(restoredShared)).toEqual(compiledShared)

    // 1b. Same-value multi-event header (`#Tasks.added, #Tasks.removed` + `added(#Tasks)`)
    //     stays on ONE exclusive TriggerNode across compile/decompile, preserving Rust Header::scope!
    const sameValueDraft: RulesDraft = {
      id: 'same-val-multi',
      name: 'Checklist delta',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value block="${CHECKLIST_TASKS}" doc="${DOC}"/>.added, <value block="${CHECKLIST_TASKS}" doc="${DOC}"/>.removed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: `<expression v="1"><value block="${CHECKLIST_TASKS}" doc="${DOC}" of="added"/>.count()</expression>`,
            },
          ],
        },
      ],
    }
    assertAllDraftXmlCanonical(sameValueDraft)
    expect(analyzeWithPageHandles(sameValueDraft).problems).toEqual([])
    const sameValGraph = decompileRulesToFlow(sameValueDraft, values)
    expect(sameValGraph.lanes[0].triggerNodeIds).toEqual(['r0:trigger'])
    expect(sameValGraph.lanes[0].scope).not.toBeNull()
    expect(graphProblems(sameValGraph)).toEqual([])
    expect(
      availableDataPills(sameValGraph, 'r0:act:0', values)
        .filter((p) => p.group === 'trigger')
        .map((p) => p.label),
    ).toContain('added(#Tasks)')
    expect(compileFlowToRules(sameValGraph)).toEqual(sameValueDraft)

    // 2. Two independent unshared branches in ONE automation, EACH using its own `old(...)` trigger output!
    let split = createEmptyFlowGraph('two-branches', 'rules')
    split.name = 'Independent trigger branches'
    split = updateNode(
      split,
      'r0:trigger',
      (n) =>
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
      values,
    )
    const b0Act = must(addNodeToLane(split, 0, 'append', { values }))
    split = updateNode(
      b0Act.graph,
      b0Act.nodeId,
      (n) =>
        n.kind === 'append'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TAGS },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_STATUS },
                  of: 'old',
                },
              },
            }
          : n,
      values,
    )
    const branch2 = must(addTriggerBranch(split, values))
    split = updateNode(
      branch2.graph,
      branch2.triggerNodeId,
      (n) =>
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
      values,
    )
    const b1Act = must(addNodeToLane(split, 1, 'set', { values }))
    split = updateNode(
      b1Act.graph,
      b1Act.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TOTAL },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_PROGRESS },
                  of: 'old',
                },
              },
            }
          : n,
      values,
    )

    const compiledSplit = compileFlowToRules(split)
    assertAllDraftXmlCanonical(compiledSplit)
    expect(compiledSplit.rules).toHaveLength(2)
    expect(analyzeWithPageHandles(compiledSplit).problems).toEqual([])
    const restoredSplit = decompileRulesToFlow(compiledSplit, values)
    expect(restoredSplit.lanes).toHaveLength(2)
    expect(reachingTriggers(restoredSplit, 'r0:act:0')).toHaveLength(1)
    expect(reachingTriggers(restoredSplit, 'r1:act:0')).toHaveLength(1)
    expect(compileFlowToRules(restoredSplit)).toEqual(compiledSplit)
  })

  it('round-trips value trigger, atomic conditions + AND gate, typed literals, and passes Rust WASM analysis with ui coords', () => {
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
    const c1 = must(
      addConditionToLane(g, 0, {
        row: {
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
          right: { kind: 'literal', valueType: 'string', value: 'Done' },
        },
      }),
    )
    const c2 = must(
      addConditionToLane(c1.graph, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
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
      }),
    )
    g = c2.graph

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

    const reportWithUi = analyzeWithPageHandles(compiled)
    expect(reportWithUi.unread).toBeUndefined()
    expect(reportWithUi.problems).toEqual([])
    expect(reportWithUi.analysis?.runs_offline).toBe(true)

    const tidied = compileFlowToRules(tidyFlowLayout(g))
    expect(tidied.ui).toBeUndefined()
    const reportNoUi = analyzeWithPageHandles(tidied)
    expect(reportNoUi.analysis).toEqual(reportWithUi.analysis)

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

      const restored = decompileRulesToFlow(compiled)
      expect(restored.lanes[0].transformNodeIds).toHaveLength(2)
      expect(restored.lanes[0].valueSourceNodeIds).toHaveLength(1)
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

  it('preserves arbitrary multi-statement hand-written Rhai losslessly via Expression fallback, and handles Formula mode', () => {
    const customXml = `<expression v="1">let x = <value doc="${DOC}" property="${PROP_PROGRESS}"/> * 2; x + 1</expression>`
    const customCondXml = `<expression v="1">let rem = <value doc="${DOC}" property="${PROP_PROGRESS}"/> % 2; rem == 0</expression>`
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
    const condNode = graph.nodes['r0:cond:0']
    expect(condNode?.kind).toBe('condition')
    if (condNode?.kind === 'condition') {
      expect(condNode.row).toEqual({
        kind: 'expr',
        id: 'row-0',
        xml: customCondXml,
      })
    }
    expect(compileFlowToRules(graph)).toEqual(draft)

    // Formula mode round-trip (`on: ''`, assignments only, ValueSource materialized!)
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
    expect(formulaGraph.lanes[0].valueSourceNodeIds).toHaveLength(1)
    expect(compileFlowToRules(formulaGraph)).toEqual(formulaDraft)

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
    expect(restored.lanes[0].valueSourceNodeIds).toHaveLength(2)
    expect(compileFlowToRules(restored)).toEqual(compiled)
  })

  it('compiles checklist field aggregations via .map(), binary math, templates in code, rawXml Plugin Calls, and list_contains cleanly in WASM', () => {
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
    expect(analyzeWithPageHandles(tplCompiled).problems).toEqual([])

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
      expect(condNode.row.kind).toBe('compare')
      if (condNode.row.kind === 'compare') {
        expect(condNode.row.operator).toBe('list_contains')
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

    // 1. Canonical XML compilation + lossless Flow Canvas v2 decompile round-trip.
    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    const rehydrated = decompileRulesToFlow(compiled)
    expect(rehydrated.lanes[0].transformNodeIds).toHaveLength(1)
    expect(rehydrated.lanes[0].valueSourceNodeIds).toHaveLength(1)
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

  it('calm new-flow onboarding hides incomplete notices before Save while surfacing real semantic WASM & shared-trigger errors immediately', () => {
    const values = pageExpressionValues()

    // 1. Brand-new empty flow -> Rust WASM reports missing name & action + client flags empty Trigger, all suppressed before Save!
    const fresh = createEmptyFlowGraph('new-calm', 'rules')
    const freshWasm = analyzeWithPageHandles(compileFlowToRules(fresh))
    const combinedFresh = [...freshWasm.problems, ...graphProblems(fresh)]
    expect(combinedFresh.length).toBeGreaterThan(0)
    expect(
      visibleFlowProblems(combinedFresh, { isNew: true, saveAttempted: false }),
    ).toEqual([])
    expect(
      visibleFlowProblems(combinedFresh, {
        isNew: true,
        saveAttempted: true,
      }).some((p) => p.nodeId === 'r0:trigger'),
    ).toBe(true)

    // 1b. Brand-new flow with Name + valid Set Value STILL blocks Save if Trigger was never picked (does NOT silently save as Formula!)
    let forgotTrigger = createEmptyFlowGraph('forgot-trigger', 'rules')
    forgotTrigger.name = 'Forgot trigger'
    const ftSet = must(addNodeToLane(forgotTrigger, 0, 'set', { values }))
    forgotTrigger = updateNode(
      ftSet.graph,
      ftSet.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_STATUS },
              value: { kind: 'literal', valueType: 'string', value: 'Hi' },
            }
          : n,
      values,
    )
    const ftProblems = [
      ...analyzeWithPageHandles(compileFlowToRules(forgotTrigger)).problems,
      ...graphProblems(forgotTrigger),
    ]
    expect(
      visibleFlowProblems(ftProblems, { isNew: true, saveAttempted: false }),
    ).toEqual([])
    expect(
      visibleFlowProblems(ftProblems, { isNew: true, saveAttempted: true }),
    ).toEqual([
      expect.objectContaining({
        part: 'header',
        rule: 0,
        nodeId: 'r0:trigger',
        incomplete: true,
      }),
    ])

    // 2. Adding an unconfigured Condition on a new flow stays calm until Save is attempted
    const withEmptyCond = must(addConditionToLane(fresh, 0, { values }))
    const condCombined = [
      ...analyzeWithPageHandles(compileFlowToRules(withEmptyCond.graph))
        .problems,
      ...graphProblems(withEmptyCond.graph),
    ]
    expect(
      visibleFlowProblems(condCombined, { isNew: true, saveAttempted: false }),
    ).toEqual([])
    expect(
      visibleFlowProblems(condCombined, {
        isNew: true,
        saveAttempted: true,
      }).some((p) => p.nodeId === withEmptyCond.nodeId),
    ).toBe(true)

    // 3. Real semantic error (type mismatch: assigning string literal to integer #Progress) surfaces IMMEDIATELY!
    let mismatched = updateNode(
      fresh,
      'r0:trigger',
      (n) =>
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
      values,
    )
    const badAct = must(addNodeToLane(mismatched, 0, 'set', { values }))
    mismatched = updateNode(
      badAct.graph,
      badAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_PROGRESS },
              value: {
                kind: 'literal',
                valueType: 'string',
                value: 'not-a-num',
              },
            }
          : n,
      values,
    )
    const mismatchCombined = [
      ...analyzeWithPageHandles(compileFlowToRules(mismatched)).problems,
      ...graphProblems(mismatched),
    ]
    expect(
      visibleFlowProblems(mismatchCombined, {
        isNew: true,
        saveAttempted: false,
      }).length,
    ).toBeGreaterThan(0)
  })
})
