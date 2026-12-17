import { beforeAll, describe, expect, it } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import type { PluginCatalog } from '@/lib/api/plugins'
import {
  analyzeAutomation,
  automationColumnName,
  declarePage,
  expressionPmFromXml,
  expressionXmlFromPm,
  initWasm,
  parseSnapshot,
  propertiesById,
  readAutomationTraces,
  readBlocksInside,
  setPluginCatalog,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { ExpressionValues } from './expressionValues'
import {
  type AutomationHandle,
  type AutomationReport,
  automationLabels,
  conditionExprXmlValues,
  flattenConditionExprToXml,
  type PageVariable,
  parseAutomationRuns,
  parseAutomations,
  scheduleFromTrigger,
  variableKey,
} from './automations'
import {
  compileFlowToRules,
  compileFlowWithMap,
  compileHeaderToXml,
  compileSlotToXml,
} from './flowCompile'
import { decompileHeader, hydrateFlowGraph } from './flowDecompile'
import { computeNodePorts } from './flowLayout'
import {
  type AggregateOp,
  addNode,
  availableDataPills,
  blockEventPayloadSchema,
  CHECKLIST_ENTRY_TYPE,
  COMMENT_APPEND_RECORD_TYPE,
  canConnectPorts,
  compactTypeLabel,
  connectPorts,
  createEmptyFlowGraph,
  deserializeFlowGraph,
  droppableStepsForPort,
  type FlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  findMapInputNodes,
  serializeFlowGraph,
  graphProblems,
  insertableStepsBetween,
  insertStepOnEdge,
  isReferenceWriteGate,
  isTypeCompatible,
  mapProblemsToNodes,
  nodeSummary,
  RECURRING_TASK_APPEND_RECORD_TYPE,
  RECURRING_TASK_SCHEDULE_RECORD_TYPE,
  reachingTriggers,
  resolveMapListOutputType,
  setNodePosition,
  spawnConstantForPort,
  spawnValueForPort,
  type TriggerEvent,
  tidyFlowLayout,
  triggerScopeOf,
  updateNode,
  visibleFlowProblems,
} from './flowGraph'
import { newRowId, newSectionId } from '@/lib/models/ids'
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
  const walk = (actions: RulesDraft['rules'][number]['actions']): void => {
    for (const act of actions) {
      if (act.kind === 'for_each') {
        assertCanonicalWasmXml(act.list)
        walk(act.actions)
      } else if (act.kind === 'if') {
        for (const xml of conditionExprXmlValues(act.condition)) {
          assertCanonicalWasmXml(xml)
        }
        walk(act.actions)
        if (act.elseActions) walk(act.elseActions)
      } else if (act.kind === 'invoke') {
        expect(act.function).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/)
      } else if (act.kind === 'notify') {
        assertCanonicalWasmXml(act.title)
        if (act.body) assertCanonicalWasmXml(act.body)
        if (act.recipient) assertCanonicalWasmXml(act.recipient)
        if (act.action_label) assertCanonicalWasmXml(act.action_label)
        if (typeof act.link === 'string') assertCanonicalWasmXml(act.link)
      } else {
        assertCanonicalWasmXml(act.value)
      }
    }
  }
  for (const fn of draft.functions ?? []) {
    walk(fn.actions)
  }
  for (const rule of draft.rules) {
    assertCanonicalWasmXml(rule.on)
    for (const cond of rule.if) {
      for (const xml of conditionExprXmlValues(cond)) {
        assertCanonicalWasmXml(xml)
      }
    }
    walk(rule.actions)
  }
}

function normalizeRulesSemantics(rules: RulesDraft['rules']): unknown {
  const expandIdent = (
    xml: string,
    lets: ReadonlyMap<string, string>,
  ): string => {
    if (lets.size === 0) return xml
    let out = xml
    for (const [name, inner] of lets.entries()) {
      out = out.replace(
        new RegExp(`(?<![A-Za-z0-9_.])${name}(?![A-Za-z0-9_])`, 'g'),
        inner,
      )
    }
    return out
  }
  const unwrap = (xml: string): string => {
    const m = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(xml.trim())
    return m ? m[1] : xml
  }
  const normActions = (
    actions: RulesDraft['rules'][number]['actions'],
    outerLets: ReadonlyMap<string, string>,
  ): unknown[] => {
    const lets = new Map(outerLets)
    const out: unknown[] = []
    for (const act of actions) {
      if (act.kind === 'let') {
        lets.set(act.as, unwrap(expandIdent(act.value, lets)))
        continue
      }
      if (act.kind === 'set' || act.kind === 'append') {
        out.push({
          kind: act.kind,
          target: act.target,
          value: expandIdent(act.value, lets),
        })
      } else if (act.kind === 'call') {
        out.push({
          kind: 'call',
          as: act.as,
          value: expandIdent(act.value, lets),
        })
      } else if (act.kind === 'for_each') {
        out.push({
          kind: 'for_each',
          list: expandIdent(act.list, lets),
          item: act.item,
          actions: normActions(act.actions, lets),
        })
      } else if (act.kind === 'if') {
        out.push({
          kind: 'if',
          condition: expandIdent(
            flattenConditionExprToXml(act.condition),
            lets,
          ),
          actions: normActions(act.actions, lets),
          ...(act.elseActions
            ? { elseActions: normActions(act.elseActions, lets) }
            : {}),
        })
      } else if (act.kind === 'invoke') {
        out.push({ kind: 'invoke', function: act.function })
      }
    }
    return out
  }
  return rules.map((rule) => ({
    on: rule.on,
    if: rule.if.map((c) => flattenConditionExprToXml(c)),
    actions: normActions(rule.actions, new Map()),
  }))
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

describe('DR-0077 (FR-AUTO-237) Graph-First one-way compilation & lossless StoredRules.flow persistence in real Rust WASM', () => {
  it('splicing + on Trigger 1 -> Set Value while Trigger 2 & Match All exist compiles cleanly into 2 exact WASM-valid shape-2 rules', () => {
    const values = pageExpressionValues()
    let g = createEmptyFlowGraph('splice-wasm', 'rules')
    g.name = 'Spliced branch with shared guard'
    g = updateNode(g, 'n1', (n) =>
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
    const t2 = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_CONFIDENCE },
            event: 'changed',
          },
        ],
        values,
      }),
    )
    const c1 = must(addNode(t2.graph, 'condition', { values }))
    const c2 = must(addNode(c1.graph, 'condition', { values }))
    const gate = must(
      addNode(c2.graph, 'logic_gate', { gateOp: 'and', values }),
    )
    const setB = must(addNode(gate.graph, 'set', { values }))
    g = updateNode(setB.graph, setB.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TOTAL },
            value: { kind: 'literal', valueType: 'float', value: 99 },
          }
        : n,
    )
    g = updateNode(g, c1.nodeId, (n) =>
      n.kind === 'condition' && n.row.kind === 'compare'
        ? {
            ...n,
            row: {
              ...n.row,
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            },
          }
        : n,
    )
    g = updateNode(g, c2.nodeId, (n) =>
      n.kind === 'condition' && n.row.kind === 'compare'
        ? {
            ...n,
            row: {
              ...n.row,
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 50 },
            },
          }
        : n,
    )
    const sp1 = must(
      spawnValueForPort(
        g,
        c1.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    )
    const sp2 = must(
      spawnValueForPort(
        sp1.graph,
        c2.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_CONFIDENCE } },
        undefined,
        values,
      ),
    )
    const mergeGate = must(
      addNode(sp2.graph, 'logic_gate', { gateOp: 'or', values }),
    )
    g = mergeGate.graph
    g = connectPorts(g, 'n1', 'out', mergeGate.nodeId, 'in:0', values)
    g = connectPorts(g, t2.nodeId, 'out', mergeGate.nodeId, 'in:1', values)
    g = connectPorts(g, mergeGate.nodeId, 'out', c1.nodeId, 'gate', values)
    g = connectPorts(g, mergeGate.nodeId, 'out', c2.nodeId, 'gate', values)
    g = connectPorts(g, c1.nodeId, 'out', gate.nodeId, 'in:0', values)
    g = connectPorts(g, c2.nodeId, 'out', gate.nodeId, 'in:1', values)
    g = connectPorts(g, gate.nodeId, 'out', setB.nodeId, 'gate', values)
    const t1Edge = must(
      g.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === mergeGate.nodeId,
      ),
    )
    const setStep = must(
      insertableStepsBetween(g, t1Edge.id, values).find(
        (s) =>
          s.kind === 'value_source' &&
          s.preset?.ref?.kind === 'page_value' &&
          s.preset.ref.attrs.property === PROP_PROGRESS,
      ),
    )
    const spliced = must(insertStepOnEdge(g, t1Edge.id, setStep, values))
    g = updateNode(spliced.graph, spliced.nodeId, (n) =>
      n.kind === 'value_source'
        ? {
            ...n,
            writeOp: 'set',
            writeValue: { kind: 'literal', valueType: 'integer', value: 1 },
          }
        : n,
    )
    const { draft, ruleNodeMap, functionNodeMap } = compileFlowWithMap(
      g,
      values,
    )
    assertAllDraftXmlCanonical(draft)
    expect(draft.functions).toHaveLength(1)
    expect(draft.functions?.[0].name).toBe('branch_1')
    expect(functionNodeMap.branch_1.entryNodeId).toBe(mergeGate.nodeId)

    expect(draft.rules).toHaveLength(2)
    expect(draft.rules[0].if).toEqual([])
    expect(draft.rules[0].actions).toHaveLength(2)
    expect(draft.rules[0].actions[1]).toMatchObject({
      kind: 'invoke',
      function: 'branch_1',
      trace: { node_id: mergeGate.nodeId, kind: 'invoke' },
    })
    expect(ruleNodeMap[0].triggerIds).toEqual(['n1'])
    expect(ruleNodeMap[0].actionIds).toEqual([spliced.nodeId, mergeGate.nodeId])

    expect(draft.rules[1].if).toEqual([])
    expect(draft.rules[1].actions).toMatchObject([
      {
        kind: 'invoke',
        function: 'branch_1',
        trace: { node_id: mergeGate.nodeId, kind: 'invoke' },
      },
    ])
    expect(ruleNodeMap[1].triggerIds).toEqual([t2.nodeId])
    expect(ruleNodeMap[1].actionIds).toEqual([mergeGate.nodeId])
    const report = analyzeWithPageHandles(draft)
    expect(report.unread).toBeUndefined()
    expect(report.problems).toEqual([])
    expect(report.listing).toContain('fn branch_1() {')
    expect(report.listing).toContain('branch_1();')
    expect(graphProblems(g, values)).toEqual([])
  })

  it('persists unconnected draft blocks, custom fan-out, and per-action guards losslessly through WasmCrdtDocument without code-to-graph reconstruction', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'Total', { type: 'float', value: 0 })
    writePageProperty(page, DOC, 'Progress', { type: 'integer', value: 0 })

    const props = propertiesById(page)
    const statusId = must(props.find((p) => p.name === 'Status')?.id)
    const totalId = must(props.find((p) => p.name === 'Total')?.id)
    const progressId = must(props.find((p) => p.name === 'Progress')?.id)
    let g = createEmptyFlowGraph('crdt-flow-persist', 'rules')
    g.name = 'Custom fan-out + drafts'
    g = setNodePosition(g, 'n1', { x: 60, y: 80 })
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const valStatus = must(
      addNode(g, 'value_source', {
        pos: { x: 60, y: 240 },
        ref: { kind: 'page_value', attrs: { doc: DOC, property: statusId } },
      }),
    )
    const c1 = must(
      addNode(valStatus.graph, 'condition', {
        pos: { x: 340, y: 240 },
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Done' },
        },
      }),
    )
    const c2 = must(
      addNode(c1.graph, 'condition', {
        pos: { x: 340, y: 400 },
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'neq',
          right: { kind: 'literal', valueType: 'string', value: '' },
        },
      }),
    )
    const vTotal = must(
      addNode(c2.graph, 'value_source', {
        pos: { x: 340, y: 200 },
        ref: { kind: 'page_value', attrs: { doc: DOC, property: totalId } },
      }),
    )
    const vProgress = must(
      addNode(vTotal.graph, 'value_source', {
        pos: { x: 680, y: 200 },
        ref: { kind: 'page_value', attrs: { doc: DOC, property: progressId } },
      }),
    )
    const a1 = must(
      addNode(vProgress.graph, 'set', {
        pos: { x: 660, y: 80 },
      }),
    )
    const a2 = must(
      addNode(a1.graph, 'set', {
        pos: { x: 1000, y: 80 },
      }),
    )
    g = updateNode(a2.graph, a1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            value: { kind: 'literal', valueType: 'float', value: 100 },
          }
        : n,
    )
    g = updateNode(g, a2.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            value: { kind: 'literal', valueType: 'integer', value: 100 },
          }
        : n,
    )
    g = connectPorts(g, vTotal.nodeId, 'out', a1.nodeId, 'target')
    g = connectPorts(g, vProgress.nodeId, 'out', a2.nodeId, 'target')
    g = connectPorts(g, valStatus.nodeId, 'out', c1.nodeId, 'left')
    g = connectPorts(g, valStatus.nodeId, 'out', c2.nodeId, 'left')
    g = connectPorts(g, 'n1', 'out', c1.nodeId, 'gate')
    g = connectPorts(g, c1.nodeId, 'out', a1.nodeId, 'gate')
    g = connectPorts(g, a1.nodeId, 'then', c2.nodeId, 'gate')
    g = connectPorts(g, c2.nodeId, 'out', a2.nodeId, 'gate')
    const draftCond = must(addNode(g, 'condition', { pos: { x: 40, y: 560 } }))
    const draftGate = must(
      addNode(draftCond.graph, 'logic_gate', {
        pos: { x: 460, y: 560 },
        gateOp: 'or',
      }),
    )
    const draftSet = must(
      addNode(draftGate.graph, 'set', { pos: { x: 760, y: 560 } }),
    )
    const draftTrig = must(
      addNode(draftSet.graph, 'trigger', { pos: { x: 40, y: 720 } }),
    )
    g = draftTrig.graph
    expect(graphProblems(g)).toEqual([])

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
    expect(compiled.rules).toHaveLength(1)
    expect(compiled.rules[0].if).toHaveLength(1)
    expect(compiled.rules[0].actions).toHaveLength(2)
    expect(compiled.rules[0].actions[0].kind).toBe('set')
    expect(compiled.rules[0].actions[1].kind).toBe('if')
    expect(compiled.flow?.v).toBe(1)
    expect(compiled.flow?.nodes).toHaveLength(Object.keys(g.nodes).length)
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(stored),
        DOC,
        JSON.stringify(handles),
        '{}',
        '[]',
      ),
    ) as AutomationReport
    expect(report.unread).toBeUndefined()
    expect(report.problems).toEqual([])

    page.setAutomation('crdt-flow-persist', JSON.stringify(stored))
    const reloadedAuto = must(
      parseAutomations(page.automations()).find(
        ([id]) => id === 'crdt-flow-persist',
      )?.[1],
    )
    const reloadedDraft = rulesDraftFromAutomation(
      'crdt-flow-persist',
      reloadedAuto,
    )
    expect(reloadedDraft.flow).toBeDefined()

    const hydrated = hydrateFlowGraph(reloadedDraft)
    expect(hydrated.nodes[draftCond.nodeId]?.pos).toEqual(
      g.nodes[draftCond.nodeId]?.pos,
    )
    expect(hydrated.nodes[draftGate.nodeId]?.pos).toEqual(
      g.nodes[draftGate.nodeId]?.pos,
    )
    expect(hydrated.nodes[draftSet.nodeId]?.pos).toEqual(
      g.nodes[draftSet.nodeId]?.pos,
    )
    expect(hydrated.nodes[draftTrig.nodeId]?.pos).toEqual(
      g.nodes[draftTrig.nodeId]?.pos,
    )
    expect(compileFlowToRules(hydrated).rules).toEqual(compiled.rules)
    const compiled2 = compileFlowToRules(hydrated)
    const hydrated2 = hydrateFlowGraph(compiled2)
    expect(hydrated2.nodes).toEqual(hydrated.nodes)
    expect(hydrated2.edges).toEqual(hydrated.edges)
  })

  it('compiles unified When (bool) topologies (Trigger->Condition->Action, AND(Trigger,Cond), OR(T1,T2), Action->Cond->Action) through real Rust WASM', () => {
    const values = pageExpressionValues()
    let linear = createEmptyFlowGraph('when-linear', 'rules')
    linear.name = 'Linear When chain'
    linear = updateNode(linear, 'n1', (n) =>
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
    const cond1 = must(addNode(linear, 'condition', { values }))
    linear = updateNode(cond1.graph, cond1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'empty' },
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Done' },
            },
          }
        : n,
    )
    linear = must(
      spawnValueForPort(
        linear,
        cond1.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    ).graph
    const set1 = must(addNode(linear, 'set', { values }))
    linear = updateNode(set1.graph, set1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'integer', value: 100 },
          }
        : n,
    )
    linear = connectPorts(linear, 'n1', 'out', cond1.nodeId, 'gate', values)
    linear = connectPorts(
      linear,
      cond1.nodeId,
      'out',
      set1.nodeId,
      'gate',
      values,
    )
    const compiledLinear = compileFlowToRules(linear, values)
    assertAllDraftXmlCanonical(compiledLinear)
    expect(compiledLinear.rules).toHaveLength(1)
    expect(compiledLinear.rules[0].if).toHaveLength(1)
    expect(compiledLinear.rules[0].actions).toHaveLength(1)
    expect(analyzeWithPageHandles(compiledLinear).problems).toEqual([])
    let andFlow = createEmptyFlowGraph('when-and', 'rules')
    andFlow.name = 'AND Trigger + Condition'
    andFlow = updateNode(andFlow, 'n1', (n) =>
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
    const cAnd = must(addNode(andFlow, 'condition', { values }))
    andFlow = updateNode(cAnd.graph, cAnd.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'empty' },
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 80 },
            },
          }
        : n,
    )
    andFlow = must(
      spawnValueForPort(
        andFlow,
        cAnd.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_CONFIDENCE } },
        undefined,
        values,
      ),
    ).graph
    const gateAnd = must(
      addNode(andFlow, 'logic_gate', { gateOp: 'and', values }),
    )
    const setAnd = must(addNode(gateAnd.graph, 'set', { values }))
    andFlow = updateNode(setAnd.graph, setAnd.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'integer', value: 100 },
          }
        : n,
    )
    andFlow = connectPorts(andFlow, 'n1', 'out', gateAnd.nodeId, 'in:0', values)
    andFlow = connectPorts(
      andFlow,
      cAnd.nodeId,
      'out',
      gateAnd.nodeId,
      'in:1',
      values,
    )
    andFlow = connectPorts(
      andFlow,
      gateAnd.nodeId,
      'out',
      setAnd.nodeId,
      'gate',
      values,
    )
    const compiledAnd = compileFlowToRules(andFlow, values)
    assertAllDraftXmlCanonical(compiledAnd)
    expect(compiledAnd.rules).toHaveLength(1)
    expect(compiledAnd.rules[0].if).toHaveLength(1)
    expect(analyzeWithPageHandles(compiledAnd).problems).toEqual([])
    let orFlow = createEmptyFlowGraph('when-or-triggers', 'rules')
    orFlow.name = 'OR Triggers'
    orFlow = updateNode(orFlow, 'n1', (n) =>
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
    const tOr2 = must(
      addNode(orFlow, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_CONFIDENCE },
            event: 'changed',
          },
        ],
        values,
      }),
    )
    const gateOr = must(
      addNode(tOr2.graph, 'logic_gate', { gateOp: 'or', values }),
    )
    const setOr = must(addNode(gateOr.graph, 'set', { values }))
    orFlow = updateNode(setOr.graph, setOr.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'integer', value: 50 },
          }
        : n,
    )
    orFlow = connectPorts(orFlow, 'n1', 'out', gateOr.nodeId, 'in:0', values)
    orFlow = connectPorts(
      orFlow,
      tOr2.nodeId,
      'out',
      gateOr.nodeId,
      'in:1',
      values,
    )
    orFlow = connectPorts(
      orFlow,
      gateOr.nodeId,
      'out',
      setOr.nodeId,
      'gate',
      values,
    )
    const compiledOr = compileFlowToRules(orFlow, values)
    assertAllDraftXmlCanonical(compiledOr)
    expect(compiledOr.rules).toHaveLength(1)
    expect(compiledOr.rules[0].if).toHaveLength(0)
    expect(compiledOr.rules[0].actions).toHaveLength(1)
    expect(analyzeWithPageHandles(compiledOr).problems).toEqual([])
  })

  it('imports legacy shape-2 automations without `flow` (Cron example + legacy ui.nodes migration) cleanly and upgrades on save', () => {
    const values = pageExpressionValues()
    const cronDraft: RulesDraft = {
      id: 'cron-legacy',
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
      ui: {
        nodes: {
          'r0:gate:0': { x: 760, y: 260 },
        },
      },
    }

    assertAllDraftXmlCanonical(cronDraft)
    const imported = hydrateFlowGraph(cronDraft, values)

    const triggers = Object.values(imported.nodes).filter(
      (n) => n.kind === 'trigger',
    )
    const vals = Object.values(imported.nodes).filter(
      (n) => n.kind === 'value_source',
    )
    const conds = Object.values(imported.nodes).filter(
      (n) => n.kind === 'condition',
    )
    const gates = Object.values(imported.nodes).filter(
      (n) => n.kind === 'logic_gate',
    )
    const writeGates = Object.values(imported.nodes).filter((n) =>
      isReferenceWriteGate(imported, n, values),
    )

    expect(triggers).toHaveLength(1)
    expect(vals).toHaveLength(4)
    expect(conds).toHaveLength(2)
    expect(gates).toHaveLength(1)
    expect(writeGates).toHaveLength(1)
    expect(gates[0].pos).toEqual({ x: 760, y: 260 })
    expect(nodeSummary(conds[0], values, imported)).toBe('equals "Ready"')
    expect(nodeSummary(conds[1], values, imported)).toBe('greater or equal 50')
    expect(nodeSummary(gates[0], values, imported)).toBe('Match All (AND)')

    const compiled = compileFlowToRules(imported, values)
    assertAllDraftXmlCanonical(compiled)
    expect(compiled.rules[0].if).toHaveLength(1)
    expect(compiled.rules[0].if[0]).toMatchObject({
      op: 'and',
      node_id: gates[0].id,
      items: [
        { op: 'leaf', node_id: conds[0].id },
        { op: 'leaf', node_id: conds[1].id },
      ],
    })
    expect(compiled.flow?.v).toBe(1)
    expect(analyzeWithPageHandles(compiled).problems).toEqual([])
    const stored = automationFromRulesDraft(compiled)
    const back = hydrateFlowGraph(
      rulesDraftFromAutomation('cron-legacy', stored),
      values,
    )
    expect(back.nodes).toEqual(imported.nodes)
    expect(back.edges).toEqual(imported.edges)
    expect(compileFlowToRules(back, values)).toEqual(compiled)
  })
})

