// DR-0076 (FR-AUTO-229, FR-AUTO-230, FR-AUTO-231, FR-AUTO-233, FR-AUTO-234, FR-AUTO-236):
// Flow Data-Graph v2 IR, Value Source blocks, atomic Condition blocks,
// AND/OR/NOT Logic Gates, Postman-Flows named ports & layered auto-layout,
// bidirectional type-constrained wire insertion, shared-vs-exclusive
// multi-trigger branch gating, pure graph mutations, and diagnostic mapping.
import { describe, expect, it } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import type { AutomationProblem, PageVariable } from './automations'
import {
  addConditionToLane,
  addLane,
  addNodeToLane,
  addTriggerBranch,
  addTriggerToBranch,
  addValueSourceNode,
  aggregateOpsForType,
  availableDataPills,
  canAddNodeKind,
  canConnectPorts,
  changeOfsForParts,
  combineWithGate,
  connectNodes,
  connectPorts,
  convertFormulaToRules,
  createEmptyFlowGraph,
  disconnectEdge,
  graphProblems,
  insertableStepsBetween,
  insertableStepsForTypes,
  insertBridgeConditionBetween,
  insertStepOnEdge,
  isLoopReadOnly,
  isSharedTriggerBranch,
  isTypeCompatible,
  MAX_RULES,
  mapProblemsToNodes,
  mathOpsForType,
  moveActionNode,
  moveLane,
  nodeSummary,
  operatorsForType,
  reachingTriggers,
  removeLane,
  removeNode,
  setLogicGateOp,
  setNodePosition,
  stringOpsForType,
  tidyFlowLayout,
  triggerEventsForParts,
  updateNode,
  valuePartsOf,
  valueSourceNodeId,
  visibleFlowProblems,
} from './flowGraph'
import {
  computeFlowLayout,
  cubicBezierPath,
  GATE_NODE_WIDTH,
  NODE_HEIGHT,
  NODE_WIDTH,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowLayout'
import { MAX_UI_NODES, sanitizeFlowUi } from './rulesDraft'

const DOC = '0190a000-0000-7000-8000-000000000001'
const PROP_STATUS = '0190a000-0000-7000-8000-000000000010'
const PROP_TOTAL = '0190a000-0000-7000-8000-000000000011'
const PROP_TAGS = '0190a000-0000-7000-8000-000000000012'
const PROP_CONFIDENCE = '0190a000-0000-7000-8000-000000000013'
const PROP_DUE = '0190a000-0000-7000-8000-000000000014'
const PROP_TITLE = '0190a000-0000-7000-8000-000000000015'
const PROP_COUNT = '0190a000-0000-7000-8000-000000000016'
const TABLE_EXPENSES = '0190a000-0000-7000-8000-00000000b001'
const COL_AMOUNT = '0190a000-0000-7000-8000-00000000c001'
const COL_CATEGORY = '0190a000-0000-7000-8000-00000000c002'
const CHECKLIST_TASKS = '0190a000-0000-7000-8000-00000000b002'

function must<T>(value: T | null | undefined): T {
  expect(value).not.toBeNull()
  expect(value).not.toBeUndefined()
  return value as T
}

function sampleValues(): ExpressionValues {
  const statusVar: PageVariable = {
    key: 'prop:status',
    label: 'Status',
    description: 'Page property · text',
    path: ['Properties'],
    name: 'Status',
    handle: {
      kind: 'property',
      name: 'Status',
      type: 'string',
      source: { kind: 'property', label: 'Status' },
    },
  }
  const titleVar: PageVariable = {
    key: 'prop:title',
    label: 'Title',
    description: 'Page property · text',
    path: ['Properties'],
    name: 'Title',
    handle: {
      kind: 'property',
      name: 'Title',
      type: 'string',
      source: { kind: 'property', label: 'Title' },
    },
  }
  const totalVar: PageVariable = {
    key: 'prop:total',
    label: 'Total',
    description: 'Page property · number',
    path: ['Properties'],
    name: 'Total',
    handle: {
      kind: 'property',
      name: 'Total',
      type: 'float',
      source: { kind: 'property', label: 'Total' },
    },
  }
  const confidenceVar: PageVariable = {
    key: 'prop:confidence',
    label: 'Confidence',
    description: 'Page property · whole number',
    path: ['Properties'],
    name: 'Confidence',
    handle: {
      kind: 'property',
      name: 'Confidence',
      type: 'integer',
      source: { kind: 'property', label: 'Confidence' },
    },
  }
  const countVar: PageVariable = {
    key: 'prop:count',
    label: 'Count',
    description: 'Page property · whole number',
    path: ['Properties'],
    name: 'Count',
    handle: {
      kind: 'property',
      name: 'Count',
      type: 'integer',
      source: { kind: 'property', label: 'Count' },
    },
  }
  const dueVar: PageVariable = {
    key: 'prop:due',
    label: 'Due',
    description: 'Page property · date',
    path: ['Properties'],
    name: 'Due',
    handle: {
      kind: 'property',
      name: 'Due',
      type: 'date',
      source: { kind: 'property', label: 'Due' },
    },
  }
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
  const expensesVar: PageVariable = {
    key: `list=${TABLE_EXPENSES}`,
    label: 'Expenses',
    description: 'Table',
    path: ['Tables'],
    name: 'Expenses',
    place: { block: TABLE_EXPENSES },
    handle: {
      kind: 'list',
      block: TABLE_EXPENSES,
      in_page: true,
      fields: {
        [`v_col_${COL_AMOUNT.replaceAll('-', '_')}`]: {
          name: COL_AMOUNT,
          type: 'float',
        },
        [`v_col_${COL_CATEGORY.replaceAll('-', '_')}`]: {
          name: COL_CATEGORY,
          type: 'string',
        },
      },
      source: {
        kind: 'table',
        label: 'Expenses',
        fields: {
          [`v_col_${COL_AMOUNT.replaceAll('-', '_')}`]: 'Amount',
          [`v_col_${COL_CATEGORY.replaceAll('-', '_')}`]: 'Category',
        },
        columns: {
          [`v_col_${COL_AMOUNT.replaceAll('-', '_')}`]: COL_AMOUNT,
          [`v_col_${COL_CATEGORY.replaceAll('-', '_')}`]: COL_CATEGORY,
        },
      },
    },
  }
  const tasksVar: PageVariable = {
    key: `list=${CHECKLIST_TASKS}`,
    label: 'Tasks',
    description: 'Checklist',
    path: ['Checklists'],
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
        fields: { checked: 'checked', label: 'label' },
      },
    },
  }
  return {
    variables: [
      statusVar,
      titleVar,
      totalVar,
      confidenceVar,
      countVar,
      dueVar,
      tagsVar,
      expensesVar,
      tasksVar,
    ],
    values: [
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_STATUS },
        name: 'Status',
        path: ['Properties'],
        type: 'string',
        key: statusVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_TITLE },
        name: 'Title',
        path: ['Properties'],
        type: 'string',
        key: titleVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_TOTAL },
        name: 'Total',
        path: ['Properties'],
        type: 'float',
        key: totalVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_CONFIDENCE },
        name: 'Confidence',
        path: ['Properties'],
        type: 'integer',
        key: confidenceVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_COUNT },
        name: 'Count',
        path: ['Properties'],
        type: 'integer',
        key: countVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_DUE },
        name: 'Due',
        path: ['Properties'],
        type: 'date',
        key: dueVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_TAGS },
        name: 'Tags',
        path: ['Properties'],
        type: 'list',
        key: tagsVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES },
        name: 'Expenses',
        path: ['Tables'],
        type: 'table',
        key: expensesVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: CHECKLIST_TASKS },
        name: 'Tasks',
        path: ['Checklists'],
        type: 'checklist',
        key: tasksVar.key,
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
}

const SAMPLE_CATALOG: PluginCatalog = {
  plugins: [
    {
      alias: 'slack',
      name: 'Slack',
      functions: [
        {
          name: 'post',
          wit_name: 'post',
          kind: 'command',
          about: 'Send a Slack message',
          params: [
            { name: 'channel', type: { type: 'string' } },
            { name: 'text', type: { type: 'string' } },
          ],
          returns: {
            type: 'record',
            fields: {
              ts: { type: 'string' },
              ok: { type: 'boolean' },
            },
          },
        },
      ],
    },
  ],
}

describe('flowGraph type-safe catalogs and invariants (FR-AUTO-229, FR-AUTO-230, FR-AUTO-236)', () => {
  it('filters condition operators strictly by operand type and excludes is_empty/is_set from non-emptyable types', () => {
    expect(operatorsForType({ type: 'boolean' }).map((o) => o.id)).toEqual([
      'is_true',
      'is_false',
    ])
    for (const nonEmptyable of [
      { type: 'integer' as const },
      { type: 'float' as const },
      { type: 'duration' as const },
      { type: 'boolean' as const },
      { type: 'time' as const },
      { type: 'user' as const },
      { type: 'reference' as const },
    ]) {
      const ids = operatorsForType(nonEmptyable).map((o) => o.id)
      expect(ids, `${nonEmptyable.type} must not have is_empty`).not.toContain(
        'is_empty',
      )
      expect(ids, `${nonEmptyable.type} must not have is_set`).not.toContain(
        'is_set',
      )
    }

    expect(operatorsForType({ type: 'float' }).map((o) => o.id)).toContain(
      'gte',
    )
    expect(operatorsForType({ type: 'float' }).map((o) => o.id)).not.toContain(
      'contains',
    )
    expect(operatorsForType({ type: 'string' }).map((o) => o.id)).toEqual(
      expect.arrayContaining(['starts_with', 'is_empty', 'is_set']),
    )
    expect(operatorsForType({ type: 'string' }).map((o) => o.id)).not.toContain(
      'gt',
    )
    expect(
      operatorsForType({ type: 'time' }).find((o) => o.id === 'lt')?.label,
    ).toBe('is before')
    expect(
      operatorsForType({ type: 'list', item: { type: 'string' } }).map(
        (o) => o.id,
      ),
    ).toEqual(expect.arrayContaining(['is_empty', 'is_set', 'list_contains']))
    expect(operatorsForType({ type: 'dict' }).map((o) => o.id)).toEqual(
      expect.arrayContaining(['is_empty', 'is_set']),
    )
  })

  it('filters column aggregations, math ops (including clamp), and string ops by type (FR-AUTO-227)', () => {
    expect(aggregateOpsForType({ type: 'float' }).map((o) => o.id)).toEqual(
      expect.arrayContaining([
        'sum',
        'avg',
        'min',
        'max',
        'median',
        'percentile',
        'count',
      ]),
    )
    expect(aggregateOpsForType({ type: 'string' }).map((o) => o.id)).toEqual(
      expect.arrayContaining([
        'join',
        'unique',
        'count',
        'first',
        'last',
        'sort',
      ]),
    )
    expect(
      aggregateOpsForType({ type: 'string' }).map((o) => o.id),
    ).not.toContain('sum')
    expect(aggregateOpsForType({ type: 'boolean' }).map((o) => o.id)).toEqual([
      'all',
      'any',
      'count',
    ])
    expect(
      aggregateOpsForType({ type: 'time' }).find((o) => o.id === 'min')?.label,
    ).toBe('Earliest (Min)')
    expect(mathOpsForType({ type: 'integer' }).map((o) => o.id)).toContain(
      'clamp',
    )
    expect(mathOpsForType({ type: 'string' })).toEqual([])
    expect(stringOpsForType({ type: 'string' }).map((o) => o.id)).toEqual([
      'trim',
      'lower',
      'upper',
      'length',
    ])
    expect(stringOpsForType({ type: 'integer' })).toEqual([])
  })

  it('mirrors Rust scope Parts for triggers and change functions', () => {
    expect(valuePartsOf({ type: 'string' })).toBe('single')
    expect(triggerEventsForParts('single')).toEqual(['changed'])
    expect(changeOfsForParts('single')).toEqual(['old'])

    expect(valuePartsOf({ type: 'list', item: { type: 'string' } })).toBe(
      'items',
    )
    expect(changeOfsForParts('items')).toEqual(['old', 'added', 'removed'])

    expect(
      valuePartsOf({ type: 'list', item: { type: 'record', fields: {} } }),
    ).toBe('entries')
    expect(changeOfsForParts('entries')).toEqual([
      'old',
      'added',
      'removed',
      'edited',
    ])
  })

  it('checks type compatibility including integer widening and text-backed types', () => {
    expect(isTypeCompatible({ type: 'integer' }, { type: 'float' })).toBe(true)
    expect(isTypeCompatible({ type: 'float' }, { type: 'integer' })).toBe(false)
    expect(isTypeCompatible({ type: 'url' }, { type: 'string' })).toBe(true)
    expect(isTypeCompatible({ type: 'boolean' }, { type: 'float' })).toBe(false)
    expect(isTypeCompatible({ type: 'boolean' }, { type: 'string' })).toBe(
      false,
    )
    expect(isTypeCompatible({ type: 'any' }, { type: 'time' })).toBe(true)
  })

  it('prevents invalid nesting, formula-forbidden actions, and value+plugin mixes by construction', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('a1', 'rules')
    const loopRes = must(addNodeToLane(g, 0, 'for_each', { values }))
    g = loopRes.graph

    expect(canAddNodeKind(g, 0, 'for_each', loopRes.nodeId).allowed).toBe(false)
    expect(
      canAddNodeKind(g, 0, 'call', loopRes.nodeId, SAMPLE_CATALOG).allowed,
    ).toBe(false)
    expect(canAddNodeKind(g, 0, 'logic_gate', loopRes.nodeId).allowed).toBe(
      false,
    )
    expect(canAddNodeKind(g, 0, 'set', loopRes.nodeId).allowed).toBe(true)
    expect(canAddNodeKind(g, 0, 'value_source', loopRes.nodeId).allowed).toBe(
      true,
    )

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
    expect(
      canAddNodeKind(g, 0, 'call', undefined, SAMPLE_CATALOG).allowed,
    ).toBe(false)

    // Formula mode permits ValueSource, Set & Transforms only (no Condition/LogicGate/Loop/Append/Call)
    const formula = createEmptyFlowGraph('f1', 'formula')
    expect(canAddNodeKind(formula, 0, 'set').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'value_source').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'column_aggregate').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'string_op').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'condition').allowed).toBe(false)
    expect(canAddNodeKind(formula, 0, 'logic_gate').allowed).toBe(false)
    expect(canAddNodeKind(formula, 0, 'for_each').allowed).toBe(false)
    expect(canAddNodeKind(formula, 0, 'append').allowed).toBe(false)
    expect(
      canAddNodeKind(formula, 0, 'call', undefined, SAMPLE_CATALOG).allowed,
    ).toBe(false)

    const converted = convertFormulaToRules(formula, values)
    expect(converted.mode).toBe('rules')
    expect(converted.nodes['r0:trigger']?.kind).toBe('trigger')
    expect(canAddNodeKind(converted, 0, 'condition').allowed).toBe(true)
    expect(canAddNodeKind(converted, 0, 'logic_gate').allowed).toBe(true)

    let capped = createEmptyFlowGraph('c1', 'rules')
    for (let i = 1; i < MAX_RULES; i += 1) {
      capped = must(addLane(capped, values)).graph
    }
    expect(capped.lanes).toHaveLength(MAX_RULES)
    expect(addLane(capped, values)).toBeNull()
  })
})