describe('flowCompile + flowDecompile rich round-trips with real Rust WASM (FR-AUTO-229–FR-AUTO-237)', () => {
  it('round-trips nested boolean trees ((A && B) || C, !(A || B), !(A)) with 0 WASM problems', () => {
    const values = pageExpressionValues()
    const statusAttr = { doc: DOC, property: PROP_STATUS }
    const progAttr = { doc: DOC, property: PROP_PROGRESS }

    const buildBase = (id: string) => {
      let g = createEmptyFlowGraph(id, 'rules')
      g.name = id
      g = updateNode(g, 'n1', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                { kind: 'value_change', attrs: statusAttr, event: 'changed' },
              ],
            }
          : n,
      )
      const vTotal = must(
        addNode(g, 'value_source', {
          ref: {
            kind: 'page_value',
            attrs: { doc: DOC, property: PROP_TOTAL },
          },
          values,
        }),
      )
      const act = must(addNode(vTotal.graph, 'set', { values }))
      g = updateNode(act.graph, act.nodeId, (n) =>
        n.kind === 'set'
          ? {
              ...n,
              value: { kind: 'literal', valueType: 'float', value: 1 },
            }
          : n,
      )
      g = connectPorts(g, vTotal.nodeId, 'out', act.nodeId, 'target', values)
      return { graph: g, actId: act.nodeId }
    }
    const b1 = buildBase('bool-or-and')
    let g1 = b1.graph
    const vStatus = must(
      addNode(g1, 'value_source', {
        ref: { kind: 'page_value', attrs: statusAttr },
        values,
      }),
    )
    const vProg = must(
      addNode(vStatus.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: progAttr },
        values,
      }),
    )
    const cA = must(
      addNode(vProg.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Ready' },
        },
        values,
      }),
    )
    const cB = must(
      addNode(cA.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'gte',
          right: { kind: 'literal', valueType: 'integer', value: 50 },
        },
        values,
      }),
    )
    const cC = must(
      addNode(cB.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Override' },
        },
        values,
      }),
    )
    const andGate = must(
      addNode(cC.graph, 'logic_gate', { gateOp: 'and', values }),
    )
    const orGate = must(
      addNode(andGate.graph, 'logic_gate', { gateOp: 'or', values }),
    )
    g1 = orGate.graph
    g1 = connectPorts(g1, 'n1', 'out', cA.nodeId, 'gate', values)
    g1 = connectPorts(g1, 'n1', 'out', cB.nodeId, 'gate', values)
    g1 = connectPorts(g1, 'n1', 'out', cC.nodeId, 'gate', values)
    g1 = connectPorts(g1, vStatus.nodeId, 'out', cA.nodeId, 'left', values)
    g1 = connectPorts(g1, vProg.nodeId, 'out', cB.nodeId, 'left', values)
    g1 = connectPorts(g1, vStatus.nodeId, 'out', cC.nodeId, 'left', values)
    g1 = connectPorts(g1, cA.nodeId, 'out', andGate.nodeId, 'in:0', values)
    g1 = connectPorts(g1, cB.nodeId, 'out', andGate.nodeId, 'in:1', values)
    g1 = connectPorts(g1, andGate.nodeId, 'out', orGate.nodeId, 'in:0', values)
    g1 = connectPorts(g1, cC.nodeId, 'out', orGate.nodeId, 'in:1', values)
    g1 = connectPorts(g1, orGate.nodeId, 'out', b1.actId, 'gate', values)

    const comp1 = compileFlowToRules(g1, values)
    assertAllDraftXmlCanonical(comp1)
    expect(comp1.rules[0].if).toHaveLength(1)
    expect(comp1.rules[0].if[0]).toMatchObject({
      op: 'or',
      node_id: orGate.nodeId,
    })
    const flat1 = flattenConditionExprToXml(comp1.rules[0].if[0])
    expect(flat1).toContain('&amp;&amp;')
    expect(flat1).toContain(' || ')
    expect(analyzeWithPageHandles(comp1).problems).toEqual([])
    const fromFlow1 = hydrateFlowGraph(comp1, values)
    const recompiled1 = compileFlowToRules(fromFlow1, values)
    expect(recompiled1.rules).toEqual(comp1.rules)
    expect(
      compileFlowToRules(hydrateFlowGraph(recompiled1, values), values),
    ).toEqual(recompiled1)
    const legacy1 = hydrateFlowGraph({ ...comp1, flow: undefined }, values)
    expect(
      Object.values(legacy1.nodes).filter((n) => n.kind === 'condition'),
    ).toHaveLength(3)
    expect(
      Object.values(legacy1.nodes).filter((n) => n.kind === 'logic_gate'),
    ).toHaveLength(2)
    expect(
      normalizeRulesSemantics(compileFlowToRules(legacy1, values).rules),
    ).toEqual(normalizeRulesSemantics(comp1.rules))
    const b2 = buildBase('bool-not-or')
    let g2 = b2.graph
    const v2 = must(
      addNode(g2, 'value_source', {
        ref: { kind: 'page_value', attrs: statusAttr },
        values,
      }),
    )
    const n1 = must(
      addNode(v2.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Done' },
        },
        values,
      }),
    )
    const n2 = must(
      addNode(n1.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Archived' },
        },
        values,
      }),
    )
    const or2 = must(addNode(n2.graph, 'logic_gate', { gateOp: 'or', values }))
    const not2 = must(
      addNode(or2.graph, 'logic_gate', { gateOp: 'not', values }),
    )
    g2 = connectPorts(not2.graph, 'n1', 'out', n1.nodeId, 'gate', values)
    g2 = connectPorts(g2, 'n1', 'out', n2.nodeId, 'gate', values)
    g2 = connectPorts(g2, v2.nodeId, 'out', n1.nodeId, 'left', values)
    g2 = connectPorts(g2, v2.nodeId, 'out', n2.nodeId, 'left', values)
    g2 = connectPorts(g2, n1.nodeId, 'out', or2.nodeId, 'in:0', values)
    g2 = connectPorts(g2, n2.nodeId, 'out', or2.nodeId, 'in:1', values)
    g2 = connectPorts(g2, or2.nodeId, 'out', not2.nodeId, 'in:0', values)
    g2 = connectPorts(g2, not2.nodeId, 'out', b2.actId, 'gate', values)
    const comp2 = compileFlowToRules(g2, values)
    assertAllDraftXmlCanonical(comp2)
    expect(comp2.rules[0].if[0]).toMatchObject({
      op: 'not',
      node_id: not2.nodeId,
    })
    expect(flattenConditionExprToXml(comp2.rules[0].if[0])).toContain('!(')
    expect(analyzeWithPageHandles(comp2).problems).toEqual([])
    expect(
      normalizeRulesSemantics(
        compileFlowToRules(
          hydrateFlowGraph({ ...comp2, flow: undefined }, values),
          values,
        ).rules,
      ),
    ).toEqual(normalizeRulesSemantics(comp2.rules))
  })

  it('splices bidirectional string_op and math/clamp steps onto wires and passes real Rust WASM with 0 problems', () => {
    const values = pageExpressionValues()

    for (const opId of ['str:trim', 'str:lower', 'str:upper'] as const) {
      let g = createEmptyFlowGraph(`splice-${opId}`, 'rules')
      g.name = `Splice ${opId}`
      g = updateNode(g, 'n1', (n) =>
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
      const act = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
      g = updateNode(act.graph, act.nodeId, (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_STATUS } }
          : n,
      )
      const sp = must(
        spawnValueForPort(
          g,
          act.nodeId,
          'value',
          { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
          undefined,
          values,
        ),
      )
      const step = must(
        insertableStepsBetween(sp.graph, sp.edgeId, values).find(
          (s) => s.id === opId,
        ),
      )
      const spliced = must(insertStepOnEdge(sp.graph, sp.edgeId, step, values))
      const compiled = compileFlowToRules(spliced.graph, values)
      assertAllDraftXmlCanonical(compiled)
      expect(analyzeWithPageHandles(compiled).problems).toEqual([])
      expect(
        normalizeRulesSemantics(
          compileFlowToRules(
            hydrateFlowGraph({ ...compiled, flow: undefined }, values),
            values,
          ).rules,
        ),
      ).toEqual(normalizeRulesSemantics(compiled.rules))
    }

    for (const opId of [
      'math:add',
      'math:round',
      'math:abs',
      'math:clamp',
    ] as const) {
      let gm = createEmptyFlowGraph(`splice-${opId}`, 'rules')
      gm.name = `Splice ${opId}`
      gm = updateNode(gm, 'n1', (n) =>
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
      )
      const setM = must(addNode(gm, 'set', { afterNodeId: 'n1', values }))
      gm = updateNode(setM.graph, setM.nodeId, (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_PROGRESS } }
          : n,
      )
      const sp = must(
        spawnValueForPort(
          gm,
          setM.nodeId,
          'value',
          {
            kind: 'page_value',
            attrs: { doc: DOC, property: PROP_CONFIDENCE },
          },
          undefined,
          values,
        ),
      )
      const step = must(
        insertableStepsBetween(sp.graph, sp.edgeId, values).find(
          (s) => s.id === opId,
        ),
      )
      const spliced = must(insertStepOnEdge(sp.graph, sp.edgeId, step, values))
      const compiled = compileFlowToRules(spliced.graph, values)
      assertAllDraftXmlCanonical(compiled)
      expect(analyzeWithPageHandles(compiled).problems).toEqual([])
      expect(
        normalizeRulesSemantics(
          compileFlowToRules(
            hydrateFlowGraph({ ...compiled, flow: undefined }, values),
            values,
          ).rules,
        ),
      ).toEqual(normalizeRulesSemantics(compiled.rules))
    }
  })

  it('round-trips shared converging triggers, same-value multi-events, and independent exclusive branches in real Rust WASM (FR-AUTO-236)', () => {
    const values = pageExpressionValues()
    let shared = createEmptyFlowGraph('shared-branch', 'rules')
    shared.name = 'Shared trigger branch'
    shared = updateNode(shared, 'n1', (n) =>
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
    const t2 = must(
      addNode(shared, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_PROGRESS },
            event: 'changed',
          },
        ],
        values,
      }),
    )
    const act = must(addNode(t2.graph, 'set', { afterNodeId: 'n1', values }))
    shared = connectPorts(
      act.graph,
      t2.nodeId,
      'out',
      act.nodeId,
      'gate',
      values,
    )
    shared = updateNode(shared, act.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TOTAL },
            value: { kind: 'literal', valueType: 'float', value: 42 },
          }
        : n,
    )

    const compiledShared = compileFlowToRules(shared, values)
    assertAllDraftXmlCanonical(compiledShared)
    expect(compiledShared.rules).toHaveLength(1)
    expect(analyzeWithPageHandles(compiledShared).problems).toEqual([])

    const legacyShared = hydrateFlowGraph(
      { ...compiledShared, flow: undefined },
      values,
    )
    const legacyAct = must(
      Object.values(legacyShared.nodes).find((n) =>
        isReferenceWriteGate(legacyShared, n, values),
      ),
    )
    expect(reachingTriggers(legacyShared, legacyAct.id)).toHaveLength(2)
    expect(compileFlowToRules(legacyShared, values).rules).toEqual(
      compiledShared.rules,
    )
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
    const sameValGraph = hydrateFlowGraph(sameValueDraft, values)
    const svAct = must(
      Object.values(sameValGraph.nodes).find((n) =>
        isReferenceWriteGate(sameValGraph, n, values),
      ),
    )
    expect(reachingTriggers(sameValGraph, svAct.id)).toHaveLength(2)
    expect(triggerScopeOf(sameValGraph, svAct.id, values)).not.toBeNull()
    expect(graphProblems(sameValGraph, values)).toEqual([])
    expect(
      availableDataPills(sameValGraph, svAct.id, values)
        .filter((p) => p.group === 'trigger')
        .map((p) => p.label),
    ).toContain('added(#Tasks)')
    expect(
      normalizeRulesSemantics(compileFlowToRules(sameValGraph, values).rules),
    ).toEqual(normalizeRulesSemantics(sameValueDraft.rules))
  })

  it('round-trips schedules, Stage 3 column/field/dict triggers, Filter Rows + all 16 column aggregations, For-Each, Templates, If/Else, Clear (), Formula mode, and lossless Rhai', () => {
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
        at: '2027-01-15T10:00',
        time_zone: 'Europe/Lisbon',
      }),
    ]
    for (const schedule of schedules) {
      const xml = compileHeaderToXml([{ kind: 'schedule', schedule }])
      assertCanonicalWasmXml(xml)
      const back = decompileHeader(xml)
      expect(back).toHaveLength(1)
      expect(compileHeaderToXml(back)).toBe(xml)
    }
    const events: TriggerEvent[] = [
      {
        kind: 'value_change',
        attrs: { doc: DOC, block: TABLE_EXPENSES },
        column: COL_AMOUNT,
        event: 'changed',
      },
      {
        kind: 'value_change',
        attrs: { doc: DOC, block: CHECKLIST_TASKS },
        field: 'checked',
        event: 'changed',
      },
      {
        kind: 'value_change',
        attrs: { doc: DOC, property: PROP_META },
        keys: ['owner', 'email'],
        event: 'changed',
      },
    ]
    const evXml = compileHeaderToXml(events)
    assertCanonicalWasmXml(evXml)
    expect(decompileHeader(evXml)).toEqual(events)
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
      g = updateNode(g, 'n1', (n) =>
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
      const valExp = must(
        addNode(g, 'value_source', {
          ref: {
            kind: 'page_value',
            attrs: { doc: DOC, block: TABLE_EXPENSES },
          },
        }),
      )
      const filter = must(
        addNode(valExp.graph, 'filter_rows', {
          transformConfig: {
            kind: 'filter_rows',
            source: null,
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
        }),
      )
      const agg = must(
        addNode(filter.graph, 'column_aggregate', {
          transformConfig: {
            kind: 'column_aggregate',
            source: null,
            column: COL_AMOUNT,
            op,
            ...(param !== undefined ? { param } : {}),
          },
        }),
      )
      const set = must(addNode(agg.graph, 'set', { afterNodeId: 'n1' }))
      g = updateNode(set.graph, set.nodeId, (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TOTAL } }
          : n,
      )
      g = connectPorts(g, valExp.nodeId, 'out', filter.nodeId, 'source')
      g = connectPorts(g, filter.nodeId, 'out', agg.nodeId, 'source')
      g = connectPorts(g, agg.nodeId, 'out', set.nodeId, 'value')

      const compiled = compileFlowToRules(g)
      assertAllDraftXmlCanonical(compiled)
      const legacy = hydrateFlowGraph({ ...compiled, flow: undefined })
      expect(
        Object.values(legacy.nodes).filter((n) => n.kind === 'filter_list'),
      ).toHaveLength(1)
      expect(
        Object.values(legacy.nodes).filter((n) => n.kind === 'transform'),
      ).toHaveLength(1)
      expect(normalizeRulesSemantics(compileFlowToRules(legacy).rules)).toEqual(
        normalizeRulesSemantics(compiled.rules),
      )
    }
    const customXml = `<expression v="1">let x = <value doc="${DOC}" property="${PROP_PROGRESS}"/> * 2; x + 1</expression>`
    const customCondXml = `<expression v="1">let rem = <value doc="${DOC}" property="${PROP_PROGRESS}"/> % 2; rem == 0</expression>`
    const customDraft: RulesDraft = {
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
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_OWNER },
              value: `<expression v="1"><user id="${USER_ADA}"/></expression>`,
            },
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_DUE },
              value: '<expression v="1">()</expression>',
            },
          ],
        },
      ],
    }
    assertAllDraftXmlCanonical(customDraft)
    const importedCustom: FlowGraph = hydrateFlowGraph(customDraft)
    expect(
      normalizeRulesSemantics(compileFlowToRules(importedCustom).rules),
    ).toEqual(normalizeRulesSemantics(customDraft.rules))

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
    const formulaGraph = hydrateFlowGraph(formulaDraft, undefined, ['Progress'])
    expect(formulaGraph.mode).toBe('formula')
    expect(
      Object.values(formulaGraph.nodes).some(
        (n) => n.kind === 'formula_source',
      ),
    ).toBe(true)
    expect(
      normalizeRulesSemantics(compileFlowToRules(formulaGraph).rules),
    ).toEqual(normalizeRulesSemantics(formulaDraft.rules))

    const emptyTplXml = compileSlotToXml(
      { kind: 'template', segments: [] },
      formulaGraph,
    )
    assertCanonicalWasmXml(emptyTplXml)
    expect(emptyTplXml).toBe('<expression v="1"><template/></expression>')
  })

  it('round-trips first-class Plugin Queries (Weather.current(city).temperature) + Plugin Commands (Slack.post) with real Rust WASM (FR-AUTO-130–FR-AUTO-138, FR-AUTO-282, FR-AUTO-283)', () => {
    const weatherId = '0190f5c2-0000-7000-8000-000000000501'
    const slackId = '0190f5c2-0000-7000-8000-000000000502'
    const catalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather for a city',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  temperature: { type: 'float' },
                  summary: { type: 'string' },
                },
              },
            },
          ],
          triggers: [],
        },
        {
          id: slackId,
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
          triggers: [],
        },
      ],
    }
    setPluginCatalog(JSON.stringify(catalog))
    const values = pageExpressionValues()

    let g = createEmptyFlowGraph('plugin-query-and-cmd', 'rules')
    g.name = 'Morning weather alert'
    g = updateNode(g, 'n1', (n) =>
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
    const cityVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const tempQuery = must(
      addNode(cityVal.graph, 'plugin_query', {
        transformConfig: {
          kind: 'plugin_query',
          pluginInstallationId: weatherId,
          functionName: 'current',
          args: [{ kind: 'empty' }],
          field: 'temperature',
        },
        values,
        catalog,
      }),
    )
    const hotCond = must(
      addNode(tempQuery.graph, 'condition', {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'gte',
          right: { kind: 'literal', valueType: 'float', value: 25 },
        },
        values,
      }),
    )
    const slackCall = must(
      addNode(hotCond.graph, 'call', {
        afterNodeId: 'n1',
        values,
        catalog,
      }),
    )
    g = updateNode(
      slackCall.graph,
      slackCall.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginInstallationId: slackId,
              functionName: 'post',
              args: [
                { kind: 'literal', valueType: 'string', value: '#ops' },
                { kind: 'literal', valueType: 'string', value: 'Heat alert' },
              ],
              as: 'reply',
            }
          : n,
      values,
      catalog,
    )
    const vTotalTgt = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )
    const setTotal = must(
      addNode(vTotalTgt.graph, 'set', {
        afterNodeId: slackCall.nodeId,
        values,
      }),
    )
    const setStatus = must(
      addNode(setTotal.graph, 'set', { afterNodeId: setTotal.nodeId, values }),
    )
    g = updateNode(setStatus.graph, setStatus.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            value: {
              kind: 'ref',
              ref: { kind: 'call_result', alias: 'reply', field: 'ts' },
            },
          }
        : n,
    )
    g = connectPorts(
      g,
      vTotalTgt.nodeId,
      'out',
      setTotal.nodeId,
      'target',
      values,
    )
    g = connectPorts(
      g,
      cityVal.nodeId,
      'out',
      setStatus.nodeId,
      'target',
      values,
    )
    g = connectPorts(
      g,
      cityVal.nodeId,
      'out',
      tempQuery.nodeId,
      'arg:0',
      values,
      catalog,
    )
    g = connectPorts(
      g,
      tempQuery.nodeId,
      'out',
      hotCond.nodeId,
      'left',
      values,
      catalog,
    )
    g = {
      ...g,
      edges: g.edges.filter(
        (e) =>
          !(
            e.kind === 'bool' &&
            e.fromNodeId === 'n1' &&
            e.toNodeId === slackCall.nodeId
          ),
      ),
    }
    g = connectPorts(g, 'n1', 'out', tempQuery.nodeId, 'gate', values, catalog)
    g = connectPorts(
      g,
      tempQuery.nodeId,
      'then',
      hotCond.nodeId,
      'gate',
      values,
      catalog,
    )
    g = connectPorts(
      g,
      hotCond.nodeId,
      'out',
      slackCall.nodeId,
      'gate',
      values,
      catalog,
    )
    g = connectPorts(
      g,
      tempQuery.nodeId,
      'out',
      setTotal.nodeId,
      'value',
      values,
      catalog,
    )

    expect(graphProblems(g, values, catalog)).toEqual([])
    const compiled = compileFlowToRules(g, values, catalog)
    assertAllDraftXmlCanonical(compiled)
    const pqLet = compiled.rules[0].actions[0]
    expect(pqLet).toMatchObject({
      kind: 'let',
      trace: { node_id: tempQuery.nodeId, kind: 'plugin_query' },
    })
    if (pqLet.kind === 'let') {
      expect(pqLet.value).toBe(
        `<expression v="1"><plugin id="${weatherId}"/>.current(<value doc="${DOC}" property="${PROP_STATUS}"/>).temperature</expression>`,
      )
    }
    const guardedIf = compiled.rules[0].actions[1]
    expect(guardedIf.kind).toBe('if')
    if (guardedIf.kind === 'if') {
      expect(flattenConditionExprToXml(guardedIf.condition)).toContain(
        `_${tempQuery.nodeId} &gt;= 25`,
      )
      expect(guardedIf.actions[1]).toMatchObject({
        kind: 'set',
        value: `<expression v="1">_${tempQuery.nodeId}</expression>`,
      })
    }

    const report = analyzeWithPageHandles(compiled)
    expect(report.unread).toBeUndefined()
    expect(report.problems).toEqual([])
    expect(report.analysis?.needs_server).toBe(true)
    expect(report.analysis?.runs_offline).toBe(false)
    const renamedCatalog: PluginCatalog = {
      plugins: catalog.plugins.map((p) =>
        p.id === weatherId ? { ...p, name: 'Office Weather' } : p,
      ),
    }
    setPluginCatalog(JSON.stringify(renamedCatalog))
    const renamedReport = analyzeWithPageHandles(compiled)
    expect(renamedReport.problems).toEqual([])
    expect(renamedReport.listing).toContain('Office Weather.current')
    const emptyCatalog: PluginCatalog = { plugins: [] }
    setPluginCatalog(JSON.stringify(emptyCatalog))
    const missingFlowProblems = graphProblems(g, values, emptyCatalog)
    expect(
      missingFlowProblems.some((p) =>
        /not installed or is turned off/i.test(p.message),
      ),
    ).toBe(true)
    const missingReport = analyzeWithPageHandles(compiled)
    expect(missingReport.problems.length).toBeGreaterThan(0)
    expect(missingReport.problems[0]?.message).not.toContain('v_plugin_')
    setPluginCatalog(JSON.stringify(catalog))
    const fromFlow = hydrateFlowGraph(compiled, values, [], catalog)
    expect(fromFlow.nodes[tempQuery.nodeId]?.category).toBe('plugin')
    const recompiled = compileFlowToRules(fromFlow, values, catalog)
    expect(recompiled.rules).toEqual(compiled.rules)
    expect(
      compileFlowToRules(
        hydrateFlowGraph(recompiled, values, [], catalog),
        values,
        catalog,
      ),
    ).toEqual(recompiled)

    const fromLegacy = hydrateFlowGraph(
      { ...compiled, flow: undefined },
      values,
      [],
      catalog,
    )
    const legacyPq = Object.values(fromLegacy.nodes).find(
      (n) => n.kind === 'transform' && n.config.kind === 'plugin_query',
    )
    expect(legacyPq?.category).toBe('plugin')
    expect(
      normalizeRulesSemantics(
        compileFlowToRules(fromLegacy, values, catalog).rules,
      ),
    ).toEqual(normalizeRulesSemantics(compiled.rules))
    const nonSched = updateNode(g, 'n1', (n) =>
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
    expect(
      graphProblems(nonSched, values, catalog).some(
        (p) =>
          p.nodeId === tempQuery.nodeId &&
          p.message.includes('Plugin queries require a scheduled trigger'),
      ),
    ).toBe(true)
    expect(
      analyzeWithPageHandles(compileFlowToRules(nonSched, values, catalog))
        .problems.length,
    ).toBeGreaterThan(0)
  })
  it('runs a Graph-First Stage 3 CRDT block table #Table.#Col.changed + #Table.#Amount.sum() flow natively in WasmCrdtDocument with persisted `flow`', () => {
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

    let g = createEmptyFlowGraph('live-table-sum', 'rules')
    g.name = 'Sum expenses'
    g = updateNode(g, 'n1', (n) =>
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
    const valTable = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      }),
    )
    const agg = must(
      addNode(valTable.graph, 'column_aggregate', {
        transformConfig: {
          kind: 'column_aggregate',
          source: null,
          column: COL_AMOUNT,
          op: 'sum',
        },
      }),
    )
    const vTotalTarget = must(
      addNode(agg.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: totalId } },
      }),
    )
    const set = must(addNode(vTotalTarget.graph, 'set', { afterNodeId: 'n1' }))
    g = connectPorts(set.graph, valTable.nodeId, 'out', agg.nodeId, 'source')
    g = connectPorts(g, vTotalTarget.nodeId, 'out', set.nodeId, 'target')
    g = connectPorts(g, agg.nodeId, 'out', set.nodeId, 'value')
    g = tidyFlowLayout(g)

    const compiled = compileFlowToRules(g)
    assertAllDraftXmlCanonical(compiled)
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
    const labels = automationLabels(handles)
    expect(labels[amountKey]).toBe('Amount')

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
    expect(report.analysis?.watches).toContainEqual({
      list: TABLE_EXPENSES,
      property: COL_AMOUNT,
    })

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
    page.setBlockFields(
      row1,
      JSON.stringify({ [COL_CATEGORY]: { type: 'string', value: 'Flights' } }),
    )
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([])
    const reloaded = rulesDraftFromAutomation(
      'live-table-sum',
      must(
        parseAutomations(page.automations()).find(
          ([id]) => id === 'live-table-sum',
        )?.[1],
      ),
    )
    expect(reloaded.flow?.v).toBe(1)
    const rehydrated = hydrateFlowGraph(reloaded)
    expect(
      normalizeRulesSemantics(compileFlowToRules(rehydrated).rules),
    ).toEqual(normalizeRulesSemantics(compiled.rules))
    const rehydrated2 = hydrateFlowGraph(compileFlowToRules(rehydrated))
    expect(rehydrated2.nodes).toEqual(rehydrated.nodes)
    expect(rehydrated2.edges).toEqual(rehydrated.edges)
  })

  it('calm new-flow onboarding hides incomplete notices before Save while surfacing real semantic WASM errors immediately', () => {
    const values = pageExpressionValues()
    const fresh = createEmptyFlowGraph('new-calm', 'rules')
    const freshCombined = [
      ...analyzeWithPageHandles(compileFlowToRules(fresh, values)).problems,
      ...graphProblems(fresh, values),
    ]
    expect(freshCombined.length).toBeGreaterThan(0)
    expect(
      visibleFlowProblems(freshCombined, { isNew: true, saveAttempted: false }),
    ).toEqual([])
    expect(
      visibleFlowProblems(freshCombined, {
        isNew: true,
        saveAttempted: true,
      }).some((p) => p.nodeId === 'n1'),
    ).toBe(true)
    let mismatched = updateNode(fresh, 'n1', (n) =>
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
    const badAct = must(
      addNode(mismatched, 'set', { afterNodeId: 'n1', values }),
    )
    mismatched = updateNode(badAct.graph, badAct.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'string', value: 'not-a-num' },
          }
        : n,
    )
    const mismatchCombined = [
      ...analyzeWithPageHandles(compileFlowToRules(mismatched, values))
        .problems,
      ...graphProblems(mismatched, values),
    ]
    expect(
      visibleFlowProblems(mismatchCombined, {
        isNew: true,
        saveAttempted: false,
      }).length,
    ).toBeGreaterThan(0)
  })
  it('FR-AUTO-238: wires an own-page checklist into Add to List with a { label, checked } record block, passes real WASM, and appends the entry in WasmCrdtDocument', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    const statusPropId = must(
      propertiesById(page).find((prop) => prop.name === 'Status')?.id,
    )
    const checklistId = newSectionId()
    const initialEntryId = newSectionId()
    page.setPageBlocks(JSON.stringify([{ id: checklistId, type: 'checklist' }]))
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: initialEntryId,
            type: 'checklist_entry',
            checked: false,
            label: 'Existing task',
          },
          parent: checklistId,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const values: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: statusPropId },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: checklistId },
          name: 'Tasks',
          path: ['Tasks'],
          type: 'checklist',
        },
      ],
      columns: [],
      variables: [
        {
          key: `prop:${statusPropId}`,
          label: 'Status',
          description: 'Property · text',
          path: ['Properties'],
          name: 'Status',
          handle: { kind: 'property', name: 'Status', type: 'string' },
        },
        {
          key: `checklist:${checklistId}`,
          label: 'Tasks',
          description: 'Checklist · list of entries',
          path: ['Tasks'],
          name: 'Tasks',
          handle: {
            kind: 'list',
            block: checklistId,
            in_page: true,
            source: { kind: 'checklist', label: 'Tasks', block: checklistId },
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
          },
        },
      ],
    }

    let g = createEmptyFlowGraph('checklist-append', 'rules')
    g.name = 'Add task to checklist'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusPropId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const appRes = must(addNode(g, 'append', { afterNodeId: 'n1', values }))
    g = appRes.graph
    const listWire = must(
      spawnValueForPort(
        g,
        appRes.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, block: checklistId } },
        undefined,
        values,
      ),
    )
    g = listWire.graph
    const recWire = must(
      spawnConstantForPort(
        g,
        appRes.nodeId,
        'value',
        {
          kind: 'record',
          fields: {
            label: { kind: 'literal', valueType: 'string', value: '' },
            checked: { kind: 'literal', valueType: 'boolean', value: false },
          },
        },
        { values, recordType: CHECKLIST_ENTRY_TYPE },
      ),
    )
    g = recWire.graph
    const statusWire = must(
      spawnValueForPort(
        g,
        recWire.nodeId,
        'field:label',
        { kind: 'page_value', attrs: { doc: DOC, property: statusPropId } },
        undefined,
        values,
      ),
    )
    g = statusWire.graph

    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    expect(compiled.rules[0].actions[0]).toMatchObject({
      kind: 'append',
      target: { doc: DOC, block: checklistId },
    })
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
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
    page.setAutomation('checklist-append', JSON.stringify(stored))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    writePageProperty(page, DOC, 'Status', {
      type: 'string',
      value: 'Follow up with QA',
    })
    const entries = readBlocksInside(page, checklistId)
    expect(entries).toHaveLength(2)
    expect(JSON.stringify(entries)).toContain('Existing task')
    expect(JSON.stringify(entries)).toContain('Follow up with QA')
    const badDraft: RulesDraft = {
      ...compiled,
      flow: undefined,
      rules: [
        {
          ...compiled.rules[0],
          actions: [
            {
              kind: 'append',
              target: { doc: DOC, block: checklistId },
              value: '<expression v="1">&quot;Plain text&quot;</expression>',
            },
          ],
        },
      ],
    }
    const badStored = automationFromRulesDraft(badDraft)
    const badHandles = JSON.parse(
      page.automationHandles(JSON.stringify(badStored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const badReport = JSON.parse(
      analyzeAutomation(
        JSON.stringify(badStored),
        DOC,
        JSON.stringify(badHandles),
        JSON.stringify(automationLabels(badHandles)),
        '[]',
      ),
    ) as AutomationReport
    expect(badReport.problems.length).toBeGreaterThan(0)
    page.free()
  })
  it('FR-AUTO-239: compiles Get List Item (first/last/nth) and Object Transform (single + automatic list.map) cleanly through real Rust WASM', () => {
    const values = pageExpressionValues()
    let g2 = createEmptyFlowGraph('list-item-object-clean', 'rules')
    g2.name = 'List item & object transform'
    g2 = updateNode(g2, 'n1', (n) =>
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
    const m2 = must(
      addNode(g2, 'object_transform', {
        values,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [
            {
              id: 'f1',
              key: 'checked',
              value: { kind: 'empty' },
            },
          ],
        },
      }),
    )
    g2 = must(
      spawnValueForPort(
        m2.graph,
        m2.nodeId,
        'source',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph
    g2 = must(
      spawnConstantForPort(
        g2,
        m2.nodeId,
        'field:f1',
        { kind: 'literal', valueType: 'boolean', value: true },
        { values },
      ),
    ).graph
    const nth2 = must(
      addNode(g2, 'list_item', {
        values,
        transformConfig: {
          kind: 'list_item',
          source: null,
          mode: 'index',
          index: { kind: 'literal', valueType: 'integer', value: 0 },
        },
      }),
    )
    g2 = connectPorts(
      nth2.graph,
      m2.nodeId,
      'out',
      nth2.nodeId,
      'source',
      values,
    )
    const pick2 = must(
      addNode(g2, 'object_transform', {
        values,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'extract',
          extractField: 'label',
          fields: [],
        },
      }),
    )
    g2 = connectPorts(
      pick2.graph,
      nth2.nodeId,
      'out',
      pick2.nodeId,
      'source',
      values,
    )
    const app2 = must(addNode(g2, 'append', { afterNodeId: 'n1', values }))
    g2 = must(
      spawnValueForPort(
        app2.graph,
        app2.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        undefined,
        values,
      ),
    ).graph
    g2 = connectPorts(g2, pick2.nodeId, 'out', app2.nodeId, 'value', values)

    const compiled = compileFlowToRules(g2, values)
    assertAllDraftXmlCanonical(compiled)
    const act = compiled.rules[0].actions[0]
    expect(act.kind).toBe('append')
    if (act.kind === 'append') {
      expect(act.value).toContain('.map(|entry|')
      expect(act.value).toContain('.nth(0)')
      expect(act.value).toContain('.label')
    }
    const report = analyzeWithPageHandles(compiled)
    expect(report.problems).toEqual([])
  })
  it('compiles 2-out Condition Match/Not match, converging trigger-fork diamond (C1 || C2 in 1 schedule), and checklist contains/any/all cleanly through real Rust WASM', () => {
    const values = pageExpressionValues()
    let fork = createEmptyFlowGraph('diamond-fork', 'rules')
    fork.name = 'Diamond fork'
    fork = updateNode(fork, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: scheduleFromTrigger({
                  kind: 'schedule',
                  cron: '0 9 * * *',
                  time_zone: 'Europe/Berlin',
                }),
              },
            ],
          }
        : n,
    )
    const c1 = must(addNode(fork, 'condition', { values }))
    fork = updateNode(c1.graph, c1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'r1',
              kind: 'compare',
              left: { kind: 'empty' },
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            },
          }
        : n,
    )
    fork = must(
      spawnValueForPort(
        fork,
        c1.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    ).graph

    const c2 = must(addNode(fork, 'condition', { values }))
    fork = updateNode(c2.graph, c2.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'r2',
              kind: 'compare',
              left: { kind: 'empty' },
              operator: 'is_set',
              right: { kind: 'empty' },
            },
          }
        : n,
    )
    fork = must(
      spawnValueForPort(
        fork,
        c2.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph

    const setFork = must(addNode(fork, 'set', { values }))
    fork = must(
      spawnValueForPort(
        setFork.graph,
        setFork.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_PROGRESS } },
        undefined,
        values,
      ),
    ).graph
    fork = must(
      spawnConstantForPort(
        fork,
        setFork.nodeId,
        'value',
        { kind: 'literal', valueType: 'integer', value: 100 },
        { values },
      ),
    ).graph
    fork = connectPorts(fork, 'n1', 'out', c1.nodeId, 'gate', values)
    fork = connectPorts(fork, 'n1', 'out', c2.nodeId, 'gate', values)
    fork = connectPorts(fork, c1.nodeId, 'out', setFork.nodeId, 'gate', values)
    fork = connectPorts(fork, c2.nodeId, 'out', setFork.nodeId, 'gate', values)

    const compiledFork = compileFlowToRules(fork, values)
    assertAllDraftXmlCanonical(compiledFork)
    expect(compiledFork.rules).toHaveLength(1)
    expect(compiledFork.functions).toHaveLength(1)
    expect(compiledFork.functions?.[0].name).toBe('branch_1')
    expect(compiledFork.rules[0].actions).toHaveLength(2)
    expect(compiledFork.rules[0].actions[0].kind).toBe('if')
    expect(compiledFork.rules[0].actions[1].kind).toBe('if')
    const forkReport = analyzeWithPageHandles(compiledFork)
    expect(forkReport.problems).toEqual([])
    expect(forkReport.listing?.match(/on schedule\(/g)?.length).toBe(1)
    expect(forkReport.listing).toContain('fn branch_1() {')
    expect(forkReport.listing).toContain('.is_set()')
    let branch = createEmptyFlowGraph('cond-match-notmatch', 'rules')
    branch.name = 'Match vs Not match'
    branch = updateNode(branch, 'n1', (n) =>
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
    const condB = must(addNode(branch, 'condition', { values }))
    branch = updateNode(condB.graph, condB.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'r3',
              kind: 'compare',
              left: { kind: 'empty' },
              operator: 'is_set',
              right: { kind: 'empty' },
            },
          }
        : n,
    )
    branch = must(
      spawnValueForPort(
        branch,
        condB.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph
    branch = connectPorts(branch, 'n1', 'out', condB.nodeId, 'gate', values)

    const setYes = must(addNode(branch, 'set', { values }))
    branch = must(
      spawnValueForPort(
        setYes.graph,
        setYes.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_PROGRESS } },
        undefined,
        values,
      ),
    ).graph
    branch = must(
      spawnConstantForPort(
        branch,
        setYes.nodeId,
        'value',
        { kind: 'literal', valueType: 'integer', value: 100 },
        { values },
      ),
    ).graph
    branch = connectPorts(
      branch,
      condB.nodeId,
      'out',
      setYes.nodeId,
      'gate',
      values,
    )

    const setNo = must(addNode(branch, 'set', { values }))
    branch = must(
      spawnValueForPort(
        setNo.graph,
        setNo.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_PROGRESS } },
        undefined,
        values,
      ),
    ).graph
    branch = must(
      spawnConstantForPort(
        branch,
        setNo.nodeId,
        'value',
        { kind: 'literal', valueType: 'integer', value: 0 },
        { values },
      ),
    ).graph
    branch = connectPorts(
      branch,
      condB.nodeId,
      'else',
      setNo.nodeId,
      'gate',
      values,
    )

    const compiledBranch = compileFlowToRules(branch, values)
    assertAllDraftXmlCanonical(compiledBranch)
    expect(compiledBranch.rules).toHaveLength(1)
    expect(compiledBranch.rules[0].actions).toHaveLength(1)
    const branchAct = compiledBranch.rules[0].actions[0]
    expect(branchAct.kind).toBe('if')
    if (branchAct.kind === 'if') {
      expect(flattenConditionExprToXml(branchAct.condition)).toContain(
        '.is_set()',
      )
      expect(branchAct.actions).toHaveLength(1)
      expect(branchAct.elseActions).toHaveLength(1)
    }
    const branchReport = analyzeWithPageHandles(compiledBranch)
    expect(branchReport.problems).toEqual([])
    expect(branchReport.listing).toContain('} else {')
  })
  it('compiles DAG-native single-on forks, shared-branch non-recursive functions running once per snapshot in WasmCrdtDocument, legacy import, and cycle refusal (FR-AUTO-240–FR-AUTO-243)', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'Progress', { type: 'integer', value: 0 })
    writePageProperty(page, DOC, 'Total', { type: 'float', value: 0 })
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: [],
    })

    const props = propertiesById(page)
    const statusId = must(props.find((p) => p.name === 'Status')?.id)
    const progressId = must(props.find((p) => p.name === 'Progress')?.id)
    const totalId = must(props.find((p) => p.name === 'Total')?.id)
    const tagsId = must(props.find((p) => p.name === 'Tags')?.id)

    const liveValues = pageExpressionValues()
    writePageProperty(page, DOC, 'Confidence', { type: 'integer', value: 0 })
    const props2 = propertiesById(page)
    const confId = must(props2.find((p) => p.name === 'Confidence')?.id)

    let g = createEmptyFlowGraph('dag-shared-fn', 'rules')
    g.name = 'Shared branch DAG'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const t2 = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: confId },
            event: 'changed',
          },
        ],
      }),
    )
    const setOnlyT1 = must(addNode(t2.graph, 'set'))
    g = updateNode(setOnlyT1.graph, setOnlyT1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: totalId },
            value: { kind: 'literal', valueType: 'float', value: 5 },
          }
        : n,
    )
    const c1 = must(addNode(g, 'condition'))
    g = updateNode(c1.graph, c1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'r1',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: statusId },
                },
              },
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Done' },
            },
          }
        : n,
    )
    const c2 = must(addNode(g, 'condition'))
    g = updateNode(c2.graph, c2.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'r2',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: confId },
                },
              },
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 50 },
            },
          }
        : n,
    )
    const sharedAppend = must(addNode(g, 'append'))
    g = updateNode(sharedAppend.graph, sharedAppend.nodeId, (n) =>
      n.kind === 'append'
        ? {
            ...n,
            target: { doc: DOC, property: tagsId },
            value: { kind: 'literal', valueType: 'string', value: 'hit' },
          }
        : n,
    )
    const sharedSet = must(addNode(g, 'set'))
    g = updateNode(sharedSet.graph, sharedSet.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: progressId },
            value: { kind: 'literal', valueType: 'integer', value: 100 },
          }
        : n,
    )
    g = connectPorts(g, 'n1', 'out', setOnlyT1.nodeId, 'gate')
    g = connectPorts(g, 'n1', 'out', c1.nodeId, 'gate')
    g = connectPorts(g, c1.nodeId, 'out', sharedAppend.nodeId, 'gate')
    g = connectPorts(g, t2.nodeId, 'out', c2.nodeId, 'gate')
    g = connectPorts(g, c2.nodeId, 'out', sharedAppend.nodeId, 'gate')
    g = connectPorts(g, sharedAppend.nodeId, 'then', sharedSet.nodeId, 'gate')

    const { draft, ruleNodeMap, functionNodeMap } = compileFlowWithMap(g)
    assertAllDraftXmlCanonical(draft)
    expect(draft.functions).toHaveLength(1)
    expect(draft.functions?.[0].name).toBe('branch_1')
    expect(draft.functions?.[0].actions).toHaveLength(2)
    expect(draft.rules).toHaveLength(2)
    expect(graphProblems(g)).toEqual([])
    const stored = automationFromRulesDraft(draft)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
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
    expect(report.listing).toContain('fn branch_1() {')
    expect(report.listing).toContain('on #Status.changed {')
    expect(report.listing).toContain('on #Confidence.changed {')
    expect(report.listing?.match(/branch_1\(\);/g)?.length).toBe(2)
    page.setAutomation('dag-shared-fn', JSON.stringify(stored))
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Done' })
    const runs1 = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs1).toHaveLength(1)
    expect(runs1[0].result).toBe('rules')
    const snap1 = parseSnapshot(page)
    expect(snap1.properties.Total).toEqual({ type: 'float', value: 5 })
    expect(snap1.properties.Progress).toEqual({ type: 'integer', value: 100 })
    expect(snap1.properties.Tags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['hit'],
    })
    let diamond = createEmptyFlowGraph('dag-diamond-once', 'rules')
    diamond.name = 'Diamond run-once'
    diamond = updateNode(diamond, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: confId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const dC1 = must(addNode(diamond, 'condition'))
    diamond = updateNode(dC1.graph, dC1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'dc1',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: confId },
                },
              },
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 50 },
            },
          }
        : n,
    )
    const dC2 = must(addNode(diamond, 'condition'))
    diamond = updateNode(dC2.graph, dC2.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 'dc2',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: confId },
                },
              },
              operator: 'lte',
              right: { kind: 'literal', valueType: 'integer', value: 100 },
            },
          }
        : n,
    )
    const dAppend = must(addNode(diamond, 'append'))
    diamond = updateNode(dAppend.graph, dAppend.nodeId, (n) =>
      n.kind === 'append'
        ? {
            ...n,
            target: { doc: DOC, property: tagsId },
            value: { kind: 'literal', valueType: 'string', value: 'diamond' },
          }
        : n,
    )
    diamond = connectPorts(diamond, 'n1', 'out', dC1.nodeId, 'gate')
    diamond = connectPorts(diamond, 'n1', 'out', dC2.nodeId, 'gate')
    diamond = connectPorts(diamond, dC1.nodeId, 'out', dAppend.nodeId, 'gate')
    diamond = connectPorts(diamond, dC2.nodeId, 'out', dAppend.nodeId, 'gate')
    const diamondDraft = compileFlowToRules(diamond)
    expect(diamondDraft.rules).toHaveLength(1)
    expect(diamondDraft.functions).toHaveLength(1)
    page.removeAutomation('dag-shared-fn')
    page.setAutomation(
      'dag-diamond-once',
      JSON.stringify(automationFromRulesDraft(diamondDraft)),
    )
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Confidence', { type: 'integer', value: 80 })
    expect(parseAutomationRuns(page.takeAutomationRuns())).toHaveLength(1)
    expect(parseSnapshot(page).properties.Tags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['hit', 'diamond'],
    })
    const legacy = hydrateFlowGraph({ ...draft, flow: undefined })
    const recompiled = compileFlowToRules(legacy)
    expect(recompiled.functions).toHaveLength(1)
    expect(recompiled.rules).toHaveLength(2)
    const fnMapped = mapProblemsToNodes(
      g,
      [
        {
          part: 'action',
          index: 1,
          function: 'branch_1',
          message: 'Simulated error in shared branch',
        },
      ],
      ruleNodeMap,
      functionNodeMap,
    )
    expect(fnMapped.byNode[sharedSet.nodeId]).toHaveLength(1)
    const cyclicDraft: RulesDraft = {
      id: 'cyclic',
      name: 'Cyclic fn',
      enabled: true,
      functions: [
        { name: 'a', actions: [{ kind: 'invoke', function: 'b' }] },
        { name: 'b', actions: [{ kind: 'invoke', function: 'a' }] },
      ],
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [{ kind: 'invoke', function: 'a' }],
        },
      ],
    }
    const cyclicReport = analyzeWithPageHandles(cyclicDraft)
    expect(
      cyclicReport.problems.some((p) => /recursive/i.test(p.message)),
    ).toBe(true)
    let sched = createEmptyFlowGraph('single-sched-fork', 'rules')
    sched.name = 'Single schedule fork'
    sched = updateNode(sched, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: scheduleFromTrigger({
                  kind: 'schedule',
                  cron: '0 9 * * *',
                  time_zone: 'Europe/Berlin',
                }),
              },
            ],
          }
        : n,
    )
    const sc1 = must(addNode(sched, 'condition', { values: liveValues }))
    sched = updateNode(sc1.graph, sc1.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 's1',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_STATUS },
                },
              },
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Open' },
            },
          }
        : n,
    )
    const sc2 = must(addNode(sched, 'condition', { values: liveValues }))
    sched = updateNode(sc2.graph, sc2.nodeId, (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              id: 's2',
              kind: 'compare',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_CONFIDENCE },
                },
              },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 10 },
            },
          }
        : n,
    )
    const sSet1 = must(addNode(sched, 'set', { values: liveValues }))
    sched = updateNode(sSet1.graph, sSet1.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_PROGRESS },
            value: { kind: 'literal', valueType: 'integer', value: 10 },
          }
        : n,
    )
    const sSet2 = must(addNode(sched, 'set', { values: liveValues }))
    sched = updateNode(sSet2.graph, sSet2.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TOTAL },
            value: { kind: 'literal', valueType: 'float', value: 20 },
          }
        : n,
    )
    sched = connectPorts(sched, 'n1', 'out', sc1.nodeId, 'gate', liveValues)
    sched = connectPorts(sched, 'n1', 'out', sc2.nodeId, 'gate', liveValues)
    sched = connectPorts(
      sched,
      sc1.nodeId,
      'out',
      sSet1.nodeId,
      'gate',
      liveValues,
    )
    sched = connectPorts(
      sched,
      sc2.nodeId,
      'out',
      sSet2.nodeId,
      'gate',
      liveValues,
    )
    const schedDraft = compileFlowToRules(sched, liveValues)
    assertAllDraftXmlCanonical(schedDraft)
    expect(schedDraft.rules).toHaveLength(1)
    expect(schedDraft.functions).toBeUndefined()
    expect(schedDraft.rules[0].actions).toHaveLength(2)
    const schedReport = analyzeWithPageHandles(schedDraft)
    expect(schedReport.problems).toEqual([])
    expect(
      schedReport.listing?.match(
        /on schedule\("0 9 \* \* \*", "Europe\/Berlin"\) \{/g,
      )?.length,
    ).toBe(1)
  })
  it('compiles per-field Transform outputs and dynamic drop-in Compose Object / List blocks cleanly in real Rust WASM', () => {
    const values = pageExpressionValues()
    let g = createEmptyFlowGraph('compose-object-wasm')
    g.name = 'Compose Checklist Entry'
    g = updateNode(g, 'n1', (n) =>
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
    const firstItem = must(
      addNode(g, 'list_item', {
        values,
        transformConfig: {
          kind: 'list_item',
          source: null,
          mode: 'first',
          index: { kind: 'literal', valueType: 'integer', value: 0 },
        },
      }),
    )
    g = must(
      spawnValueForPort(
        firstItem.graph,
        firstItem.nodeId,
        'source',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph
    const composeObj = must(addNode(g, 'compose', { values }))
    g = connectPorts(
      composeObj.graph,
      firstItem.nodeId,
      'field_out:label',
      composeObj.nodeId,
      'field:__add__',
      values,
    )
    g = connectPorts(
      g,
      firstItem.nodeId,
      'field_out:checked',
      composeObj.nodeId,
      'field:__add__',
      values,
    )
    const app = must(addNode(g, 'append', { afterNodeId: 'n1', values }))
    g = must(
      spawnValueForPort(
        app.graph,
        app.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph
    g = connectPorts(g, composeObj.nodeId, 'out', app.nodeId, 'value', values)

    const compiledObj = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiledObj)
    const act = compiledObj.rules[0].actions[0]
    expect(act.kind).toBe('append')
    if (act.kind === 'append') {
      expect(act.value).toContain('.first().label')
      expect(act.value).toContain('.first().checked')
      expect(act.value).toContain('#{ label:')
    }
    const objReport = analyzeWithPageHandles(compiledObj)
    expect(objReport.problems).toEqual([])
    let lg = createEmptyFlowGraph('compose-list-wasm')
    lg.name = 'Compose Tag List'
    lg = updateNode(lg, 'n1', (n) =>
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
    const composeList = must(
      addNode(lg, 'compose', {
        values,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'list',
          fields: [],
        },
      }),
    )
    lg = must(
      spawnValueForPort(
        composeList.graph,
        composeList.nodeId,
        'field:__add__',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    ).graph
    lg = must(
      spawnConstantForPort(
        lg,
        composeList.nodeId,
        'field:__add__',
        { kind: 'literal', valueType: 'string', value: 'urgent' },
        { values },
      ),
    ).graph
    const setTags = must(addNode(lg, 'set', { afterNodeId: 'n1', values }))
    lg = must(
      spawnValueForPort(
        setTags.graph,
        setTags.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        undefined,
        values,
      ),
    ).graph
    lg = connectPorts(
      lg,
      composeList.nodeId,
      'out',
      setTags.nodeId,
      'value',
      values,
    )

    const compiledList = compileFlowToRules(lg, values)
    assertAllDraftXmlCanonical(compiledList)
    const listAct = compiledList.rules[0].actions[0]
    expect(listAct.kind).toBe('set')
    if (listAct.kind === 'set') {
      expect(listAct.value).toMatch(/\[<value[^>]+>, &quot;urgent&quot;\]/)
    }
    const listReport = analyzeWithPageHandles(compiledList)
    expect(listReport.problems).toEqual([])
  })
  it('FR-AUTO-248: modifies all checklist entries via Update Object and saves back to the own checklist in WasmCrdtDocument without looping', () => {
    expect(
      isTypeCompatible(
        { type: 'record', fields: { checked: { type: 'boolean' } } },
        { type: 'dict' },
      ),
    ).toBe(true)

    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    const checklistId = newSectionId()
    const e1 = newSectionId()
    const e2 = newSectionId()
    const e3 = newSectionId()
    page.setPageBlocks(JSON.stringify([{ id: checklistId, type: 'checklist' }]))
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: e1,
            type: 'entry',
            checked: false,
            label: 'Alpha',
            indent: 0,
          },
          parent: checklistId,
        },
        {
          block: {
            id: e2,
            type: 'entry',
            checked: false,
            label: 'Beta',
            indent: 1,
          },
          parent: checklistId,
        },
        {
          block: {
            id: e3,
            type: 'entry',
            checked: false,
            label: 'Gamma',
            indent: 0,
          },
          parent: checklistId,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const values: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, block: checklistId },
          name: 'Tasks',
          path: ['Tasks'],
          type: 'checklist',
        },
      ],
      columns: [],
      variables: [
        {
          key: `checklist:${checklistId}`,
          label: 'Tasks',
          description: 'Checklist · list of entries',
          path: ['Tasks'],
          name: 'Tasks',
          handle: {
            kind: 'list',
            block: checklistId,
            in_page: true,
            source: { kind: 'checklist', label: 'Tasks', block: checklistId },
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
          },
        },
      ],
    }
    let g = createEmptyFlowGraph('check-all-checklist', 'rules')
    g.name = 'Check all checklist entries'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: checklistId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const checklistVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: checklistId } },
        values,
      }),
    )
    const updateObj = must(
      addNode(checklistVal.graph, 'object_transform', {
        values,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [],
        },
      }),
    )
    g = connectPorts(
      updateObj.graph,
      checklistVal.nodeId,
      'out',
      updateObj.nodeId,
      'source',
      values,
    )
    const spawned = must(
      spawnConstantForPort(
        g,
        updateObj.nodeId,
        'field:__add__',
        { kind: 'literal', valueType: 'boolean', value: true },
        { values },
      ),
    )
    g = updateNode(spawned.graph, updateObj.nodeId, (n) =>
      n.kind === 'transform' && n.config.kind === 'object_transform'
        ? {
            ...n,
            config: {
              ...n.config,
              fields: n.config.fields.map((f) => ({ ...f, key: 'checked' })),
            },
          }
        : n,
    )
    const setAct = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    g = setAct.graph
    expect(
      canConnectPorts(
        g,
        checklistVal.nodeId,
        'out',
        setAct.nodeId,
        'target',
        values,
      ),
    ).toEqual({ ok: true })
    g = connectPorts(
      g,
      checklistVal.nodeId,
      'out',
      setAct.nodeId,
      'target',
      values,
    )
    expect(
      canConnectPorts(
        g,
        updateObj.nodeId,
        'out',
        setAct.nodeId,
        'value',
        values,
      ),
    ).toEqual({ ok: true })
    g = connectPorts(g, updateObj.nodeId, 'out', setAct.nodeId, 'value', values)

    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    const action = compiled.rules[0].actions[0]
    expect(action).toMatchObject({
      kind: 'set',
      target: { doc: DOC, block: checklistId },
    })
    if (action.kind === 'set') {
      expect(action.value).toContain(
        '.map(|entry| (entry + #{ checked: true }))',
      )
    }

    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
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
    expect(
      JSON.parse(
        page.automationConflicts('check-all-checklist', JSON.stringify(stored)),
      ),
    ).toEqual([])
    page.setAutomation('check-all-checklist', JSON.stringify(stored))
    page.takeAutomationRuns()
    page.takeLocalChanges()
    page.setBlockFields(e1, JSON.stringify({ checked: true }))
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toHaveLength(1)
    expect(runs[0].result).toBe('rules')
    expect(parseAutomationRuns(page.takeAutomationRuns())).toEqual([])

    const after = readBlocksInside(page, checklistId) as Array<{
      id: string
      checked?: boolean
      label?: string
      indent?: number
    }>
    expect(after).toHaveLength(3)
    expect(after.map((item) => item.id)).toEqual([e1, e2, e3])
    expect(after.every((item) => item.checked === true)).toBe(true)
    expect(after[1].indent).toBe(1)
  })
  it('compiles and passes real WASM analysis for a `{ lat, lng }` place object in weather.current and a custom nested object in a dict property', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Summary', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'Meta', { type: 'dict', value: {} })
    const props = propertiesById(page)
    const SUMMARY_PROP = must(props.find((p) => p.name === 'Summary')?.id)
    const META_PROP = must(props.find((p) => p.name === 'Meta')?.id)

    const values: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: SUMMARY_PROP },
          name: 'Summary',
          path: ['Properties'],
          type: 'string',
          key: 'prop:summary',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: META_PROP },
          name: 'Meta',
          path: ['Properties'],
          type: 'dict',
          key: 'prop:meta',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'prop:summary',
          label: 'Summary',
          description: 'Summary',
          path: ['Properties'],
          name: 'Summary',
          handle: { kind: 'property', name: 'Summary', type: 'string' },
        },
        {
          key: 'prop:meta',
          label: 'Meta',
          description: 'Meta',
          path: ['Properties'],
          name: 'Meta',
          handle: { kind: 'property', name: 'Meta', type: 'dict' },
        },
      ],
    }

    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000503',
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather at a place',
              params: [{ name: 'at', type: { type: 'coordinates' } }],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                  temperature: { type: 'float' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }

    let g = createEmptyFlowGraph('weather-and-custom-obj', 'rules')
    g.name = 'Weather and custom object'
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'schedule',
                  schedule: scheduleFromTrigger({
                    kind: 'schedule',
                    every_minutes: 60,
                  }),
                },
              ],
            }
          : n,
      values,
      weatherCatalog,
    )
    const pq = must(
      addNode(g, 'plugin_query', { values, catalog: weatherCatalog }),
    )
    const placeVal = must(
      spawnConstantForPort(
        pq.graph,
        pq.nodeId,
        'arg:0',
        {
          kind: 'record',
          fields: {
            lat: { kind: 'literal', valueType: 'float', value: 52.37 },
            lng: { kind: 'literal', valueType: 'float', value: 4.9 },
          },
        },
        {
          recordType: {
            type: 'record',
            fields: { lat: { type: 'float' }, lng: { type: 'float' } },
          },
          values,
          catalog: weatherCatalog,
        },
      ),
    )
    const setSummary = must(
      addNode(placeVal.graph, 'set', {
        afterNodeId: 'n1',
        values,
        catalog: weatherCatalog,
      }),
    )
    g = setSummary.graph
    const summaryTarget = must(
      spawnValueForPort(
        g,
        setSummary.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: SUMMARY_PROP } },
        undefined,
        values,
        weatherCatalog,
      ),
    )
    const unpackWeather = must(
      addNode(summaryTarget.graph, 'object_transform', {
        values,
        catalog: weatherCatalog,
      }),
    )
    g = connectPorts(
      unpackWeather.graph,
      pq.nodeId,
      'out',
      unpackWeather.nodeId,
      'source',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      unpackWeather.nodeId,
      'field_out:summary',
      setSummary.nodeId,
      'value',
      values,
      weatherCatalog,
    )
    const setMeta = must(
      addNode(g, 'set', {
        afterNodeId: setSummary.nodeId,
        values,
        catalog: weatherCatalog,
      }),
    )
    g = setMeta.graph
    const metaTarget = must(
      spawnValueForPort(
        g,
        setMeta.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: META_PROP } },
        undefined,
        values,
        weatherCatalog,
      ),
    )
    const customObj = must(
      spawnConstantForPort(
        metaTarget.graph,
        setMeta.nodeId,
        'value',
        {
          kind: 'record',
          fields: {
            host: {
              kind: 'literal',
              valueType: 'string',
              value: 'api.planrs.app',
            },
            port: { kind: 'literal', valueType: 'integer', value: 443 },
            tls: { kind: 'literal', valueType: 'boolean', value: true },
            nested: {
              kind: 'record',
              fields: {
                region: { kind: 'literal', valueType: 'string', value: 'eu' },
              },
            },
          },
        },
        { values, catalog: weatherCatalog },
      ),
    )
    g = customObj.graph

    const compiled = compileFlowToRules(g, values, weatherCatalog)
    assertAllDraftXmlCanonical(compiled)
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
    setPluginCatalog(JSON.stringify(weatherCatalog))
    try {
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
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })
  it('compiles, analyzes, persists in WasmCrdtDocument, and legacy-hydrates For Each with anchored Loop Start & Loop End', () => {
    const page = new WasmCrdtDocument()
    const tasksBlock = CHECKLIST_TASKS
    const entry1 = newRowId()
    const entry2 = newRowId()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    const statusProp = must(
      propertiesById(page).find((p) => p.name === 'Status')?.id,
    )
    page.setPageBlocks(JSON.stringify([{ id: tasksBlock, type: 'checklist' }]))
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: entry1,
            type: 'entry',
            label: 'Draft',
            checked: false,
            indent: 0,
          },
          parent: tasksBlock,
        },
        {
          block: {
            id: entry2,
            type: 'entry',
            label: 'Review',
            checked: false,
            indent: 0,
          },
          parent: tasksBlock,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const baseVals = pageExpressionValues()
    const values: ExpressionValues = {
      variables: [
        ...baseVals.variables.filter((v) => v.key !== 'prop:status'),
        {
          key: 'prop:status',
          label: 'Status',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
      ],
      values: [
        ...baseVals.values.filter((v) => v.key !== 'prop:status'),
        {
          node: 'value',
          attrs: { doc: DOC, property: statusProp },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
      ],
      columns: [],
    }

    let g = createEmptyFlowGraph('loop-anchors-wasm', 'rules')
    g.name = 'Check all tasks'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusProp },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const legacyForEachDraft: RulesDraft = {
      id: 'loop-anchors-wasm',
      name: 'Check all tasks',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${statusProp}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value block="${tasksBlock}" doc="${DOC}"/></expression>`,
              item: 'item',
              actions: [
                {
                  kind: 'set',
                  target: { item: { field: 'checked' } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const fromLegacy = hydrateFlowGraph(legacyForEachDraft, values)
    expect(graphProblems(fromLegacy, values)).toEqual([])
    const mapNode = must(
      Object.values(fromLegacy.nodes).find((n) => n.kind === 'map_list'),
    )
    const startNode = must(findLoopStartNode(fromLegacy, mapNode.id))
    const endNode = must(findLoopEndNode(fromLegacy, mapNode.id))
    const writeGate = must(
      Object.values(fromLegacy.nodes).find((n) =>
        isReferenceWriteGate(fromLegacy, n, values),
      ),
    )
    expect(
      fromLegacy.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === mapNode.id &&
          e.fromPortId === 'out' &&
          e.toNodeId === writeGate.id &&
          e.toPortId === 'set',
      ),
    ).toBe(true)

    const compiled = compileFlowToRules(fromLegacy, values)
    assertAllDraftXmlCanonical(compiled)
    expect(compiled.rules[0].actions.map((a) => a.kind)).toEqual(['let', 'set'])
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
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
    page.setAutomation(fromLegacy.id, JSON.stringify(stored))
    const reloadedAuto = must(
      parseAutomations(page.automations()).find(
        ([id]) => id === fromLegacy.id,
      )?.[1],
    )
    const reloadedDraft = rulesDraftFromAutomation(fromLegacy.id, reloadedAuto)
    const fromFlow = hydrateFlowGraph(reloadedDraft, values)
    expect(fromFlow.nodes).toEqual(fromLegacy.nodes)
    expect(fromFlow.edges).toEqual(fromLegacy.edges)
    expect(findLoopStartNode(fromFlow, mapNode.id)?.id).toBe(startNode.id)
    expect(findLoopEndNode(fromFlow, mapNode.id)?.id).toBe(endNode.id)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Done' })
    const entriesAfter = readBlocksInside(page, tasksBlock)
    expect(entriesAfter.map((e) => e.checked)).toEqual([true, true])
  })
  it('compiles, analyzes, executes, and round-trips Map List in WasmCrdtDocument across []string -> []string, []string -> []object, table rows, and formula mode', () => {
    const page = new WasmCrdtDocument()
    const tasksBlock = CHECKLIST_TASKS
    const row1 = newRowId()
    const row2 = newRowId()

    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Draft' })
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: [],
    })
    writePageProperty(page, DOC, 'UpperTags', {
      type: 'list',
      item_type: 'string',
      value: [],
    })
    writePageProperty(page, DOC, 'Total', { type: 'float', value: 0 })
    writePageProperty(page, DOC, 'Summary', { type: 'string', value: '' })

    const pageProps = propertiesById(page)
    const statusProp = must(pageProps.find((p) => p.name === 'Status')?.id)
    const tagsProp = must(pageProps.find((p) => p.name === 'Tags')?.id)
    const upperTagsProp = must(
      pageProps.find((p) => p.name === 'UpperTags')?.id,
    )
    const totalProp = must(pageProps.find((p) => p.name === 'Total')?.id)
    const summaryProp = must(pageProps.find((p) => p.name === 'Summary')?.id)

    page.setPageBlocks(
      JSON.stringify([
        { id: tasksBlock, type: 'checklist' },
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
            columnType: 'float',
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
            [COL_AMOUNT]: { type: 'float', value: 10 },
            [COL_CATEGORY]: { type: 'string', value: 'Travel' },
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: row2,
            type: 'row',
            [COL_AMOUNT]: { type: 'float', value: 20 },
            [COL_CATEGORY]: { type: 'string', value: 'Meals' },
          },
          parent: TABLE_EXPENSES,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const baseVals = pageExpressionValues()
    const statusVar: PageVariable = {
      key: 'prop:status',
      label: 'Status',
      description: 'Page property · string',
      path: ['Properties'],
      name: 'Status',
      handle: {
        kind: 'property',
        name: 'Status',
        type: 'string',
        source: { kind: 'property', label: 'Status' },
      },
    }
    const totalVar: PageVariable = {
      key: 'prop:total',
      label: 'Total',
      description: 'Page property · float',
      path: ['Properties'],
      name: 'Total',
      handle: {
        kind: 'property',
        name: 'Total',
        type: 'float',
        source: { kind: 'property', label: 'Total' },
      },
    }
    const tagsVar: PageVariable = {
      key: 'prop:tags',
      label: 'Tags',
      description: 'Page property · []string',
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
    const upperTagsVar: PageVariable = {
      key: 'prop:upperTags',
      label: 'UpperTags',
      description: 'Page property · []string',
      path: ['Properties'],
      name: 'UpperTags',
      handle: {
        kind: 'property',
        name: 'UpperTags',
        type: 'list',
        item_type: 'string',
        source: { kind: 'property', label: 'UpperTags' },
      },
    }
    const summaryVar: PageVariable = {
      key: 'prop:summary',
      label: 'Summary',
      description: 'Page property · string',
      path: ['Properties'],
      name: 'Summary',
      handle: {
        kind: 'property',
        name: 'Summary',
        type: 'string',
        source: { kind: 'property', label: 'Summary' },
      },
    }
    const expensesVar: PageVariable = {
      key: `list:${TABLE_EXPENSES}`,
      label: 'Expenses',
      description: 'Table',
      path: [],
      name: 'Expenses',
      place: { block: TABLE_EXPENSES },
      handle: {
        kind: 'list',
        block: TABLE_EXPENSES,
        in_page: true,
        fields: {
          [automationColumnName(COL_AMOUNT)]: {
            name: COL_AMOUNT,
            type: 'float',
          },
          [automationColumnName(COL_CATEGORY)]: {
            name: COL_CATEGORY,
            type: 'string',
          },
        },
        source: {
          kind: 'table',
          label: 'Expenses',
          fields: {
            [automationColumnName(COL_AMOUNT)]: 'Amount',
            [automationColumnName(COL_CATEGORY)]: 'Category',
          },
          columns: {
            [automationColumnName(COL_AMOUNT)]: COL_AMOUNT,
            [automationColumnName(COL_CATEGORY)]: COL_CATEGORY,
          },
        },
      },
    }
    const values: ExpressionValues = {
      variables: [
        ...baseVals.variables.filter(
          (v) => v.key !== 'prop:status' && v.key !== 'prop:total',
        ),
        statusVar,
        totalVar,
        tagsVar,
        upperTagsVar,
        summaryVar,
        expensesVar,
      ],
      values: [
        ...baseVals.values.filter(
          (v) => v.key !== 'prop:status' && v.key !== 'prop:total',
        ),
        {
          node: 'value',
          attrs: { doc: DOC, property: statusProp },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: totalProp },
          name: 'Total',
          path: ['Properties'],
          type: 'float',
          key: 'prop:total',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: tagsProp },
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          key: 'prop:tags',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: upperTagsProp },
          name: 'UpperTags',
          path: ['Properties'],
          type: 'list',
          key: 'prop:upperTags',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: summaryProp },
          name: 'Summary',
          path: ['Properties'],
          type: 'string',
          key: 'prop:summary',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TABLE_EXPENSES },
          name: 'Expenses',
          path: [],
          type: 'table',
          key: `list:${TABLE_EXPENSES}`,
        },
      ],
      columns: [
        {
          node: 'column',
          attrs: { id: COL_AMOUNT },
          name: 'Amount',
          path: ['Expenses'],
          type: 'float',
          table: TABLE_EXPENSES,
        },
        {
          node: 'column',
          attrs: { id: COL_CATEGORY },
          name: 'Category',
          path: ['Expenses'],
          type: 'string',
          table: TABLE_EXPENSES,
        },
      ],
    }

    const verifyAndPersist = (graph: FlowGraph): FlowGraph => {
      expect(graphProblems(graph, values)).toEqual([])
      const compiled = compileFlowToRules(graph, values)
      assertAllDraftXmlCanonical(compiled)
      const stored = automationFromRulesDraft(compiled)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      const labels = automationLabels(handles)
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

      page.setAutomation(graph.id, JSON.stringify(stored))
      const reloadedAuto = must(
        parseAutomations(page.automations()).find(
          ([id]) => id === graph.id,
        )?.[1],
      )
      const reloadedDraft = rulesDraftFromAutomation(graph.id, reloadedAuto)
      expect(reloadedDraft.flow).toBeDefined()
      const hydrated = hydrateFlowGraph(reloadedDraft, values)
      expect(compileFlowToRules(hydrated, values).rules).toEqual(compiled.rules)
      const hydrated2 = hydrateFlowGraph(
        compileFlowToRules(hydrated, values),
        values,
      )
      expect(hydrated2.nodes).toEqual(hydrated.nodes)
      expect(hydrated2.edges).toEqual(hydrated.edges)
      return hydrated
    }
    let g1 = createEmptyFlowGraph('map-upper-wasm', 'rules')
    g1.name = 'Uppercase tags'
    g1 = updateNode(g1, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: tagsProp },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const vTags = must(
      addNode(g1, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagsProp } },
        values,
      }),
    )
    const map1 = must(
      addNode(vTags.graph, 'map_list', { afterNodeId: 'n1', values }),
    )
    g1 = connectPorts(
      map1.graph,
      vTags.nodeId,
      'out',
      map1.nodeId,
      'list',
      values,
    )
    const s1 = must(findLoopStartNode(g1, map1.nodeId))
    const e1 = must(findLoopEndNode(g1, map1.nodeId))
    const idEdge1 = must(
      g1.edges.find((e) => e.fromNodeId === s1.id && e.toNodeId === e1.id),
    )
    const upperStep = must(
      insertableStepsBetween(g1, idEdge1.id, values).find(
        (s) => s.preset?.stringOp === 'upper',
      ),
    )
    g1 = must(insertStepOnEdge(g1, idEdge1.id, upperStep, values)).graph
    const vUpper1 = must(
      addNode(g1, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: upperTagsProp },
        },
        values,
      }),
    )
    const setUpper = must(
      addNode(vUpper1.graph, 'set', { afterNodeId: map1.nodeId, values }),
    )
    g1 = connectPorts(
      setUpper.graph,
      vUpper1.nodeId,
      'out',
      setUpper.nodeId,
      'target',
      values,
    )
    g1 = connectPorts(g1, map1.nodeId, 'out', setUpper.nodeId, 'value', values)
    verifyAndPersist(g1)
    let g2 = createEmptyFlowGraph('map-obj-wasm', 'rules')
    g2.name = 'Tags to checklist'
    g2 = updateNode(g2, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusProp },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const vTags2 = must(
      addNode(g2, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagsProp } },
        values,
      }),
    )
    const map2 = must(
      addNode(vTags2.graph, 'map_list', { afterNodeId: 'n1', values }),
    )
    g2 = connectPorts(
      map2.graph,
      vTags2.nodeId,
      'out',
      map2.nodeId,
      'list',
      values,
    )
    const s2 = must(findLoopStartNode(g2, map2.nodeId))
    const e2 = must(findLoopEndNode(g2, map2.nodeId))
    const upper2 = must(
      addNode(g2, 'string_op', {
        parentLoopId: map2.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const comp2 = must(
      addNode(upper2.graph, 'compose', {
        parentLoopId: map2.nodeId,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'object',
          fields: [
            { id: 'f1', key: 'label', value: { kind: 'empty' } },
            {
              id: 'f2',
              key: 'checked',
              value: { kind: 'empty' },
            },
          ],
        },
        values,
      }),
    )
    g2 = connectPorts(
      comp2.graph,
      s2.id,
      'item',
      upper2.nodeId,
      'input',
      values,
    )
    g2 = connectPorts(
      g2,
      upper2.nodeId,
      'out',
      comp2.nodeId,
      'field:f1',
      values,
    )
    g2 = must(
      spawnConstantForPort(
        g2,
        comp2.nodeId,
        'field:f2',
        { kind: 'literal', valueType: 'boolean', value: false },
        { values },
      ),
    ).graph
    g2 = connectPorts(g2, comp2.nodeId, 'out', e2.id, 'result', values)
    const map2Node = g2.nodes[map2.nodeId]
    expect(map2Node?.kind).toBe('map_list')
    if (map2Node?.kind === 'map_list') {
      expect(resolveMapListOutputType(map2Node, g2, values)).toEqual({
        type: 'list',
        item: CHECKLIST_ENTRY_TYPE,
      })
    }
    const vTasks2 = must(
      addNode(g2, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: tasksBlock } },
        values,
      }),
    )
    const setTasks2 = must(
      addNode(vTasks2.graph, 'set', { afterNodeId: map2.nodeId, values }),
    )
    g2 = connectPorts(
      setTasks2.graph,
      vTasks2.nodeId,
      'out',
      setTasks2.nodeId,
      'target',
      values,
    )
    g2 = connectPorts(g2, map2.nodeId, 'out', setTasks2.nodeId, 'value', values)
    verifyAndPersist(g2)
    let g3 = createEmptyFlowGraph('map-table-wasm', 'rules')
    g3.name = 'Taxed total'
    g3 = updateNode(g3, 'n1', (n) =>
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
    const vExp = must(
      addNode(g3, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    const map3 = must(
      addNode(vExp.graph, 'map_list', {
        afterNodeId: 'n1',
        itemName: 'row',
        values,
      }),
    )
    g3 = connectPorts(
      map3.graph,
      vExp.nodeId,
      'out',
      map3.nodeId,
      'list',
      values,
    )
    const s3 = must(findLoopStartNode(g3, map3.nodeId))
    const e3 = must(findLoopEndNode(g3, map3.nodeId))
    const mul3 = must(
      addNode(g3, 'math', {
        parentLoopId: map3.nodeId,
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'float', value: 1.1 },
        },
        values,
      }),
    )
    g3 = connectPorts(
      mul3.graph,
      s3.id,
      `col_out:${COL_AMOUNT}`,
      mul3.nodeId,
      'left',
      values,
    )
    g3 = connectPorts(g3, mul3.nodeId, 'out', e3.id, 'result', values)
    const sum3 = must(
      addNode(g3, 'column_aggregate', {
        afterNodeId: map3.nodeId,
        transformConfig: { kind: 'column_aggregate', source: null, op: 'sum' },
        values,
      }),
    )
    const vTot3 = must(
      addNode(sum3.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: totalProp } },
        values,
      }),
    )
    const setTot3 = must(
      addNode(vTot3.graph, 'set', { afterNodeId: sum3.nodeId, values }),
    )
    g3 = connectPorts(
      setTot3.graph,
      vTot3.nodeId,
      'out',
      setTot3.nodeId,
      'target',
      values,
    )
    g3 = connectPorts(g3, map3.nodeId, 'out', sum3.nodeId, 'source', values)
    g3 = connectPorts(g3, sum3.nodeId, 'out', setTot3.nodeId, 'value', values)
    verifyAndPersist(g3)
    let g4 = createEmptyFlowGraph('map-formula-wasm', 'formula')
    g4.name = 'Tag summary formula'
    const vTags4 = must(
      addNode(g4, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagsProp } },
        values,
      }),
    )
    const map4 = must(
      addNode(vTags4.graph, 'map_list', { afterNodeId: 'n1', values }),
    )
    g4 = connectPorts(
      map4.graph,
      vTags4.nodeId,
      'out',
      map4.nodeId,
      'list',
      values,
    )
    const s4 = must(findLoopStartNode(g4, map4.nodeId))
    const e4 = must(findLoopEndNode(g4, map4.nodeId))
    const idEdge4 = must(
      g4.edges.find((e) => e.fromNodeId === s4.id && e.toNodeId === e4.id),
    )
    const upperStep4 = must(
      insertableStepsBetween(g4, idEdge4.id, values).find(
        (s) => s.preset?.stringOp === 'upper',
      ),
    )
    g4 = must(insertStepOnEdge(g4, idEdge4.id, upperStep4, values)).graph
    const join4 = must(
      addNode(g4, 'column_aggregate', {
        afterNodeId: map4.nodeId,
        transformConfig: {
          kind: 'column_aggregate',
          source: null,
          op: 'join',
          param: ', ',
        },
        values,
      }),
    )
    const vSum4 = must(
      addNode(join4.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: summaryProp } },
        values,
      }),
    )
    const setSum4 = must(
      addNode(vSum4.graph, 'set', { afterNodeId: join4.nodeId, values }),
    )
    g4 = connectPorts(
      setSum4.graph,
      vSum4.nodeId,
      'out',
      setSum4.nodeId,
      'target',
      values,
    )
    g4 = connectPorts(g4, map4.nodeId, 'out', join4.nodeId, 'source', values)
    g4 = connectPorts(g4, join4.nodeId, 'out', setSum4.nodeId, 'value', values)
    verifyAndPersist(g4)
    page.takeAutomationRuns()
    page.takeLocalChanges()
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['alpha', 'beta'],
    })
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs.length).toBeGreaterThanOrEqual(1)
    const snap = parseSnapshot(page)
    expect(snap.properties.UpperTags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['ALPHA', 'BETA'],
    })
    expect(snap.properties.Summary).toEqual({
      type: 'string',
      value: 'ALPHA, BETA',
    })
  })
  it('compiles and round-trips guarded Plugin Query (When) and dynamic-input Text templates through real WASM and WasmCrdtDocument (FR-AUTO-257, FR-AUTO-258)', () => {
    const weatherId = '0190f5c2-0000-7000-8000-000000000504'
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                  temp: { type: 'float' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }

    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'City', { type: 'string', value: 'Paris' })
    writePageProperty(page, DOC, 'Report', { type: 'string', value: '' })
    const pageProps = propertiesById(page)
    const statusProp = must(pageProps.find((p) => p.name === 'Status')?.id)
    const cityProp = must(pageProps.find((p) => p.name === 'City')?.id)
    const reportProp = must(pageProps.find((p) => p.name === 'Report')?.id)

    const values: ExpressionValues = {
      variables: [
        {
          key: 'prop:status',
          label: 'Status',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
        {
          key: 'prop:city',
          label: 'City',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'City',
          handle: {
            kind: 'property',
            name: 'City',
            type: 'string',
            source: { kind: 'property', label: 'City' },
          },
        },
        {
          key: 'prop:report',
          label: 'Report',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'Report',
          handle: {
            kind: 'property',
            name: 'Report',
            type: 'string',
            source: { kind: 'property', label: 'Report' },
          },
        },
      ],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: statusProp },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: cityProp },
          name: 'City',
          path: ['Properties'],
          type: 'string',
          key: 'prop:city',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: reportProp },
          name: 'Report',
          path: ['Properties'],
          type: 'string',
          key: 'prop:report',
        },
      ],
      columns: [],
    }

    setPluginCatalog(JSON.stringify(weatherCatalog))
    try {
      let g = createEmptyFlowGraph('pq-and-tpl', 'rules')
      g.name = 'Weather summary report'
      g = updateNode(
        g,
        'n1',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'schedule',
                    schedule: scheduleFromTrigger({
                      kind: 'schedule',
                      cron: '0 9 * * 1-5',
                      time_zone: 'UTC',
                    }),
                  },
                ],
              }
            : n,
        values,
        weatherCatalog,
      )
      const cond = must(
        addNode(g, 'condition', {
          row: {
            kind: 'compare',
            id: 'c0',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: DOC, property: statusProp },
              },
            },
            operator: 'eq',
            right: { kind: 'literal', valueType: 'string', value: 'Open' },
          },
          values,
          catalog: weatherCatalog,
        }),
      )
      const pq = must(
        addNode(cond.graph, 'plugin_query', {
          transformConfig: {
            kind: 'plugin_query',
            pluginInstallationId: weatherId,
            functionName: 'current',
            args: [{ kind: 'empty' }],
          },
          values,
          catalog: weatherCatalog,
        }),
      )
      const cityVal = must(
        addNode(pq.graph, 'value_source', {
          ref: { kind: 'page_value', attrs: { doc: DOC, property: cityProp } },
          values,
          catalog: weatherCatalog,
        }),
      )
      const tpl = must(
        addNode(cityVal.graph, 'value_source', {
          value: {
            kind: 'template',
            segments: [{ kind: 'text', text: '' }],
            inputs: [],
          },
          values,
          catalog: weatherCatalog,
        }),
      )
      const setReport = must(
        addNode(tpl.graph, 'set', { values, catalog: weatherCatalog }),
      )

      g = updateNode(
        setReport.graph,
        setReport.nodeId,
        (n) =>
          n.kind === 'set'
            ? { ...n, target: { doc: DOC, property: reportProp } }
            : n,
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        'n1',
        'out',
        cond.nodeId,
        'gate',
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        cond.nodeId,
        'out',
        pq.nodeId,
        'gate',
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        cityVal.nodeId,
        'out',
        pq.nodeId,
        'arg:0',
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        cityVal.nodeId,
        'out',
        tpl.nodeId,
        'input:__add__',
        values,
        weatherCatalog,
      )
      const unpackPq2 = must(
        addNode(g, 'object_transform', { values, catalog: weatherCatalog }),
      )
      g = connectPorts(
        unpackPq2.graph,
        pq.nodeId,
        'out',
        unpackPq2.nodeId,
        'source',
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        unpackPq2.nodeId,
        'field_out:summary',
        tpl.nodeId,
        'input:__add__',
        values,
        weatherCatalog,
      )
      g = updateNode(
        g,
        tpl.nodeId,
        (n) =>
          n.kind === 'value_source' && n.value?.kind === 'template'
            ? {
                ...n,
                value: {
                  ...n.value,
                  segments: [
                    { kind: 'input', inputId: 'i1' },
                    { kind: 'text', text: ': ' },
                    { kind: 'input', inputId: 'i2' },
                  ],
                },
              }
            : n,
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        tpl.nodeId,
        'out',
        setReport.nodeId,
        'value',
        values,
        weatherCatalog,
      )
      g = connectPorts(
        g,
        unpackPq2.nodeId,
        'then',
        setReport.nodeId,
        'gate',
        values,
        weatherCatalog,
      )

      expect(graphProblems(g, values, weatherCatalog)).toEqual([])
      const compiled = compileFlowToRules(g, values, weatherCatalog)
      assertAllDraftXmlCanonical(compiled)
      expect(compiled.rules).toHaveLength(1)
      expect(compiled.rules[0].if).toHaveLength(1)
      const [pqLet, unpackLet, reportAction] = compiled.rules[0].actions
      expect(pqLet?.kind).toBe('let')
      if (pqLet?.kind === 'let') {
        expect(pqLet.value).toContain(`<plugin id="${weatherId}"/>.current`)
      }
      expect(unpackLet?.kind).toBe('let')
      expect(reportAction?.kind).toBe('set')
      if (reportAction?.kind === 'set') {
        expect(reportAction.value).toContain('<template>')
        expect(reportAction.value).toContain(`_${pq.nodeId}.summary`)
      }

      const stored = automationFromRulesDraft(compiled)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      const labels = automationLabels(handles)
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
      expect(report.listing).toContain('Weather.current')
      page.setAutomation(g.id, JSON.stringify(stored))
      const persisted = must(
        parseAutomations(page.automations()).find(([id]) => id === g.id)?.[1],
      )
      const loadedDraft = rulesDraftFromAutomation(g.id, persisted)
      const hydrated = hydrateFlowGraph(
        loadedDraft,
        values,
        undefined,
        weatherCatalog,
      )
      expect(
        hydrated.edges.some(
          (e) =>
            e.kind === 'bool' &&
            e.fromNodeId === cond.nodeId &&
            e.toNodeId === pq.nodeId &&
            e.toPortId === 'gate',
        ),
      ).toBe(true)
      const hydratedTpl = hydrated.nodes[tpl.nodeId]
      expect(hydratedTpl.kind).toBe('value_source')
      if (
        hydratedTpl.kind === 'value_source' &&
        hydratedTpl.value?.kind === 'template'
      ) {
        expect(hydratedTpl.value.inputs?.map((i) => i.id)).toEqual(['i1', 'i2'])
        expect(hydratedTpl.value.segments).toEqual([
          { kind: 'input', inputId: 'i1' },
          { kind: 'text', text: ': ' },
          { kind: 'input', inputId: 'i2' },
        ])
      }
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })
  it('executes whole-table Map List with pass-through MapInputNode & pure If/Else in WasmCrdtDocument and round-trips nested Map inside Map', () => {
    const page = new WasmCrdtDocument()
    const tableBlock = TABLE_EXPENSES
    const row1 = newRowId()
    const row2 = newRowId()
    const colAmount = COL_AMOUNT
    const colCategory = COL_CATEGORY

    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Draft' })
    writePageProperty(page, DOC, 'Tag', { type: 'string', value: 'Flagged' })
    const props = propertiesById(page)
    const statusProp = must(props.find((p) => p.name === 'Status')?.id)
    const tagProp = must(props.find((p) => p.name === 'Tag')?.id)

    page.setPageBlocks(JSON.stringify([{ id: tableBlock, type: 'table' }]))
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: colAmount,
            type: 'column',
            name: 'Amount',
            columnType: 'float',
          },
          parent: tableBlock,
        },
        {
          block: {
            id: colCategory,
            type: 'column',
            name: 'Category',
            columnType: 'string',
          },
          parent: tableBlock,
        },
        {
          block: {
            id: row1,
            type: 'row',
            [colAmount]: { type: 'float', value: 250 },
            [colCategory]: { type: 'string', value: 'Travel' },
          },
          parent: tableBlock,
        },
        {
          block: {
            id: row2,
            type: 'row',
            [colAmount]: { type: 'float', value: 40 },
            [colCategory]: { type: 'string', value: 'Food' },
          },
          parent: tableBlock,
        },
      ]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const values: ExpressionValues = {
      variables: [
        {
          key: 'prop:status',
          label: 'Status',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'Status',
          handle: {
            kind: 'property',
            name: 'Status',
            type: 'string',
            source: { kind: 'property', label: 'Status' },
          },
        },
        {
          key: 'prop:tag',
          label: 'Tag',
          description: 'Page property · string',
          path: ['Properties'],
          name: 'Tag',
          handle: {
            kind: 'property',
            name: 'Tag',
            type: 'string',
            source: { kind: 'property', label: 'Tag' },
          },
        },
        {
          key: `block:${tableBlock}`,
          label: 'Expenses',
          description: 'Table',
          path: [],
          name: 'Table: Expenses',
          place: { block: tableBlock },
          handle: {
            kind: 'list',
            block: tableBlock,
            in_page: true,
            fields: {
              [`v_col_${colAmount.replaceAll('-', '_')}`]: {
                name: colAmount,
                type: 'float',
              },
              [`v_col_${colCategory.replaceAll('-', '_')}`]: {
                name: colCategory,
                type: 'string',
              },
            },
            source: {
              kind: 'table',
              label: 'Expenses',
              fields: {
                [`v_col_${colAmount.replaceAll('-', '_')}`]: 'Amount',
                [`v_col_${colCategory.replaceAll('-', '_')}`]: 'Category',
              },
              columns: {
                [`v_col_${colAmount.replaceAll('-', '_')}`]: colAmount,
                [`v_col_${colCategory.replaceAll('-', '_')}`]: colCategory,
              },
            },
          },
        },
      ],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: statusProp },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: tagProp },
          name: 'Tag',
          path: ['Properties'],
          type: 'string',
          key: 'prop:tag',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: tableBlock },
          name: 'Table: Expenses',
          path: [],
          type: 'table',
          key: `block:${tableBlock}`,
        },
      ],
      columns: [
        {
          node: 'column',
          attrs: { id: colAmount },
          name: 'Amount',
          path: ['Expenses'],
          table: tableBlock,
          type: 'float',
          key: `col:${colAmount}`,
        },
        {
          node: 'column',
          attrs: { id: colCategory },
          name: 'Category',
          path: ['Expenses'],
          table: tableBlock,
          type: 'string',
          key: `col:${colCategory}`,
        },
      ],
    }

    let g = createEmptyFlowGraph('table-map-replace', 'rules')
    g.name = 'Flag high expenses'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusProp },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const expVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: tableBlock } },
        values,
      }),
    )
    const tagVal = must(
      addNode(expVal.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagProp } },
        values,
      }),
    )
    const mapRes = must(addNode(tagVal.graph, 'map_list', { values }))
    g = connectPorts(
      mapRes.graph,
      expVal.nodeId,
      'out',
      mapRes.nodeId,
      'list',
      values,
    )
    g = connectPorts(
      g,
      tagVal.nodeId,
      'out',
      mapRes.nodeId,
      'pass:__add__',
      values,
    )
    const mapStart = must(findLoopStartNode(g, mapRes.nodeId))
    const mapEnd = must(findLoopEndNode(g, mapRes.nodeId))
    const mapInput = must(findMapInputNodes(g, mapRes.nodeId)[0])

    const cond = must(
      addNode(g, 'condition', {
        parentLoopId: mapRes.nodeId,
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'gt',
          right: { kind: 'literal', valueType: 'integer', value: 100 },
        },
        values,
      }),
    )
    const mergeRow = must(
      addNode(cond.graph, 'compose', {
        parentLoopId: mapRes.nodeId,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [
            {
              id: 'f1',
              key: 'Category',
              keyColumn: colCategory,
              value: { kind: 'empty' },
            },
          ],
        },
        values,
      }),
    )
    const ifElse = must(
      addNode(mergeRow.graph, 'conditional', {
        parentLoopId: mapRes.nodeId,
        values,
      }),
    )

    g = connectPorts(
      ifElse.graph,
      mapStart.id,
      `col_out:${colAmount}`,
      cond.nodeId,
      'left',
      values,
    )
    g = connectPorts(g, cond.nodeId, 'out', ifElse.nodeId, 'when', values)
    g = connectPorts(g, mapStart.id, 'item', mergeRow.nodeId, 'source', values)
    g = connectPorts(g, mapInput.id, 'out', mergeRow.nodeId, 'field:f1', values)
    g = connectPorts(g, mergeRow.nodeId, 'out', ifElse.nodeId, 'then', values)
    g = connectPorts(g, mapStart.id, 'item', ifElse.nodeId, 'else', values)
    g = connectPorts(g, ifElse.nodeId, 'out', mapEnd.id, 'result', values)

    g = connectPorts(g, 'n1', 'out', mapRes.nodeId, 'gate', values)
    const setTable = must(
      addNode(g, 'set', { afterNodeId: mapRes.nodeId, values }),
    )
    g = connectPorts(
      setTable.graph,
      expVal.nodeId,
      'out',
      setTable.nodeId,
      'target',
      values,
    )
    g = connectPorts(g, mapRes.nodeId, 'out', setTable.nodeId, 'value', values)

    expect(graphProblems(g, values)).toEqual([])
    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const labels = automationLabels(handles)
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
    page.setAutomation(g.id, JSON.stringify(stored))
    const reloaded = must(
      parseAutomations(page.automations()).find(([id]) => id === g.id)?.[1],
    )
    const hydrated = hydrateFlowGraph(
      rulesDraftFromAutomation(g.id, reloaded),
      values,
    )
    expect(compileFlowToRules(hydrated, values).rules).toEqual(compiled.rules)
    const hydrated2 = hydrateFlowGraph(
      compileFlowToRules(hydrated, values),
      values,
    )
    expect(hydrated2.nodes).toEqual(hydrated.nodes)
    expect(hydrated2.edges).toEqual(hydrated.edges)

    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Review' })
    const rowsAfter = readBlocksInside(page, tableBlock).filter(
      (b) => b.type === 'row',
    )
    expect(rowsAfter).toHaveLength(2)
    expect(rowsAfter.map((r) => r.id)).toEqual([row1, row2])
    const r1 = rowsAfter[0] as Record<string, { value?: unknown }>
    const r2 = rowsAfter[1] as Record<string, { value?: unknown }>
    expect(r1[colCategory]?.value).toBe('Flagged')
    expect(r2[colCategory]?.value).toBe('Food')
    let ng = createEmptyFlowGraph('nested-map-roundtrip', 'rules')
    ng.name = 'Nested map'
    ng = updateNode(ng, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusProp },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const outerList = must(
      addNode(ng, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: tableBlock } },
        values,
      }),
    )
    const outerMap = must(
      addNode(outerList.graph, 'map_list', { afterNodeId: 'n1', values }),
    )
    ng = connectPorts(
      outerMap.graph,
      outerList.nodeId,
      'out',
      outerMap.nodeId,
      'list',
      values,
    )
    const innerListConst = must(
      addNode(ng, 'compose', {
        parentLoopId: outerMap.nodeId,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'list',
          fields: [{ id: 'f1', key: '', value: { kind: 'empty' } }],
        },
        values,
      }),
    )
    const outerStart = must(
      findLoopStartNode(innerListConst.graph, outerMap.nodeId),
    )
    const outerEnd = must(
      findLoopEndNode(innerListConst.graph, outerMap.nodeId),
    )
    ng = connectPorts(
      innerListConst.graph,
      outerStart.id,
      `col_out:${colCategory}`,
      innerListConst.nodeId,
      'field:f1',
      values,
    )
    const innerMap = must(
      addNode(ng, 'map_list', { parentLoopId: outerMap.nodeId, values }),
    )
    ng = connectPorts(
      innerMap.graph,
      innerListConst.nodeId,
      'out',
      innerMap.nodeId,
      'list',
      values,
    )
    const innerStart = must(findLoopStartNode(ng, innerMap.nodeId))
    const innerEnd = must(findLoopEndNode(ng, innerMap.nodeId))
    const innerUpper = must(
      addNode(ng, 'string_op', {
        parentLoopId: innerMap.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    ng = connectPorts(
      innerUpper.graph,
      innerStart.id,
      'item',
      innerUpper.nodeId,
      'input',
      values,
    )
    ng = connectPorts(
      ng,
      innerUpper.nodeId,
      'out',
      innerEnd.id,
      'result',
      values,
    )
    const firstNested = must(
      addNode(ng, 'list_item', {
        parentLoopId: outerMap.nodeId,
        transformConfig: {
          kind: 'list_item',
          source: null,
          mode: 'first',
          index: { kind: 'literal', valueType: 'integer', value: 0 },
        },
        values,
      }),
    )
    ng = connectPorts(
      firstNested.graph,
      innerMap.nodeId,
      'out',
      firstNested.nodeId,
      'source',
      values,
    )
    ng = connectPorts(
      ng,
      firstNested.nodeId,
      'out',
      outerEnd.id,
      'result',
      values,
    )
    const joinNested = must(
      addNode(ng, 'column_aggregate', {
        afterNodeId: outerMap.nodeId,
        transformConfig: {
          kind: 'column_aggregate',
          source: null,
          op: 'join',
          param: ',',
        },
        values,
      }),
    )
    ng = connectPorts(
      joinNested.graph,
      outerMap.nodeId,
      'out',
      joinNested.nodeId,
      'source',
      values,
    )
    const tagValNested = must(
      addNode(ng, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagProp } },
        values,
      }),
    )
    const setTag = must(
      addNode(tagValNested.graph, 'set', {
        afterNodeId: joinNested.nodeId,
        values,
      }),
    )
    ng = connectPorts(
      setTag.graph,
      tagValNested.nodeId,
      'out',
      setTag.nodeId,
      'target',
      values,
    )
    ng = connectPorts(
      ng,
      joinNested.nodeId,
      'out',
      setTag.nodeId,
      'value',
      values,
    )

    expect(graphProblems(ng, values)).toEqual([])
    const nestedCompiled = compileFlowToRules(ng, values)
    assertAllDraftXmlCanonical(nestedCompiled)
    const nestedStored = automationFromRulesDraft(nestedCompiled)
    const nestedHandles = JSON.parse(
      page.automationHandles(JSON.stringify(nestedStored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const nestedReport = JSON.parse(
      analyzeAutomation(
        JSON.stringify(nestedStored),
        DOC,
        JSON.stringify(nestedHandles),
        JSON.stringify(automationLabels(nestedHandles)),
        '[]',
      ),
    ) as AutomationReport
    expect(nestedReport.problems).toEqual([])
    const [nestedLet, joinLet, nestedAct] = nestedCompiled.rules[0].actions
    expect(nestedLet?.kind).toBe('let')
    if (nestedLet?.kind === 'let') {
      expect(nestedLet.value).toContain('.map(|item|')
      expect(nestedLet.value).toContain('.map(|item2|')
    }
    expect(joinLet?.kind).toBe('let')
    expect(nestedAct?.kind).toBe('set')
    page.setAutomation(ng.id, JSON.stringify(nestedStored))
    const reloadedNested = must(
      parseAutomations(page.automations()).find(([id]) => id === ng.id)?.[1],
    )
    const hydratedNested = hydrateFlowGraph(
      rulesDraftFromAutomation(ng.id, reloadedNested),
      values,
    )
    expect(compileFlowToRules(hydratedNested, values).rules).toEqual(
      nestedCompiled.rules,
    )
    const hydratedNested2 = hydrateFlowGraph(
      compileFlowToRules(hydratedNested, values),
      values,
    )
    expect(hydratedNested2.nodes).toEqual(hydratedNested.nodes)
    expect(hydratedNested2.edges).toEqual(hydratedNested.edges)
  })
  it('migrates legacy pre-DR-0089 StoredFlowGraphs and shape-2 rules into strict When -> Then causal graphs that pass real WASM and round-trip idempotently (FR-AUTO-267)', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'Score', { type: 'integer', value: 80 })
    writePageProperty(page, DOC, 'Total', { type: 'float', value: 0 })
    writePageProperty(page, DOC, 'Summary', { type: 'string', value: '' })
    const propId = (name: string) =>
      must(propertiesById(page).find((p) => p.name === name)?.id)
    const statusProp = propId('Status')
    const scoreProp = propId('Score')
    const totalProp = propId('Total')
    const summaryProp = propId('Summary')

    const values: ExpressionValues = {
      variables: [],
      columns: [],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: statusProp },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: scoreProp },
          name: 'Score',
          path: ['Properties'],
          type: 'integer',
          key: 'prop:score',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: totalProp },
          name: 'Total',
          path: ['Properties'],
          type: 'float',
          key: 'prop:total',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: summaryProp },
          name: 'Summary',
          path: ['Properties'],
          type: 'string',
          key: 'prop:summary',
        },
      ],
    }

    const weatherId = '0190f5c2-0000-7000-8000-000000000505'
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              about: 'Current weather',
              kind: 'query',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    const legacyPqStored = {
      v: 1 as const,
      mode: 'rules' as const,
      nodes: [
        {
          id: 'n1',
          kind: 'trigger' as const,
          pos: { x: 40, y: 40 },
          data: {
            events: [
              {
                kind: 'schedule',
                schedule: scheduleFromTrigger({
                  kind: 'schedule',
                  every_minutes: 60,
                }),
              },
            ],
          },
        },
        {
          id: 'n2',
          kind: 'value_source' as const,
          pos: { x: 40, y: 200 },
          data: {
            ref: {
              kind: 'page_value',
              attrs: { doc: DOC, property: statusProp },
            },
          },
        },
        {
          id: 'n3',
          kind: 'condition' as const,
          pos: { x: 320, y: 40 },
          data: {
            row: {
              kind: 'compare',
              id: 'row-0',
              left: { kind: 'empty' },
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Open' },
            },
          },
        },
        {
          id: 'n4',
          kind: 'transform' as const,
          pos: { x: 600, y: 40 },
          data: {
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'Paris' }],
              field: 'summary',
            },
          },
        },
        {
          id: 'n5',
          kind: 'value_source' as const,
          pos: { x: 600, y: 200 },
          data: {
            ref: {
              kind: 'page_value',
              attrs: { doc: DOC, property: summaryProp },
            },
          },
        },
        {
          id: 'n6',
          kind: 'set' as const,
          pos: { x: 900, y: 40 },
          data: { target: null, value: { kind: 'empty' } },
        },
        {
          id: 'n7',
          kind: 'transform' as const,
          pos: { x: 40, y: 420 },
          data: {
            config: {
              kind: 'math',
              op: 'add',
              left: { kind: 'empty' },
              right: { kind: 'literal', valueType: 'integer', value: 1 },
            },
          },
        },
      ],
      edges: [
        {
          id: 'e1',
          kind: 'data' as const,
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'left',
        },
        {
          id: 'e2',
          kind: 'bool' as const,
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'bool' as const,
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n4',
          toPortId: 'gate',
        },
        {
          id: 'e4',
          kind: 'data' as const,
          fromNodeId: 'n5',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'target',
        },
        {
          id: 'e5',
          kind: 'data' as const,
          fromNodeId: 'n4',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'value',
        },
      ],
    }

    const migratedPq = deserializeFlowGraph(
      legacyPqStored,
      'legacy-pq-267',
      'Legacy PQ migration',
      true,
      [],
      values,
      weatherCatalog,
    )
    expect(
      migratedPq.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n4' &&
          e.fromPortId === 'then' &&
          e.toNodeId === 'n6' &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(
      migratedPq.edges.some(
        (e) => e.fromNodeId === 'n7' || e.toNodeId === 'n7',
      ),
    ).toBe(false)
    expect(graphProblems(migratedPq, values, weatherCatalog)).toEqual([])

    const compiledPq = compileFlowToRules(migratedPq, values, weatherCatalog)
    assertAllDraftXmlCanonical(compiledPq)
    expect(compiledPq.rules[0].if).toHaveLength(1)
    expect(compiledPq.rules[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'set',
    ])
    const secondPq = deserializeFlowGraph(
      must(serializeFlowGraph(migratedPq)),
      migratedPq.id,
      migratedPq.name,
      true,
      [],
      values,
      weatherCatalog,
    )
    expect(secondPq.nodes).toEqual(migratedPq.nodes)
    expect(secondPq.edges).toEqual(migratedPq.edges)
    const legacyFloatStored = {
      v: 1 as const,
      mode: 'rules' as const,
      nodes: [
        {
          id: 'n1',
          kind: 'trigger' as const,
          pos: { x: 40, y: 40 },
          data: {
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: scoreProp },
                event: 'changed',
              },
            ],
          },
        },
        {
          id: 'n2',
          kind: 'value_source' as const,
          pos: { x: 40, y: 200 },
          data: {
            ref: {
              kind: 'page_value',
              attrs: { doc: DOC, property: scoreProp },
            },
          },
        },
        {
          id: 'n3',
          kind: 'condition' as const,
          pos: { x: 300, y: 200 },
          data: {
            row: {
              kind: 'compare',
              id: 'row-0',
              left: { kind: 'empty' },
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 50 },
            },
          },
        },
        {
          id: 'n4',
          kind: 'transform' as const,
          pos: { x: 560, y: 200 },
          data: {
            config: {
              kind: 'math',
              op: 'mul',
              left: { kind: 'empty' },
              right: { kind: 'literal', valueType: 'float', value: 2 },
            },
          },
        },
        {
          id: 'n5',
          kind: 'value_source' as const,
          pos: { x: 560, y: 360 },
          data: {
            ref: {
              kind: 'page_value',
              attrs: { doc: DOC, property: totalProp },
            },
          },
        },
        {
          id: 'n6',
          kind: 'set' as const,
          pos: { x: 860, y: 40 },
          data: { target: null, value: { kind: 'empty' } },
        },
      ],
      edges: [
        {
          id: 'e1',
          kind: 'bool' as const,
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data' as const,
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'left',
        },
        {
          id: 'e3',
          kind: 'bool' as const,
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'gate',
        },
        {
          id: 'e4',
          kind: 'data' as const,
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n4',
          toPortId: 'left',
        },
        {
          id: 'e5',
          kind: 'data' as const,
          fromNodeId: 'n5',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'target',
        },
        {
          id: 'e6',
          kind: 'data' as const,
          fromNodeId: 'n4',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'value',
        },
      ],
    }

    const migratedFloat = deserializeFlowGraph(
      legacyFloatStored,
      'legacy-float-267',
      'Legacy float migration',
      true,
      [],
      values,
    )
    expect(graphProblems(migratedFloat, values)).toEqual([])
    const compiledFloat = compileFlowToRules(migratedFloat, values)
    assertAllDraftXmlCanonical(compiledFloat)
    const storedFloat = automationFromRulesDraft(compiledFloat)
    const handlesFloat = JSON.parse(
      page.automationHandles(JSON.stringify(storedFloat), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const reportFloat = JSON.parse(
      analyzeAutomation(
        JSON.stringify(storedFloat),
        DOC,
        JSON.stringify(handlesFloat),
        JSON.stringify(automationLabels(handlesFloat)),
        '[]',
      ),
    ) as AutomationReport
    expect(reportFloat.problems).toEqual([])
    const hydratedLegacy = hydrateFlowGraph(
      { ...compiledFloat, flow: undefined },
      values,
    )
    expect(graphProblems(hydratedLegacy, values)).toEqual([])
    expect(
      normalizeRulesSemantics(compileFlowToRules(hydratedLegacy, values).rules),
    ).toEqual(normalizeRulesSemantics(compiledFloat.rules))
  })
  it('compiles, executes, and losslessly round-trips reference-block Set / Add item write gates with auto-causality in real WasmCrdtDocument (FR-AUTO-268, FR-AUTO-269)', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'Summary', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['init'],
    })
    const props = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.id]),
    )
    const values: ExpressionValues = {
      variables: [
        {
          key: 'prop:status',
          label: 'Status',
          description: 'Status',
          path: ['Properties'],
          name: 'Status',
          handle: { kind: 'property', name: 'Status', type: 'string' },
        },
        {
          key: 'prop:summary',
          label: 'Summary',
          description: 'Summary',
          path: ['Properties'],
          name: 'Summary',
          handle: { kind: 'property', name: 'Summary', type: 'string' },
        },
        {
          key: 'prop:tags',
          label: 'Tags',
          description: 'Tags',
          path: ['Properties'],
          name: 'Tags',
          handle: {
            kind: 'property',
            name: 'Tags',
            type: 'list',
            item_type: 'string',
          },
        },
      ],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: props.Status },
          name: 'Status',
          path: ['Properties'],
          type: 'string',
          key: 'prop:status',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: props.Summary },
          name: 'Summary',
          path: ['Properties'],
          type: 'string',
          key: 'prop:summary',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: props.Tags },
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          key: 'prop:tags',
        },
      ],
      columns: [],
    }

    let g = createEmptyFlowGraph('ref-gate-wasm', 'rules')
    g.name = 'Ref write & append gates'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: props.Status },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const vStatus = must(
      addNode(g, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: props.Status },
        },
        values,
      }),
    )
    const upper = must(
      addNode(vStatus.graph, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const vSummary = must(
      addNode(upper.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: props.Summary },
        },
        values,
      }),
    )
    const vTags = must(
      addNode(vSummary.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: props.Tags } },
        values,
      }),
    )
    const litTag = must(
      addNode(vTags.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'synced' },
        values,
      }),
    )
    g = connectPorts(
      litTag.graph,
      vStatus.nodeId,
      'out',
      upper.nodeId,
      'input',
      values,
    )
    g = connectPorts(g, upper.nodeId, 'out', vSummary.nodeId, 'set', values)
    g = connectPorts(g, vSummary.nodeId, 'then', vTags.nodeId, 'gate', values)
    g = connectPorts(g, litTag.nodeId, 'out', vTags.nodeId, 'append', values)

    expect(graphProblems(g, values)).toEqual([])
    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    const stored = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(stored),
        DOC,
        JSON.stringify(handles),
        JSON.stringify(automationLabels(handles)),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    page.setAutomation(g.id, JSON.stringify(stored))
    const reloaded = must(
      parseAutomations(page.automations()).find(([id]) => id === g.id)?.[1],
    )
    const hydrated = hydrateFlowGraph(
      rulesDraftFromAutomation(g.id, reloaded),
      values,
    )
    expect(hydrated.nodes).toEqual(g.nodes)
    expect(hydrated.edges).toEqual(g.edges)

    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'done' })
    const afterProps = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.value]),
    )
    expect(afterProps.Summary).toEqual({ type: 'string', value: 'DONE' })
    expect(afterProps.Tags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['init', 'synced'],
    })
  })
  it('round-trips Filter List (Keep and Discard) and concurrency policy through real Rust WASM and executes live', () => {
    const page = new WasmCrdtDocument()
    const DOC = '0190a000-0000-7000-8000-00000000f091'
    declarePage(page, DOC)
    const checklistId = newSectionId()
    const e1 = newSectionId()
    const e2 = newSectionId()
    page.setPageBlocks(JSON.stringify([{ id: checklistId, type: 'checklist' }]))
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: e1,
            type: 'entry',
            label: 'Keep me',
            checked: false,
            indent: 0,
          },
          parent: checklistId,
        },
        {
          block: {
            id: e2,
            type: 'entry',
            label: 'Done task',
            checked: true,
            indent: 0,
          },
          parent: checklistId,
        },
      ]),
    )
    writePageProperty(page, DOC, 'Run', { type: 'string', value: 'idle' })
    writePageProperty(page, DOC, 'OpenCount', { type: 'integer', value: 0 })
    const props = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.id]),
    )
    page.takeAutomationRuns()
    page.takeLocalChanges()

    const values: ExpressionValues = {
      variables: [
        {
          key: 'v_run',
          label: 'Run',
          description: 'Run',
          path: ['Properties'],
          name: 'Run',
          handle: { kind: 'property', name: 'Run', type: 'string' },
        },
        {
          key: 'v_count',
          label: 'OpenCount',
          description: 'OpenCount',
          path: ['Properties'],
          name: 'OpenCount',
          handle: { kind: 'property', name: 'OpenCount', type: 'integer' },
        },
        {
          key: 'v_tasks',
          label: 'Tasks',
          description: 'Checklist · list of entries',
          path: ['Tasks'],
          name: 'Tasks',
          handle: {
            kind: 'list',
            block: checklistId,
            in_page: true,
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
            source: {
              kind: 'checklist',
              label: 'Tasks',
              block: checklistId,
              fields: { checked: 'checked', label: 'label' },
            },
          },
        },
      ],
      values: [
        {
          node: 'value',
          name: 'Run',
          path: ['Properties'],
          type: 'string',
          key: 'v_run',
          attrs: { doc: DOC, property: props.Run },
        },
        {
          node: 'value',
          name: 'OpenCount',
          path: ['Properties'],
          type: 'integer',
          key: 'v_count',
          attrs: { doc: DOC, property: props.OpenCount },
        },
        {
          node: 'value',
          name: 'Tasks',
          path: ['Tasks'],
          type: 'checklist',
          key: 'v_tasks',
          attrs: { doc: DOC, block: checklistId },
        },
      ],
      columns: [],
    }
    let g = createEmptyFlowGraph('filter-discard-wasm', 'rules')
    g = { ...g, name: 'Count Open Tasks', concurrency: 'abort_previous' }
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: props.Run },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const vTasks = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: checklistId } },
        values,
      }),
    )
    const filter = must(
      addNode(vTasks.graph, 'filter_list', { afterNodeId: 'n1', values }),
    )
    g = connectPorts(
      filter.graph,
      vTasks.nodeId,
      'out',
      filter.nodeId,
      'list',
      values,
    )
    const start = must(findLoopStartNode(g, filter.nodeId))
    const end = must(findLoopEndNode(g, filter.nodeId))
    const cond = must(
      addNode(g, 'condition', { parentLoopId: filter.nodeId, values }),
    )
    g = connectPorts(
      cond.graph,
      start.id,
      'field_out:checked',
      cond.nodeId,
      'left',
      values,
    )
    g = updateNode(
      g,
      cond.nodeId,
      (n) =>
        n.kind === 'condition' && n.row.kind === 'compare'
          ? { ...n, row: { ...n.row, operator: 'is_true' } }
          : n,
      values,
    )
    g = connectPorts(g, cond.nodeId, 'out', end.id, 'discard', values)

    const countAgg = must(
      addNode(g, 'column_aggregate', {
        transformConfig: {
          kind: 'column_aggregate',
          source: null,
          op: 'count',
        },
        values,
      }),
    )
    g = connectPorts(
      countAgg.graph,
      filter.nodeId,
      'out',
      countAgg.nodeId,
      'source',
      values,
    )
    const vCount = must(
      addNode(g, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: props.OpenCount },
        },
        values,
      }),
    )
    g = connectPorts(
      vCount.graph,
      countAgg.nodeId,
      'out',
      vCount.nodeId,
      'set',
      values,
    )

    expect(graphProblems(g, values)).toEqual([])
    const compiled = compileFlowToRules(g, values)
    expect(compiled.concurrency).toBe('abort_previous')
    assertAllDraftXmlCanonical(compiled)

    const stored = automationFromRulesDraft(compiled)
    expect(stored.concurrency).toBe('abort_previous')
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(stored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(stored),
        DOC,
        JSON.stringify(handles),
        JSON.stringify(automationLabels(handles)),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    page.setAutomation(g.id, JSON.stringify(stored))
    const reloaded = must(
      parseAutomations(page.automations()).find(([id]) => id === g.id)?.[1],
    )
    expect(reloaded.concurrency).toBe('abort_previous')
    const hydrated = hydrateFlowGraph(
      rulesDraftFromAutomation(g.id, reloaded),
      values,
    )
    expect(hydrated.concurrency).toBe('abort_previous')
    expect(hydrated.nodes).toEqual(g.nodes)
    expect(hydrated.edges).toEqual(g.edges)
    const rawHydrated = hydrateFlowGraph(
      { ...compiled, flow: undefined },
      values,
    )
    const rawFilter = Object.values(rawHydrated.nodes).find(
      (n) => n.kind === 'filter_list',
    )
    expect(rawFilter).toBeDefined()
    if (rawFilter) {
      const rawEnd = must(findLoopEndNode(rawHydrated, rawFilter.id))
      expect(
        rawHydrated.edges.some(
          (e) =>
            e.kind === 'bool' &&
            e.toNodeId === rawEnd.id &&
            e.toPortId === 'discard',
        ),
      ).toBe(true)
    }
    expect(
      normalizeRulesSemantics(compileFlowToRules(rawHydrated, values).rules),
    ).toEqual(normalizeRulesSemantics(compiled.rules))
    writePageProperty(page, DOC, 'Run', { type: 'string', value: 'go' })
    const afterProps = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.value]),
    )
    expect(afterProps.OpenCount).toEqual({ type: 'integer', value: 1 })
    let idG = createEmptyFlowGraph('filter-default-identity-wasm', 'rules')
    idG = { ...idG, name: 'Default Identity Filter' }
    idG = updateNode(
      idG,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: props.Run },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const idTasks = must(
      addNode(idG, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: checklistId } },
        values,
      }),
    )
    const idFilter = must(
      addNode(idTasks.graph, 'filter_list', { afterNodeId: 'n1', values }),
    )
    idG = connectPorts(
      idFilter.graph,
      idTasks.nodeId,
      'out',
      idFilter.nodeId,
      'list',
      values,
    )
    const idCount = must(
      addNode(idG, 'column_aggregate', {
        transformConfig: {
          kind: 'column_aggregate',
          source: null,
          op: 'count',
        },
        values,
      }),
    )
    idG = connectPorts(
      idCount.graph,
      idFilter.nodeId,
      'out',
      idCount.nodeId,
      'source',
      values,
    )
    const idWrite = must(
      addNode(idG, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: props.OpenCount },
        },
        values,
      }),
    )
    idG = connectPorts(
      idWrite.graph,
      idCount.nodeId,
      'out',
      idWrite.nodeId,
      'set',
      values,
    )
    expect(graphProblems(idG, values)).toEqual([])
    const idCompiled = compileFlowToRules(idG, values)
    const idStored = automationFromRulesDraft(idCompiled)
    const idHandles = JSON.parse(
      page.automationHandles(JSON.stringify(idStored), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const idReport = JSON.parse(
      analyzeAutomation(
        JSON.stringify(idStored),
        DOC,
        JSON.stringify(idHandles),
        JSON.stringify(automationLabels(idHandles)),
        '[]',
      ),
    ) as AutomationReport
    expect(idReport.problems).toEqual([])
    const idRawHydrated = hydrateFlowGraph(
      { ...idCompiled, flow: undefined },
      values,
    )
    const idRawFilter = must(
      Object.values(idRawHydrated.nodes).find((n) => n.kind === 'filter_list'),
    )
    const idRawStart = must(findLoopStartNode(idRawHydrated, idRawFilter.id))
    const idRawEnd = must(findLoopEndNode(idRawHydrated, idRawFilter.id))
    expect(
      idRawHydrated.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === idRawStart.id &&
          e.fromPortId === 'always' &&
          e.toNodeId === idRawEnd.id &&
          e.toPortId === 'keep',
      ),
    ).toBe(true)
    expect(
      normalizeRulesSemantics(compileFlowToRules(idRawHydrated, values).rules),
    ).toEqual(normalizeRulesSemantics(idCompiled.rules))
    page.setAutomation(g.id, JSON.stringify(idStored))
    writePageProperty(page, DOC, 'Run', { type: 'string', value: 'go-all' })
    const afterAllProps = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.value]),
    )
    expect(afterAllProps.OpenCount).toEqual({ type: 'integer', value: 2 })
  })
  it('compiles, validates in WASM, and round-trips a healthcheck plugin trigger flow (Healthiness change -> condition -> action)', () => {
    const page = new WasmCrdtDocument()
    const DOC = '0190a000-0000-7000-8000-00000000f092'
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Run', { type: 'string', value: 'ok' })
    const props = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.id]),
    )
    const values: ExpressionValues = {
      variables: [
        {
          key: 'v_run',
          label: 'Run',
          description: 'Run',
          path: ['Properties'],
          name: 'Run',
          handle: { kind: 'property', name: 'Run', type: 'string' },
        },
      ],
      values: [
        {
          node: 'value',
          name: 'Run',
          path: ['Properties', 'Run'],
          type: 'string',
          key: 'v_run',
          attrs: { doc: DOC, property: props.Run },
        },
      ],
      columns: [],
    }
    const hcId = '0190f5c2-0000-7000-8000-000000000506'
    const slackId = '0190f5c2-0000-7000-8000-000000000507'
    const hcCatalog: PluginCatalog = {
      plugins: [
        {
          id: hcId,
          name: 'Healthcheck Monitor',
          summary: 'Monitors HTTP endpoints',
          functions: [
            {
              name: 'latest',
              wit_name: 'latest',
              kind: 'query',
              params: [{ name: 'target', type: { type: 'string' } }],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [
            {
              name: 'health_changed',
              wit_name: 'health-changed',
              about: 'Fires when an endpoint changes health status.',
              params: [],
              payload: {
                type: 'record',
                fields: {
                  target: { type: 'string' },
                  healthy: { type: 'boolean' },
                  status_code: { type: 'integer' },
                  error: { type: 'string' },
                },
              },
              fields: {
                target: 'Monitored endpoint URL',
                healthy: 'Whether the endpoint is now healthy',
              },
            },
          ],
        },
        {
          id: slackId,
          name: 'Slack',
          functions: [
            {
              name: 'post',
              wit_name: 'post',
              kind: 'command',
              params: [{ name: 'text', type: { type: 'string' } }],
              returns: { type: 'string' },
            },
          ],
          triggers: [],
        },
      ],
    }

    setPluginCatalog(JSON.stringify(hcCatalog))
    try {
      let g = createEmptyFlowGraph('hc-trigger-flow', 'rules')
      g = { ...g, name: 'Health Alert' }
      g = updateNode(
        g,
        'n1',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'plugin_trigger',
                    pluginInstallationId: hcId,
                    triggerName: 'health_changed',
                  },
                ],
              }
            : n,
        values,
        hcCatalog,
      )
      const unpackHc = must(
        addNode(g, 'object_transform', { values, catalog: hcCatalog }),
      )
      g = connectPorts(
        unpackHc.graph,
        'n1',
        'payload',
        unpackHc.nodeId,
        'source',
        values,
        hcCatalog,
      )
      const condAdded = must(
        addNode(g, 'condition', { values, catalog: hcCatalog }),
      )
      g = connectPorts(
        condAdded.graph,
        unpackHc.nodeId,
        'field_out:healthy',
        condAdded.nodeId,
        'left',
        values,
        hcCatalog,
      )
      g = updateNode(
        g,
        condAdded.nodeId,
        (n) =>
          n.kind === 'condition' && n.row.kind === 'compare'
            ? {
                ...n,
                row: {
                  ...n.row,
                  operator: 'eq',
                  right: {
                    kind: 'literal',
                    valueType: 'boolean',
                    value: false,
                  },
                },
              }
            : n,
        values,
        hcCatalog,
      )
      const setStatus = must(
        addNode(g, 'value_source', {
          ref: { kind: 'page_value', attrs: { doc: DOC, property: props.Run } },
          values,
          catalog: hcCatalog,
        }),
      )
      g = connectPorts(
        setStatus.graph,
        condAdded.nodeId,
        'out',
        setStatus.nodeId,
        'gate',
        values,
        hcCatalog,
      )
      g = connectPorts(
        g,
        unpackHc.nodeId,
        'field_out:target',
        setStatus.nodeId,
        'set',
        values,
        hcCatalog,
      )
      const callAdded = must(
        addNode(g, 'call', {
          afterNodeId: setStatus.nodeId,
          pluginInstallationId: slackId,
          functionName: 'post',
          values,
          catalog: hcCatalog,
        }),
      )
      g = connectPorts(
        callAdded.graph,
        unpackHc.nodeId,
        'field_out:target',
        callAdded.nodeId,
        'arg:0',
        values,
        hcCatalog,
      )

      expect(graphProblems(g, values, hcCatalog)).toEqual([])

      const compiled = compileFlowToRules(g, values, hcCatalog)
      expect(compiled.rules).toHaveLength(1)
      expect(compiled.rules[0]?.on).toBe(
        `<expression v="1"><plugin id="${hcId}"/>.health_changed</expression>`,
      )
      expect(compiled.rules[0]?.actions.map((a) => a.kind)).toEqual([
        'let',
        'if',
      ])
      const ifAction = compiled.rules[0]?.actions[1]
      expect(ifAction?.kind).toBe('if')
      if (ifAction?.kind === 'if') {
        expect(ifAction.condition).toMatchObject({
          op: 'leaf',
          node_id: condAdded.nodeId,
        })
        expect(ifAction.actions).toHaveLength(2)
      }
      const stored = automationFromRulesDraft(compiled)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      const report = JSON.parse(
        analyzeAutomation(
          JSON.stringify(stored),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
          '[]',
        ),
      ) as AutomationReport
      expect(report.problems).toEqual([])
      expect(report.analysis?.needs_server).toBe(true)
      const fromFlow = hydrateFlowGraph(compiled, values, [], hcCatalog)
      expect(compileFlowToRules(fromFlow, values, hcCatalog).rules).toEqual(
        compiled.rules,
      )

      const fromRules = hydrateFlowGraph(
        { ...compiled, flow: undefined },
        values,
        [],
        hcCatalog,
      )
      const hydratedTrig = must(
        Object.values(fromRules.nodes).find((n) => n.kind === 'trigger'),
      )
      expect(
        hydratedTrig.kind === 'trigger' ? hydratedTrig.events : [],
      ).toEqual([
        {
          kind: 'plugin_trigger',
          pluginInstallationId: hcId,
          triggerName: 'health_changed',
        },
      ])
      const hydratedUnpack = Object.values(fromRules.nodes).find(
        (n) =>
          n.kind === 'transform' &&
          n.config.kind === 'object_transform' &&
          n.config.mode === 'extract',
      )
      expect(hydratedUnpack).toBeDefined()
      expect(
        fromRules.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.fromNodeId === hydratedTrig.id &&
            e.fromPortId === 'payload' &&
            e.toNodeId === hydratedUnpack?.id &&
            e.toPortId === 'source',
        ),
      ).toBe(true)
      expect(
        fromRules.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.fromNodeId === hydratedUnpack?.id &&
            e.fromPortId === 'field_out:healthy',
        ),
      ).toBe(true)
      const fromRulesRules = compileFlowToRules(
        fromRules,
        values,
        hcCatalog,
      ).rules
      expect(fromRulesRules).toHaveLength(1)
      expect(fromRulesRules[0]?.on).toBe(compiled.rules[0]?.on)
      expect(JSON.stringify(fromRulesRules)).toContain(
        'trigger.healthy == false',
      )
      expect(JSON.stringify(fromRulesRules)).toContain('trigger.target')
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })
  it('compiles, WASM-analyzes, and round-trips parameterized plugin triggers with wired and inline target inputs (FR-AUTO-280)', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'ServiceURL', {
      type: 'url',
      value: { href: 'https://api.example.com/health' },
    })
    writePageProperty(page, DOC, 'Run', { type: 'string', value: '' })
    const props = Object.fromEntries(
      propertiesById(page).map((p) => [p.name, p.id]),
    )

    const values: ExpressionValues = {
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, property: props.ServiceURL },
          name: 'ServiceURL',
          path: ['Properties'],
          type: 'url',
          key: 'prop:service_url',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: props.Run },
          name: 'Run',
          path: ['Properties'],
          type: 'string',
          key: 'prop:run',
        },
      ],
      columns: [],
      variables: [
        {
          key: 'prop:service_url',
          label: 'ServiceURL',
          description: 'ServiceURL',
          path: ['Properties'],
          name: 'ServiceURL',
          handle: { kind: 'property', name: 'ServiceURL', type: 'url' },
        },
        {
          key: 'prop:run',
          label: 'Run',
          description: 'Run',
          path: ['Properties'],
          name: 'Run',
          handle: { kind: 'property', name: 'Run', type: 'string' },
        },
      ],
    }

    const hcId = '0190f5c2-0000-7000-8000-000000000508'
    const hcCatalog: PluginCatalog = {
      plugins: [
        {
          id: hcId,
          name: 'Healthcheck Monitor',
          summary: 'Monitors HTTP endpoints',
          functions: [],
          triggers: [
            {
              name: 'health_changed',
              wit_name: 'health-changed',
              about: 'Fires when a monitored endpoint changes health status.',
              params: [
                {
                  name: 'target',
                  type: { type: 'url' },
                  about: 'Endpoint URL to monitor.',
                },
              ],
              payload: {
                type: 'record',
                fields: {
                  target: { type: 'url' },
                  healthy: { type: 'boolean' },
                },
              },
            },
          ],
        },
      ],
    }

    setPluginCatalog(JSON.stringify(hcCatalog))
    try {
      let g = createEmptyFlowGraph('hc-param-flow', 'rules')
      g = { ...g, name: 'Healthcheck Parameterized' }
      g = updateNode(
        g,
        'n1',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'plugin_trigger',
                    pluginInstallationId: hcId,
                    triggerName: 'health_changed',
                    args: [{ kind: 'empty' }],
                  },
                ],
              }
            : n,
        values,
        hcCatalog,
      )
      const urlNode = must(
        addNode(g, 'value_source', {
          ref: {
            kind: 'page_value',
            attrs: { doc: DOC, property: props.ServiceURL },
          },
          values,
          catalog: hcCatalog,
        }),
      )
      g = connectPorts(
        urlNode.graph,
        urlNode.nodeId,
        'out',
        'n1',
        'arg:0',
        values,
        hcCatalog,
      )

      const unpackParam = must(
        addNode(g, 'object_transform', { values, catalog: hcCatalog }),
      )
      g = connectPorts(
        unpackParam.graph,
        'n1',
        'payload',
        unpackParam.nodeId,
        'source',
        values,
        hcCatalog,
      )

      const cond = must(addNode(g, 'condition', { values, catalog: hcCatalog }))
      g = connectPorts(
        cond.graph,
        unpackParam.nodeId,
        'field_out:healthy',
        cond.nodeId,
        'left',
        values,
        hcCatalog,
      )
      g = updateNode(
        g,
        cond.nodeId,
        (n) =>
          n.kind === 'condition' && n.row.kind === 'compare'
            ? {
                ...n,
                row: {
                  ...n.row,
                  operator: 'eq',
                  right: {
                    kind: 'literal',
                    valueType: 'boolean',
                    value: false,
                  },
                },
              }
            : n,
        values,
        hcCatalog,
      )

      const setUrl = must(
        addNode(g, 'value_source', {
          ref: {
            kind: 'page_value',
            attrs: { doc: DOC, property: props.ServiceURL },
          },
          values,
          catalog: hcCatalog,
        }),
      )
      g = connectPorts(
        setUrl.graph,
        cond.nodeId,
        'out',
        setUrl.nodeId,
        'gate',
        values,
        hcCatalog,
      )
      g = connectPorts(
        g,
        unpackParam.nodeId,
        'field_out:target',
        setUrl.nodeId,
        'set',
        values,
        hcCatalog,
      )

      expect(graphProblems(g, values, hcCatalog)).toEqual([])

      const compiled = compileFlowToRules(g, values, hcCatalog)
      expect(compiled.rules).toHaveLength(1)
      expect(compiled.rules[0]?.on).toBe(
        `<expression v="1"><plugin id="${hcId}"/>.health_changed(<value doc="${DOC}" property="${props.ServiceURL}"/>)</expression>`,
      )

      const stored = automationFromRulesDraft(compiled)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      const report = JSON.parse(
        analyzeAutomation(
          JSON.stringify(stored),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
          '[]',
        ),
      ) as AutomationReport
      expect(report.problems).toEqual([])
      expect(report.analysis?.needs_server).toBe(true)
      const fromFlow = hydrateFlowGraph(compiled, values, [], hcCatalog)
      expect(compileFlowToRules(fromFlow, values, hcCatalog).rules).toEqual(
        compiled.rules,
      )

      const fromRules = hydrateFlowGraph(
        { ...compiled, flow: undefined },
        values,
        [],
        hcCatalog,
      )
      const hydratedTrig = must(
        Object.values(fromRules.nodes).find((n) => n.kind === 'trigger'),
      )
      expect(
        fromRules.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.toNodeId === hydratedTrig.id &&
            e.toPortId === 'arg:0',
        ),
      ).toBe(true)
      const fromRulesRules = compileFlowToRules(
        fromRules,
        values,
        hcCatalog,
      ).rules
      expect(fromRulesRules).toHaveLength(1)
      expect(fromRulesRules[0]?.on).toBe(compiled.rules[0]?.on)
      expect(JSON.stringify(fromRulesRules)).toContain(
        'trigger.healthy == false',
      )
      expect(JSON.stringify(fromRulesRules)).toContain('trigger.target')
      let gInline = createEmptyFlowGraph('hc-inline-arg', 'rules')
      gInline = updateNode(
        gInline,
        'n1',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'plugin_trigger',
                    pluginInstallationId: hcId,
                    triggerName: 'health_changed',
                    args: [
                      {
                        kind: 'literal',
                        valueType: 'url',
                        value: 'https://example.com',
                      },
                    ],
                  },
                ],
              }
            : n,
        values,
        hcCatalog,
      )
      const setInline = must(
        addNode(gInline, 'value_source', {
          ref: { kind: 'page_value', attrs: { doc: DOC, property: props.Run } },
          values,
          catalog: hcCatalog,
        }),
      )
      const unpackInline = must(
        addNode(setInline.graph, 'object_transform', {
          values,
          catalog: hcCatalog,
        }),
      )
      gInline = connectPorts(
        unpackInline.graph,
        'n1',
        'payload',
        unpackInline.nodeId,
        'source',
        values,
        hcCatalog,
      )
      gInline = connectPorts(
        gInline,
        'n1',
        'out',
        setInline.nodeId,
        'gate',
        values,
        hcCatalog,
      )
      gInline = connectPorts(
        gInline,
        unpackInline.nodeId,
        'field_out:target',
        setInline.nodeId,
        'set',
        values,
        hcCatalog,
      )
      const compiledInline = compileFlowToRules(gInline, values, hcCatalog)
      expect(compiledInline.rules[0]?.on).toBe(
        `<expression v="1"><plugin id="${hcId}"/>.health_changed(&quot;https://example.com&quot;)</expression>`,
      )
      const hydratedInline = hydrateFlowGraph(
        { ...compiledInline, flow: undefined },
        values,
        [],
        hcCatalog,
      )
      const recompiledInline = compileFlowToRules(
        hydratedInline,
        values,
        hcCatalog,
      ).rules
      expect(recompiledInline).toHaveLength(1)
      expect(recompiledInline[0]?.on).toBe(compiledInline.rules[0]?.on)
      expect(JSON.stringify(recompiledInline)).toContain('trigger.target')
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })
  it('instruments Rules, Formula, Invoke helper functions, and short-circuit ConditionExpr with clean Rhai listings and live WasmCrdtDocument traces (FR-AUTO-288, FR-AUTO-289)', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Title', { type: 'string', value: 'hello' })
    writePageProperty(page, DOC, 'Flag', { type: 'boolean', value: false })
    writePageProperty(page, DOC, 'OutA', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'OutB', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'Shared', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'FormulaOut', { type: 'string', value: '' })

    const props = propertiesById(page)
    const idOf = (name: string) => must(props.find((p) => p.name === name)?.id)
    const titleId = idOf('Title')
    const flagId = idOf('Flag')
    const outAId = idOf('OutA')
    const outBId = idOf('OutB')
    const sharedId = idOf('Shared')
    const formulaOutId = idOf('FormulaOut')

    const vars: PageVariable[] = []
    const vals: Array<ExpressionValues['values'][number]> = []
    const register = (id: string, name: string, type: 'string' | 'boolean') => {
      const handle: AutomationHandle = {
        kind: 'property',
        name,
        type,
        source: { kind: 'property', label: name },
      }
      const key = variableKey(handle)
      vars.push({
        key,
        label: name,
        description: `Page property · ${type}`,
        path: ['Properties'],
        name,
        handle,
      })
      vals.push({
        node: 'value',
        key,
        name,
        path: ['Properties'],
        type,
        attrs: { doc: DOC, property: id },
      })
    }
    register(titleId, 'Title', 'string')
    register(flagId, 'Flag', 'boolean')
    register(outAId, 'OutA', 'string')
    register(outBId, 'OutB', 'string')
    register(sharedId, 'Shared', 'string')
    register(formulaOutId, 'FormulaOut', 'string')
    const values: ExpressionValues = {
      variables: vars,
      values: vals,
      columns: [],
    }

    const analyzeOnPage = (draft: RulesDraft): AutomationReport => {
      const stored = automationFromRulesDraft(draft)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(stored),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
          '[]',
        ),
      ) as AutomationReport
    }
    let g = createEmptyFlowGraph('invoke-let-scope', 'rules')
    g.name = 'Shared Branch Trace'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: titleId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const t2 = must(addNode(g, 'trigger', { values }))
    g = updateNode(t2.graph, t2.nodeId, (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: flagId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const callerTrim = must(
      addNode(g, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    g = must(
      spawnValueForPort(
        callerTrim.graph,
        callerTrim.nodeId,
        'input',
        { kind: 'page_value', attrs: { doc: DOC, property: titleId } },
        undefined,
        values,
      ),
    ).graph
    const setA = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: outAId } },
        values,
      }),
    )
    g = connectPorts(
      setA.graph,
      callerTrim.nodeId,
      'then',
      setA.nodeId,
      'gate',
      values,
    )
    g = connectPorts(g, callerTrim.nodeId, 'out', setA.nodeId, 'set', values)

    const sharedUpper = must(
      addNode(g, 'string_op', {
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    g = connectPorts(
      sharedUpper.graph,
      setA.nodeId,
      'then',
      sharedUpper.nodeId,
      'gate',
      values,
    )
    g = connectPorts(g, t2.nodeId, 'out', sharedUpper.nodeId, 'gate', values)
    g = must(
      spawnValueForPort(
        g,
        sharedUpper.nodeId,
        'input',
        { kind: 'page_value', attrs: { doc: DOC, property: titleId } },
        undefined,
        values,
      ),
    ).graph
    const setShared = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: sharedId } },
        values,
      }),
    )
    g = connectPorts(
      setShared.graph,
      sharedUpper.nodeId,
      'then',
      setShared.nodeId,
      'gate',
      values,
    )
    g = connectPorts(
      g,
      sharedUpper.nodeId,
      'out',
      setShared.nodeId,
      'set',
      values,
    )

    const compiledShared = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiledShared)
    expect(compiledShared.functions).toHaveLength(1)
    expect(compiledShared.functions?.[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'set',
    ])
    const sharedReport = analyzeOnPage(compiledShared)
    expect(sharedReport.problems).toEqual([])
    expect(sharedReport.listing).not.toMatch(/_n\d+/)

    page.setAutomation(
      'auto-shared',
      JSON.stringify(automationFromRulesDraft(compiledShared)),
    )
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Title', {
      type: 'string',
      value: '  launch  ',
    })
    const sharedTrace = readAutomationTraces(page)['auto-shared']?.traces[0]
    expect(sharedTrace?.status).toBe('ran')
    const sharedNodeIds = sharedTrace?.steps.map((s) => s.node_id) ?? []
    expect(sharedNodeIds).toContain('n1')
    expect(sharedNodeIds).not.toContain(t2.nodeId)
    expect(sharedNodeIds).toContain(callerTrim.nodeId)
    expect(sharedNodeIds).toContain(setA.nodeId)
    expect(sharedNodeIds).toContain(sharedUpper.nodeId)
    expect(sharedNodeIds).toContain(setShared.nodeId)
    let fg = createEmptyFlowGraph('formula-traced', 'formula')
    fg.name = 'Formula Traced'
    const fUpper = must(
      addNode(fg, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    fg = must(
      spawnValueForPort(
        fUpper.graph,
        fUpper.nodeId,
        'input',
        { kind: 'page_value', attrs: { doc: DOC, property: titleId } },
        undefined,
        values,
      ),
    ).graph
    const fSet = must(
      addNode(fg, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: formulaOutId },
        },
        values,
      }),
    )
    fg = connectPorts(
      fSet.graph,
      fUpper.nodeId,
      'then',
      fSet.nodeId,
      'gate',
      values,
    )
    fg = connectPorts(fg, fUpper.nodeId, 'out', fSet.nodeId, 'set', values)

    const compiledFormula = compileFlowToRules(fg, values)
    assertAllDraftXmlCanonical(compiledFormula)
    expect(compiledFormula.rules[0].triggerNodes).toEqual([
      { node_id: 'n1', kind: 'trigger' },
    ])
    expect(compiledFormula.rules[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'set',
    ])
    const formulaReport = analyzeOnPage(compiledFormula)
    expect(formulaReport.problems).toEqual([])
    expect(formulaReport.listing).not.toMatch(/_n\d+/)

    page.setAutomation(
      'auto-formula',
      JSON.stringify(automationFromRulesDraft(compiledFormula)),
    )
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Title', { type: 'string', value: 'go' })
    const formulaTrace = readAutomationTraces(page)['auto-formula']?.traces[0]
    expect(formulaTrace?.trigger_kind).toBe('formula')
    expect(formulaTrace?.status).toBe('ran')
    expect(formulaTrace?.steps.map((s) => s.node_id)).toEqual([
      'n1',
      'n3',
      fUpper.nodeId,
      fSet.nodeId,
    ])
    expect(formulaTrace?.steps[1]?.kind).toBe('read')
    let ag = createEmptyFlowGraph('short-circuit-and', 'rules')
    ag.name = 'Short Circuit'
    ag = updateNode(ag, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: flagId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const c1 = must(
      addNode(ag, 'condition', {
        afterNodeId: 'n1',
        row: {
          kind: 'compare',
          id: 'r0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'boolean', value: true },
        },
        values,
      }),
    )
    ag = must(
      spawnValueForPort(
        c1.graph,
        c1.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: flagId } },
        undefined,
        values,
      ),
    ).graph
    const c2 = must(
      addNode(ag, 'condition', {
        afterNodeId: 'n1',
        row: {
          kind: 'compare',
          id: 'r0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'go' },
        },
        values,
      }),
    )
    ag = must(
      spawnValueForPort(
        c2.graph,
        c2.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: titleId } },
        undefined,
        values,
      ),
    ).graph
    const andGate = must(addNode(ag, 'logic_gate', { gateOp: 'and', values }))
    ag = connectPorts(
      andGate.graph,
      c1.nodeId,
      'out',
      andGate.nodeId,
      'in:0',
      values,
    )
    ag = connectPorts(ag, c2.nodeId, 'out', andGate.nodeId, 'in:1', values)
    const setB = must(
      addNode(ag, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: outBId } },
        values,
      }),
    )
    ag = connectPorts(
      setB.graph,
      andGate.nodeId,
      'out',
      setB.nodeId,
      'gate',
      values,
    )
    ag = must(
      spawnConstantForPort(
        ag,
        setB.nodeId,
        'set',
        { kind: 'literal', valueType: 'string', value: 'hit' },
        { values },
      ),
    ).graph

    const compiledAnd = compileFlowToRules(ag, values)
    assertAllDraftXmlCanonical(compiledAnd)
    expect(compiledAnd.rules[0].if[0]).toMatchObject({
      op: 'and',
      node_id: andGate.nodeId,
      items: [
        { op: 'leaf', node_id: c1.nodeId },
        { op: 'leaf', node_id: c2.nodeId },
      ],
    })
    expect(analyzeOnPage(compiledAnd).problems).toEqual([])

    page.setAutomation(
      'auto-and',
      JSON.stringify(automationFromRulesDraft(compiledAnd)),
    )
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Flag', { type: 'boolean', value: true })
    writePageProperty(page, DOC, 'Flag', { type: 'boolean', value: false })

    const andTraces = readAutomationTraces(page)['auto-and']?.traces ?? []
    expect(andTraces).toHaveLength(2)
    const skippedTrace = andTraces[0]
    expect(skippedTrace.status).toBe('skipped')
    expect(skippedTrace.steps.map((s) => s.node_id)).toEqual([
      'n1',
      'n3',
      c1.nodeId,
      andGate.nodeId,
    ])
    expect(skippedTrace.steps[1]?.kind).toBe('read')
    expect(skippedTrace.steps.map((s) => s.node_id)).not.toContain(c2.nodeId)
  })
  it('attaches verified data.trace_plan on Map/Filter List nodes, round-trips losslessly, and strips trace_plan if flow exceeds 256 KiB', () => {
    const DOC = '0190a000-0000-7000-8000-00000000f299'
    const P_TAGS = '0190a000-0000-7000-8000-00000000p291'
    const P_OUT = '0190a000-0000-7000-8000-00000000p292'
    const values: ExpressionValues = {
      variables: [
        {
          key: 'v_tags',
          label: 'Tags',
          description: 'Tags',
          path: ['Properties'],
          name: 'Tags',
          handle: {
            kind: 'property',
            name: 'Tags',
            type: 'list',
            item_type: 'string',
          },
        },
        {
          key: 'v_out',
          label: 'Out',
          description: 'Out',
          path: ['Properties'],
          name: 'Out',
          handle: {
            kind: 'property',
            name: 'Out',
            type: 'list',
            item_type: 'string',
          },
        },
      ],
      values: [
        {
          node: 'value',
          name: 'Tags',
          path: ['Properties', 'Tags'],
          type: 'list',
          key: 'v_tags',
          attrs: { doc: DOC, property: P_TAGS },
        },
        {
          node: 'value',
          name: 'Out',
          path: ['Properties', 'Out'],
          type: 'list',
          key: 'v_out',
          attrs: { doc: DOC, property: P_OUT },
        },
      ],
      columns: [],
    }

    let g = createEmptyFlowGraph('trace-plan-roundtrip', 'rules')
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'daily',
                  time: '09:00',
                  time_zone: 'UTC',
                },
              },
            ],
          }
        : n,
    )
    const vTags = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: P_TAGS } },
        values,
      }),
    )
    const mapStep = must(
      addNode(vTags.graph, 'map_list', { afterNodeId: 'n1', values }),
    )
    g = connectPorts(
      mapStep.graph,
      vTags.nodeId,
      'out',
      mapStep.nodeId,
      'list',
      values,
    )
    const mapStart = must(findLoopStartNode(g, mapStep.nodeId))
    const mapEnd = must(findLoopEndNode(g, mapStep.nodeId))
    const upper = must(
      addNode(g, 'string_op', {
        parentLoopId: mapStep.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    g = connectPorts(
      upper.graph,
      mapStart.id,
      'item',
      upper.nodeId,
      'input',
      values,
    )
    g = connectPorts(g, upper.nodeId, 'out', mapEnd.id, 'result', values)
    const vOut = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: P_OUT } },
        values,
      }),
    )
    g = connectPorts(
      vOut.graph,
      mapStep.nodeId,
      'out',
      vOut.nodeId,
      'set',
      values,
    )

    const compiled = compileFlowToRules(g, values)
    const storedMapNode = compiled.flow?.nodes.find(
      (n) => n.id === mapStep.nodeId,
    )
    expect(storedMapNode?.data?.trace_plan).toBeDefined()
    expect(
      (storedMapNode?.data?.trace_plan as Record<string, unknown>)?.mode,
    ).toBe('map_list')
    const hydrated = hydrateFlowGraph(compiled, values)
    const recompiled = compileFlowToRules(hydrated, values)
    expect(normalizeRulesSemantics(recompiled.rules)).toEqual(
      normalizeRulesSemantics(compiled.rules),
    )
    const padCount = 16
    const buildPadded = (charsPerNode: number): FlowGraph => {
      const label = 'x'.repeat(charsPerNode)
      const nodes = { ...g.nodes }
      for (let i = 0; i < padCount; i += 1) {
        nodes[`pad_${i}`] = {
          id: `pad_${i}`,
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: i * 10 },
          config: {
            kind: 'string_op',
            op: 'upper',
            input: { kind: 'literal', valueType: 'string', value: label },
          },
        }
      }
      return { ...g, nodes }
    }
    const probeCompiled = compileFlowToRules(buildPadded(10), values)
    const probeSize = JSON.stringify(probeCompiled.flow).length
    const planSize = JSON.stringify(
      storedMapNode?.data?.trace_plan ?? {},
    ).length
    const targetRawBytes = 256 * 1024 - Math.floor(planSize / 2)
    const perNodeChars =
      10 + Math.ceil((targetRawBytes - (probeSize - planSize)) / padCount)
    const bloatedCompiled = compileFlowToRules(
      buildPadded(perNodeChars),
      values,
    )
    expect(bloatedCompiled.flow).toBeDefined()
    expect(JSON.stringify(bloatedCompiled.flow).length).toBeLessThanOrEqual(
      256 * 1024,
    )
    const strippedMap = bloatedCompiled.flow?.nodes.find(
      (n) => n.id === mapStep.nodeId,
    )
    expect(strippedMap?.data?.trace_plan).toBeUndefined()
  })
  it('compiles, analyzes through WASM, and round-trips comments and poll automations', () => {
    const page = new WasmCrdtDocument()
    const DOC = '30000000-0000-4000-8000-000000000001'
    const COMMENTS_ID = '30000000-0000-4000-8000-000000000002'
    const POLL_ID = '30000000-0000-4000-8000-000000000003'
    const ACTOR_ID = '30000000-0000-4000-8000-000000000009'
    declarePage(page, DOC)
    page.setPageId(DOC)
    page.setActorId(ACTOR_ID)

    writePageProperty(page, DOC, 'Summary', { type: 'string', value: '' })
    const summaryPropId = must(
      propertiesById(page).find((entry) => entry.name === 'Summary')?.id,
    )

    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: COMMENTS_ID,
            type: 'comments',
            comments: { title: 'Feedback' },
          },
        },
        {
          block: {
            id: POLL_ID,
            type: 'poll',
            poll: {
              question: 'Ship today?',
              multiple: false,
              closed: false,
              deadline: '2026-12-20',
            },
          },
        },
      ]),
    )

    const commentsHandle: AutomationHandle = {
      kind: 'list',
      block: COMMENTS_ID,
      in_page: true,
      fields: {
        id: { name: '_comment_id', type: 'string' },
        author: { name: 'author', type: 'user' },
        body: { name: 'body', type: 'string' },
        created_at: { name: 'created_at', type: 'string' },
        edited_at: { name: 'edited_at', type: 'string' },
        resolved: { name: 'resolved', type: 'boolean' },
        reply_to: { name: 'reply_to', type: 'string' },
        likes: { name: 'likes', type: 'list', item_type: 'user' },
        dislikes: { name: 'dislikes', type: 'list', item_type: 'user' },
        like_count: { name: 'like_count', type: 'integer' },
        dislike_count: { name: 'dislike_count', type: 'integer' },
        reactions: { name: 'reactions', type: 'dict' },
        reaction_count: { name: 'reaction_count', type: 'integer' },
      },
      source: { kind: 'comments', label: 'Feedback', block: COMMENTS_ID },
    }
    const pollHandle: AutomationHandle = {
      kind: 'object',
      fields: {
        question: { name: 'question', block: POLL_ID, type: 'string' },
        multiple: { name: 'multiple', block: POLL_ID, type: 'boolean' },
        deadline: { name: 'deadline', block: POLL_ID, type: 'string' },
        closed: { name: 'closed', block: POLL_ID, type: 'boolean' },
        total_votes: { name: 'total_votes', block: POLL_ID, type: 'integer' },
        voter_count: { name: 'voter_count', block: POLL_ID, type: 'integer' },
        voters: {
          name: 'voters',
          block: POLL_ID,
          type: 'list',
          item_type: 'user',
        },
        options: {
          name: 'options',
          block: POLL_ID,
          type: 'list',
          item_type: 'dict',
        },
      },
      source: { kind: 'poll', label: 'Ship today?', block: POLL_ID },
    }
    const pollClosedHandle: AutomationHandle = {
      kind: 'property',
      name: 'closed',
      block: POLL_ID,
      type: 'boolean',
      source: {
        kind: 'poll_field',
        label: 'Ship today? › Closed',
        block: POLL_ID,
      },
    }
    const pollQuestionHandle: AutomationHandle = {
      kind: 'property',
      name: 'question',
      block: POLL_ID,
      type: 'string',
      source: {
        kind: 'poll_field',
        label: 'Ship today? › Question',
        block: POLL_ID,
      },
    }
    const summaryHandle: AutomationHandle = {
      kind: 'property',
      name: 'Summary',
      type: 'string',
      source: { kind: 'property', label: 'Summary' },
    }

    const vars: PageVariable[] = [
      {
        key: variableKey(commentsHandle),
        label: 'Feedback',
        description: 'Comments',
        path: [],
        name: 'Comments: Feedback',
        place: { block: COMMENTS_ID },
        handle: commentsHandle,
      },
      {
        key: variableKey(pollHandle),
        label: 'Ship today?',
        description: 'Poll',
        path: [],
        name: 'Poll: Ship today?',
        place: { block: POLL_ID },
        handle: pollHandle,
      },
      {
        key: variableKey(pollClosedHandle),
        label: 'Ship today? › Closed',
        description: 'Poll field · boolean',
        path: ['Poll: Ship today?'],
        name: 'Closed',
        place: { block: POLL_ID, field: 'closed' },
        handle: pollClosedHandle,
      },
      {
        key: variableKey(pollQuestionHandle),
        label: 'Ship today? › Question',
        description: 'Poll field · text',
        path: ['Poll: Ship today?'],
        name: 'Question',
        place: { block: POLL_ID, field: 'question' },
        handle: pollQuestionHandle,
      },
      {
        key: variableKey(summaryHandle),
        label: 'Summary',
        description: 'Page property · text',
        path: ['Properties'],
        name: 'Summary',
        handle: summaryHandle,
      },
    ]
    const values: ExpressionValues = {
      variables: vars,
      columns: [],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, block: COMMENTS_ID },
          name: 'Comments: Feedback',
          path: [],
          type: 'comments',
          key: vars[0].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID },
          name: 'Poll: Ship today?',
          path: [],
          type: 'poll',
          key: vars[1].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID, field: 'closed' },
          name: 'Closed',
          path: ['Poll: Ship today?'],
          type: 'boolean',
          key: vars[2].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID, field: 'question' },
          name: 'Question',
          path: ['Poll: Ship today?'],
          type: 'string',
          key: vars[3].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: summaryPropId },
          name: 'Summary',
          path: ['Properties'],
          type: 'string',
          key: vars[4].key,
        },
      ],
    }

    const analyzeOnPage = (draft: ReturnType<typeof compileFlowToRules>) => {
      const auto = automationFromRulesDraft(draft)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(auto), DOC, DOC),
      ) as Record<string, AutomationHandle>
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(auto),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
        ),
      ) as AutomationReport
    }
    let cg = createEmptyFlowGraph('comments-flow', 'rules')
    cg.name = 'Auto Reply'
    cg = updateNode(cg, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: COMMENTS_ID },
                event: 'comment_added',
              },
            ],
          }
        : n,
    )
    expect(
      computeNodePorts(cg.nodes.n1, cg, values).some(
        (p) => p.side === 'out' && p.id === 'payload',
      ),
    ).toBe(true)

    const commentsRef = must(
      addNode(cg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: COMMENTS_ID } },
        values,
      }),
    )
    const commentsPorts = computeNodePorts(
      commentsRef.graph.nodes[commentsRef.nodeId],
      commentsRef.graph,
      values,
    )
    expect(
      commentsPorts.some((p) => p.side === 'in' && p.id === 'append'),
    ).toBe(true)
    expect(commentsPorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(
      false,
    )

    const msgLit = must(
      addNode(commentsRef.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'Thanks!' },
        values,
      }),
    )
    cg = connectPorts(
      msgLit.graph,
      'n1',
      'out',
      commentsRef.nodeId,
      'gate',
      values,
    )
    cg = connectPorts(
      cg,
      msgLit.nodeId,
      'out',
      commentsRef.nodeId,
      'append',
      values,
    )
    expect(graphProblems(cg, values)).toEqual([])
    const gateEdge = must(
      cg.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === commentsRef.nodeId,
      ),
    )
    const spliceLabels = insertableStepsBetween(cg, gateEdge.id, values).map(
      (s) => s.label,
    )
    expect(spliceLabels).toContain('Add to #Comments: Feedback')
    expect(spliceLabels).toContain('Set #Poll: Ship today? › Closed')
    expect(spliceLabels.some((l) => l.includes('Question'))).toBe(false)

    const compiledComments = compileFlowToRules(cg, values)
    assertAllDraftXmlCanonical(compiledComments)
    const commentsReport = analyzeOnPage(compiledComments)
    expect(commentsReport.problems).toEqual([])
    expect(decompileHeader(compiledComments.rules[0].on)).toEqual([
      {
        kind: 'value_change',
        attrs: { doc: DOC, block: COMMENTS_ID },
        event: 'comment_added',
      },
    ])
    let pg = createEmptyFlowGraph('poll-deadline-flow', 'rules')
    pg.name = 'Poll Deadline Close'
    pg = updateNode(pg, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: POLL_ID },
                event: 'deadline',
              },
            ],
          }
        : n,
    )
    const closedRef = must(
      addNode(pg, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: POLL_ID, field: 'closed' },
        },
        values,
      }),
    )
    const closedPorts = computeNodePorts(
      closedRef.graph.nodes[closedRef.nodeId],
      closedRef.graph,
      values,
    )
    expect(closedPorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(
      true,
    )
    expect(closedPorts.some((p) => p.side === 'in' && p.id === 'append')).toBe(
      false,
    )
    const questionRef = must(
      addNode(closedRef.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: POLL_ID, field: 'question' },
        },
        values,
      }),
    )
    const questionPorts = computeNodePorts(
      questionRef.graph.nodes[questionRef.nodeId],
      questionRef.graph,
      values,
    )
    expect(questionPorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(
      false,
    )

    const trueLit = must(
      addNode(closedRef.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'boolean', value: true },
        values,
      }),
    )
    pg = connectPorts(
      trueLit.graph,
      'n1',
      'out',
      closedRef.nodeId,
      'gate',
      values,
    )
    pg = connectPorts(
      pg,
      trueLit.nodeId,
      'out',
      closedRef.nodeId,
      'set',
      values,
    )
    expect(graphProblems(pg, values)).toEqual([])

    const compiledPoll = compileFlowToRules(pg, values)
    assertAllDraftXmlCanonical(compiledPoll)
    const pollReport = analyzeOnPage(compiledPoll)
    expect(pollReport.problems).toEqual([])
    expect(pollReport.analysis?.needs_server).toBe(true)
    expect(pollReport.analysis?.trigger_subscriptions).toEqual([
      {
        target_owner_kind: 'block',
        target_owner_id: POLL_ID,
        trigger_kind: 'poll.deadline',
        match_scope: 'exact',
        inputs_json: '{}',
      },
    ])
    expect(decompileHeader(compiledPoll.rules[0].on)).toEqual([
      {
        kind: 'value_change',
        attrs: { doc: DOC, block: POLL_ID },
        event: 'deadline',
      },
    ])
    const t2 = must(addNode(pg, 'trigger', { values }))
    let merged = updateNode(t2.graph, t2.nodeId, (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, block: POLL_ID },
                event: 'closed',
              },
            ],
          }
        : n,
    )
    const orGate = must(addNode(merged, 'logic_gate', { gateOp: 'or', values }))
    merged = connectPorts(
      orGate.graph,
      'n1',
      'out',
      orGate.nodeId,
      'in:0',
      values,
    )
    merged = connectPorts(
      merged,
      t2.nodeId,
      'out',
      orGate.nodeId,
      'in:1',
      values,
    )
    const unpack = must(
      addNode(merged, 'object_transform', {
        values,
      }),
    )
    merged = updateNode(unpack.graph, unpack.nodeId, (n) =>
      n.kind === 'transform' && n.config.kind === 'object_transform'
        ? {
            ...n,
            config: {
              ...n.config,
              mode: 'extract',
              extractField: 'question',
            },
          }
        : n,
    )
    merged = connectPorts(
      merged,
      orGate.nodeId,
      'out',
      unpack.nodeId,
      'gate',
      values,
    )
    expect(
      canConnectPorts(merged, 'n1', 'payload', unpack.nodeId, 'source', values)
        .ok,
    ).toBe(true)
    merged = connectPorts(
      merged,
      'n1',
      'payload',
      unpack.nodeId,
      'source',
      values,
    )
    const summaryRef = must(
      addNode(merged, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: summaryPropId },
        },
        values,
      }),
    )
    merged = connectPorts(
      summaryRef.graph,
      unpack.nodeId,
      'then',
      summaryRef.nodeId,
      'gate',
      values,
    )
    merged = connectPorts(
      merged,
      unpack.nodeId,
      'field_out:question',
      summaryRef.nodeId,
      'set',
      values,
    )
    expect(graphProblems(merged, values)).toEqual([])
    const mergedCompiled = compileFlowToRules(merged, values)
    assertAllDraftXmlCanonical(mergedCompiled)
    expect(analyzeOnPage(mergedCompiled).problems).toEqual([])
    const sharedPills = availableDataPills(merged, orGate.nodeId, values)
    expect(sharedPills.some((p) => p.ref.kind === 'trigger_payload')).toBe(true)
    const boolDropTitles = droppableStepsForPort(
      cg,
      'n1',
      'out',
      'out',
      values,
    ).map((s) => s.title)
    expect(boolDropTitles).toContain('Add to #Comments: Feedback')
    expect(boolDropTitles).toContain('Set #Poll: Ship today? › Closed')
    expect(boolDropTitles.some((t) => t.includes('Question'))).toBe(false)
    const fg = createEmptyFlowGraph('formula-comments', 'formula')
    const fComments = must(
      addNode(fg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: COMMENTS_ID } },
        values,
      }),
    )
    expect(
      computeNodePorts(
        fComments.graph.nodes[fComments.nodeId],
        fComments.graph,
        values,
      ).map((p) => p.id),
    ).toEqual(['out'])
    expect(
      isReferenceWriteGate(
        fComments.graph,
        fComments.graph.nodes[fComments.nodeId],
        values,
      ),
    ).toBe(false)
    expect(
      isTypeCompatible({ type: 'string' }, COMMENT_APPEND_RECORD_TYPE),
    ).toBe(true)
    expect(isTypeCompatible({ type: 'dict' }, COMMENT_APPEND_RECORD_TYPE)).toBe(
      true,
    )
    expect(
      isTypeCompatible(
        { type: 'record', fields: { body: { type: 'string' } } },
        COMMENT_APPEND_RECORD_TYPE,
      ),
    ).toBe(true)
    expect(isTypeCompatible({ type: 'user' }, COMMENT_APPEND_RECORD_TYPE)).toBe(
      false,
    )
    expect(isTypeCompatible({ type: 'url' }, COMMENT_APPEND_RECORD_TYPE)).toBe(
      false,
    )
    expect(
      isTypeCompatible(
        { type: 'record', fields: { reply_to: { type: 'string' } } },
        COMMENT_APPEND_RECORD_TYPE,
      ),
    ).toBe(false)
    expect(compactTypeLabel(blockEventPayloadSchema('deadline').payload)).toBe(
      'object',
    )
    expect(compactTypeLabel(blockEventPayloadSchema('closed').payload)).toBe(
      'object',
    )
    expect(
      compactTypeLabel(
        pollHandle.fields
          ? {
              type: 'record',
              fields: {
                question: { type: 'string' },
                closed: { type: 'boolean' },
                multiple: { type: 'boolean' },
                total_votes: { type: 'integer' },
                options: { type: 'list', item: { type: 'any' } },
              },
            }
          : { type: 'any' },
      ),
    ).toBe('poll')
    for (const suffix of [
      'comment_added',
      'reply_added',
      'reaction_added',
      'reaction_removed',
      'like_added',
      'like_removed',
      'dislike_added',
      'dislike_removed',
      'vote_added',
      'vote_removed',
      'closed',
      'deadline',
      'task_completed',
      'task_due',
    ] as const) {
      const block =
        suffix.startsWith('vote') ||
        suffix === 'closed' ||
        suffix === 'deadline'
          ? POLL_ID
          : COMMENTS_ID
      const xml = compileHeaderToXml([
        { kind: 'value_change', attrs: { doc: DOC, block }, event: suffix },
      ])
      expect(decompileHeader(xml)).toEqual([
        { kind: 'value_change', attrs: { doc: DOC, block }, event: suffix },
      ])
    }
    expect(
      compactTypeLabel(blockEventPayloadSchema('task_completed').payload),
    ).toBe('object')
    expect(compactTypeLabel(blockEventPayloadSchema('task_due').payload)).toBe(
      'object',
    )
    expect(blockEventPayloadSchema('task_completed').payload.fields).toMatchObject(
      {
        completed_by: { type: 'user' },
        was_assigned_to: { type: 'user' },
        assignee: { type: 'user' },
        task_title: { type: 'string' },
        count: { type: 'integer' },
        history: { type: 'list', item: { type: 'dict' } },
      },
    )
    expect(blockEventPayloadSchema('task_due').payload.fields).toMatchObject({
      assignee: { type: 'user' },
      next_assignee: { type: 'user' },
      task_title: { type: 'string' },
      due_at: { type: 'string' },
      history: { type: 'list', item: { type: 'dict' } },
    })
  })

  it('supports adding recurring tasks, editing writable fields, and reading history through visual Flow Graph and real WASM', () => {
    const RECURRING_ID = newSectionId()
    const TASK_ID = newSectionId()
    const page = new WasmCrdtDocument()
    page.setPageId(DOC)
    page.setPageBlocks(
      JSON.stringify([
        {
          id: RECURRING_ID,
          type: 'recurring',
          recurring: { title: 'Cat Care' },
        },
      ]),
    )
    page.addBlocks(
      JSON.stringify([
        {
          block: {
            id: TASK_ID,
            type: 'recurring_task',
            title: 'Clean cat bowl',
            schedule: { every_minutes: 60 },
            scheduleMode: 'fixed',
            rotationMode: 'rotate',
            poolMode: 'include',
            assignees: [],
            rotateAfter: 1,
            rotationSeed: 1,
            createdAt: '2026-12-15T08:00:00.000Z',
          },
          parent: RECURRING_ID,
        },
      ]),
    )

    const recurringHandle: AutomationHandle = {
      kind: 'list',
      block: RECURRING_ID,
      in_page: true,
      fields: {
        id: { name: '_task_id', type: 'string' },
        block_id: { name: '_recurring_block_id', type: 'string' },
        title: { name: 'title', type: 'string' },
        status: { name: 'status', type: 'string' },
        assignee: { name: 'assignee', type: 'user' },
        next_assignee: { name: 'next_assignee', type: 'user' },
        due_at: { name: 'due_at', type: 'string' },
        completed_count: { name: 'completed_count', type: 'integer' },
        last_completed_by: { name: 'last_completed_by', type: 'user' },
        last_completed_at: { name: 'last_completed_at', type: 'string' },
        schedule: { name: 'schedule', type: 'dict' },
        schedule_mode: { name: 'schedule_mode', type: 'string' },
        rotation_mode: { name: 'rotation_mode', type: 'string' },
        pool_mode: { name: 'pool_mode', type: 'string' },
        assignees: { name: 'assignees', type: 'list', item_type: 'user' },
        rotate_after: { name: 'rotate_after', type: 'integer' },
        history: { name: 'history', type: 'list', item_type: 'dict' },
      },
      source: {
        kind: 'recurring',
        label: 'Cat Care',
        block: RECURRING_ID,
      },
    }
    const titleFieldHandle: AutomationHandle = {
      kind: 'property',
      name: 'title',
      block: TASK_ID,
      type: 'string',
      source: {
        kind: 'recurring_task_field',
        label: 'Cat Care › Clean cat bowl › Title',
        block: TASK_ID,
      },
    }
    const scheduleFieldHandle: AutomationHandle = {
      kind: 'property',
      name: 'schedule',
      block: TASK_ID,
      type: 'dict',
      source: {
        kind: 'recurring_task_field',
        label: 'Cat Care › Clean cat bowl › Schedule',
        block: TASK_ID,
      },
    }
    const assigneesFieldHandle: AutomationHandle = {
      kind: 'property',
      name: 'assignees',
      block: TASK_ID,
      type: 'list',
      item_type: 'user',
      source: {
        kind: 'recurring_task_field',
        label: 'Cat Care › Clean cat bowl › Assignees',
        block: TASK_ID,
      },
    }
    const historyFieldHandle: AutomationHandle = {
      kind: 'property',
      name: 'history',
      block: TASK_ID,
      type: 'list',
      item_type: 'dict',
      source: {
        kind: 'recurring_task_field',
        label: 'Cat Care › Clean cat bowl › History',
        block: TASK_ID,
      },
    }
    const vars: PageVariable[] = [
      {
        key: variableKey(recurringHandle),
        label: 'Cat Care',
        description: 'Recurring tasks',
        path: [],
        name: 'Recurring tasks: Cat Care',
        place: { block: RECURRING_ID },
        handle: recurringHandle,
      },
      {
        key: variableKey(titleFieldHandle),
        label: 'Cat Care › Clean cat bowl › Title',
        description: 'Recurring task field · text',
        path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
        name: 'Title',
        place: { block: RECURRING_ID, entry: TASK_ID, field: 'title' },
        handle: titleFieldHandle,
      },
      {
        key: variableKey(scheduleFieldHandle),
        label: 'Cat Care › Clean cat bowl › Schedule',
        description: 'Recurring task field · dictionary',
        path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
        name: 'Schedule',
        place: { block: RECURRING_ID, entry: TASK_ID, field: 'schedule' },
        handle: scheduleFieldHandle,
      },
      {
        key: variableKey(assigneesFieldHandle),
        label: 'Cat Care › Clean cat bowl › Assignees',
        description: 'Recurring task field · list',
        path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
        name: 'Assignees',
        place: { block: RECURRING_ID, entry: TASK_ID, field: 'assignees' },
        handle: assigneesFieldHandle,
      },
      {
        key: variableKey(historyFieldHandle),
        label: 'Cat Care › Clean cat bowl › History',
        description: 'Recurring task field · list',
        path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
        name: 'History',
        place: { block: RECURRING_ID, entry: TASK_ID, field: 'history' },
        handle: historyFieldHandle,
      },
    ]
    const values: ExpressionValues = {
      variables: vars,
      columns: [],
      values: [
        {
          node: 'value',
          attrs: { doc: DOC, block: RECURRING_ID },
          name: 'Recurring tasks: Cat Care',
          path: [],
          type: 'recurring',
          key: vars[0].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TASK_ID, field: 'title' },
          name: 'Title',
          path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
          type: 'string',
          key: vars[1].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TASK_ID, field: 'schedule' },
          name: 'Schedule',
          path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
          type: 'dict',
          key: vars[2].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TASK_ID, field: 'assignees' },
          name: 'Assignees',
          path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
          type: 'list',
          key: vars[3].key,
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TASK_ID, field: 'history' },
          name: 'History',
          path: ['Recurring tasks: Cat Care', 'Clean cat bowl'],
          type: 'list',
          key: vars[4].key,
        },
      ],
    }

    const analyzeOnPage = (draft: ReturnType<typeof compileFlowToRules>) => {
      const auto = automationFromRulesDraft(draft)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(auto), DOC, DOC),
      ) as Record<string, AutomationHandle>
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(auto),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
        ),
      ) as AutomationReport
    }

    const g = createEmptyFlowGraph('recurring-manage', 'rules')
    g.name = 'Manage recurring tasks'
    const trig = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, block: RECURRING_ID },
            event: 'task_completed',
          },
        ],
      }),
    )
    const recurringRef = must(
      addNode(trig.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: RECURRING_ID } },
        values,
      }),
    )
    const recurringPorts = computeNodePorts(
      recurringRef.graph.nodes[recurringRef.nodeId],
      recurringRef.graph,
      values,
    )
    expect(
      recurringPorts.some((p) => p.side === 'in' && p.id === 'append'),
    ).toBe(true)
    expect(recurringPorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(
      false,
    )

    const titleRef = must(
      addNode(recurringRef.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: TASK_ID, field: 'title' },
        },
        values,
      }),
    )
    const titlePorts = computeNodePorts(
      titleRef.graph.nodes[titleRef.nodeId],
      titleRef.graph,
      values,
    )
    expect(titlePorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(true)
    expect(titlePorts.some((p) => p.side === 'in' && p.id === 'append')).toBe(
      false,
    )

    const assigneesRef = must(
      addNode(titleRef.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: TASK_ID, field: 'assignees' },
        },
        values,
      }),
    )
    const assigneesPorts = computeNodePorts(
      assigneesRef.graph.nodes[assigneesRef.nodeId],
      assigneesRef.graph,
      values,
    )
    expect(assigneesPorts.some((p) => p.side === 'in' && p.id === 'set')).toBe(
      true,
    )
    expect(
      assigneesPorts.some((p) => p.side === 'in' && p.id === 'append'),
    ).toBe(true)

    const historyRef = must(
      addNode(assigneesRef.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: TASK_ID, field: 'history' },
        },
        values,
      }),
    )
    const historyPorts = computeNodePorts(
      historyRef.graph.nodes[historyRef.nodeId],
      historyRef.graph,
      values,
    )
    expect(historyPorts.map((p) => p.id)).toEqual(['out'])

    const newTitle = must(
      addNode(historyRef.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'Refill treats' },
      }),
    )
    const editedTitle = must(
      addNode(newTitle.graph, 'value_source', {
        value: {
          kind: 'literal',
          valueType: 'string',
          value: 'Clean cat bowls',
        },
      }),
    )
    let wired = must(
      connectPorts(
        editedTitle.graph,
        trig.nodeId,
        'out',
        recurringRef.nodeId,
        'gate',
        values,
      ),
    )
    wired = must(
      connectPorts(
        wired,
        newTitle.nodeId,
        'out',
        recurringRef.nodeId,
        'append',
        values,
      ),
    )
    wired = must(
      connectPorts(
        wired,
        recurringRef.nodeId,
        'then',
        titleRef.nodeId,
        'gate',
        values,
      ),
    )
    wired = must(
      connectPorts(
        wired,
        editedTitle.nodeId,
        'out',
        titleRef.nodeId,
        'set',
        values,
      ),
    )

    const compiled = compileFlowToRules(wired, values)
    const report = analyzeOnPage(compiled)
    expect(report.problems).toEqual([])

    const boolDropTitles = droppableStepsForPort(
      trig.graph,
      trig.nodeId,
      'out',
      'out',
      values,
    ).map((s) => s.title)
    expect(boolDropTitles).toContain('Add to #Recurring tasks: Cat Care')
    expect(boolDropTitles).toContain('Set #Clean cat bowl › Title')
    expect(boolDropTitles).toContain('Set #Clean cat bowl › Schedule')
    expect(boolDropTitles).toContain('Set / Add to #Clean cat bowl › Assignees')
    expect(boolDropTitles.some((t) => t.includes('History'))).toBe(false)

    expect(
      isTypeCompatible({ type: 'string' }, RECURRING_TASK_APPEND_RECORD_TYPE),
    ).toBe(true)
    expect(
      isTypeCompatible(
        {
          type: 'record',
          fields: {
            title: { type: 'string' },
            schedule: { type: 'string' },
            rotate_after: { type: 'integer' },
          },
        },
        RECURRING_TASK_APPEND_RECORD_TYPE,
      ),
    ).toBe(true)
    expect(
      isTypeCompatible(
        { type: 'record', fields: { rotate_after: { type: 'integer' } } },
        RECURRING_TASK_APPEND_RECORD_TYPE,
      ),
    ).toBe(false)
    expect(
      isTypeCompatible({ type: 'string' }, RECURRING_TASK_SCHEDULE_RECORD_TYPE),
    ).toBe(true)
    expect(
      isTypeCompatible({ type: 'dict' }, RECURRING_TASK_SCHEDULE_RECORD_TYPE),
    ).toBe(true)
  })

  it('compiles, analyzes, and runs multi-wired T and [T] inputs on Notify.recipient and Set [T] gates via WASM', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    const USER_A = '0190a000-0000-7000-8000-00000000a001'
    const USER_B = '0190a000-0000-7000-8000-00000000a002'
    const USER_C = '0190a000-0000-7000-8000-00000000a003'
    const USER_D = '0190a000-0000-7000-8000-00000000a004'
    const USER_E = '0190a000-0000-7000-8000-00000000a005'
    const USER_F = '0190a000-0000-7000-8000-00000000a006'
    writePageProperty(page, DOC, 'Status', {
      type: 'string',
      value: 'Draft',
    })
    writePageProperty(page, DOC, 'Owner', {
      type: 'user',
      value: { $user: USER_A },
    })
    writePageProperty(page, DOC, 'Reviewers', {
      type: 'list',
      item_type: 'user',
      value: [{ $user: USER_B }],
    })
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['init'],
    })

    const props = propertiesById(page)
    const idOf = (name: string) => must(props.find((p) => p.name === name)?.id)
    const statusId = idOf('Status')
    const ownerId = idOf('Owner')
    const reviewersId = idOf('Reviewers')
    const tagsId = idOf('Tags')

    const vars: PageVariable[] = []
    const vals: Array<ExpressionValues['values'][number]> = []
    const register = (
      id: string,
      name: string,
      type: 'string' | 'user' | 'list',
      itemType?: 'string' | 'user',
    ) => {
      const handle: AutomationHandle = {
        kind: 'property',
        name,
        type,
        ...(itemType ? { item_type: itemType } : {}),
        source: { kind: 'property', label: name },
      }
      const key = variableKey(handle)
      vars.push({
        key,
        label: name,
        description: `Page property · ${type}`,
        path: ['Properties'],
        name,
        handle,
      })
      vals.push({
        node: 'value',
        key,
        name,
        path: ['Properties'],
        type,
        attrs: { doc: DOC, property: id },
      })
    }
    register(statusId, 'Status', 'string')
    register(ownerId, 'Owner', 'user')
    register(reviewersId, 'Reviewers', 'list', 'user')
    register(tagsId, 'Tags', 'list', 'string')
    const values: ExpressionValues = {
      variables: vars,
      values: vals,
      columns: [],
    }

    const analyzeOnPage = (draft: RulesDraft): AutomationReport => {
      const stored = automationFromRulesDraft(draft)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(stored), DOC, DOC),
      ) as Record<string, AutomationHandle>
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(stored),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
          '[]',
        ),
      ) as AutomationReport
    }

    let g = createEmptyFlowGraph('multi-recipients', 'rules')
    g.name = 'Multi recipients'
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: statusId },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const notify = must(addNode(g, 'notify', { afterNodeId: 'n1', values }))
    g = updateNode(
      notify.graph,
      notify.nodeId,
      (n) =>
        n.kind === 'notify'
          ? {
              ...n,
              title: {
                kind: 'literal',
                valueType: 'string',
                value: 'Multi recipient alert',
              },
            }
          : n,
      values,
    )
    g = must(
      spawnValueForPort(
        g,
        notify.nodeId,
        'recipient',
        { kind: 'page_value', attrs: { doc: DOC, property: reviewersId } },
        undefined,
        values,
      ),
    ).graph
    g = must(
      spawnValueForPort(
        g,
        notify.nodeId,
        'recipient',
        { kind: 'page_value', attrs: { doc: DOC, property: ownerId } },
        undefined,
        values,
      ),
    ).graph
    for (const uid of [USER_C, USER_D, USER_E, USER_F]) {
      g = must(
        spawnConstantForPort(
          g,
          notify.nodeId,
          'recipient',
          { kind: 'literal', valueType: 'user', value: uid },
          { values },
        ),
      ).graph
    }
    const setTags = must(
      addNode(g, 'set', { afterNodeId: notify.nodeId, values }),
    )
    g = must(
      spawnValueForPort(
        setTags.graph,
        setTags.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: tagsId } },
        undefined,
        values,
      ),
    ).graph
    g = must(
      spawnConstantForPort(
        g,
        setTags.nodeId,
        'value',
        { kind: 'literal', valueType: 'string', value: 'one' },
        { values },
      ),
    ).graph
    g = must(
      spawnConstantForPort(
        g,
        setTags.nodeId,
        'value',
        { kind: 'literal', valueType: 'string', value: 'two' },
        { values },
      ),
    ).graph

    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    expect(analyzeOnPage(compiled).problems).toEqual([])

    const saved = automationFromRulesDraft(compiled)
    const roundTripped = deserializeFlowGraph(
      must(serializeFlowGraph(g)),
      g.id,
      g.name,
      g.enabled,
    )
    expect(roundTripped?.edges.filter((e) => e.toPortId === 'recipient')).toHaveLength(6)

    page.setAutomation('multi-recipients', JSON.stringify(saved))
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Ready' })
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      result: 'rules',
      notifications: [
        {
          title: 'Multi recipient alert',
          recipients: [USER_B, USER_A, USER_C, USER_D, USER_E, USER_F],
        },
      ],
    })
    const updatedTags = propertiesById(page).find((p) => p.id === tagsId)?.value
    expect(updatedTags).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['one', 'two'],
    })
  })

  it('compiles, analyzes, and runs Notify with call to action and static or wired reference links via WASM', () => {
    const TARGET_DOC = '0190a000-0000-7000-8000-000000000901'
    const RELATED_DOC = '0190a000-0000-7000-8000-000000000902'
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Draft' })
    writePageProperty(page, DOC, 'Related', {
      type: 'reference',
      value: { $ref: RELATED_DOC },
    })
    const props = propertiesById(page)
    const statusId = props.find((p) => p.name === 'Status')!.id
    const relatedId = props.find((p) => p.name === 'Related')!.id

    const vars: PageVariable[] = []
    const vals: ExpressionValues['values'][number][] = []
    const register = (id: string, name: string, type: 'string' | 'reference') => {
      const handle: AutomationHandle = {
        kind: 'property',
        name,
        type,
        source: { kind: 'property', label: name },
      }
      const key = variableKey(handle)
      vars.push({
        key,
        label: name,
        description: `Page property · ${type}`,
        path: ['Properties'],
        name,
        handle,
      })
      vals.push({
        node: 'value',
        key,
        name,
        path: ['Properties'],
        type,
        attrs: { doc: DOC, property: id },
      })
    }
    register(statusId, 'Status', 'string')
    register(relatedId, 'Related', 'reference')
    const values: ExpressionValues = {
      variables: vars,
      values: vals,
      columns: [],
    }

    let g = createEmptyFlowGraph('notify-cta-links', 'rules')
    g.name = 'Notify CTA & Links'
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: statusId },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const notifyStatic = must(addNode(g, 'notify', { afterNodeId: 'n1', values }))
    g = updateNode(
      notifyStatic.graph,
      notifyStatic.nodeId,
      (n) =>
        n.kind === 'notify'
          ? {
              ...n,
              title: { kind: 'literal', valueType: 'string', value: 'Static jump' },
              actionLabel: {
                kind: 'literal',
                valueType: 'string',
                value: 'Open section',
              },
              linkTarget: {
                $ref: TARGET_DOC,
                section: 'sec-77',
                property: 'Budget',
              },
            }
          : n,
      values,
    )
    const notifyDynamic = must(
      addNode(g, 'notify', { afterNodeId: notifyStatic.nodeId, values }),
    )
    g = updateNode(
      notifyDynamic.graph,
      notifyDynamic.nodeId,
      (n) =>
        n.kind === 'notify'
          ? {
              ...n,
              title: {
                kind: 'literal',
                valueType: 'string',
                value: 'Dynamic jump',
              },
              actionLabel: {
                kind: 'literal',
                valueType: 'string',
                value: 'View related page',
              },
            }
          : n,
      values,
    )
    g = must(
      spawnValueForPort(
        g,
        notifyDynamic.nodeId,
        'link',
        { kind: 'page_value', attrs: { doc: DOC, property: relatedId } },
        undefined,
        values,
      ),
    ).graph

    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    const saved = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(saved), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(saved),
        DOC,
        JSON.stringify(handles),
        JSON.stringify(automationLabels(handles)),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])

    const roundTripped = deserializeFlowGraph(
      must(serializeFlowGraph(g)),
      g.id,
      g.name,
      g.enabled,
    )
    const rtStatic = roundTripped?.nodes[notifyStatic.nodeId]
    expect(rtStatic?.kind === 'notify' ? rtStatic.linkTarget : null).toEqual({
      $ref: TARGET_DOC,
      section: 'sec-77',
      property: 'Budget',
    })

    page.setAutomation('notify-cta-links', JSON.stringify(saved))
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Done' })
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      result: 'rules',
      notifications: [
        {
          title: 'Static jump',
          action_label: 'Open section',
          document_id: TARGET_DOC,
          block_id: 'sec-77',
          property: 'Budget',
        },
        {
          title: 'Dynamic jump',
          action_label: 'View related page',
          document_id: RELATED_DOC,
        },
      ],
    })
  })

  it('types group references as [User], rejects singular User ports, and expands group members via WASM', () => {
    const ALICE = '0190a000-0000-7000-8000-00000000b001'
    const BOB = '0190a000-0000-7000-8000-00000000b002'
    const CAROL = '0190a000-0000-7000-8000-00000000b003'
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Open' })
    writePageProperty(page, DOC, 'Owner', {
      type: 'user',
      value: { $user: ALICE },
    })
    writePageProperty(page, DOC, 'Reviewers', {
      type: 'list',
      item_type: 'user',
      value: [],
    })
    const props = propertiesById(page)
    const idOf = (name: string) => must(props.find((p) => p.name === name)?.id)
    const statusId = idOf('Status')
    const ownerId = idOf('Owner')
    const reviewersId = idOf('Reviewers')

    const vars: PageVariable[] = []
    const vals: Array<ExpressionValues['values'][number]> = []
    const register = (
      id: string,
      name: string,
      type: 'string' | 'user' | 'list',
      itemType?: 'user',
    ) => {
      const handle: AutomationHandle = {
        kind: 'property',
        name,
        type,
        ...(itemType ? { item_type: itemType } : {}),
        source: { kind: 'property', label: name },
      }
      const key = variableKey(handle)
      vars.push({
        key,
        label: name,
        description: `Page property · ${type}`,
        path: ['Properties'],
        name,
        handle,
      })
      vals.push({
        node: 'value',
        key,
        name,
        path: ['Properties'],
        type,
        attrs: { doc: DOC, property: id },
      })
    }
    register(statusId, 'Status', 'string')
    register(ownerId, 'Owner', 'user')
    register(reviewersId, 'Reviewers', 'list', 'user')
    const values: ExpressionValues = {
      variables: vars,
      values: vals,
      columns: [],
    }

    let g = createEmptyFlowGraph('group-user-list', 'rules')
    g.name = 'Group user list'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusId },
                event: 'changed',
              },
            ],
          }
        : n,
    )

    const groupVal = must(addNode(g, 'value_source', { values }))
    g = updateNode(
      groupVal.graph,
      groupVal.nodeId,
      (n) =>
        n.kind === 'value_source'
          ? {
              ...n,
              value: { kind: 'literal', valueType: 'group', value: 'engineering' },
            }
          : n,
      values,
    )
    const carolVal = must(addNode(g, 'value_source', { values }))
    g = updateNode(
      carolVal.graph,
      carolVal.nodeId,
      (n) =>
        n.kind === 'value_source'
          ? {
              ...n,
              value: { kind: 'literal', valueType: 'user', value: CAROL },
            }
          : n,
      values,
    )

    const notify = must(addNode(g, 'notify', { afterNodeId: 'n1', values }))
    g = updateNode(
      notify.graph,
      notify.nodeId,
      (n) =>
        n.kind === 'notify'
          ? {
              ...n,
              title: { kind: 'literal', valueType: 'string', value: 'Group ping' },
            }
          : n,
      values,
    )
    const setReviewers = must(
      addNode(g, 'set', { afterNodeId: notify.nodeId, values }),
    )
    g = updateNode(
      setReviewers.graph,
      setReviewers.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: reviewersId },
            }
          : n,
      values,
    )
    const setOwner = must(addNode(g, 'set', { values }))
    g = updateNode(
      setOwner.graph,
      setOwner.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: ownerId },
            }
          : n,
      values,
    )

    expect(
      canConnectPorts(
        g,
        groupVal.nodeId,
        'out',
        setOwner.nodeId,
        'value',
        values,
        null,
      ).ok,
    ).toBe(false)
    expect(
      canConnectPorts(
        g,
        groupVal.nodeId,
        'out',
        setReviewers.nodeId,
        'value',
        values,
        null,
      ).ok,
    ).toBe(true)
    expect(
      canConnectPorts(
        g,
        groupVal.nodeId,
        'out',
        notify.nodeId,
        'recipient',
        values,
        null,
      ).ok,
    ).toBe(true)

    const { [setOwner.nodeId]: _drop, ...keptNodes } = g.nodes
    g = { ...g, nodes: keptNodes }

    const connectOrThrow = (
      fromNode: string,
      fromPort: string,
      toNode: string,
      toPort: string,
    ) => {
      const check = canConnectPorts(
        g,
        fromNode,
        fromPort,
        toNode,
        toPort,
        values,
        null,
      )
      expect(check.ok, check.ok ? '' : check.reason).toBe(true)
      g = connectPorts(g, fromNode, fromPort, toNode, toPort, values, null)
    }
    connectOrThrow(groupVal.nodeId, 'out', notify.nodeId, 'recipient')
    connectOrThrow(carolVal.nodeId, 'out', notify.nodeId, 'recipient')
    connectOrThrow(groupVal.nodeId, 'out', setReviewers.nodeId, 'value')

    const compiled = compileFlowToRules(g, values)
    assertAllDraftXmlCanonical(compiled)
    const saved = automationFromRulesDraft(compiled)
    const handles = JSON.parse(
      page.automationHandles(JSON.stringify(saved), DOC, DOC),
    ) as Record<string, AutomationHandle>
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(saved),
        DOC,
        JSON.stringify(handles),
        JSON.stringify(automationLabels(handles)),
        '[]',
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])

    const roundTripped = deserializeFlowGraph(
      must(serializeFlowGraph(g)),
      g.id,
      g.name,
      g.enabled,
    )
    const rtGroup = roundTripped?.nodes[groupVal.nodeId]
    expect(rtGroup?.kind === 'value_source' ? rtGroup.value : null).toEqual({
      kind: 'literal',
      valueType: 'group',
      value: 'engineering',
    })

    page.setAutomationGroups(JSON.stringify({ engineering: [ALICE, BOB] }))
    page.setAutomation('group-user-list', JSON.stringify(saved))
    page.takeAutomationRuns()
    writePageProperty(page, DOC, 'Status', { type: 'string', value: 'Ready' })
    const runs = parseAutomationRuns(page.takeAutomationRuns())
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      result: 'rules',
      notifications: [
        {
          title: 'Group ping',
          recipients: [ALICE, BOB, CAROL],
        },
      ],
    })
    const updatedReviewers = propertiesById(page).find(
      (p) => p.id === reviewersId,
    )?.value
    expect(updatedReviewers).toEqual({
      type: 'list',
      item_type: 'user',
      value: [{ $user: ALICE }, { $user: BOB }],
    })
  })

  it('merges multiple T wires from different causal chain depths like a merge block and rejects loops', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Status', { type: 'string', value: '  Alpha  ' })
    writePageProperty(page, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: [],
    })
    writePageProperty(page, DOC, 'Archive', {
      type: 'list',
      item_type: 'string',
      value: [],
    })
    const props = propertiesById(page)
    const statusId = must(props.find((p) => p.name === 'Status')).id
    const tagsId = must(props.find((p) => p.name === 'Tags')).id
    const archiveId = must(props.find((p) => p.name === 'Archive')).id
    const vars: PageVariable[] = []
    const vals: Array<ExpressionValues['values'][number]> = []
    const register = (
      id: string,
      name: string,
      type: 'string' | 'list',
      itemType?: 'string',
    ) => {
      const handle: AutomationHandle = {
        kind: 'property',
        name,
        type,
        ...(itemType ? { item_type: itemType } : {}),
        source: { kind: 'property', label: name },
      }
      const key = variableKey(handle)
      vars.push({
        key,
        label: name,
        description: `Page property · ${type}`,
        path: ['Properties'],
        name,
        handle,
      })
      vals.push({
        node: 'value',
        key,
        name,
        path: ['Properties'],
        type,
        attrs: { doc: DOC, property: id },
      })
    }
    register(statusId, 'Status', 'string')
    register(tagsId, 'Tags', 'list', 'string')
    register(archiveId, 'Archive', 'list', 'string')
    const values: ExpressionValues = {
      variables: vars,
      values: vals,
      columns: [],
    }

    const analyzeAndRun = (g: FlowGraph, nextStatus: string) => {
      expect(graphProblems(g, values)).toEqual([])
      const compiled = compileFlowToRules(g, values)
      assertAllDraftXmlCanonical(compiled)
      const saved = automationFromRulesDraft(compiled)
      const handles = JSON.parse(
        page.automationHandles(JSON.stringify(saved), DOC, DOC),
      ) as Record<string, AutomationHandle>
      const report = JSON.parse(
        analyzeAutomation(
          JSON.stringify(saved),
          DOC,
          JSON.stringify(handles),
          JSON.stringify(automationLabels(handles)),
          '[]',
        ),
      ) as AutomationReport
      expect(report.problems).toEqual([])
      page.setAutomation(g.id, JSON.stringify(saved))
      page.takeAutomationRuns()
      writePageProperty(page, DOC, 'Status', {
        type: 'string',
        value: nextStatus,
      })
      const runs = parseAutomationRuns(page.takeAutomationRuns())
      page.removeAutomation(g.id)
      return { compiled, runs }
    }

    let forked = createEmptyFlowGraph('multi-depth-fork-merge', 'rules')
    forked.name = 'Forked multi-depth merge'
    forked = updateNode(forked, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: statusId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const vStatus = must(
      addNode(forked, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: statusId } },
        values,
      }),
    )
    const constZero = must(
      addNode(vStatus.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'depth0' },
        values,
      }),
    )
    const d1 = must(
      addNode(constZero.graph, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const d2a = must(
      addNode(d1.graph, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const d2b = must(
      addNode(d2a.graph, 'string_op', {
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const d3a = must(
      addNode(d2b.graph, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const d3b = must(
      addNode(d3a.graph, 'string_op', {
        transformConfig: {
          kind: 'string_op',
          op: 'lower',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const d3c = must(
      addNode(d3b.graph, 'string_op', {
        transformConfig: {
          kind: 'string_op',
          op: 'trim',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const setTags = must(
      addNode(d3c.graph, 'set', {
        values,
      }),
    )
    forked = updateNode(setTags.graph, setTags.nodeId, (n) =>
      n.kind === 'set' ? { ...n, target: { doc: DOC, property: tagsId } } : n,
    )
    forked = connectPorts(forked, vStatus.nodeId, 'out', d1.nodeId, 'input', values)
    forked = connectPorts(forked, vStatus.nodeId, 'out', d2a.nodeId, 'input', values)
    forked = connectPorts(forked, d2a.nodeId, 'out', d2b.nodeId, 'input', values)
    forked = connectPorts(forked, vStatus.nodeId, 'out', d3a.nodeId, 'input', values)
    forked = connectPorts(forked, d3a.nodeId, 'out', d3b.nodeId, 'input', values)
    forked = connectPorts(forked, d3b.nodeId, 'out', d3c.nodeId, 'input', values)
    forked = connectPorts(forked, constZero.nodeId, 'out', setTags.nodeId, 'value', values)
    forked = connectPorts(forked, d1.nodeId, 'out', setTags.nodeId, 'value', values)
    forked = connectPorts(forked, d2b.nodeId, 'out', setTags.nodeId, 'value', values)
    forked = connectPorts(forked, d3c.nodeId, 'out', setTags.nodeId, 'value', values)

    expect(
      canConnectPorts(forked, setTags.nodeId, 'then', d1.nodeId, 'gate', values).ok,
    ).toBe(false)
    expect(
      canConnectPorts(forked, setTags.nodeId, 'then', d3a.nodeId, 'gate', values).ok,
    ).toBe(false)
    expect(
      canConnectPorts(forked, d3c.nodeId, 'out', d3a.nodeId, 'input', values).ok,
    ).toBe(false)
    expect(
      canConnectPorts(forked, d2b.nodeId, 'then', d2a.nodeId, 'gate', values).ok,
    ).toBe(false)

    const forkedRes = analyzeAndRun(forked, '  Beta  ')
    expect(forkedRes.compiled.functions ?? []).toEqual([])
    expect(forkedRes.runs).toHaveLength(1)
    expect(
      propertiesById(page).find((p) => p.id === tagsId)?.value,
    ).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['depth0', 'Beta', 'BETA', 'beta'],
    })

    for (const shallowFirst of [true, false]) {
      let sameChain = createEmptyFlowGraph(
        shallowFirst ? 'same-chain-shallow-first' : 'same-chain-deep-first',
        'rules',
      )
      sameChain.name = 'Same causal chain multi-depth'
      sameChain = updateNode(sameChain, 'n1', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: statusId },
                  event: 'changed',
                },
              ],
            }
          : n,
      )
      const sVal = must(
        addNode(sameChain, 'value_source', {
          ref: { kind: 'page_value', attrs: { doc: DOC, property: statusId } },
          values,
        }),
      )
      const c1 = must(
        addNode(sVal.graph, 'string_op', {
          afterNodeId: 'n1',
          transformConfig: {
            kind: 'string_op',
            op: 'trim',
            input: { kind: 'empty' },
          },
          values,
        }),
      )
      const c2 = must(
        addNode(c1.graph, 'string_op', {
          transformConfig: {
            kind: 'string_op',
            op: 'upper',
            input: { kind: 'empty' },
          },
          values,
        }),
      )
      const c3 = must(
        addNode(c2.graph, 'string_op', {
          transformConfig: {
            kind: 'string_op',
            op: 'lower',
            input: { kind: 'empty' },
          },
          values,
        }),
      )
      const setArchive = must(addNode(c3.graph, 'set', { values }))
      sameChain = updateNode(setArchive.graph, setArchive.nodeId, (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: archiveId } }
          : n,
      )
      sameChain = connectPorts(sameChain, sVal.nodeId, 'out', c1.nodeId, 'input', values)
      sameChain = connectPorts(sameChain, c1.nodeId, 'out', c2.nodeId, 'input', values)
      sameChain = connectPorts(sameChain, c2.nodeId, 'out', c3.nodeId, 'input', values)
      if (shallowFirst) {
        sameChain = connectPorts(sameChain, c1.nodeId, 'out', setArchive.nodeId, 'value', values)
        sameChain = connectPorts(sameChain, c3.nodeId, 'out', setArchive.nodeId, 'value', values)
      } else {
        sameChain = connectPorts(sameChain, c3.nodeId, 'out', setArchive.nodeId, 'value', values)
        sameChain = connectPorts(sameChain, c1.nodeId, 'out', setArchive.nodeId, 'value', values)
      }

      expect(
        canConnectPorts(sameChain, setArchive.nodeId, 'then', c1.nodeId, 'gate', values).ok,
      ).toBe(false)
      expect(
        canConnectPorts(sameChain, setArchive.nodeId, 'then', c2.nodeId, 'gate', values).ok,
      ).toBe(false)
      expect(
        canConnectPorts(sameChain, setArchive.nodeId, 'then', c3.nodeId, 'gate', values).ok,
      ).toBe(false)

      const res = analyzeAndRun(
        sameChain,
        shallowFirst ? '  Delta  ' : '  Delta ',
      )
      expect(res.compiled.functions ?? []).toEqual([])
      expect(res.runs).toHaveLength(1)
      expect(
        propertiesById(page).find((p) => p.id === archiveId)?.value,
      ).toEqual({
        type: 'list',
        item_type: 'string',
        value: shallowFirst ? ['Delta', 'delta'] : ['delta', 'Delta'],
      })
    }

    let multiTransform = createEmptyFlowGraph('multi-t-loop-guard', 'rules')
    const arrA = must(
      addNode(multiTransform, 'object_transform', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'item',
          mode: 'object',
          fields: [
            {
              id: 'f1',
              key: 'tags',
              value: { kind: 'empty' },
            },
          ],
        },
        values,
      }),
    )
    const txMid = must(
      addNode(arrA.graph, 'object_transform', {
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'item',
          mode: 'extract',
          extractField: 'tags',
          fields: [],
        },
        values,
      }),
    )
    multiTransform = connectPorts(
      txMid.graph,
      arrA.nodeId,
      'out',
      txMid.nodeId,
      'source',
      values,
    )
    const selfLoop = canConnectPorts(
      multiTransform,
      arrA.nodeId,
      'out',
      arrA.nodeId,
      'field:f1',
      values,
    )
    expect(selfLoop.ok).toBe(false)
    const backLoop = canConnectPorts(
      multiTransform,
      txMid.nodeId,
      'out',
      arrA.nodeId,
      'field:f1',
      values,
    )
    expect(backLoop.ok).toBe(false)
    if (!backLoop.ok) {
      expect(backLoop.reason).toBe('Connection would create a cycle')
    }
  })
})