describe('flowGraph v2 ValueSource blocks, atomic Conditions, Logic Gates & port wiring (FR-AUTO-229, FR-AUTO-230)', () => {
  it('auto-materializes deduplicated ValueSource blocks, auto-introduces AND gate on 2nd condition, and supports 1-click gate toggle & wiring/disconnect', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('v2-wire', 'rules')
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const confRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    }

    // 1. Add 1st atomic condition & wire #Status from an explicit ValueSource block
    const vStatus = must(addValueSourceNode(g, 0, statusRef, { values }))
    g = vStatus.graph
    expect(vStatus.nodeId).toBe(valueSourceNodeId(0, statusRef))
    // Unused pinned ValueSource never blocks Save (only the unconfigured Trigger is flagged as incomplete)!
    expect(graphProblems(g).filter((p) => p.nodeId === vStatus.nodeId)).toEqual(
      [],
    )
    expect(
      graphProblems(g).some(
        (p) =>
          p.nodeId === 'r0:trigger' &&
          p.incomplete === true &&
          p.message.includes('Pick a trigger'),
      ),
    ).toBe(true)

    const c1 = must(addConditionToLane(g, 0, { values }))
    g = c1.graph
    expect(c1.gateNodeId).toBeUndefined()
    expect(g.lanes[0].logicGateNodeIds).toHaveLength(0)

    g = connectPorts(g, vStatus.nodeId, 'out', c1.nodeId, 'left', values)
    g = updateNode(
      g,
      c1.nodeId,
      (n) =>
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
      values,
    )
    // Wired condition shows crisp predicate without repeating #Status
    expect(nodeSummary(g.nodes[c1.nodeId], values, g)).toBe('is "Ready"')

    // 2. Add 2nd condition -> automatically introduces a Match All (AND) logic gate!
    const c2 = must(addConditionToLane(g, 0, { values }))
    g = c2.graph
    expect(c2.gateNodeId).toBe('r0:gate:0')
    const gate = g.nodes['r0:gate:0']
    expect(gate?.kind).toBe('logic_gate')
    if (gate?.kind === 'logic_gate') {
      expect(gate.op).toBe('and')
      expect(gate.inputs).toEqual(['r0:cond:0', 'r0:cond:1'])
    }

    // Setting #Confidence directly in c2 auto-materializes a ValueSource block for #Confidence!
    g = updateNode(
      g,
      c2.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              row: {
                kind: 'compare',
                id: 'row-0',
                left: { kind: 'ref', ref: confRef },
                operator: 'gte',
                right: { kind: 'literal', valueType: 'integer', value: 50 },
              },
            }
          : n,
      values,
    )
    expect(g.lanes[0].valueSourceNodeIds).toHaveLength(2)
    expect(nodeSummary(g.nodes[c2.nodeId], values, g)).toBe('≥ 50')

    // Adding an action reading #Status reuses the SAME deduplicated #Status ValueSource block!
    const setAct = must(addNodeToLane(g, 0, 'set', { values }))
    g = updateNode(
      setAct.graph,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TITLE },
              value: { kind: 'ref', ref: statusRef },
            }
          : n,
      values,
    )
    expect(g.lanes[0].valueSourceNodeIds).toHaveLength(2)
    const statusOutEdges = g.edges.filter(
      (e) => e.kind === 'data' && e.fromNodeId === vStatus.nodeId,
    )
    expect(statusOutEdges).toHaveLength(2)

    // 3. 1-click toggle AND -> OR -> NOT
    g = setLogicGateOp(g, 'r0:gate:0', 'or', values)
    expect(nodeSummary(g.nodes['r0:gate:0'], values, g)).toBe('Match Any (OR)')
    g = setLogicGateOp(g, 'r0:gate:0', 'not', values)
    expect(nodeSummary(g.nodes['r0:gate:0'], values, g)).toBe('NOT')
    const notGate = g.nodes['r0:gate:0']
    expect(notGate?.kind === 'logic_gate' && notGate.inputs).toEqual([
      'r0:cond:0',
    ])

    // 4. Disconnect wire without deleting either node (pins ValueSource!)
    const confValId = valueSourceNodeId(0, confRef)
    const confEdge = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === confValId &&
          e.toNodeId === c2.nodeId,
      ),
    )
    g = disconnectEdge(g, confEdge.id, values)
    expect(g.nodes[confValId]?.kind).toBe('value_source')
    expect(g.nodes[c2.nodeId]?.kind).toBe('condition')
    expect(
      g.edges.some(
        (e) => e.fromNodeId === confValId && e.toNodeId === c2.nodeId,
      ),
    ).toBe(false)

    // Reconnect with `connectNodes` convenience helper
    g = connectNodes(g, confValId, c2.nodeId, undefined, values)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === confValId &&
          e.toNodeId === c2.nodeId &&
          e.toPortId === 'left',
      ),
    ).toBe(true)

    // Type-mismatch refusal on `canConnectPorts` (string ValueSource -> Math.left float)
    const mathNode = must(addNodeToLane(g, 0, 'math', { values }))
    g = mathNode.graph
    expect(
      canConnectPorts(g, vStatus.nodeId, 'out', mathNode.nodeId, 'left', values)
        .ok,
    ).toBe(false)
    expect(
      canConnectPorts(g, confValId, 'out', mathNode.nodeId, 'left', values).ok,
    ).toBe(true)

    // Cycle prevention in logic gates
    const outerGate = must(
      combineWithGate(g, 0, 'or', { inputIds: ['r0:gate:0'], values }),
    )
    g = outerGate.graph
    expect(
      canConnectPorts(g, outerGate.nodeId, 'out', 'r0:gate:0', 'in:0', values)
        .ok,
    ).toBe(false)

    // Removing a ValueSource scrubs references cleanly so it doesn't re-materialize
    g = removeNode(g, confValId, values)
    expect(g.nodes[confValId]).toBeUndefined()
  })
})

describe('flowGraph bidirectional type-constrained wire insertion (FR-AUTO-236)', () => {
  it('enforces strict left-input & right-output type matching across all 6 canonical wire scenarios', () => {
    const values = sampleValues()

    // Scenario 1: [#Status : string] -> [Set #Title : string]
    // String->string transforms offered; is_empty / Condition / length / Math / Date excluded!
    let g1 = createEmptyFlowGraph('bi-1', 'rules')
    const s1 = must(addNodeToLane(g1, 0, 'set', { values }))
    g1 = updateNode(
      s1.graph,
      s1.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TITLE },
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
    const strEdge = must(
      g1.edges.find((e) => e.kind === 'data' && e.toNodeId === s1.nodeId),
    )
    const strSteps = insertableStepsBetween(g1, strEdge.id, values)
    const strIds = strSteps.map((s) => s.id)
    expect(strIds).toEqual(
      expect.arrayContaining(['str:trim', 'str:lower', 'str:upper']),
    )
    expect(strIds).not.toContain('str:length')
    expect(strIds).not.toContain('cond:is_empty')
    expect(strSteps.some((s) => s.kind === 'condition')).toBe(false)
    expect(strSteps.some((s) => s.kind === 'math')).toBe(false)

    // Splicing `trim` onto the edge produces Value(#Status) -> Transform(trim) -> Set(#Title)
    const trimStep = must(strSteps.find((s) => s.id === 'str:trim'))
    const splicedStr = must(insertStepOnEdge(g1, strEdge.id, trimStep, values))
    expect(
      splicedStr.graph.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === strEdge.fromNodeId &&
          e.toNodeId === splicedStr.nodeId,
      ),
    ).toBe(true)
    expect(
      splicedStr.graph.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedStr.nodeId &&
          e.toNodeId === s1.nodeId,
      ),
    ).toBe(true)

    // Scenario 1b: [#Status : string] -> [Set #Count : integer]
    // `length` IS offered, `trim`/`lower`/`upper`/`is_empty` are EXCLUDED!
    const strToIntIds = insertableStepsForTypes(
      { type: 'string' },
      { type: 'integer' },
      { targetPortKind: 'data' },
    ).map((s) => s.id)
    expect(strToIntIds).toEqual(['str:length'])

    // Scenario 2: [#Confidence : integer] -> [AND : boolean]
    // Numeric comparisons offered; `is_empty` / `is_set` STRICTLY EXCLUDED (integer has no is_empty!)
    const intToBoolSteps = insertableStepsForTypes(
      { type: 'integer' },
      { type: 'boolean' },
      { targetPortKind: 'bool' },
    )
    const intToBoolIds = intToBoolSteps.map((s) => s.id)
    expect(intToBoolIds).toEqual([
      'cond:eq',
      'cond:neq',
      'cond:gt',
      'cond:gte',
      'cond:lt',
      'cond:lte',
    ])
    expect(intToBoolIds).not.toContain('cond:is_empty')
    expect(intToBoolIds).not.toContain('cond:is_set')

    // Contrast: [#Status : string] -> [AND : boolean] AND [#Tags : []string] -> [AND : boolean] DO include is_empty!
    const strToBoolIds = insertableStepsForTypes(
      { type: 'string' },
      { type: 'boolean' },
      { targetPortKind: 'bool' },
    ).map((s) => s.id)
    expect(strToBoolIds).toContain('cond:is_empty')
    expect(strToBoolIds).toContain('cond:is_set')
    const listToBoolIds = insertableStepsForTypes(
      { type: 'list', item: { type: 'string' } },
      { type: 'boolean' },
      { targetPortKind: 'bool' },
    ).map((s) => s.id)
    expect(listToBoolIds).toContain('cond:is_empty')
    expect(listToBoolIds).toContain('cond:is_set')

    // Scenario 3: [#Confidence : integer] -> [Set #Count : integer]
    // Math (+, -, *, /, round, floor, ceil, abs, clamp) offered; Condition/is_empty/Date/String excluded!
    let g3 = createEmptyFlowGraph('bi-3', 'rules')
    const s3 = must(addNodeToLane(g3, 0, 'set', { values }))
    g3 = updateNode(
      s3.graph,
      s3.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_COUNT },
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
    const intEdge = must(
      g3.edges.find((e) => e.kind === 'data' && e.toNodeId === s3.nodeId),
    )
    const intSteps = insertableStepsBetween(g3, intEdge.id, values)
    const intIds = intSteps.map((s) => s.id)
    expect(intIds).toEqual(
      expect.arrayContaining([
        'math:add',
        'math:sub',
        'math:mul',
        'math:div',
        'math:round',
        'math:abs',
        'math:clamp',
      ]),
    )
    expect(intIds).not.toContain('cond:is_empty')
    expect(intSteps.every((s) => s.kind === 'math')).toBe(true)

    // Scenario 4: [#Expenses : []row] -> [Set #Total : float]
    // Numeric Column Aggregates on #Amount + row Count offered; #Category join, is_empty, Filter Rows EXCLUDED!
    let g4 = createEmptyFlowGraph('bi-4', 'rules')
    const s4 = must(addNodeToLane(g4, 0, 'set', { values }))
    g4 = updateNode(
      s4.graph,
      s4.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TOTAL },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                },
              },
            }
          : n,
      values,
    )
    const expToFloatEdge = must(
      g4.edges.find((e) => e.kind === 'data' && e.toNodeId === s4.nodeId),
    )
    const expFloatSteps = insertableStepsBetween(g4, expToFloatEdge.id, values)
    const expFloatIds = expFloatSteps.map((s) => s.id)
    expect(expFloatIds).toEqual(
      expect.arrayContaining([
        `agg:sum:${COL_AMOUNT}`,
        `agg:avg:${COL_AMOUNT}`,
        `agg:min:${COL_AMOUNT}`,
        `agg:max:${COL_AMOUNT}`,
        `agg:median:${COL_AMOUNT}`,
        `agg:percentile:${COL_AMOUNT}`,
        'agg:count',
      ]),
    )
    expect(expFloatIds).not.toContain(`agg:join:${COL_CATEGORY}`)
    expect(expFloatIds).not.toContain('tx:filter_rows')
    expect(expFloatIds).not.toContain('cond:is_empty')

    // Scenario 5: [#Expenses : []row] -> [For-Each : []row]
    // Filter Rows ([]row -> []row) & row-preserving ops ARE offered;
    // sum/join/is_empty/count AND scalar column projections (#Amount.unique, #Category.sort, etc.) are EXCLUDED!
    let g5 = createEmptyFlowGraph('bi-5', 'rules')
    const loop5 = must(addNodeToLane(g5, 0, 'for_each', { values }))
    g5 = updateNode(
      loop5.graph,
      loop5.nodeId,
      (n) =>
        n.kind === 'for_each'
          ? {
              ...n,
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                },
              },
            }
          : n,
      values,
    )
    const expToLoopEdge = must(
      g5.edges.find((e) => e.kind === 'data' && e.toNodeId === loop5.nodeId),
    )
    const expLoopSteps = insertableStepsBetween(g5, expToLoopEdge.id, values)
    const expLoopIds = expLoopSteps.map((s) => s.id)
    expect(expLoopIds).toContain('tx:filter_rows')
    expect(expLoopIds).toContain('agg:reverse')
    expect(expLoopIds).toContain('agg:take')
    expect(expLoopIds).not.toContain(`agg:sum:${COL_AMOUNT}`)
    expect(expLoopIds).not.toContain(`agg:join:${COL_CATEGORY}`)
    expect(expLoopIds).not.toContain(`agg:unique:${COL_AMOUNT}`)
    expect(expLoopIds).not.toContain(`agg:sort:${COL_AMOUNT}`)
    expect(expLoopIds).not.toContain(`agg:unique:${COL_CATEGORY}`)
    expect(expLoopIds).not.toContain(`agg:sort:${COL_CATEGORY}`)
    expect(expLoopIds).not.toContain('agg:count')
    expect(expLoopIds).not.toContain('cond:is_empty')
    // No scalar column projection may leak into For-Each's []record list port
    expect(expLoopSteps.filter((s) => s.preset?.column !== undefined)).toEqual(
      [],
    )
    const loopListPort = computeFlowLayout(g5, values).nodes[
      loop5.nodeId
    ]?.ports.find((p) => p.id === 'list')
    expect(loopListPort?.valueType).toEqual({
      type: 'list',
      item: { type: 'record', fields: {} },
    })

    // Scenario 6: [Compare : boolean] -> [Set Value : gate]
    // Logic Gate (AND/OR/NOT) offered; non-boolean transforms/conditions EXCLUDED!
    let g6 = createEmptyFlowGraph('bi-6', 'rules')
    const c6 = must(addConditionToLane(g6, 0, { values }))
    const a6 = must(addNodeToLane(c6.graph, 0, 'set', { values }))
    g6 = a6.graph
    const boolEdge = must(
      g6.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === c6.nodeId &&
          e.toNodeId === a6.nodeId,
      ),
    )
    const boolSteps = insertableStepsBetween(g6, boolEdge.id, values)
    expect(boolSteps.map((s) => s.id)).toEqual([
      'gate:and',
      'gate:or',
      'gate:not',
    ])

    // Splicing NOT onto the bool edge rewires Condition -> NOT -> Set.gate!
    const notStep = must(boolSteps.find((s) => s.id === 'gate:not'))
    const splicedBool = must(insertStepOnEdge(g6, boolEdge.id, notStep, values))
    expect(
      splicedBool.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === c6.nodeId &&
          e.toNodeId === splicedBool.nodeId,
      ),
    ).toBe(true)
    expect(
      splicedBool.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === splicedBool.nodeId &&
          e.toNodeId === a6.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // Bridge helper: refuses invalid `is_empty` on integer -> AND, accepts `gte`!
    const gateRes = must(combineWithGate(g3, 0, 'and', { values }))
    const confValId = valueSourceNodeId(0, {
      kind: 'page_value',
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    })
    expect(
      insertBridgeConditionBetween(
        gateRes.graph,
        confValId,
        gateRes.nodeId,
        'is_empty',
        { values },
      ),
    ).toBeNull()
    const bridged = must(
      insertBridgeConditionBetween(
        gateRes.graph,
        confValId,
        gateRes.nodeId,
        'gte',
        { right: { kind: 'literal', valueType: 'integer', value: 50 }, values },
      ),
    )
    expect(
      bridged.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === bridged.nodeId &&
          e.toNodeId === gateRes.nodeId,
      ),
    ).toBe(true)
  })

  it('disconnectEdge and insertStepOnEdge work cleanly on conditional (If/Else) slots and filter_rows.predicate wires', () => {
    const values = sampleValues()
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const confRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    }
    const expensesRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, block: TABLE_EXPENSES },
    }

    // 1. Conditional (If/Else) slot on Set #Title: `if (#Confidence > 50) then #Status else "Low"`
    let g = createEmptyFlowGraph('cond-slot-wire', 'rules')
    const setRes = must(addNodeToLane(g, 0, 'set', { values }))
    g = updateNode(
      setRes.graph,
      setRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TITLE },
              value: {
                kind: 'conditional',
                condition: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'r0',
                      left: { kind: 'ref', ref: confRef },
                      operator: 'gt',
                      right: {
                        kind: 'literal',
                        valueType: 'integer',
                        value: 50,
                      },
                    },
                  ],
                },
                whenTrue: { kind: 'ref', ref: statusRef },
                whenFalse: {
                  kind: 'literal',
                  valueType: 'string',
                  value: 'Low',
                },
              },
            }
          : n,
      values,
    )

    const statusValId = valueSourceNodeId(0, statusRef)
    const confValId = valueSourceNodeId(0, confRef)
    const statusToSetEdge = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === statusValId &&
          e.toNodeId === setRes.nodeId &&
          e.toPortId === 'value',
      ),
    )
    const confToSetEdge = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === confValId &&
          e.toNodeId === setRes.nodeId &&
          e.toPortId === 'value',
      ),
    )

    // Splice `trim` onto `#Status -> Set.value` rewires `whenTrue` to consume the new transform (no orphan!)
    const statusSteps = insertableStepsBetween(g, statusToSetEdge.id, values)
    const trimStep = must(statusSteps.find((s) => s.id === 'str:trim'))
    const splicedStatus = must(
      insertStepOnEdge(g, statusToSetEdge.id, trimStep, values),
    )
    const setAfterTrim = splicedStatus.graph.nodes[setRes.nodeId]
    expect(
      setAfterTrim?.kind === 'set' &&
        setAfterTrim.value.kind === 'conditional' &&
        setAfterTrim.value.whenTrue.kind === 'ref' &&
        setAfterTrim.value.whenTrue.ref.kind === 'transform_output' &&
        setAfterTrim.value.whenTrue.ref.nodeId === splicedStatus.nodeId,
    ).toBe(true)
    expect(
      splicedStatus.graph.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedStatus.nodeId &&
          e.toNodeId === setRes.nodeId &&
          e.toPortId === 'value',
      ),
    ).toBe(true)

    // Splice `abs` onto `#Confidence -> Set.value` rewires `condition.rows[0].left` (not constrained by outer string target!)
    const confSteps = insertableStepsBetween(
      splicedStatus.graph,
      confToSetEdge.id,
      values,
    )
    const absStep = must(confSteps.find((s) => s.id === 'math:abs'))
    const splicedConf = must(
      insertStepOnEdge(splicedStatus.graph, confToSetEdge.id, absStep, values),
    )
    const setAfterAbs = splicedConf.graph.nodes[setRes.nodeId]
    expect(
      setAfterAbs?.kind === 'set' &&
        setAfterAbs.value.kind === 'conditional' &&
        setAfterAbs.value.condition.rows[0]?.kind === 'compare' &&
        setAfterAbs.value.condition.rows[0].left.kind === 'ref' &&
        setAfterAbs.value.condition.rows[0].left.ref.kind ===
          'transform_output' &&
        setAfterAbs.value.condition.rows[0].left.ref.nodeId ===
          splicedConf.nodeId,
    ).toBe(true)

    // Disconnecting both wires clears the conditional slots & removes the edges cleanly
    const trimToSetEdge = must(
      splicedConf.graph.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedStatus.nodeId &&
          e.toNodeId === setRes.nodeId,
      ),
    )
    const afterDisc1 = disconnectEdge(
      splicedConf.graph,
      trimToSetEdge.id,
      values,
    )
    expect(afterDisc1.edges.some((e) => e.id === trimToSetEdge.id)).toBe(false)
    const setAfterDisc1 = afterDisc1.nodes[setRes.nodeId]
    expect(
      setAfterDisc1?.kind === 'set' &&
        setAfterDisc1.value.kind === 'conditional' &&
        setAfterDisc1.value.whenTrue.kind === 'empty',
    ).toBe(true)

    const absToSetEdge = must(
      afterDisc1.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedConf.nodeId &&
          e.toNodeId === setRes.nodeId,
      ),
    )
    const afterDisc2 = disconnectEdge(afterDisc1, absToSetEdge.id, values)
    expect(afterDisc2.edges.some((e) => e.id === absToSetEdge.id)).toBe(false)
    const setAfterDisc2 = afterDisc2.nodes[setRes.nodeId]
    expect(
      setAfterDisc2?.kind === 'set' &&
        setAfterDisc2.value.kind === 'conditional' &&
        setAfterDisc2.value.condition.rows[0]?.kind === 'compare' &&
        setAfterDisc2.value.condition.rows[0].left.kind === 'empty',
    ).toBe(true)

    // 2. `filter_rows.predicate` external data wire (`row.#Category == #Status`)
    let gf = createEmptyFlowGraph('filter-pred-wire', 'rules')
    const filterRes = must(addNodeToLane(gf, 0, 'filter_rows', { values }))
    gf = updateNode(
      filterRes.graph,
      filterRes.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'filter_rows'
          ? {
              ...n,
              config: {
                ...n.config,
                source: expensesRef,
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
                          column: COL_CATEGORY,
                        },
                      },
                      operator: 'eq',
                      right: { kind: 'ref', ref: statusRef },
                    },
                  ],
                },
              },
            }
          : n,
      values,
    )
    const predEdge = must(
      gf.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === statusValId &&
          e.toNodeId === filterRes.nodeId &&
          e.toPortId === 'predicate',
      ),
    )

    // Splice `lower` onto `filter_rows.predicate` rewires predicate right slot cleanly
    const predSteps = insertableStepsBetween(gf, predEdge.id, values)
    const lowerStep = must(predSteps.find((s) => s.id === 'str:lower'))
    const splicedPred = must(
      insertStepOnEdge(gf, predEdge.id, lowerStep, values),
    )
    const filterAfterSplice = splicedPred.graph.nodes[filterRes.nodeId]
    expect(
      filterAfterSplice?.kind === 'transform' &&
        filterAfterSplice.config.kind === 'filter_rows' &&
        filterAfterSplice.config.predicate.rows[0]?.kind === 'compare' &&
        filterAfterSplice.config.predicate.rows[0].right.kind === 'ref' &&
        filterAfterSplice.config.predicate.rows[0].right.ref.kind ===
          'transform_output' &&
        filterAfterSplice.config.predicate.rows[0].right.ref.nodeId ===
          splicedPred.nodeId,
    ).toBe(true)
    expect(
      splicedPred.graph.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedPred.nodeId &&
          e.toNodeId === filterRes.nodeId &&
          e.toPortId === 'predicate',
      ),
    ).toBe(true)

    // Disconnecting the predicate wire clears `predicate.rows[0].right` and removes the edge
    const lowerToPredEdge = must(
      splicedPred.graph.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === splicedPred.nodeId &&
          e.toNodeId === filterRes.nodeId &&
          e.toPortId === 'predicate',
      ),
    )
    const filterAfterDisc = disconnectEdge(
      splicedPred.graph,
      lowerToPredEdge.id,
      values,
    )
    expect(filterAfterDisc.edges.some((e) => e.id === lowerToPredEdge.id)).toBe(
      false,
    )
    const filterNodeAfterDisc = filterAfterDisc.nodes[filterRes.nodeId]
    expect(
      filterNodeAfterDisc?.kind === 'transform' &&
        filterNodeAfterDisc.config.kind === 'filter_rows' &&
        filterNodeAfterDisc.config.predicate.rows[0]?.kind === 'compare' &&
        filterNodeAfterDisc.config.predicate.rows[0].right.kind === 'empty',
    ).toBe(true)
  })
})

describe('flowGraph multi-trigger shared-vs-exclusive branches & loop safety (FR-AUTO-233, FR-AUTO-236)', () => {
  it('exposes trigger-specific outputs ONLY on exclusive single-trigger branches, blocks them on shared branches, and allows independent branches to each keep their own scope', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('mt-1', 'rules')
    // Branch 0: exclusive Trigger on Expenses table column changed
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
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                  column: COL_AMOUNT,
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const setRes = must(addNodeToLane(g, 0, 'set', { values }))
    g = setRes.graph

    expect(reachingTriggers(g, setRes.nodeId)).toHaveLength(1)
    expect(isSharedTriggerBranch(g, setRes.nodeId)).toBe(false)

    const scopedPills = availableDataPills(
      g,
      setRes.nodeId,
      values,
      SAMPLE_CATALOG,
    )
    expect(
      scopedPills.filter((p) => p.group === 'trigger').map((p) => p.label),
    ).toEqual([
      '#Expenses',
      'old(#Expenses)',
      'added(#Expenses)',
      'removed(#Expenses)',
      'edited(#Expenses)',
    ])
    expect(
      scopedPills.find((p) => p.label === '#Expenses.#Amount')?.type,
    ).toEqual({
      type: 'list',
      item: { type: 'float' },
    })

    // Add a 2nd independent Trigger branch (`+ Trigger`) watching #Status: BOTH branches retain their own exclusive scope!
    const b2 = must(addTriggerBranch(g, values))
    g = updateNode(
      b2.graph,
      b2.triggerNodeId,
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
    const setB2 = must(addNodeToLane(g, 1, 'set', { values }))
    g = setB2.graph

    expect(reachingTriggers(g, setRes.nodeId)).toHaveLength(1)
    expect(reachingTriggers(g, setB2.nodeId)).toHaveLength(1)
    expect(
      availableDataPills(g, setB2.nodeId, values)
        .filter((p) => p.group === 'trigger')
        .map((p) => p.label),
    ).toEqual(['#Status', 'old(#Status)'])

    // Now wire old(#Status) into Branch 1's Set Value, then converge a 2nd Trigger onto Branch 1!
    const oldStatusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
      of: 'old' as const,
    }
    g = updateNode(
      g,
      setB2.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TITLE },
              value: { kind: 'ref', ref: oldStatusRef },
            }
          : n,
      values,
    )
    expect(graphProblems(g)).toEqual([])

    // Connect a 2nd trigger onto Branch 1 -> shared branch!
    const t2Shared = must(
      addTriggerToBranch(g, 1, {
        event: {
          kind: 'value_change',
          attrs: { doc: DOC, property: PROP_CONFIDENCE },
          event: 'changed',
        },
        values,
      }),
    )
    g = t2Shared.graph

    expect(reachingTriggers(g, setB2.nodeId)).toHaveLength(2)
    expect(isSharedTriggerBranch(g, setB2.nodeId)).toBe(true)
    // Shared branch hides trigger-specific pills completely
    expect(
      availableDataPills(g, setB2.nodeId, values).filter(
        (p) => p.group === 'trigger',
      ),
    ).toEqual([])
    // Existing old(#Status) usage is IMMEDIATELY flagged on the exact consuming node!
    const sharedProbs = graphProblems(g)
    expect(
      sharedProbs.some(
        (p) =>
          p.nodeId === setB2.nodeId &&
          p.message.includes('Trigger-specific outputs'),
      ),
    ).toBe(true)

    // `canConnectPorts` refuses wiring old(#Status) into a condition on the shared branch!
    const sharedCond = must(addConditionToLane(g, 1, { values }))
    g = sharedCond.graph
    const oldStatusValId = valueSourceNodeId(1, oldStatusRef)
    const connCheck = canConnectPorts(
      g,
      oldStatusValId,
      'out',
      sharedCond.nodeId,
      'left',
      values,
    )
    expect(connCheck.ok).toBe(false)
    if (!connCheck.ok) {
      expect(connCheck.reason).toContain('single trigger')
    }

    // Filter Rows predicate referencing `old(row.*)` on a shared branch is ALSO flagged live!
    const sharedFilter = must(addNodeToLane(g, 1, 'filter_rows', { values }))
    g = updateNode(
      sharedFilter.graph,
      sharedFilter.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'filter_rows'
          ? {
              ...n,
              config: {
                ...n.config,
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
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
                          column: COL_AMOUNT,
                          old: true,
                        },
                      },
                      operator: 'gt',
                      right: { kind: 'literal', valueType: 'float', value: 10 },
                    },
                  ],
                },
              },
            }
          : n,
      values,
    )
    expect(
      graphProblems(g).some(
        (p) =>
          p.nodeId === sharedFilter.nodeId &&
          p.message.includes('Trigger-specific outputs'),
      ),
    ).toBe(true)

    // Disconnecting the 2nd shared trigger splits it into its own branch and restores exclusive scope!
    const sharedTrigEdge = must(
      g.edges.find(
        (e) => e.kind === 'exec' && e.fromNodeId === t2Shared.triggerNodeId,
      ),
    )
    g = disconnectEdge(g, sharedTrigEdge.id, values)
    expect(reachingTriggers(g, setB2.nodeId)).toHaveLength(1)
    expect(isSharedTriggerBranch(g, setB2.nodeId)).toBe(false)
    expect(graphProblems(g).some((p) => p.nodeId === setB2.nodeId)).toBe(false)
    expect(graphProblems(g).some((p) => p.nodeId === sharedFilter.nodeId)).toBe(
      false,
    )
  })

  it('marks removed() For-Each loops read-only, omits old(item.*), and surfaces preceding Plugin Call fields', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('loop-ro', 'rules')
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
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                  column: COL_AMOUNT,
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const loopRes = must(addNodeToLane(g, 0, 'for_each', { values }))
    g = updateNode(
      loopRes.graph,
      loopRes.nodeId,
      (n) =>
        n.kind === 'for_each'
          ? {
              ...n,
              item: 'row',
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                  of: 'removed',
                },
              },
            }
          : n,
      values,
    )
    expect(isLoopReadOnly(g, loopRes.nodeId)).toBe(true)
    const innerRes = must(
      addNodeToLane(g, 0, 'set', { parentLoopId: loopRes.nodeId, values }),
    )
    const innerPills = availableDataPills(
      innerRes.graph,
      innerRes.nodeId,
      values,
    )
    expect(innerPills.some((p) => p.label === 'row.#Amount')).toBe(true)
    expect(innerPills.some((p) => p.label === 'old(row.#Amount)')).toBe(false)

    // Plugin Call result pills
    let pg = createEmptyFlowGraph('p1', 'rules')
    const callRes = must(
      addNodeToLane(pg, 0, 'call', { values, catalog: SAMPLE_CATALOG }),
    )
    pg = updateNode(
      callRes.graph,
      callRes.nodeId,
      (n) => (n.kind === 'call' ? { ...n, as: 'msg' } : n),
      values,
      SAMPLE_CATALOG,
    )
    const setRes = must(addNodeToLane(pg, 0, 'set', { values }))
    const pills = availableDataPills(
      setRes.graph,
      setRes.nodeId,
      values,
      SAMPLE_CATALOG,
    )
    expect(pills.some((p) => p.label === 'msg' && p.group === 'upstream')).toBe(
      true,
    )
    expect(
      pills.some((p) => p.label === 'msg.ts' && p.type.type === 'string'),
    ).toBe(true)
    expect(
      pills.some((p) => p.label === 'msg.ok' && p.type.type === 'boolean'),
    ).toBe(true)
  })
})

describe('flowGraph mutations, layered Postman-port layout, and graphProblems (FR-AUTO-231, FR-AUTO-234)', () => {
  it('remaps ui coordinates and transform refs across moveLane, moveActionNode, removeNode, and tidyFlowLayout', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('m1', 'rules')
    const txRes = must(addNodeToLane(g, 0, 'column_aggregate', { values }))
    g = txRes.graph
    const actRes = must(addNodeToLane(g, 0, 'set', { values }))
    g = updateNode(
      actRes.graph,
      actRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              value: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: txRes.nodeId },
              },
            }
          : n,
      values,
    )
    g = setNodePosition(g, 'r0:trigger', { x: 120.44, y: 200.56 })
    expect(g.ui.nodes['r0:trigger']).toEqual({ x: 120.4, y: 200.6 })

    const lane2 = must(addLane(g, values))
    g = moveLane(lane2.graph, 0, 1, values)
    expect(g.ui.nodes['r1:trigger']).toEqual({ x: 120.4, y: 200.6 })
    expect(g.ui.nodes['r0:trigger']).toBeUndefined()
    const movedAct = g.nodes['r1:act:0']
    expect(movedAct?.kind).toBe('set')
    if (movedAct?.kind === 'set' && movedAct.value.kind === 'ref') {
      expect(movedAct.value.ref).toEqual({
        kind: 'transform_output',
        nodeId: 'r1:tx:0',
      })
    }

    g = removeNode(g, 'r1:tx:0', values)
    const afterScrub = g.nodes['r1:act:0']
    expect(afterScrub?.kind === 'set' && afterScrub.value.kind).toBe('empty')

    const act2 = must(addNodeToLane(g, 1, 'append', { values }))
    g = moveActionNode(act2.graph, 'r1:act:1', -1, values)
    expect(g.nodes['r1:act:0']?.kind).toBe('append')
    g = removeLane(g, 0, values)
    expect(g.lanes).toHaveLength(1)
    expect(g.ui.nodes['r0:trigger']).toEqual({ x: 120.4, y: 200.6 })

    g = tidyFlowLayout(g)
    expect(g.ui.nodes).toEqual({})
  })

  it('sanitizes ui bounds strictly matching Rust model constraints', () => {
    const tooMany: Record<string, { x: number; y: number }> = {}
    for (let i = 0; i < MAX_UI_NODES + 20; i += 1) {
      tooMany[`n${i}`] = { x: i, y: -0 }
    }
    const sanitized = sanitizeFlowUi({ nodes: tooMany })
    expect(Object.keys(sanitized?.nodes ?? {})).toHaveLength(MAX_UI_NODES)
    expect(Object.is(sanitized?.nodes.n0.y, 0)).toBe(true)

    expect(
      sanitizeFlowUi({
        nodes: {
          '   ': { x: 0, y: 0 },
          'r0:trigger\0bad': { x: 10, y: 10 },
          bad: { x: 200_000, y: 0 },
          nan: { x: Number.NaN, y: 10 },
        },
      }),
    ).toBeUndefined()
  })

  it('computes strict left-to-right layered DAG layout (Col 0 Value/Trigger -> Col 1 Conditions -> Col 2 Gate -> Col 3 Actions) with 0px port drift', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('layout-v2', 'rules')
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const confRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    }
    const c1 = must(
      addConditionToLane(g, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: statusRef },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Ready' },
        },
        values,
      }),
    )
    const c2 = must(
      addConditionToLane(c1.graph, 0, {
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'ref', ref: confRef },
          operator: 'gte',
          right: { kind: 'literal', valueType: 'integer', value: 50 },
        },
        values,
      }),
    )
    const setAct = must(addNodeToLane(c2.graph, 0, 'set', { values }))
    g = setAct.graph

    const layout = computeFlowLayout(g, values)
    const trigRect = layout.nodes['r0:trigger']
    const valStatusRect = layout.nodes[valueSourceNodeId(0, statusRef)]
    const valConfRect = layout.nodes[valueSourceNodeId(0, confRef)]
    const c1Rect = layout.nodes['r0:cond:0']
    const c2Rect = layout.nodes['r0:cond:1']
    const gateRect = layout.nodes['r0:gate:0']
    const actRect = layout.nodes['r0:act:0']

    // Strict left-to-right column progression: Col 0 < Col 1 < Col 2 < Col 3
    expect(trigRect.x).toBe(valStatusRect.x)
    expect(valStatusRect.width).toBe(VALUE_NODE_WIDTH)
    expect(valStatusRect.height).toBe(VALUE_NODE_HEIGHT)
    expect(gateRect.width).toBe(GATE_NODE_WIDTH)
    expect(valStatusRect.x + valStatusRect.width).toBeLessThan(c1Rect.x)
    expect(c1Rect.x).toBe(c2Rect.x)
    expect(c1Rect.x + c1Rect.width).toBeLessThan(gateRect.x)
    expect(gateRect.x + gateRect.width).toBeLessThan(actRect.x)

    // ValueSource blocks sit below Trigger and align horizontally with their Condition left ports!
    expect(valStatusRect.y).toBeGreaterThan(trigRect.y + trigRect.height)
    expect(valConfRect.y).toBeGreaterThan(
      valStatusRect.y + valStatusRect.height,
    )

    // ZERO vertical drift: every LaidOutEdge matches exact `fromPort.offsetY` and `toPort.offsetY`!
    expect(layout.edges.length).toBeGreaterThanOrEqual(6)
    for (const le of layout.edges) {
      const fromR = layout.nodes[le.edge.fromNodeId]
      const toR = layout.nodes[le.edge.toNodeId]
      const fromP = must(
        fromR.ports.find((p) => p.side === 'out' && p.id === le.fromPortId),
      )
      const toP = must(
        toR.ports.find((p) => p.side === 'in' && p.id === le.toPortId),
      )
      expect(le.from.x).toBeCloseTo(fromR.x + fromR.width, 1)
      expect(le.from.y).toBeCloseTo(fromR.y + fromP.offsetY, 1)
      expect(le.to.x).toBeCloseTo(toR.x, 1)
      expect(le.to.y).toBeCloseTo(toR.y + toP.offsetY, 1)
    }

    // For-Each container sizing + drag shift + cubicBezierPath + problem mapping
    let lg = createEmptyFlowGraph('loop-layout', 'rules')
    const loop = must(addNodeToLane(lg, 0, 'for_each', { values }))
    const b1 = must(
      addNodeToLane(loop.graph, 0, 'set', {
        parentLoopId: loop.nodeId,
        values,
      }),
    )
    const b2 = must(
      addNodeToLane(b1.graph, 0, 'set', {
        parentLoopId: loop.nodeId,
        values,
      }),
    )
    lg = b2.graph
    const loopAuto = computeFlowLayout(lg, values)
    const loopRect = loopAuto.nodes['r0:act:0']
    const b1Rect = loopAuto.nodes['r0:act:0:body:0']
    const b2Rect = loopAuto.nodes['r0:act:0:body:1']
    expect(loopRect.width).toBeGreaterThan(NODE_WIDTH * 2)
    expect(loopRect.height).toBeGreaterThan(NODE_HEIGHT)
    expect(b1Rect.x).toBeGreaterThan(loopRect.x)
    expect(b2Rect.x).toBeGreaterThan(b1Rect.x)

    const dragged = setNodePosition(lg, 'r0:act:0', {
      x: loopRect.x + 100,
      y: loopRect.y + 50,
    })
    const draggedLayout = computeFlowLayout(dragged, values)
    expect(draggedLayout.nodes['r0:act:0'].manual).toBe(true)
    expect(draggedLayout.nodes['r0:act:0:body:0'].x).toBeCloseTo(
      b1Rect.x + 100,
      1,
    )
    expect(draggedLayout.nodes['r0:act:0:body:0'].y).toBeCloseTo(
      b1Rect.y + 50,
      1,
    )

    const curve = cubicBezierPath({ x: 0, y: 50 }, { x: 200, y: 150 })
    expect(curve.d).toMatch(/^M 0 50 C /)
    expect(curve.mid).toEqual({ x: 100, y: 100 })

    // Problem mapping routes `condition` index 0 and 1 through top-level AND gate to exact atomic ConditionNodes!
    const problems: AutomationProblem[] = [
      { part: 'header', rule: 0, message: 'needs event' },
      { part: 'condition', index: 0, rule: 0, message: 'bad cond 0' },
      { part: 'condition', index: 1, rule: 0, message: 'bad cond 1' },
      { part: 'action', index: 0, rule: 0, message: 'bad action' },
      { part: 'definition', message: 'too many rules' },
    ]
    const mapped = mapProblemsToNodes(g, problems)
    expect(mapped.byNode['r0:trigger']).toHaveLength(1)
    expect(mapped.byNode['r0:cond:0']).toHaveLength(1)
    expect(mapped.byNode['r0:cond:1']).toHaveLength(1)
    expect(mapped.byNode['r0:act:0']).toHaveLength(1)
    expect(mapped.global).toHaveLength(1)
    expect(nodeSummary(lg.nodes['r0:trigger'], values, lg)).toContain(
      'Pick an event',
    )
  })

  it('graphProblems catches incomplete atomic conditions, empty/invalid logic gates, filter predicates, and transforms', () => {
    const values = sampleValues()
    // 1. Empty Trigger node -> flagged as incomplete; suppressed before Save, blocks Save!
    let g = createEmptyFlowGraph('incomplete-checks', 'rules')
    g.name = 'Guarded flow'
    expect(
      graphProblems(g).some(
        (p) =>
          p.nodeId === 'r0:trigger' &&
          p.part === 'header' &&
          p.incomplete === true &&
          /trigger/i.test(p.message),
      ),
    ).toBe(true)
    expect(
      visibleFlowProblems(
        [
          ...graphProblems(g),
          {
            part: 'action',
            rule: 0,
            index: 0,
            message: 'pick what it writes to',
          },
        ],
        { isNew: true, saveAttempted: false },
      ),
    ).toEqual([])
    expect(
      visibleFlowProblems(graphProblems(g), {
        isNew: true,
        saveAttempted: true,
      }).some((p) => p.nodeId === 'r0:trigger'),
    ).toBe(true)

    // Configure trigger so downstream checks can assert clean 0-problem state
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

    // 2. Empty atomic Condition node -> flagged on r0:cond:0
    const cond = must(addConditionToLane(g, 0, { values }))
    let probs = graphProblems(cond.graph)
    expect(
      probs.some((p) => p.nodeId === cond.nodeId && p.part === 'condition'),
    ).toBe(true)

    // Complete condition -> 0 problems
    const validCond = updateNode(
      cond.graph,
      cond.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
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
                right: { kind: 'literal', valueType: 'string', value: 'Open' },
              },
            }
          : n,
      values,
    )
    expect(graphProblems(validCond)).toEqual([])

    // 2. Empty Logic Gate (0 inputs) & empty NOT gate -> flagged on gate nodeId
    const emptyGate = must(
      combineWithGate(validCond, 0, 'and', { inputIds: [], values }),
    )
    probs = graphProblems(emptyGate.graph)
    expect(probs.some((p) => p.nodeId === emptyGate.nodeId)).toBe(true)
    const emptyNot = setLogicGateOp(
      emptyGate.graph,
      emptyGate.nodeId,
      'not',
      values,
    )
    expect(
      graphProblems(emptyNot).some(
        (p) =>
          p.nodeId === emptyGate.nodeId &&
          p.message.includes('NOT gate requires exactly 1'),
      ),
    ).toBe(true)

    // 3. Incomplete Filter Rows, Math, and String Op -> routed to exact tx nodeIds
    const filter = must(addNodeToLane(validCond, 0, 'filter_rows', { values }))
    const math = must(addNodeToLane(filter.graph, 0, 'math', { values }))
    const strOp = must(addNodeToLane(math.graph, 0, 'string_op', { values }))
    const txProbs = graphProblems(strOp.graph)
    const mapped = mapProblemsToNodes(strOp.graph, txProbs)
    expect(mapped.byNode[filter.nodeId]?.length).toBeGreaterThan(0)
    expect(mapped.byNode[math.nodeId]?.length).toBeGreaterThan(0)
    expect(mapped.byNode[strOp.nodeId]?.length).toBeGreaterThan(0)
  })
})
