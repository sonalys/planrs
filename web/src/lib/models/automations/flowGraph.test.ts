// DR-0077 (FR-AUTO-229–FR-AUTO-237, FR-AUTO-130–FR-AUTO-138):
// Graph-First Flow IR, strictly localized mutations (zero card movement, zero
// ID reindexing, zero unrelated edge mutations), 20px-grid layout & Tidy DAG,
// bidirectional type-constrained wire splicing, Plugin Queries & Commands,
// pure reachability-based multi-trigger scope gating, and diagnostic mapping.
import { describe, expect, it } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from './expressionValues'
import {
  type AutomationProblem,
  type PageVariable,
  scheduleFromTrigger,
} from './automations'
import { compileFlowWithMap } from './flowCompile'
import {
  addNode,
  aggregatedProblemsForScope,
  aggregateOpsForType,
  availableDataPills,
  canAddNodeKind,
  canConnectPorts,
  canMoveActionNode,
  canOpenMapList,
  changeOfsForParts,
  compactTypeLabel,
  compatibleDataPillsForPort,
  connectNodes,
  connectPorts,
  convertFormulaToRules,
  createEmptyFlowGraph,
  createNodeFromWireDrop,
  deserializeFlowGraph,
  disconnectEdge,
  droppableStepsForPort,
  errorHighlightsForGraph,
  errorScopeForProblem,
  type FlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  findMapInputNodes,
  flipFilterLoopEndPort,
  flowTypeLabel,
  graphProblems,
  insertableStepsBetween,
  insertableStepsForTypes,
  insertBridgeConditionBetween,
  insertStepOnEdge,
  isLoopContainerNode,
  isLoopReadOnly,
  isSharedTriggerBranch,
  isTypeCompatible,
  listContainerTargetLabel,
  logicGateInputIds,
  loopItemFieldOutputs,
  MAX_FLOW_NESTING_DEPTH,
  mapListDefaultLabel,
  mapProblemsToNodes,
  mathOpsForType,
  moveActionNode,
  nodeSummary,
  operatorsForType,
  precedingCallNodes,
  reachingTriggers,
  recordShapeOf,
  removeMapPassInput,
  removeNode,
  renameMapPassInput,
  resolveLoopItemType,
  resolveMapListOutputType,
  serializeFlowGraph,
  setLogicGateOp,
  setNodePosition,
  spawnConstantForPort,
  spawnValueForPort,
  stringOpsForType,
  tidyFlowLayout,
  triggerEventsForParts,
  triggerScopeOf,
  updateNode,
  upstreamTriggerIds,
  valueCreateOptionsForPort,
  valuePartsOf,
  visibleFlowProblems,
} from './flowGraph'
import {
  computeFlowLayout,
  computeNodePorts,
  cubicBezierPath,
  FLOW_GRID_SIZE,
  GATE_NODE_WIDTH,
  LOOP_ANCHOR_WIDTH,
  MAP_SUMMARY_HEIGHT,
  NODE_HEIGHT,
  NODE_WIDTH,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
} from './flowLayout'
import {
  MAX_FLOW_NODES,
  type RulesDraft,
  sanitizeFlowGraph,
} from './rulesDraft'
import { hydrateFlowGraph } from './flowLegacyHydrator'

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

function snapshotPositions(
  graph: FlowGraph,
): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {}
  for (const [id, n] of Object.entries(graph.nodes)) {
    out[id] = { ...n.pos }
  }
  return out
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

const SLACK_ID = '0190f5c2-0000-7000-8000-000000000601'
const WEATHER_ID = '0190f5c2-0000-7000-8000-000000000602'
const STATUS_ID = '0190f5c2-0000-7000-8000-000000000603'
const HC_ID = '0190f5c2-0000-7000-8000-000000000604'

const SAMPLE_CATALOG: PluginCatalog = {
  plugins: [
    {
      id: SLACK_ID,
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
        {
          name: 'ping',
          wit_name: 'ping',
          kind: 'command',
          about: 'Send a fire-and-forget ping',
          params: [{ name: 'channel', type: { type: 'string' } }],
          returns: { type: 'nothing' },
        },
      ],
      triggers: [],
    },
    {
      id: WEATHER_ID,
      name: 'Weather',
      functions: [
        {
          name: 'current',
          wit_name: 'current',
          kind: 'query',
          about: 'Read current weather for a city',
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
  ],
}

describe('flowGraph type-safe catalogs and construction guards (FR-AUTO-229, FR-AUTO-230, FR-AUTO-236)', () => {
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
      expect(ids).not.toContain('is_empty')
      expect(ids).not.toContain('is_set')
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
    expect(
      operatorsForType({ type: 'time' }).find((o) => o.id === 'lt')?.label,
    ).toBe('before')
    expect(
      operatorsForType({ type: 'list', item: { type: 'string' } }).map(
        (o) => o.id,
      ),
    ).toEqual(expect.arrayContaining(['is_empty', 'is_set', 'list_contains']))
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
  })

  it('mirrors Rust scope Parts and type compatibility rules', () => {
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

    expect(isTypeCompatible({ type: 'integer' }, { type: 'float' })).toBe(true)
    expect(isTypeCompatible({ type: 'float' }, { type: 'integer' })).toBe(false)
    expect(isTypeCompatible({ type: 'url' }, { type: 'string' })).toBe(true)
    expect(isTypeCompatible({ type: 'boolean' }, { type: 'float' })).toBe(false)
    expect(isTypeCompatible({ type: 'any' }, { type: 'time' })).toBe(true)
  })

  it('enforces nested Map List depth limit, pure-only Map scope, formula mode, plugin schedule guards (commands & queries), and in-place formula conversion', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('a1', 'rules')
    const map1 = must(addNode(g, 'map_list', { values }))
    g = map1.graph

    // Inside Map List: pure transforms, conditions, logic gates, value sources, and nested Map List are allowed; side-effect actions are disallowed (`FR-AUTO-261`).
    expect(
      canAddNodeKind(g, 'map_list', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'conditional', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'logic_gate', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'value_source', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'set', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(false)
    expect(
      canAddNodeKind(g, 'append', { parentLoopId: map1.nodeId }).allowed,
    ).toBe(false)
    expect(
      canAddNodeKind(g, 'call', {
        parentLoopId: map1.nodeId,
        catalog: SAMPLE_CATALOG,
      }).allowed,
    ).toBe(false)

    // Nesting up to MAX_FLOW_NESTING_DEPTH (6) succeeds; depth 7 is rejected.
    let deepestMapId = map1.nodeId
    for (let depth = 2; depth <= MAX_FLOW_NESTING_DEPTH; depth += 1) {
      expect(
        canAddNodeKind(g, 'map_list', { parentLoopId: deepestMapId }).allowed,
      ).toBe(true)
      const nested = must(
        addNode(g, 'map_list', { parentLoopId: deepestMapId, values }),
      )
      g = nested.graph
      deepestMapId = nested.nodeId
    }
    expect(
      canAddNodeKind(g, 'map_list', { parentLoopId: deepestMapId }).allowed,
    ).toBe(false)

    // Value-change trigger blocks both `call` and `plugin_query` (`FR-AUTO-133`)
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
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    expect(canAddNodeKind(g, 'call', { catalog: SAMPLE_CATALOG }).allowed).toBe(
      false,
    )
    expect(
      canAddNodeKind(g, 'plugin_query', { catalog: SAMPLE_CATALOG }).allowed,
    ).toBe(false)

    // Formula mode allows ValueSource, Set & pure Transforms (including Map List and If / Else) only
    const formula = createEmptyFlowGraph('f1', 'formula')
    expect(canAddNodeKind(formula, 'set').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'value_source').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'column_aggregate').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'string_op').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'conditional').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'map_list').allowed).toBe(true)
    expect(canAddNodeKind(formula, 'trigger').allowed).toBe(false)
    expect(canAddNodeKind(formula, 'condition').allowed).toBe(false)
    expect(canAddNodeKind(formula, 'logic_gate').allowed).toBe(false)
    expect(canAddNodeKind(formula, 'append').allowed).toBe(false)
    expect(
      canAddNodeKind(formula, 'call', { catalog: SAMPLE_CATALOG }).allowed,
    ).toBe(false)
    expect(
      canAddNodeKind(formula, 'plugin_query', { catalog: SAMPLE_CATALOG })
        .allowed,
    ).toBe(false)

    // `convertFormulaToRules` converts `n1` in-place preserving ID, pos, and outgoing edges!
    const fSet = must(addNode(formula, 'set', { afterNodeId: 'n1', values }))
    const converted = convertFormulaToRules(fSet.graph)
    expect(converted.mode).toBe('rules')
    expect(converted.nodes.n1?.kind).toBe('trigger')
    expect(converted.nodes.n1?.pos).toEqual(fSet.graph.nodes.n1.pos)
    expect(converted.edges).toEqual(fSet.graph.edges)
    expect(canAddNodeKind(converted, 'condition').allowed).toBe(true)
    expect(canAddNodeKind(converted, 'logic_gate').allowed).toBe(true)
  })
})

describe('DR-0077 (FR-AUTO-237) Graph-First strictly localized mutations — zero card movement, zero ID reindexing, zero stolen wires', () => {
  it('adding any block never moves existing nodes and never alters existing edges', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('loc-add', 'rules')
    expect(g.nextId).toBe(2)
    expect(g.nodes.n1.pos).toEqual({ x: 40, y: 40 })
    expect(g.edges).toEqual([])

    const kinds = [
      'trigger',
      'value_source',
      'condition',
      'logic_gate',
      'math',
      'string_op',
      'conditional',
      'set',
      'append',
      'map_list',
    ] as const

    for (const kind of kinds) {
      const beforePos = snapshotPositions(g)
      const beforeEdges = [...g.edges]
      const beforeIds = Object.keys(g.nodes)
      const res = must(addNode(g, kind, { values, catalog: SAMPLE_CATALOG }))
      g = res.graph

      // Every previously existing node kept its EXACT ID and EXACT `{ x, y }`!
      for (const id of beforeIds) {
        expect(g.nodes[id]?.pos).toEqual(beforePos[id])
      }
      // Adding without `afterNodeId` alters 0 existing edges and adds 0 external edges
      // (`map_list` spawns only its own internal Start -> End identity wire).
      if (kind === 'map_list') {
        expect(g.edges.slice(0, beforeEdges.length)).toEqual(beforeEdges)
        expect(g.edges).toHaveLength(beforeEdges.length + 1)
        const internal = g.edges[g.edges.length - 1]
        expect(g.nodes[internal.fromNodeId]?.parentLoopId).toBe(res.nodeId)
        expect(g.nodes[internal.toNodeId]?.parentLoopId).toBe(res.nodeId)
      } else {
        expect(g.edges).toEqual(beforeEdges)
      }
      // New node snapped cleanly to the 20px grid
      const newPos = g.nodes[res.nodeId].pos
      expect(newPos.x % FLOW_GRID_SIZE).toBe(0)
      expect(newPos.y % FLOW_GRID_SIZE).toBe(0)
    }
  })

  it('connecting/disconnecting exec, bool, and data wires never moves cards, never reindexes IDs, and never alters unrelated edges', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('loc-wire', 'rules')
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const confRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_CONFIDENCE },
    }

    const vStatus = must(
      addNode(g, 'value_source', {
        ref: statusRef,
        pos: { x: 40, y: 200 },
        values,
      }),
    )
    const vConf = must(
      addNode(vStatus.graph, 'value_source', {
        ref: confRef,
        pos: { x: 40, y: 300 },
        values,
      }),
    )
    const c1 = must(
      addNode(vConf.graph, 'condition', { pos: { x: 340, y: 200 }, values }),
    )
    const c2 = must(
      addNode(c1.graph, 'condition', { pos: { x: 340, y: 340 }, values }),
    )
    const gate = must(
      addNode(c2.graph, 'logic_gate', {
        gateOp: 'and',
        pos: { x: 680, y: 240 },
        values,
      }),
    )
    const act = must(
      addNode(gate.graph, 'set', { pos: { x: 960, y: 40 }, values }),
    )
    g = act.graph

    const pinnedPositions = snapshotPositions(g)

    // Wire everything explicitly via `connectPorts` (unified `When` / `bool` wiring)
    g = connectPorts(g, 'n1', 'out', act.nodeId, 'gate', values)
    g = connectPorts(g, vStatus.nodeId, 'out', c1.nodeId, 'left', values)
    g = connectPorts(g, vConf.nodeId, 'out', c2.nodeId, 'left', values)
    g = connectPorts(g, c1.nodeId, 'out', gate.nodeId, 'in:0', values)
    g = connectPorts(g, c2.nodeId, 'out', gate.nodeId, 'in:1', values)
    g = connectPorts(g, gate.nodeId, 'out', act.nodeId, 'gate', values)

    expect(snapshotPositions(g)).toEqual(pinnedPositions)
    expect(g.edges).toHaveLength(6)
    expect(logicGateInputIds(g, gate.nodeId)).toEqual([c1.nodeId, c2.nodeId])

    // Wiring `in:add` on LogicGate increments `inputCount` and appends a 3rd bool input
    const c3 = must(
      addNode(g, 'condition', { pos: { x: 340, y: 480 }, values }),
    )
    g = connectPorts(c3.graph, c3.nodeId, 'out', gate.nodeId, 'in:add', values)
    const gateAfterAdd = g.nodes[gate.nodeId]
    expect(gateAfterAdd?.kind === 'logic_gate' && gateAfterAdd.inputCount).toBe(
      3,
    )
    expect(logicGateInputIds(g, gate.nodeId)).toEqual([
      c1.nodeId,
      c2.nodeId,
      c3.nodeId,
    ])

    // Disconnect ONLY the `vConf -> c2` edge: zero nodes deleted, zero positions moved, 6 other edges untouched!
    const confEdge = must(
      g.edges.find(
        (e) => e.fromNodeId === vConf.nodeId && e.toNodeId === c2.nodeId,
      ),
    )
    const otherEdgesBefore = g.edges.filter((e) => e.id !== confEdge.id)
    const posBeforeDisc = snapshotPositions(g)
    g = disconnectEdge(g, confEdge.id)
    expect(snapshotPositions(g)).toEqual(posBeforeDisc)
    expect(g.edges).toEqual(otherEdgesBefore)
    expect(g.nodes[vConf.nodeId]?.kind).toBe('value_source')
    expect(g.nodes[c2.nodeId]?.kind).toBe('condition')

    // Reconnect via `connectNodes` convenience helper
    g = connectNodes(g, vConf.nodeId, c2.nodeId, undefined, values)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === vConf.nodeId &&
          e.toNodeId === c2.nodeId &&
          e.toPortId === 'left',
      ),
    ).toBe(true)

    // 1-click toggle AND -> OR -> NOT
    g = setLogicGateOp(g, gate.nodeId, 'or', values)
    expect(nodeSummary(g.nodes[gate.nodeId], values, g)).toBe('Match Any (OR)')
    g = setLogicGateOp(g, gate.nodeId, 'not', values)
    expect(nodeSummary(g.nodes[gate.nodeId], values, g)).toBe('NOT')
    expect(logicGateInputIds(g, gate.nodeId)).toEqual([c1.nodeId])
    expect(
      canConnectPorts(g, c2.nodeId, 'out', gate.nodeId, 'in:1', values).ok,
    ).toBe(false)

    // Cycle prevention in logic gates
    const outer = must(
      addNode(g, 'logic_gate', {
        gateOp: 'or',
        pos: { x: 860, y: 240 },
        values,
      }),
    )
    g = connectPorts(
      outer.graph,
      gate.nodeId,
      'out',
      outer.nodeId,
      'in:0',
      values,
    )
    expect(
      canConnectPorts(g, outer.nodeId, 'out', gate.nodeId, 'in:0', values).ok,
    ).toBe(false)
  })

  it('splicing + on Trigger 1 -> Set Value while Trigger 2 -> Set Value & Match All -> Set Value (When) exist ONLY splits Trigger 1 -> New -> Set Value', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('splice-t1-only', 'rules')
    g.name = 'Scoped splice'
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
        pos: { x: 40, y: 180 },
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
    const gate = must(
      addNode(t2.graph, 'logic_gate', {
        gateOp: 'and',
        pos: { x: 400, y: 240 },
        values,
      }),
    )
    const setAct = must(
      addNode(gate.graph, 'set', { pos: { x: 760, y: 40 }, values }),
    )
    g = connectPorts(setAct.graph, 'n1', 'out', setAct.nodeId, 'gate', values)
    g = connectPorts(g, t2.nodeId, 'out', setAct.nodeId, 'gate', values)
    g = connectPorts(g, gate.nodeId, 'out', setAct.nodeId, 'gate', values)

    const beforePos = snapshotPositions(g)
    const t1Edge = must(
      g.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === setAct.nodeId,
      ),
    )
    const t2Edge = must(
      g.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === t2.nodeId &&
          e.toNodeId === setAct.nodeId,
      ),
    )
    const gateEdge = must(
      g.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === gate.nodeId &&
          e.toNodeId === setAct.nodeId &&
          e.toPortId === 'gate',
      ),
    )

    const steps = insertableStepsBetween(g, t1Edge.id, values)
    const setStep = must(
      steps.find((s) => s.kind === 'value_source' && s.category === 'action'),
    )
    const spliced = must(insertStepOnEdge(g, t1Edge.id, setStep, values))
    g = spliced.graph

    // 1. ZERO existing cards moved!
    for (const [id, pos] of Object.entries(beforePos)) {
      expect(g.nodes[id].pos).toEqual(pos)
    }
    // 2. ONLY `t1Edge` was split into `n1 -> newNode -> setAct`!
    expect(g.edges.some((e) => e.id === t1Edge.id)).toBe(false)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === spliced.nodeId,
      ),
    ).toBe(true)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === spliced.nodeId &&
          e.toNodeId === setAct.nodeId,
      ),
    ).toBe(true)
    // 3. `Trigger 2 -> Set Value` AND `Match All -> Set Value (When)` are 100% UNTOUCHED!
    expect(g.edges).toContainEqual(t2Edge)
    expect(g.edges).toContainEqual(gateEdge)
  })

  it('splicing + on #Status -> Condition 1 while #Status -> Set Value exists leaves #Status -> Set Value 100% untouched', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('splice-data-fanout', 'rules')
    const statusRef = {
      kind: 'page_value' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
    }
    const vStatus = must(
      addNode(g, 'value_source', {
        ref: statusRef,
        pos: { x: 40, y: 200 },
        values,
      }),
    )
    const cond1 = must(
      addNode(vStatus.graph, 'condition', { pos: { x: 400, y: 200 }, values }),
    )
    const setAct = must(
      addNode(cond1.graph, 'set', { pos: { x: 760, y: 40 }, values }),
    )
    g = updateNode(
      setAct.graph,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
    )
    g = connectPorts(g, vStatus.nodeId, 'out', cond1.nodeId, 'left', values)
    g = connectPorts(g, vStatus.nodeId, 'out', setAct.nodeId, 'value', values)

    const beforePos = snapshotPositions(g)
    const toCondEdge = must(
      g.edges.find(
        (e) => e.fromNodeId === vStatus.nodeId && e.toNodeId === cond1.nodeId,
      ),
    )
    const toSetEdge = must(
      g.edges.find(
        (e) => e.fromNodeId === vStatus.nodeId && e.toNodeId === setAct.nodeId,
      ),
    )

    const steps = insertableStepsBetween(g, toCondEdge.id, values)
    const trimStep = must(steps.find((s) => s.id === 'str:trim'))
    const spliced = must(insertStepOnEdge(g, toCondEdge.id, trimStep, values))
    g = spliced.graph

    // 0 existing nodes moved!
    for (const [id, pos] of Object.entries(beforePos)) {
      expect(g.nodes[id].pos).toEqual(pos)
    }
    // `vStatus -> setAct` is 100% untouched!
    expect(g.edges).toContainEqual(toSetEdge)
    // `vStatus -> trim -> cond1` is wired cleanly!
    expect(g.edges.some((e) => e.id === toCondEdge.id)).toBe(false)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === vStatus.nodeId &&
          e.toNodeId === spliced.nodeId &&
          e.toPortId === 'input',
      ),
    ).toBe(true)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === spliced.nodeId &&
          e.toNodeId === cond1.nodeId &&
          e.toPortId === 'left',
      ),
    ).toBe(true)
  })

  it('spawnValueForPort spawns a 20px-grid ValueSource at dropPos, connects it, reconciles Condition.operator, and never moves existing cards', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('spawn-val', 'rules')
    const cond = must(
      addNode(g, 'condition', { pos: { x: 400, y: 200 }, values }),
    )
    // Condition initially has `starts_with` (string-only operator)
    g = updateNode(cond.graph, cond.nodeId, (n) =>
      n.kind === 'condition' && n.row.kind === 'compare'
        ? { ...n, row: { ...n.row, operator: 'starts_with' } }
        : n,
    )
    const beforePos = snapshotPositions(g)

    const spawned = must(
      spawnValueForPort(
        g,
        cond.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_CONFIDENCE } },
        { x: 113, y: 211 },
        values,
      ),
    )
    g = spawned.graph

    // Existing cards did NOT move
    for (const [id, pos] of Object.entries(beforePos)) {
      expect(g.nodes[id].pos).toEqual(pos)
    }
    // New ValueSource snapped to 20px grid near dropPos
    expect(g.nodes[spawned.nodeId]?.pos).toEqual({ x: 120, y: 220 })
    // Edge connects directly into `cond.left`
    expect(
      g.edges.some(
        (e) =>
          e.id === spawned.edgeId &&
          e.fromNodeId === spawned.nodeId &&
          e.toNodeId === cond.nodeId &&
          e.toPortId === 'left',
      ),
    ).toBe(true)
    // Operator automatically reconciled from string-only `starts_with` to numeric `eq`!
    const updatedCond = g.nodes[cond.nodeId]
    expect(
      updatedCond?.kind === 'condition' &&
        updatedCond.row.kind === 'compare' &&
        updatedCond.row.operator,
    ).toBe('eq')
  })
})

describe('flowGraph bidirectional type-constrained wire insertion & Plugin Queries (FR-AUTO-130–138, FR-AUTO-236)', () => {
  it('enforces strict left-input & right-output type matching across all canonical wire scenarios', () => {
    const values = sampleValues()

    // 1. [#Status : string] -> [Set #Title : string]
    let g1 = createEmptyFlowGraph('bi-1', 'rules')
    const s1 = must(addNode(g1, 'set', { afterNodeId: 'n1', values }))
    g1 = updateNode(
      s1.graph,
      s1.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
    )
    const sp1 = must(
      spawnValueForPort(
        g1,
        s1.nodeId,
        'value',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    )
    g1 = sp1.graph
    const strSteps = insertableStepsBetween(g1, sp1.edgeId, values)
    const strIds = strSteps.map((s) => s.id)
    expect(strIds).toEqual(
      expect.arrayContaining(['str:trim', 'str:lower', 'str:upper']),
    )
    expect(strIds).not.toContain('str:length')
    expect(strIds).not.toContain('cond:is_empty')
    expect(strSteps.some((s) => s.kind === 'condition')).toBe(false)

    // 1b. [#Status : string] -> [Set #Count : integer] => ONLY `str:length`
    expect(
      insertableStepsForTypes(
        { type: 'string' },
        { type: 'integer' },
        { targetPortKind: 'data' },
      ).map((s) => s.id),
    ).toEqual(['str:length'])

    // 2. [#Confidence : integer] -> [AND : boolean] => numeric comparisons only (no is_empty!)
    const intToBoolIds = insertableStepsForTypes(
      { type: 'integer' },
      { type: 'boolean' },
      { targetPortKind: 'bool' },
    ).map((s) => s.id)
    expect(intToBoolIds).toEqual([
      'cond:eq',
      'cond:neq',
      'cond:gt',
      'cond:gte',
      'cond:lt',
      'cond:lte',
    ])

    // 3. [#Confidence : integer] -> [Set #Count : integer] => Math ops
    let g3 = createEmptyFlowGraph('bi-3', 'rules')
    const s3 = must(addNode(g3, 'set', { afterNodeId: 'n1', values }))
    g3 = updateNode(
      s3.graph,
      s3.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_COUNT } }
          : n,
      values,
    )
    const sp3 = must(
      spawnValueForPort(
        g3,
        s3.nodeId,
        'value',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_CONFIDENCE } },
        undefined,
        values,
      ),
    )
    g3 = sp3.graph
    const intSteps = insertableStepsBetween(g3, sp3.edgeId, values)
    expect(intSteps.map((s) => s.id)).toEqual(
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
    expect(
      intSteps.every((s) => s.kind === 'math' || s.kind === 'conditional'),
    ).toBe(true)

    // 4. [#Expenses : []row] -> [Set #Total : float] => numeric column aggregates + row count
    //    (Wire #Expenses before picking #Total target so the wire exists, then pick #Total and inspect splice options!)
    let g4 = createEmptyFlowGraph('bi-4', 'rules')
    const s4 = must(addNode(g4, 'set', { afterNodeId: 'n1', values }))
    const sp4 = must(
      spawnValueForPort(
        s4.graph,
        s4.nodeId,
        'value',
        { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        undefined,
        values,
      ),
    )
    g4 = updateNode(
      sp4.graph,
      s4.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TOTAL } }
          : n,
      values,
    )
    const expFloatIds = insertableStepsBetween(g4, sp4.edgeId, values).map(
      (s) => s.id,
    )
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
    expect(expFloatIds).not.toContain('tx:filter_list')

    // 5. [#Expenses : []row] -> [Map List : []any] => Filter List + list-preserving ops (excludes scalar aggregates like sum)
    let g5 = createEmptyFlowGraph('bi-5', 'rules')
    const map5 = must(addNode(g5, 'map_list', { values }))
    const sp5 = must(
      spawnValueForPort(
        map5.graph,
        map5.nodeId,
        'list',
        { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        undefined,
        values,
      ),
    )
    g5 = sp5.graph
    const expLoopSteps = insertableStepsBetween(g5, sp5.edgeId, values)
    const expLoopIds = expLoopSteps.map((s) => s.id)
    expect(expLoopIds).toContain('tx:filter_list')
    expect(expLoopIds).toContain('agg:reverse')
    expect(expLoopIds).toContain('agg:take')
    expect(expLoopIds).not.toContain(`agg:sum:${COL_AMOUNT}`)

    // 6. [Condition : bool] -> [Set : gate] => AND / OR / NOT logic gates only
    let g6 = createEmptyFlowGraph('bi-6', 'rules')
    const c6 = must(addNode(g6, 'condition', { values }))
    const a6 = must(addNode(c6.graph, 'set', { afterNodeId: 'n1', values }))
    g6 = connectPorts(a6.graph, c6.nodeId, 'out', a6.nodeId, 'gate', values)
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
    const splicedNot = must(
      insertStepOnEdge(g6, boolEdge.id, boolSteps[2], values),
    )
    expect(
      splicedNot.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === c6.nodeId &&
          e.toNodeId === splicedNot.nodeId &&
          e.toPortId === 'in:0',
      ),
    ).toBe(true)
    expect(
      splicedNot.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === splicedNot.nodeId &&
          e.toNodeId === a6.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // 7. Bridge helper: refuses invalid `is_empty` on integer -> AND, accepts `gte`!
    const gateRes = must(addNode(g3, 'logic_gate', { gateOp: 'and', values }))
    expect(
      insertBridgeConditionBetween(
        gateRes.graph,
        sp3.nodeId,
        'out',
        gateRes.nodeId,
        'in:0',
        'is_empty',
        { values },
      ),
    ).toBeNull()
    const bridged = must(
      insertBridgeConditionBetween(
        gateRes.graph,
        sp3.nodeId,
        'out',
        gateRes.nodeId,
        'in:0',
        'gte',
        { right: { kind: 'literal', valueType: 'integer', value: 50 }, values },
      ),
    )
    expect(
      bridged.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === bridged.nodeId &&
          e.toNodeId === gateRes.nodeId &&
          e.toPortId === 'in:0',
      ),
    ).toBe(true)
  })

  it('supports first-class Plugin Queries (ports, bidirectional wire splice on scheduled branches, Call result port hiding on nothing, and FR-AUTO-133 diagnostics)', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('pq-1', 'rules')
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '1',
                  unit: 'hours',
                },
              },
            ],
          }
        : n,
    )

    // Add `plugin_query` node directly & check its Plugin accent category and typed ports!
    const pq = must(
      addNode(g, 'plugin_query', { values, catalog: SAMPLE_CATALOG }),
    )
    expect(pq.graph.nodes[pq.nodeId]?.category).toBe('plugin')
    const pqPorts = computeNodePorts(
      pq.graph.nodes[pq.nodeId],
      pq.graph,
      values,
      SAMPLE_CATALOG,
    )
    expect(pqPorts.find((p) => p.id === 'arg:0')).toMatchObject({
      side: 'in',
      kind: 'data',
      label: 'city',
      valueType: { type: 'string' },
    })
    expect(pqPorts.find((p) => p.id === 'out')).toMatchObject({
      side: 'out',
      kind: 'data',
      valueType: {
        type: 'record',
        fields: {
          temperature: { type: 'float' },
          summary: { type: 'string' },
        },
      },
    })

    // CallNode with `returns: nothing` hides `result` port even when `as` is set
    const pingCall = must(
      addNode(g, 'call', {
        afterNodeId: 'n1',
        values,
        catalog: SAMPLE_CATALOG,
      }),
    )
    const pingUpdated = updateNode(
      pingCall.graph,
      pingCall.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginInstallationId: SLACK_ID,
              functionName: 'ping',
              as: 'ignored',
            }
          : n,
      values,
      SAMPLE_CATALOG,
    )
    const pingPorts = computeNodePorts(
      pingUpdated.nodes[pingCall.nodeId],
      pingUpdated,
      values,
      SAMPLE_CATALOG,
    )
    expect(pingPorts.some((p) => p.id === 'result')).toBe(false)

    // Scheduled branch offers compatible 1-parameter `weather.current.temperature` on `string -> float` wire!
    const setTotal = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    let sg = updateNode(
      setTotal.graph,
      setTotal.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TOTAL } }
          : n,
      values,
    )
    const cityVal = must(
      addNode(sg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    sg = cityVal.graph
    // Wire `#Status` -> `Set #Total` via `insertableStepsForTypes` or via a `string -> string` wire (`weather.current.summary`)!
    const setTitle = must(addNode(sg, 'set', { afterNodeId: 'n1', values }))
    sg = updateNode(
      setTitle.graph,
      setTitle.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
    )
    sg = connectPorts(
      sg,
      cityVal.nodeId,
      'out',
      setTitle.nodeId,
      'value',
      values,
    )
    const cityToTitleEdge = must(
      sg.edges.find(
        (e) =>
          e.fromNodeId === cityVal.nodeId && e.toNodeId === setTitle.nodeId,
      ),
    )
    const schedSteps = insertableStepsBetween(
      sg,
      cityToTitleEdge.id,
      values,
      SAMPLE_CATALOG,
    )
    expect(schedSteps.map((s) => s.id)).toContain(
      `plugin_query:${WEATHER_ID}.current.summary`,
    )
    expect(schedSteps.map((s) => s.id)).not.toContain(
      `plugin_query:${WEATHER_ID}.current.temperature`,
    )

    // Splicing `Weather.current.summary` wires `#Status -> Weather.current.summary (arg:0) -> Set #Title`!
    const summaryStep = must(
      schedSteps.find((s) => s.id === `plugin_query:${WEATHER_ID}.current.summary`),
    )
    const splicedPQ = must(
      insertStepOnEdge(
        sg,
        cityToTitleEdge.id,
        summaryStep,
        values,
        SAMPLE_CATALOG,
      ),
    )
    expect(splicedPQ.graph.nodes[splicedPQ.nodeId]?.category).toBe('plugin')
    expect(
      splicedPQ.graph.edges.some(
        (e) =>
          e.fromNodeId === cityVal.nodeId &&
          e.toNodeId === splicedPQ.nodeId &&
          e.toPortId === 'arg:0',
      ),
    ).toBe(true)

    // Switching trigger to value-change immediately flags `FR-AUTO-133` on the `plugin_query` node!
    const badTrigger = updateNode(
      splicedPQ.graph,
      'n1',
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
      SAMPLE_CATALOG,
    )
    expect(
      graphProblems(badTrigger, values, SAMPLE_CATALOG).some(
        (p) =>
          p.nodeId === splicedPQ.nodeId &&
          p.live === true &&
          p.message.includes('Plugin queries require a scheduled trigger'),
      ),
    ).toBe(true)
  })
})

describe('flowGraph pure reachability scope, shared triggers & loop safety (FR-AUTO-233, FR-AUTO-236)', () => {
  it('computes trigger scope purely by graph reachability, gates trigger-specific outputs on shared branches, and restores scope on disconnect', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('mt-1', 'rules')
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
    const act1 = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    g = updateNode(
      act1.graph,
      act1.nodeId,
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

    expect(upstreamTriggerIds(g, act1.nodeId)).toEqual(['n1'])
    expect(reachingTriggers(g, act1.nodeId)).toHaveLength(1)
    expect(isSharedTriggerBranch(g, act1.nodeId)).toBe(false)
    expect(triggerScopeOf(g, act1.nodeId, values)?.label).toBe('Expenses')

    expect(
      availableDataPills(g, act1.nodeId, values, SAMPLE_CATALOG)
        .filter((p) => p.group === 'trigger')
        .map((p) => p.label),
    ).toEqual([
      '#Expenses',
      'old(#Expenses)',
      'added(#Expenses)',
      'removed(#Expenses)',
      'edited(#Expenses)',
    ])

    // Add an independent 2nd Trigger -> Action branch using `old(#Status)`!
    const t2 = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_STATUS },
            event: 'changed',
          },
        ],
        values,
      }),
    )
    const act2 = must(
      addNode(t2.graph, 'set', { afterNodeId: t2.nodeId, values }),
    )
    g = updateNode(
      act2.graph,
      act2.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
    )
    const oldStatusSpawn = must(
      spawnValueForPort(
        g,
        act2.nodeId,
        'value',
        {
          kind: 'page_value',
          attrs: { doc: DOC, property: PROP_STATUS },
          of: 'old',
        },
        undefined,
        values,
      ),
    )
    g = oldStatusSpawn.graph
    expect(graphProblems(g, values)).toEqual([])

    // Converge a 3rd trigger onto `act2`: ALLOWED by `connectPorts`, immediately flagged by `graphProblems`!
    const t3 = must(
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
    g = connectPorts(t3.graph, t3.nodeId, 'out', act2.nodeId, 'gate', values)
    expect(upstreamTriggerIds(g, act2.nodeId)).toEqual([t2.nodeId, t3.nodeId])
    expect(isSharedTriggerBranch(g, act2.nodeId)).toBe(true)
    expect(triggerScopeOf(g, act2.nodeId, values)).toBeNull()
    expect(
      availableDataPills(g, act2.nodeId, values).filter(
        (p) => p.group === 'trigger',
      ),
    ).toEqual([])
    expect(
      graphProblems(g, values).some(
        (p) =>
          p.nodeId === act2.nodeId &&
          p.live === true &&
          p.message.includes('Trigger-specific outputs'),
      ),
    ).toBe(true)

    // `canConnectPorts` refuses wiring a NEW `old(#Status)` onto a condition guarding the shared `act2`!
    const sharedCond = must(addNode(g, 'condition', { values }))
    g = connectPorts(
      sharedCond.graph,
      sharedCond.nodeId,
      'out',
      act2.nodeId,
      'gate',
      values,
    )
    const refused = canConnectPorts(
      g,
      oldStatusSpawn.nodeId,
      'out',
      sharedCond.nodeId,
      'left',
      values,
    )
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toContain('single trigger')

    // Disconnecting `t3 -> act2` restores exclusive single-trigger scope & clears the live error!
    const t3Edge = must(
      g.edges.find((e) => e.kind === 'bool' && e.fromNodeId === t3.nodeId),
    )
    g = disconnectEdge(g, t3Edge.id)
    expect(isSharedTriggerBranch(g, act2.nodeId)).toBe(false)
    expect(
      graphProblems(g, values).some(
        (p) => p.nodeId === act2.nodeId && p.live === true,
      ),
    ).toBe(false)
  })

  it('marks removed() For-Each loops read-only, omits old(item.*), and surfaces preceding Plugin Call fields', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('loop-ro', 'rules')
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
    const mapNode = must(addNode(g, 'map_list', { values }))
    g = updateNode(mapNode.graph, mapNode.nodeId, (n) =>
      n.kind === 'map_list' ? { ...n, itemName: 'row' } : n,
    )
    const removedVal = must(
      spawnValueForPort(
        g,
        mapNode.nodeId,
        'list',
        {
          kind: 'page_value',
          attrs: { doc: DOC, block: TABLE_EXPENSES },
          of: 'removed',
        },
        undefined,
        values,
      ),
    )
    g = removedVal.graph
    expect(isLoopReadOnly(g, mapNode.nodeId)).toBe(false)

    const inner = must(
      addNode(g, 'math', { parentLoopId: mapNode.nodeId, values }),
    )
    const innerPills = availableDataPills(inner.graph, inner.nodeId, values)
    expect(innerPills.some((p) => p.label === 'row.#Amount')).toBe(true)
    expect(innerPills.some((p) => p.label === 'old(row.#Amount)')).toBe(false)

    // Preceding Plugin Call result pills & strict execution-order validation
    let pg = createEmptyFlowGraph('p1', 'rules')
    const call = must(
      addNode(pg, 'call', {
        afterNodeId: 'n1',
        values,
        catalog: SAMPLE_CATALOG,
      }),
    )
    pg = updateNode(
      call.graph,
      call.nodeId,
      (n) => (n.kind === 'call' ? { ...n, as: 'msg' } : n),
      values,
      SAMPLE_CATALOG,
    )
    const afterSet = must(
      addNode(pg, 'set', { afterNodeId: call.nodeId, values }),
    )
    const beforeSet = must(addNode(afterSet.graph, 'set', { afterNodeId: 'n1', values }))
    // Wire `beforeSet` strictly BEFORE `call` so pulling `call.result -> beforeSet.value` would form a loop!
    pg = connectPorts(beforeSet.graph, beforeSet.nodeId, 'then', call.nodeId, 'gate', values, SAMPLE_CATALOG)

    expect(precedingCallNodes(pg, afterSet.nodeId).map((c) => c.id)).toEqual([
      call.nodeId,
    ])
    expect(
      canConnectPorts(
        pg,
        call.nodeId,
        'result',
        beforeSet.nodeId,
        'value',
        values,
        SAMPLE_CATALOG,
      ).ok,
    ).toBe(false)

    const pills = availableDataPills(
      pg,
      afterSet.nodeId,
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

describe('flowLayout 20px grid, ports, non-moving layout, Tidy DAG, diagnostics & serialization (FR-AUTO-231, FR-AUTO-237)', () => {
  it('always exposes gate (When) port on top-level actions, tints Condition.left, shows Condition.right, and routes every edge with 0px drift', () => {
    const values = sampleValues()
    expect(snapToFlowGrid({ x: 47, y: 92 })).toEqual({ x: 40, y: 100 })
    expect(snapToFlowGrid({ x: -0, y: -11 })).toEqual({ x: 0, y: -20 })

    let g = createEmptyFlowGraph('layout-v3', 'rules')
    const vStatus = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vConf = must(
      addNode(vStatus.graph, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: PROP_CONFIDENCE },
        },
        values,
      }),
    )
    const c1 = must(addNode(vConf.graph, 'condition', { values }))
    const c2 = must(addNode(c1.graph, 'condition', { values }))
    const gate = must(
      addNode(c2.graph, 'logic_gate', { gateOp: 'and', values }),
    )
    const act = must(addNode(gate.graph, 'set', { afterNodeId: 'n1', values }))
    g = connectPorts(
      act.graph,
      vStatus.nodeId,
      'out',
      c1.nodeId,
      'left',
      values,
    )
    g = connectPorts(g, vConf.nodeId, 'out', c2.nodeId, 'left', values)
    g = connectPorts(g, c1.nodeId, 'out', gate.nodeId, 'in:0', values)
    g = connectPorts(g, c2.nodeId, 'out', gate.nodeId, 'in:1', values)
    g = connectPorts(g, gate.nodeId, 'out', act.nodeId, 'gate', values)

    // Tidy arranges Col 0 (Trigger/Values) < Col 1 (Conditions) < Col 2 (Gate) < Col 3 (Action) on 20px grid!
    g = tidyFlowLayout(g, values)
    for (const node of Object.values(g.nodes)) {
      expect(node.pos.x % FLOW_GRID_SIZE).toBe(0)
      expect(node.pos.y % FLOW_GRID_SIZE).toBe(0)
    }

    const layout = computeFlowLayout(g, values)
    const trigR = layout.nodes.n1
    const vStatusR = layout.nodes[vStatus.nodeId]
    const c1R = layout.nodes[c1.nodeId]
    const gateR = layout.nodes[gate.nodeId]
    const actR = layout.nodes[act.nodeId]

    // Strict left-to-right column progression (FR-AUTO-247, FR-AUTO-268):
    // Trigger ALWAYS stays in the leftmost column (col 0) on the topmost row
    // matching where it is used (`actR.y`), while writable page reference blocks
    // use standard multi-port dimensions (exposing optional When/Set/Then ports).
    expect(vStatusR.width).toBe(NODE_WIDTH)
    expect(vStatusR.height).toBeGreaterThan(VALUE_NODE_HEIGHT)
    expect(gateR.width).toBe(GATE_NODE_WIDTH)
    expect(trigR.x).toBe(vStatusR.x)
    expect(trigR.y).toBe(actR.y)
    expect(vStatusR.y).toBeGreaterThan(trigR.y)
    expect(vStatusR.x + vStatusR.width).toBeLessThan(c1R.x)
    expect(c1R.x + c1R.width).toBeLessThan(gateR.x)
    expect(gateR.x + gateR.width).toBeLessThan(actR.x)
    expect(gateR.y).toBe(actR.y)

    // Top-level action ALWAYS has `gate` port; Condition.left tints with connected `string` type; Condition.right exists!
    expect(actR.ports.some((p) => p.id === 'gate' && p.kind === 'bool')).toBe(
      true,
    )
    expect(c1R.ports.find((p) => p.id === 'left')?.valueType).toEqual({
      type: 'string',
    })
    expect(c1R.ports.find((p) => p.id === 'right')).toMatchObject({
      side: 'in',
      kind: 'data',
      label: 'Compare to',
    })

    // ZERO vertical drift on EVERY laid-out edge!
    expect(layout.edges).toHaveLength(6)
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

    // Compact Map List card sizing & independent local inner-canvas coordinates (FR-AUTO-261)!
    let lg = createEmptyFlowGraph('map-layout', 'rules')
    const mapRes = must(addNode(lg, 'map_list', { values }))
    const b1 = must(
      addNode(mapRes.graph, 'string_op', {
        parentLoopId: mapRes.nodeId,
        values,
      }),
    )
    const b2 = must(
      addNode(b1.graph, 'string_op', { parentLoopId: mapRes.nodeId, values }),
    )
    lg = b2.graph
    const beforeRoot = computeFlowLayout(lg, values)
    const beforeInner = computeFlowLayout(lg, values, undefined, mapRes.nodeId)
    const mapR = beforeRoot.nodes[mapRes.nodeId]
    const b1R = beforeInner.nodes[b1.nodeId]
    const b2R = beforeInner.nodes[b2.nodeId]
    expect(mapR.width).toBe(NODE_WIDTH)
    expect(mapR.height).toBeGreaterThanOrEqual(NODE_HEIGHT + MAP_SUMMARY_HEIGHT)
    expect(beforeRoot.nodes[b1.nodeId]).toBeUndefined()
    expect(b1R).toBeDefined()
    expect(b2R).toBeDefined()

    // Dragging the compact Map List card on the root canvas never shifts its inner canvas coordinates.
    const movedMap = setNodePosition(lg, mapRes.nodeId, {
      x: mapR.x + 100,
      y: mapR.y + 60,
    })
    const afterInner = computeFlowLayout(
      movedMap,
      values,
      undefined,
      mapRes.nodeId,
    )
    expect(afterInner.nodes[b1.nodeId].x).toBe(b1R.x)
    expect(afterInner.nodes[b1.nodeId].y).toBe(b1R.y)

    // `moveActionNode` swaps adjacent top-level actions cleanly
    const lin = createEmptyFlowGraph('lin-swap', 'rules')
    const a1 = must(addNode(lin, 'set', { afterNodeId: 'n1', values }))
    const a2 = must(
      addNode(a1.graph, 'append', { afterNodeId: a1.nodeId, values }),
    )
    const swapped = moveActionNode(a2.graph, a2.nodeId, -1)
    expect(
      swapped.edges.some(
        (e) => e.fromNodeId === 'n1' && e.toNodeId === a2.nodeId,
      ),
    ).toBe(true)
    expect(
      swapped.edges.some(
        (e) => e.fromNodeId === a2.nodeId && e.toNodeId === a1.nodeId,
      ),
    ).toBe(true)

    // Refuses deleting the last Trigger; deletes non-root nodes cleanly
    expect(removeNode(lin, 'n1').nodes.n1).toBeDefined()
    expect(removeNode(a2.graph, a2.nodeId).nodes[a2.nodeId]).toBeUndefined()

    const curve = cubicBezierPath({ x: 0, y: 50 }, { x: 200, y: 150 })
    expect(curve.d).toMatch(/^M 0 50 C .* 182 150 L 200 150$/)
    expect(curve.mid).toEqual({ x: 91, y: 100 })
  })

  it('graphProblems ignores unconnected draft cards, detects FR-AUTO-198 target collisions, cycles, and maps compiled rule diagnostics cleanly', () => {
    const values = sampleValues()

    // 1. Valid connected flow + unconnected draft Condition, LogicGate, Transform, Set, and Trigger => 0 problems!
    let g = createEmptyFlowGraph('draft-ok', 'rules')
    g.name = 'Clean flow'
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
    const setOk = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    g = updateNode(setOk.graph, setOk.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TITLE },
            value: { kind: 'literal', valueType: 'string', value: 'Done' },
          }
        : n,
    )
    // Add a bunch of completely unconnected incomplete draft cards on the side!
    g = must(addNode(g, 'condition', { values })).graph
    g = must(addNode(g, 'logic_gate', { values })).graph
    g = must(addNode(g, 'math', { values })).graph
    g = must(addNode(g, 'set', { values })).graph
    g = must(addNode(g, 'trigger', { values })).graph

    expect(graphProblems(g, values)).toEqual([])

    // 2. Wire an empty Condition into `setOk.gate` => immediately flagged as incomplete on that Condition!
    const wiredEmptyCond = must(addNode(g, 'condition', { values }))
    const withEmptyGuard = connectPorts(
      wiredEmptyCond.graph,
      wiredEmptyCond.nodeId,
      'out',
      setOk.nodeId,
      'gate',
      values,
    )
    expect(
      graphProblems(withEmptyGuard, values).some(
        (p) => p.nodeId === wiredEmptyCond.nodeId && p.incomplete === true,
      ),
    ).toBe(true)

    // 3. FR-AUTO-198 cross-rule target collision: two separate branches both `set` `#Title`!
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
    const setClash = must(
      addNode(t2.graph, 'set', { afterNodeId: t2.nodeId, values }),
    )
    const colliding = updateNode(setClash.graph, setClash.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_TITLE },
            value: { kind: 'literal', valueType: 'string', value: 'Other' },
          }
        : n,
    )
    expect(
      graphProblems(colliding, values).some(
        (p) =>
          p.nodeId === setClash.nodeId &&
          p.message.includes('another branch writes too'),
      ),
    ).toBe(true)

    // 4. Direct cycle detection (constructed manually to verify defensive graph check)
    const cyclic: FlowGraph = {
      ...g,
      edges: [
        ...g.edges,
        {
          id: 'bad-cycle',
          kind: 'bool',
          fromNodeId: setOk.nodeId,
          fromPortId: 'then',
          toNodeId: 'n1',
          toPortId: 'out',
        },
      ],
    }
    expect(
      graphProblems(cyclic, values).some(
        (p) => p.live === true && p.message.includes('cycle'),
      ),
    ).toBe(true)

    // 5. `mapProblemsToNodes` routes WASM rule diagnostics via `compileFlowWithMap().ruleNodeMap`
    const { ruleNodeMap } = compileFlowWithMap(g, values)
    const wasmProbs: AutomationProblem[] = [
      { part: 'header', rule: 0, message: 'bad header' },
      { part: 'action', index: 0, rule: 0, message: 'bad action' },
      { part: 'definition', message: 'global issue' },
    ]
    const mapped = mapProblemsToNodes(g, wasmProbs, ruleNodeMap)
    expect(mapped.byNode.n1).toHaveLength(1)
    expect(mapped.byNode[setOk.nodeId]).toHaveLength(1)
    expect(mapped.global).toHaveLength(1)

    // 6. Calm onboarding hides incomplete notices before Save while surfacing live errors
    const fresh = createEmptyFlowGraph('fresh-calm', 'rules')
    const freshProbs = graphProblems(fresh, values)
    expect(
      visibleFlowProblems(freshProbs, { isNew: true, saveAttempted: false }),
    ).toEqual([])
    expect(
      visibleFlowProblems(freshProbs, { isNew: true, saveAttempted: true })
        .length,
    ).toBeGreaterThan(0)
  })

  it('serializeFlowGraph / deserializeFlowGraph round-trips losslessly and enforces Rust StoredFlowGraph bounds', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('ser-1', 'rules')
    g.name = 'Persisted graph'
    const v = must(
      addNode(g, 'value_source', {
        pos: { x: 40, y: 200 },
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const act = must(
      addNode(v.graph, 'set', {
        pos: { x: 420, y: 40 },
        afterNodeId: 'n1',
        values,
      }),
    )
    g = connectPorts(act.graph, v.nodeId, 'out', act.nodeId, 'value', values)

    const stored = must(serializeFlowGraph(g))
    expect(stored.v).toBe(1)
    expect(stored.mode).toBe('rules')
    expect(stored.nodes).toHaveLength(3)
    expect(stored.edges).toHaveLength(2)

    const restored = deserializeFlowGraph(
      stored,
      g.id,
      g.name,
      g.enabled,
      [],
      values,
    )
    expect(restored.nextId).toBe(g.nextId)
    expect(restored.nodes).toEqual(g.nodes)
    expect(restored.edges).toEqual(g.edges)

    // Bounds sanitation matches Rust `validate_flow`
    const tooMany = Array.from({ length: MAX_FLOW_NODES + 10 }, (_, i) => ({
      id: `n${i + 1}`,
      kind: 'trigger',
      pos: { x: i * 20, y: 0 },
      data: { events: [] },
    }))
    const sanitized = must(
      sanitizeFlowGraph({ v: 1, mode: 'rules', nodes: tooMany, edges: [] }),
    )
    expect(sanitized.nodes).toHaveLength(MAX_FLOW_NODES)
    expect(
      sanitizeFlowGraph({ v: 2, mode: 'rules', nodes: [], edges: [] }),
    ).toBeUndefined()
  })

  it('guards against crafted cyclic bodyNodeIds, self-loop/cyclic data edges, plugin arity changes, orphan ports, Call->Set reorder cycles, and incomplete Call args (FR-AUTO-237)', () => {
    const values = sampleValues()
    const zeroArgCatalog: PluginCatalog = {
      plugins: [
        ...SAMPLE_CATALOG.plugins,
        {
          id: STATUS_ID,
          name: 'Status',
          functions: [
            {
              name: 'ok',
              wit_name: 'ok',
              kind: 'query',
              about: 'Health check',
              params: [],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [],
        },
      ],
    }

    // 1. P0-1 & P0-2: Crafted cyclic MapList bodyNodeIds, retired for_each nodes, and self-loop/cyclic data edges never recurse infinitely
    const crafted = sanitizeFlowGraph({
      v: 1,
      mode: 'rules',
      nodes: [
        {
          id: 'n1',
          kind: 'map_list',
          pos: { x: 40, y: 40 },
          data: {
            list: { kind: 'empty' },
            itemName: 'item',
            bodyNodeIds: ['n1'],
          },
        },
        {
          id: 'n_retired',
          kind: 'for_each',
          pos: { x: 40, y: 400 },
          data: { list: { kind: 'empty' }, item: 'item', bodyNodeIds: [] },
        },
        {
          id: 'n2',
          kind: 'transform',
          pos: { x: 40, y: 200 },
          data: {
            config: {
              kind: 'filter_rows',
              source: { kind: 'transform_output', nodeId: 'n3' },
              predicate: { combinator: 'and', rows: [] },
            },
          },
        },
        {
          id: 'n3',
          kind: 'transform',
          pos: { x: 300, y: 200 },
          data: {
            config: {
              kind: 'column_aggregate',
              op: 'count',
              source: { kind: 'transform_output', nodeId: 'n2' },
            },
          },
        },
      ],
      edges: [
        {
          id: 'e_self',
          kind: 'data',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'source',
        },
        {
          id: 'e_cyc1',
          kind: 'data',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'source',
        },
        {
          id: 'e_cyc2',
          kind: 'data',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'source',
        },
      ],
    })
    const safeStored = must(crafted)
    // Self-loop and retired for_each node rejected by sanitizeFlowGraph
    expect(safeStored.edges.some((e) => e.id === 'e_self')).toBe(false)
    expect(safeStored.nodes.some((n) => n.id === 'n_retired')).toBe(false)

    const hydrated = deserializeFlowGraph(
      safeStored,
      'crafted-cycle',
      'Crafted',
      true,
      [],
      values,
      zeroArgCatalog,
    )
    const mapNode = hydrated.nodes.n1
    expect(mapNode?.kind).toBe('map_list')
    if (mapNode?.kind === 'map_list') {
      expect(mapNode.bodyNodeIds).toEqual([])
    }
    expect(() =>
      computeFlowLayout(hydrated, values, zeroArgCatalog),
    ).not.toThrow()
    expect(() =>
      compileFlowWithMap(hydrated, values, zeroArgCatalog),
    ).not.toThrow()
    expect(() => nodeSummary(hydrated.nodes.n2, values, hydrated)).not.toThrow()

    // 2. P1-6: Switching a Plugin Query to a 0-arg query prunes excess `arg:0` wire cleanly
    let pg = createEmptyFlowGraph('pq-arity', 'rules')
    const cityVal = must(
      addNode(pg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const pq = must(
      addNode(cityVal.graph, 'plugin_query', {
        values,
        catalog: zeroArgCatalog,
      }),
    )
    pg = updateNode(
      pq.graph,
      pq.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: WEATHER_ID,
                functionName: 'current',
                args: [{ kind: 'empty' }],
              },
            }
          : n,
      values,
      zeroArgCatalog,
    )
    pg = connectPorts(
      pg,
      cityVal.nodeId,
      'out',
      pq.nodeId,
      'arg:0',
      values,
      zeroArgCatalog,
    )
    expect(
      pg.edges.some((e) => e.toNodeId === pq.nodeId && e.toPortId === 'arg:0'),
    ).toBe(true)
    pg = updateNode(
      pg,
      pq.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: STATUS_ID,
                functionName: 'ok',
                args: [],
              },
            }
          : n,
      values,
      zeroArgCatalog,
    )
    expect(
      pg.edges.some((e) => e.toNodeId === pq.nodeId && e.toPortId === 'arg:0'),
    ).toBe(false)
    // FR-AUTO-257: top-level 0-arg plugin_query exposes ONLY `gate` (When) and zero `arg:*` ports
    expect(
      computeNodePorts(pg.nodes[pq.nodeId], pg, values, zeroArgCatalog)
        .filter((p) => p.side === 'in')
        .map((p) => p.id),
    ).toEqual(['gate'])

    // 3. P1-7: Condition reconciling to unary op (`is_true`) AND date_calc switching to `since_now` prune orphan wires
    let cg = createEmptyFlowGraph('orphan-prune', 'rules')
    const strVal = must(
      addNode(cg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const strVal2 = must(
      addNode(strVal.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    const boolVal = must(
      addNode(strVal2.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_COUNT } },
        values,
      }),
    )
    const cond = must(addNode(boolVal.graph, 'condition', { values }))
    cg = connectPorts(
      cond.graph,
      strVal.nodeId,
      'out',
      cond.nodeId,
      'left',
      values,
    )
    cg = connectPorts(cg, strVal2.nodeId, 'out', cond.nodeId, 'right', values)
    expect(
      cg.edges.some(
        (e) => e.toNodeId === cond.nodeId && e.toPortId === 'right',
      ),
    ).toBe(true)
    // Wire a boolean (Tasks.checked via plugin_query status.ok) into Condition.left -> reconciles to is_true and prunes `right`!
    const boolPq = must(
      addNode(cg, 'plugin_query', { values, catalog: zeroArgCatalog }),
    )
    cg = updateNode(
      boolPq.graph,
      boolPq.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: STATUS_ID,
                functionName: 'ok',
                args: [],
              },
            }
          : n,
      values,
      zeroArgCatalog,
    )
    cg = connectPorts(
      cg,
      boolPq.nodeId,
      'out',
      cond.nodeId,
      'left',
      values,
      zeroArgCatalog,
    )
    expect(
      cg.edges.some(
        (e) => e.toNodeId === cond.nodeId && e.toPortId === 'right',
      ),
    ).toBe(false)
    expect(
      computeNodePorts(cg.nodes[cond.nodeId], cg, values, zeroArgCatalog).some(
        (p) => p.id === 'right',
      ),
    ).toBe(false)

    // date_calc `add_days` -> `since_now` prunes `amount` edge
    const dateTx = must(addNode(cg, 'date_calc', { values }))
    cg = connectPorts(
      dateTx.graph,
      boolVal.nodeId,
      'out',
      dateTx.nodeId,
      'amount',
      values,
    )
    expect(
      cg.edges.some(
        (e) => e.toNodeId === dateTx.nodeId && e.toPortId === 'amount',
      ),
    ).toBe(true)
    cg = updateNode(
      cg,
      dateTx.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'date_calc'
          ? { ...n, config: { ...n.config, op: 'since_now' } }
          : n,
      values,
    )
    expect(
      cg.edges.some(
        (e) => e.toNodeId === dateTx.nodeId && e.toPortId === 'amount',
      ),
    ).toBe(false)

    // 4. P1-10 & P2-6: moveActionNode refuses Call->Set swap when Call.result feeds Set, and empty Call args are incomplete without invalid Rhai
    let callG = createEmptyFlowGraph('call-reorder', 'rules')
    callG = updateNode(callG, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '1',
                  unit: 'hours',
                },
              },
            ],
          }
        : n,
    )
    const callRes = must(
      addNode(callG, 'call', { afterNodeId: 'n1', catalog: zeroArgCatalog }),
    )
    callG = updateNode(
      callRes.graph,
      callRes.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginInstallationId: SLACK_ID,
              functionName: 'post',
              args: [{ kind: 'empty' }, { kind: 'empty' }],
              as: 'msg',
            }
          : n,
      values,
      zeroArgCatalog,
    )
    // Incomplete Call args produce incomplete problems & empty value XML (not broken `slack.post(, )`)
    const callProbs = graphProblems(callG, values, zeroArgCatalog)
    expect(
      callProbs.some(
        (p) =>
          p.nodeId === callRes.nodeId &&
          p.incomplete &&
          /channel/.test(p.message),
      ),
    ).toBe(true)
    const incompleteCompiled = compileFlowWithMap(callG, values, zeroArgCatalog)
    const firstAct = incompleteCompiled.draft.rules[0]?.actions[0]
    expect(firstAct?.kind === 'call' ? firstAct.value : null).toBe('')

    const afterSet = must(
      addNode(callG, 'set', { afterNodeId: callRes.nodeId, values }),
    )
    callG = connectPorts(
      afterSet.graph,
      callRes.nodeId,
      'result',
      afterSet.nodeId,
      'value',
      values,
      zeroArgCatalog,
    )
    expect(canMoveActionNode(callG, afterSet.nodeId, -1)).toBe(false)
    expect(canMoveActionNode(callG, callRes.nodeId, 1)).toBe(false)
    expect(moveActionNode(callG, afterSet.nodeId, -1)).toBe(callG)

    // 5. P1-11: removeNode scrubs dangling transform_output refs from math/date_calc/string_op
    let scrubG = createEmptyFlowGraph('scrub-tx', 'rules')
    const txA = must(addNode(scrubG, 'math', { values }))
    const txB = must(addNode(txA.graph, 'math', { values }))
    const txC = must(addNode(txB.graph, 'string_op', { values }))
    scrubG = updateNode(txC.graph, txB.nodeId, (n) =>
      n.kind === 'transform' && n.config.kind === 'math'
        ? {
            ...n,
            config: {
              ...n.config,
              left: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: txA.nodeId },
              },
            },
          }
        : n,
    )
    scrubG = updateNode(scrubG, txC.nodeId, (n) =>
      n.kind === 'transform' && n.config.kind === 'string_op'
        ? {
            ...n,
            config: {
              ...n.config,
              input: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: txA.nodeId },
              },
            },
          }
        : n,
    )
    scrubG = removeNode(scrubG, txA.nodeId, values)
    const bAfter = scrubG.nodes[txB.nodeId]
    const cAfter = scrubG.nodes[txC.nodeId]
    expect(
      bAfter?.kind === 'transform' && bAfter.config.kind === 'math'
        ? bAfter.config.left.kind
        : null,
    ).toBe('empty')
    expect(
      cAfter?.kind === 'transform' && cAfter.config.kind === 'string_op'
        ? cAfter.config.input.kind
        : null,
    ).toBe('empty')
  })

  it('enforces strictly 1 trigger per Trigger block and supports wire-drop-to-empty-space contextual creation across exec, bool, and data ports (FR-AUTO-233, FR-AUTO-236, FR-AUTO-237)', () => {
    const values = sampleValues()

    // 1. Strictly 1 trigger event per Trigger block (addNode, updateNode, deserializeFlowGraph)
    let g = createEmptyFlowGraph('one-trigger-per-block', 'rules')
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
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_TITLE },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )
    const n1After = g.nodes.n1
    expect(n1After?.kind === 'trigger' ? n1After.events : []).toHaveLength(1)

    // Deserializing a legacy multi-event Trigger splits extra events into sibling 1-event Trigger blocks
    const legacyMulti = deserializeFlowGraph(
      {
        v: 1,
        mode: 'rules',
        nodes: [
          {
            id: 'n1',
            kind: 'trigger',
            pos: { x: 40, y: 40 },
            data: {
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_TITLE },
                  event: 'changed',
                },
              ],
            },
          },
          {
            id: 'n2',
            kind: 'set',
            pos: { x: 380, y: 40 },
            data: { target: null, value: { kind: 'empty' } },
          },
        ],
        edges: [
          {
            id: 'e1',
            kind: 'exec',
            fromNodeId: 'n1',
            fromPortId: 'exec',
            toNodeId: 'n2',
            toPortId: 'exec',
          },
        ],
      },
      'legacy-multi-trig',
      'Legacy',
      true,
      [],
      values,
    )
    const splitTriggers = Object.values(legacyMulti.nodes).filter(
      (n) => n.kind === 'trigger',
    )
    expect(splitTriggers).toHaveLength(2)
    for (const t of splitTriggers) {
      expect(t.events).toHaveLength(1)
    }
    expect(reachingTriggers(legacyMulti, 'n2')).toHaveLength(2)
    expect(legacyMulti.edges.every((e) => e.kind === 'bool')).toBe(true)

    // 2. Wire-drop from Trigger `When` (`out`) -> Set Value at grid-snapped dropPos with 0px shift on Trigger
    const trigPosBefore = { ...g.nodes.n1.pos }
    const whenDrops = droppableStepsForPort(
      g,
      'n1',
      'out',
      'out',
      values,
      SAMPLE_CATALOG,
    )
    expect(whenDrops.some((s) => s.kind === 'condition')).toBe(true)
    const setDrop = must(
      whenDrops.find(
        (s) => s.kind === 'value_source' && s.category === 'action',
      ),
    )
    const createdSet = must(
      createNodeFromWireDrop(
        g,
        'n1',
        'out',
        'out',
        setDrop,
        { x: 423, y: 112 },
        values,
        SAMPLE_CATALOG,
      ),
    )
    g = createdSet.graph
    expect(g.nodes.n1.pos).toEqual(trigPosBefore)
    expect(g.nodes[createdSet.nodeId].pos.x % FLOW_GRID_SIZE).toBe(0)
    expect(g.nodes[createdSet.nodeId].pos.y % FLOW_GRID_SIZE).toBe(0)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.fromPortId === 'out' &&
          e.toNodeId === createdSet.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // 3. Wire-drop from Value `data` output (string) offers Text Transform, Condition & weather.current(city), NOT Math!
    const vStr = must(
      addNode(g, 'value_source', {
        pos: { x: 40, y: 260 },
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    g = vStr.graph
    const strDrops = droppableStepsForPort(
      g,
      vStr.nodeId,
      'out',
      'out',
      values,
      SAMPLE_CATALOG,
    )
    expect(strDrops.some((s) => s.kind === 'string_op')).toBe(true)
    expect(strDrops.some((s) => s.kind === 'condition')).toBe(true)
    expect(
      strDrops.some(
        (s) =>
          s.kind === 'plugin_query' &&
          s.pluginInstallationId === WEATHER_ID &&
          s.functionName === 'current',
      ),
    ).toBe(true)
    expect(strDrops.some((s) => s.kind === 'math')).toBe(false)

    // Drop into Condition -> wires Value:out -> Condition:left!
    const condDrop = must(strDrops.find((s) => s.kind === 'condition'))
    const createdCond = must(
      createNodeFromWireDrop(
        g,
        vStr.nodeId,
        'out',
        'out',
        condDrop,
        { x: 340, y: 300 },
        values,
        SAMPLE_CATALOG,
      ),
    )
    g = createdCond.graph
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === vStr.nodeId &&
          e.toNodeId === createdCond.nodeId &&
          e.toPortId === 'left',
      ),
    ).toBe(true)

    // 4. Wire-drop from Condition `bool` output -> Match All (AND) wires Condition:out -> Gate:in:0!
    const boolDrops = droppableStepsForPort(
      g,
      createdCond.nodeId,
      'out',
      'out',
      values,
      SAMPLE_CATALOG,
    )
    const andDrop = must(
      boolDrops.find((s) => s.kind === 'logic_gate' && s.gateOp === 'and'),
    )
    const createdGate = must(
      createNodeFromWireDrop(
        g,
        createdCond.nodeId,
        'out',
        'out',
        andDrop,
        { x: 660, y: 300 },
        values,
        SAMPLE_CATALOG,
      ),
    )
    g = createdGate.graph
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === createdCond.nodeId &&
          e.toNodeId === createdGate.nodeId &&
          e.toPortId === 'in:0',
      ),
    ).toBe(true)

    // 5. Reverse wire-drop from Set `bool` input (`gate`) -> Condition wires Condition:out -> Set:gate!
    const gateInDrops = droppableStepsForPort(
      g,
      createdSet.nodeId,
      'gate',
      'in',
      values,
      SAMPLE_CATALOG,
    )
    const revCondDrop = must(gateInDrops.find((s) => s.kind === 'condition'))
    const createdRevCond = must(
      createNodeFromWireDrop(
        g,
        createdSet.nodeId,
        'gate',
        'in',
        revCondDrop,
        { x: 260, y: 120 },
        values,
        SAMPLE_CATALOG,
      ),
    )
    expect(
      createdRevCond.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === createdRevCond.nodeId &&
          e.toNodeId === createdSet.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
  })

  // FR-AUTO-231, FR-AUTO-234:
  // 1) Tidy places triggers & inputs in the column immediately before their first use,
  //    on the exact row of their first use (or the next free row if taken).
  // 2) Steep cubicBezierPath wires always end with an 18px horizontal lead-in stub.
  // 3) errorHighlightsForGraph marks ONLY the blocks & arrows participating in each error.
  it('enforces first-use Tidy column/row placement, steep arrowhead lead-in stub, and targeted error block/arrow highlights', () => {
    const values = sampleValues()

    // 1. Tidy: Trigger -> Cond (col 1, row 0) -> Set (col 2, row 0), with
    //    `#Status` feeding Cond (first used col 1 -> placed col 0, row 1 because Trigger took row 0),
    //    and `#Title` feeding Set:target (first used col 2 -> placed col 1, row 1 because Cond took row 0)!
    let g = createEmptyFlowGraph('tidy-first-use', 'rules')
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
    const cond = must(addNode(g, 'condition', { values }))
    const set = must(addNode(cond.graph, 'set', { values }))
    g = connectPorts(set.graph, 'n1', 'out', cond.nodeId, 'gate', values)
    g = connectPorts(g, cond.nodeId, 'out', set.nodeId, 'gate', values)
    const vStatus = must(
      spawnValueForPort(
        g,
        cond.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    )
    g = vStatus.graph
    const vTitle = must(
      spawnValueForPort(
        g,
        set.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        undefined,
        values,
      ),
    )
    g = vTitle.graph

    const tidied = tidyFlowLayout(g, values)
    // Col 0: Trigger (row 0 = same row as Cond!), #Status (row 1 = next row since row 0 taken)
    expect(tidied.nodes.n1.pos.y).toBe(tidied.nodes[cond.nodeId].pos.y)
    expect(tidied.nodes[vStatus.nodeId].pos.x).toBe(tidied.nodes.n1.pos.x)
    expect(tidied.nodes[vStatus.nodeId].pos.y).toBeGreaterThan(
      tidied.nodes.n1.pos.y,
    )
    // Col 1: Cond (row 0 = same row as Set!), #Title (col 1 right before Set!, row 1 since Cond took row 0)
    expect(tidied.nodes[cond.nodeId].pos.y).toBe(tidied.nodes[set.nodeId].pos.y)
    expect(tidied.nodes[vTitle.nodeId].pos.x).toBe(
      tidied.nodes[cond.nodeId].pos.x,
    )
    expect(tidied.nodes[vTitle.nodeId].pos.y).toBeGreaterThan(
      tidied.nodes[cond.nodeId].pos.y,
    )

    // 2. Steep wire lead-in stub (`dy = 500, dx = 20`) ends horizontally at `to`
    const steep = cubicBezierPath({ x: 100, y: 0 }, { x: 120, y: 500 })
    expect(steep.d).toMatch(/ 102 500 L 120 500$/)

    // 2b. Wires crossing intermediate cards route smoothly around them with
    // unobstructed midpoints, distinct parallel lanes, and non-overlapping tooltip side (`FR-AUTO-292`).
    const blockingCard = { x: 260, y: 40, width: 220, height: 140 }
    const usedChannels: Array<{ minX: number; maxX: number; y: number }> = []
    const routed1 = cubicBezierPath(
      { x: 120, y: 120 },
      { x: 640, y: 120 },
      [blockingCard],
      usedChannels,
    )
    const routed2 = cubicBezierPath(
      { x: 120, y: 148 },
      { x: 640, y: 148 },
      [blockingCard],
      usedChannels,
    )
    expect(routed1.d).toMatch(/ L 640 120$/)
    expect(routed2.d).toMatch(/ L 640 148$/)
    expect(routed1.mid.y).toBeGreaterThanOrEqual(
      blockingCard.y + blockingCard.height + 24,
    )
    expect(routed2.mid.y).toBeGreaterThanOrEqual(routed1.mid.y + 20)
    expect(routed1.tooltipPlacement).toBe('below')
    expect(routed2.tooltipPlacement).toBe('below')

    // 3. Targeted red highlights on incompatible data wire (`#Status` text -> `Set #Total` float)
    const vTotal = must(
      spawnValueForPort(
        g,
        set.nodeId,
        'target',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        undefined,
        values,
      ),
    )
    const badGraph: FlowGraph = {
      ...vTotal.graph,
      edges: [
        ...vTotal.graph.edges,
        {
          id: `data:${vStatus.nodeId}:out->${set.nodeId}:value`,
          kind: 'data',
          fromNodeId: vStatus.nodeId,
          fromPortId: 'out',
          toNodeId: set.nodeId,
          toPortId: 'value',
        },
      ],
    }
    const { ruleNodeMap } = compileFlowWithMap(badGraph, values)
    const probs: AutomationProblem[] = [
      ...graphProblems(badGraph, values),
      {
        rule: 0,
        part: 'action',
        index: 0,
        message: 'Cannot assign text to number',
      },
    ]
    const hl = errorHighlightsForGraph(badGraph, probs, ruleNodeMap, values)
    expect(hl.nodeIds.has(set.nodeId)).toBe(true)
    expect(hl.nodeIds.has(vStatus.nodeId)).toBe(true)
    expect(
      hl.edgeIds.has(`data:${vStatus.nodeId}:out->${set.nodeId}:value`),
    ).toBe(true)
    // Unrelated healthy target wire (`#Total -> Set:target`) must NOT turn red!
    expect(
      hl.edgeIds.has(`data:${vTotal.nodeId}:out->${set.nodeId}:target`),
    ).toBe(false)
  })

  // FR-AUTO-244, FR-AUTO-246, FR-AUTO-247
  it('uses explicit condition wording, exposes per-field Transform outputs + persistent Compose drop-in port, and groups Tidy rows by exclusive then shared branch inputs', () => {
    const values = sampleValues()

    // 1. FR-AUTO-244: explicit unambiguous condition operator wording (never `is today`)
    let g = createEmptyFlowGraph('explicit-ops')
    const condDate = must(addNode(g, 'condition', { values }))
    g = must(
      spawnValueForPort(
        condDate.graph,
        condDate.nodeId,
        'left',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_DUE } },
        undefined,
        values,
      ),
    ).graph
    g = must(
      spawnValueForPort(
        g,
        condDate.nodeId,
        'right',
        { kind: 'clock', which: 'today' },
        undefined,
        values,
      ),
    ).graph
    expect(nodeSummary(g.nodes[condDate.nodeId], values, g)).toBe(
      'equals today',
    )
    const gLt = updateNode(
      g,
      condDate.nodeId,
      (n) =>
        n.kind === 'condition' && n.row.kind === 'compare'
          ? { ...n, row: { ...n.row, operator: 'lt' } }
          : n,
      values,
    )
    expect(nodeSummary(gLt.nodes[condDate.nodeId], values, gLt)).toBe(
      'before today',
    )

    // 2. FR-AUTO-246: Unpack Fields & Get List Item expose an output port per field/column
    const unpack = must(addNode(g, 'object_transform', { values }))
    const gUnpack = must(
      spawnValueForPort(
        unpack.graph,
        unpack.nodeId,
        'source',
        { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        undefined,
        values,
      ),
    ).graph
    const unpackPorts = computeNodePorts(
      gUnpack.nodes[unpack.nodeId],
      gUnpack,
      values,
    )
    expect(
      unpackPorts.filter((p) => p.side === 'out').map((p) => p.id),
    ).toEqual(['then', 'out', 'field_out:checked', 'field_out:label'])
    expect(
      unpackPorts.find((p) => p.id === 'field_out:label')?.valueType,
    ).toEqual({ type: 'list', item: { type: 'string' } })

    const tableUnpack = must(addNode(gUnpack, 'object_transform', { values }))
    const gTableUnpack = must(
      spawnValueForPort(
        tableUnpack.graph,
        tableUnpack.nodeId,
        'source',
        { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        undefined,
        values,
      ),
    ).graph
    const tablePorts = computeNodePorts(
      gTableUnpack.nodes[tableUnpack.nodeId],
      gTableUnpack,
      values,
    )
    expect(tablePorts.filter((p) => p.side === 'out').map((p) => p.id)).toEqual(
      ['then', 'out', `col_out:${COL_AMOUNT}`, `col_out:${COL_CATEGORY}`],
    )

    // 3. FR-AUTO-246 & FR-AUTO-267: Compose block keeps `When` (`gate`) at index 0 and `field:__add__` below it while adding linked input dots below
    const comp = must(addNode(gUnpack, 'compose', { values }))
    let gComp = comp.graph
    const initialIn = computeNodePorts(gComp.nodes[comp.nodeId], gComp, values)
      .filter((p) => p.side === 'in')
      .map((p) => p.id)
    expect(initialIn).toEqual(['gate', 'field:__add__'])

    // Drop #Status into `field:__add__` -> creates `field:f1` below, keeps `field:__add__` directly below `gate`!
    const v1 = must(
      spawnValueForPort(
        gComp,
        comp.nodeId,
        'field:__add__',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        undefined,
        values,
      ),
    )
    gComp = v1.graph
    // Drop `Unpack.field_out:label` into `field:__add__` -> creates `field:f2` below!
    gComp = connectPorts(
      gComp,
      unpack.nodeId,
      'field_out:label',
      comp.nodeId,
      'field:__add__',
      values,
    )
    const afterIn = computeNodePorts(
      gComp.nodes[comp.nodeId],
      gComp,
      values,
    ).filter((p) => p.side === 'in')
    expect(afterIn.map((p) => p.id)).toEqual([
      'gate',
      'field:__add__',
      'field:f1',
      'field:f2',
    ])
    expect(afterIn[0].label).toBe('When')
    expect(afterIn[1].label).toBe('+ Drop field')
    expect(afterIn[2].label).toBe('status')
    expect(afterIn[2].editable).toBe(true)
    expect(afterIn[3].label).toBe('label')
    expect(afterIn[3].editable).toBe(true)
    // Outgoing ports on root-canvas Compose are `Then` (`then`) + `Object` (`out`)!
    expect(
      computeNodePorts(gComp.nodes[comp.nodeId], gComp, values)
        .filter((p) => p.side === 'out')
        .map((p) => p.id),
    ).toEqual(['then', 'out'])
    // `field:__add__` itself still has zero edges attached!
    expect(
      gComp.edges.some(
        (e) => e.toNodeId === comp.nodeId && e.toPortId === 'field:__add__',
      ),
    ).toBe(false)

    // FR-AUTO-246: unplugging a wire from Compose removes its empty dynamically-added input port,
    // and removing the upstream block removes its empty Compose input port too; rows with an inline
    // literal fallback are preserved on unplug.
    const f1Edge = must(
      gComp.edges.find(
        (e) => e.toNodeId === comp.nodeId && e.toPortId === 'field:f1',
      ),
    )
    const afterUnplugF1 = disconnectEdge(gComp, f1Edge.id, values)
    expect(
      computeNodePorts(afterUnplugF1.nodes[comp.nodeId], afterUnplugF1, values)
        .filter((p) => p.side === 'in')
        .map((p) => p.id),
    ).toEqual(['gate', 'field:__add__', 'field:f2'])

    const afterRemoveUnpack = removeNode(afterUnplugF1, unpack.nodeId, values)
    expect(
      computeNodePorts(
        afterRemoveUnpack.nodes[comp.nodeId],
        afterRemoveUnpack,
        values,
      )
        .filter((p) => p.side === 'in')
        .map((p) => p.id),
    ).toEqual(['gate', 'field:__add__'])

    // If a field already has an inline literal fallback, unplugging its wire keeps the field row.
    const withInlineField = updateNode(
      gComp,
      comp.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'object_transform'
          ? {
              ...n,
              config: {
                ...n.config,
                fields: n.config.fields.map((f) =>
                  f.id === 'f1'
                    ? {
                        ...f,
                        value: {
                          kind: 'literal' as const,
                          valueType: 'string' as const,
                          value: 'fallback',
                        },
                      }
                    : f,
                ),
              },
            }
          : n,
      values,
    )
    const afterUnplugInline = disconnectEdge(withInlineField, f1Edge.id, values)
    expect(
      computeNodePorts(
        afterUnplugInline.nodes[comp.nodeId],
        afterUnplugInline,
        values,
      )
        .filter((p) => p.side === 'in')
        .map((p) => p.id),
    ).toEqual(['gate', 'field:__add__', 'field:f1', 'field:f2'])

    // 4. FR-AUTO-247: Branch-grouped Tidy puts Triggers first on their line,
    //    then exclusive branch inputs, then shared inputs, then the next logical branch!
    let tg = createEmptyFlowGraph('tidy-branches')
    const t2 = must(addNode(tg, 'trigger', { values }))
    const c1 = must(addNode(t2.graph, 'condition', { values }))
    const c2 = must(addNode(c1.graph, 'condition', { values }))
    const s1 = must(addNode(c2.graph, 'set', { values }))
    const s2 = must(addNode(s1.graph, 'set', { values }))
    // Create shared input FIRST (lower node ID than exclusive inputs!) to prove Tidy orders by exclusivity, not ID!
    const vShared = must(
      addNode(s2.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vExcl1 = must(
      addNode(vShared.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    const vExcl2 = must(
      addNode(vExcl1.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_DUE } },
        values,
      }),
    )
    tg = connectPorts(vExcl2.graph, 'n1', 'out', c1.nodeId, 'gate', values)
    tg = connectPorts(tg, c1.nodeId, 'out', s1.nodeId, 'gate', values)
    tg = connectPorts(tg, t2.nodeId, 'out', c2.nodeId, 'gate', values)
    tg = connectPorts(tg, c2.nodeId, 'out', s2.nodeId, 'gate', values)
    // Wire shared input onto BOTH branches' `left`, and exclusive inputs onto `right`!
    tg = connectPorts(tg, vShared.nodeId, 'out', c1.nodeId, 'left', values)
    tg = connectPorts(tg, vExcl1.nodeId, 'out', c1.nodeId, 'right', values)
    tg = connectPorts(tg, vShared.nodeId, 'out', c2.nodeId, 'left', values)
    tg = connectPorts(tg, vExcl2.nodeId, 'out', c2.nodeId, 'right', values)

    const tidied = tidyFlowLayout(tg, values)
    // Trigger 1 comes first on Branch 0's line (same row as Cond 1 & Set 1)
    expect(tidied.nodes.n1.pos.y).toBe(tidied.nodes[c1.nodeId].pos.y)
    // Exclusive input for Branch 0 comes BEFORE Shared input!
    expect(tidied.nodes[vExcl1.nodeId].pos.y).toBeGreaterThan(
      tidied.nodes.n1.pos.y,
    )
    expect(tidied.nodes[vExcl1.nodeId].pos.y).toBeLessThan(
      tidied.nodes[vShared.nodeId].pos.y,
    )
    // Shared input comes BEFORE Branch 1 (Trigger 2 & Cond 2)!
    expect(tidied.nodes[vShared.nodeId].pos.y).toBeLessThan(
      tidied.nodes[t2.nodeId].pos.y,
    )
    // Trigger 2 comes first on Branch 1's line (same row as Cond 2 & Set 2), above Branch 1's exclusive input!
    expect(tidied.nodes[t2.nodeId].pos.y).toBe(tidied.nodes[c2.nodeId].pos.y)
    expect(tidied.nodes[vExcl2.nodeId].pos.y).toBeGreaterThan(
      tidied.nodes[t2.nodeId].pos.y,
    )
  })

  // FR-AUTO-251, FR-AUTO-252: Dynamic schema compatibility, strictly type-filtered
  // Connect-a-Value recommendations, type-accurate inline creation for any shape
  // or primitive, and compact type labels without verbose record schemas.
  it('strictly filters recommendations and dynamically seeds creation options for place, arbitrary records, dicts, lists, and primitives', () => {
    const PLACE_PROP = '22222222-2222-4222-8222-222222222291'
    const DICT_PROP = '22222222-2222-4222-8222-222222222292'
    const BOOL_PROP = '22222222-2222-4222-8222-222222222293'
    const DATE_PROP = '22222222-2222-4222-8222-222222222294'
    const REF_PROP = '22222222-2222-4222-8222-222222222295'
    const baseValues = sampleValues()
    const richValues: ExpressionValues = {
      ...baseValues,
      values: [
        ...baseValues.values,
        {
          node: 'value',
          attrs: { doc: DOC, property: PLACE_PROP },
          name: 'Office',
          path: ['Properties'],
          type: 'coordinates',
          key: 'prop:office',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: DICT_PROP },
          name: 'Meta',
          path: ['Properties'],
          type: 'dict',
          key: 'prop:meta',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: BOOL_PROP },
          name: 'Active',
          path: ['Properties'],
          type: 'boolean',
          key: 'prop:active',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: DATE_PROP },
          name: 'Due',
          path: ['Properties'],
          type: 'date',
          key: 'prop:due',
        },
        {
          node: 'value',
          attrs: { doc: DOC, property: REF_PROP },
          name: 'ParentPage',
          path: ['Properties'],
          type: 'reference',
          key: 'prop:parent',
        },
      ],
      variables: [
        ...baseValues.variables,
        {
          key: 'prop:office',
          label: 'Office',
          description: 'Office',
          path: ['Properties'],
          name: 'Office',
          handle: { kind: 'property', name: 'Office', type: 'coordinates' },
        },
        {
          key: 'prop:meta',
          label: 'Meta',
          description: 'Meta',
          path: ['Properties'],
          name: 'Meta',
          handle: { kind: 'property', name: 'Meta', type: 'dict' },
        },
        {
          key: 'prop:active',
          label: 'Active',
          description: 'Active',
          path: ['Properties'],
          name: 'Active',
          handle: { kind: 'property', name: 'Active', type: 'boolean' },
        },
        {
          key: 'prop:due',
          label: 'Due',
          description: 'Due',
          path: ['Properties'],
          name: 'Due',
          handle: { kind: 'property', name: 'Due', type: 'date' },
        },
        {
          key: 'prop:parent',
          label: 'ParentPage',
          description: 'ParentPage',
          path: ['Properties'],
          name: 'ParentPage',
          handle: { kind: 'property', name: 'ParentPage', type: 'reference' },
        },
      ],
    }

    const customCatalog: PluginCatalog = {
      plugins: [
        {
          id: WEATHER_ID,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'at', type: { type: 'coordinates' } }],
              returns: {
                type: 'record',
                fields: {
                  code: { type: 'integer' },
                  temperature: { type: 'float' },
                },
              },
            },
            {
              name: 'connect',
              wit_name: 'connect',
              kind: 'query',
              about: 'Connect to arbitrary structured endpoint',
              params: [
                {
                  name: 'endpoint',
                  type: {
                    type: 'record',
                    fields: {
                      host: { type: 'string' },
                      port: { type: 'integer' },
                      tls: { type: 'boolean' },
                      location: { type: 'coordinates' },
                    },
                  },
                },
                { name: 'retries', type: { type: 'integer' } },
                {
                  name: 'tags',
                  type: { type: 'list', item: { type: 'string' } },
                },
              ],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [],
        },
      ],
    }

    // 1. Structural compatibility via recordShapeOf (place & arbitrary records)
    const placeShape = must(recordShapeOf({ type: 'coordinates' }))
    expect(placeShape).toEqual({
      type: 'record',
      fields: { lat: { type: 'float' }, lng: { type: 'float' } },
    })
    expect(isTypeCompatible(placeShape, { type: 'coordinates' })).toBe(true)
    expect(isTypeCompatible({ type: 'coordinates' }, placeShape)).toBe(true)
    expect(isTypeCompatible({ type: 'dict' }, { type: 'coordinates' })).toBe(
      true,
    )
    expect(
      isTypeCompatible(
        {
          type: 'record',
          fields: { checked: { type: 'boolean' }, label: { type: 'string' } },
        },
        { type: 'coordinates' },
      ),
    ).toBe(false)
    expect(
      isTypeCompatible({ type: 'record', fields: {} }, { type: 'coordinates' }),
    ).toBe(false)
    expect(isTypeCompatible({ type: 'string' }, { type: 'coordinates' })).toBe(
      false,
    )

    // 2. Concise flow type labels (`flowTypeLabel` & `compactTypeLabel`, FR-AUTO-252)
    expect(compactTypeLabel({ type: 'string' })).toBe('string')
    expect(compactTypeLabel({ type: 'integer' })).toBe('int')
    expect(compactTypeLabel({ type: 'float' })).toBe('float')
    expect(compactTypeLabel({ type: 'boolean' })).toBe('bool')
    expect(compactTypeLabel({ type: 'time' })).toBe('date')
    expect(compactTypeLabel({ type: 'user' })).toBe('user')
    expect(compactTypeLabel({ type: 'url' })).toBe('url')
    expect(compactTypeLabel({ type: 'reference' })).toBe('page')
    expect(compactTypeLabel({ type: 'color' })).toBe('color')
    expect(compactTypeLabel({ type: 'dict' })).toBe('dict')
    expect(compactTypeLabel({ type: 'any' })).toBe('any')
    expect(compactTypeLabel({ type: 'nothing' })).toBe('null')
    expect(compactTypeLabel({ type: 'list' })).toBe('[]any')
    expect(compactTypeLabel({ type: 'list', item: { type: 'integer' } })).toBe(
      '[]int',
    )
    expect(compactTypeLabel({ type: 'list', item: { type: 'boolean' } })).toBe(
      '[]bool',
    )
    expect(compactTypeLabel(placeShape)).toBe('place')
    expect(compactTypeLabel({ type: 'list', item: placeShape })).toBe('[]place')
    expect(
      compactTypeLabel({
        type: 'record',
        fields: { host: { type: 'string' }, port: { type: 'integer' } },
      }),
    ).toBe('object')
    expect(
      flowTypeLabel({
        type: 'record',
        fields: {
          code: { type: 'integer' },
          temp: { type: 'float' },
          ok: { type: 'boolean' },
          label: { type: 'string' },
        },
      }),
    ).toBe('{ code: int, temp: float, ok: bool, label: string }')

    // 3. Plugin Query `at place` (`coordinates`): strictly filters pills & offers `New place` (not text!)
    let g = createEmptyFlowGraph('dynamic-shapes', 'rules')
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
      richValues,
      customCatalog,
    )
    const weatherNode = must(
      addNode(g, 'plugin_query', {
        values: richValues,
        catalog: customCatalog,
      }),
    )
    g = weatherNode.graph

    const placePills = compatibleDataPillsForPort(
      g,
      weatherNode.nodeId,
      'arg:0',
      richValues,
      customCatalog,
    )
    const placePillNames = placePills.map((p) => p.label)
    expect(placePillNames).toContain('#Office')
    expect(placePillNames).toContain('#Meta')
    expect(placePillNames).not.toContain('#Status')
    expect(placePillNames).not.toContain('#Confidence')
    expect(placePillNames).not.toContain('#Active')
    expect(placePillNames).not.toContain('today')
    expect(placePillNames).not.toContain('now')

    const placeCreate = valueCreateOptionsForPort(
      g,
      weatherNode.nodeId,
      'arg:0',
      richValues,
      customCatalog,
    )
    expect(placeCreate.map((o) => o.title)).toEqual(['New place'])
    expect(placeCreate[0]?.typeLabel).toBe('place')
    expect(placeCreate[0]?.action).toEqual({
      kind: 'value',
      slotValue: {
        kind: 'record',
        fields: {
          lat: { kind: 'literal', valueType: 'float', value: 0 },
          lng: { kind: 'literal', valueType: 'float', value: 0 },
        },
      },
      recordType: placeShape,
    })

    // Spawning the place option connects cleanly and its `out` port uses compact label `Value`
    const spawnedPlace = must(
      spawnConstantForPort(
        g,
        weatherNode.nodeId,
        'arg:0',
        placeCreate[0].action.kind === 'value'
          ? placeCreate[0].action.slotValue
          : { kind: 'empty' },
        {
          recordType:
            placeCreate[0].action.kind === 'value'
              ? placeCreate[0].action.recordType
              : undefined,
          values: richValues,
          catalog: customCatalog,
        },
      ),
    )
    const placePorts = computeNodePorts(
      spawnedPlace.graph.nodes[spawnedPlace.nodeId],
      spawnedPlace.graph,
      richValues,
      customCatalog,
    )
    expect(placePorts.find((p) => p.side === 'out')?.label).toBe('Value')
    expect(
      placePorts.filter((p) => p.side === 'in').map((p) => p.label),
    ).toEqual(['lat', 'lng'])

    // 4. Arbitrary plugin record schema (including nested `coordinates`) works dynamically without hardcoding!
    const customPq = must(
      addNode(g, 'plugin_query', {
        values: richValues,
        catalog: customCatalog,
        transformConfig: {
          kind: 'plugin_query',
          pluginInstallationId: WEATHER_ID,
          functionName: 'connect',
          args: [{ kind: 'empty' }, { kind: 'empty' }, { kind: 'empty' }],
        },
      }),
    )
    const customObjCreate = valueCreateOptionsForPort(
      customPq.graph,
      customPq.nodeId,
      'arg:0',
      richValues,
      customCatalog,
    )
    expect(customObjCreate.map((o) => o.title)).toEqual(['New object'])
    expect(customObjCreate[0]?.typeLabel).toBe('object')
    expect(customObjCreate[0]?.action).toMatchObject({
      kind: 'value',
      slotValue: {
        kind: 'record',
        fields: {
          host: { kind: 'literal', valueType: 'string', value: '' },
          port: { kind: 'literal', valueType: 'integer', value: 0 },
          tls: { kind: 'literal', valueType: 'boolean', value: false },
          location: {
            kind: 'record',
            fields: {
              lat: { kind: 'literal', valueType: 'float', value: 0 },
              lng: { kind: 'literal', valueType: 'float', value: 0 },
            },
          },
        },
      },
    })

    // 5. Primitive & list ports on the same node strictly filter pills and creation options
    const intPills = compatibleDataPillsForPort(
      customPq.graph,
      customPq.nodeId,
      'arg:1',
      richValues,
      customCatalog,
    )
    expect(intPills.map((p) => p.label)).toContain('#Confidence')
    expect(intPills.map((p) => p.label)).not.toContain('#Status')
    expect(intPills.map((p) => p.label)).not.toContain('#Office')
    expect(intPills.map((p) => p.label)).not.toContain('today')
    expect(
      valueCreateOptionsForPort(
        customPq.graph,
        customPq.nodeId,
        'arg:1',
        richValues,
        customCatalog,
      ).map((o) => o.title),
    ).toEqual(['New int value'])

    // List port offers `New list` (Compose List), `Filter List`, and `Map List` (FR-AUTO-254, FR-AUTO-273), never `New text value`
    const listCreate = valueCreateOptionsForPort(
      customPq.graph,
      customPq.nodeId,
      'arg:2',
      richValues,
      customCatalog,
    )
    expect(listCreate.map((o) => o.title)).toEqual([
      'New list',
      'Filter List',
      'Map List',
    ])
    expect(listCreate[0]?.action.kind).toBe('drop')
    expect(listCreate[1]?.action).toMatchObject({
      kind: 'drop',
      step: { kind: 'filter_list', connectPortId: 'out' },
    })
    expect(listCreate[2]?.action).toMatchObject({
      kind: 'drop',
      step: { kind: 'map_list', connectPortId: 'out' },
    })

    // 6. Dict & non-literal (`reference`) Set Value targets: dict offers unlocked New object (not text),
    //    reference offers Clear only (never a broken `New text value` fallback)
    const setDict = must(addNode(g, 'set', { values: richValues }))
    const dictGraph = updateNode(
      setDict.graph,
      setDict.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: DICT_PROP } }
          : n,
      richValues,
    )
    const dictCreate = valueCreateOptionsForPort(
      dictGraph,
      setDict.nodeId,
      'value',
      richValues,
    )
    expect(dictCreate.map((o) => o.title)).toEqual([
      'New object',
      'Clear value ()',
    ])
    expect(dictCreate[0]?.action).toEqual({
      kind: 'value',
      slotValue: { kind: 'record', fields: {} },
    })

    const refGraph = updateNode(
      setDict.graph,
      setDict.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: REF_PROP } }
          : n,
      richValues,
    )
    const refPills = compatibleDataPillsForPort(
      refGraph,
      setDict.nodeId,
      'value',
      richValues,
    )
    expect(refPills.map((p) => p.label)).toEqual(['#ParentPage'])
    expect(
      valueCreateOptionsForPort(
        refGraph,
        setDict.nodeId,
        'value',
        richValues,
      ).map((o) => o.title),
    ).toEqual(['Clear value ()'])

    // 7. Untyped port offers unlocked custom New object (NOT forced checklist shape)
    const cond = must(addNode(g, 'condition', { values: richValues }))
    const untypedObj = valueCreateOptionsForPort(
      cond.graph,
      cond.nodeId,
      'left',
      richValues,
    ).find((o) => o.id === 'create:record:generic')
    expect(untypedObj?.action).toEqual({
      kind: 'value',
      slotValue: { kind: 'record', fields: {} },
    })

    // 8. FR-AUTO-251: Primitive list (`[]string`) splice & wire-drop NEVER recommend
    //    `Object Transform` / `Unpack Fields` / `Update Object`, and splicing `object_transform`
    //    into an object-list wire initializes `fields: []` (zero phantom `label` field).
    const stringListType = {
      type: 'list' as const,
      item: { type: 'string' as const },
    }
    const objListType = {
      type: 'list' as const,
      item: {
        type: 'record' as const,
        fields: { label: { type: 'string' as const } },
      },
    }
    expect(
      insertableStepsForTypes(stringListType, stringListType).some(
        (s) => s.kind === 'object_transform',
      ),
    ).toBe(false)
    const mapStep = insertableStepsForTypes(stringListType, objListType).find(
      (s) => s.kind === 'object_transform',
    )
    expect(mapStep).toBeDefined()

    const setTags = must(addNode(g, 'set', { values: richValues }))
    let gList = updateNode(
      setTags.graph,
      setTags.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TAGS } }
          : n,
      richValues,
    )
    const vTags = must(
      spawnValueForPort(
        gList,
        setTags.nodeId,
        'value',
        { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        undefined,
        richValues,
      ),
    )
    gList = vTags.graph
    const stringListDrops = droppableStepsForPort(
      gList,
      vTags.nodeId,
      'out',
      'out',
      richValues,
    )
    expect(stringListDrops.some((d) => d.kind === 'object_transform')).toBe(
      false,
    )

    // Splicing `object_transform` initializes `fields: []` (no phantom `label` field!)
    const composeNode = must(
      insertStepOnEdge(
        gList,
        `data:${vTags.nodeId}:out->${setTags.nodeId}:value`,
        mapStep as NonNullable<typeof mapStep>,
        richValues,
      ),
    )
    const splicedTx = composeNode.graph.nodes[composeNode.nodeId]
    expect(splicedTx.kind).toBe('transform')
    if (
      splicedTx.kind === 'transform' &&
      splicedTx.config.kind === 'object_transform'
    ) {
      expect(splicedTx.config.fields).toEqual([])
    }

    // Live semantic data-edge type mismatch flags `[]object` -> `[]string` immediately
    // even while the upstream `Compose Object` has empty fields (`FR-AUTO-251`)!
    const wiredListGraph = connectPorts(
      composeNode.graph,
      'n1',
      'out',
      setTags.nodeId,
      'gate',
      richValues,
    )
    const liveEdgeProbs = visibleFlowProblems(
      graphProblems(wiredListGraph, richValues),
      { isNew: true, saveAttempted: false },
    )
    expect(
      liveEdgeProbs.some(
        (p) =>
          p.nodeId === setTags.nodeId &&
          /Type mismatch: Value expects \[\]string, got \[\]/.test(p.message),
      ),
    ).toBe(true)

    // 9. FR-AUTO-247: Tidy ALWAYS keeps Triggers in the leftmost column (col 0)
    //    even behind multi-column data chains (`Val -> Compose -> Set` + `Trigger -> Set`),
    //    and aligns each Trigger to the topmost row matching where it is used.
    const tidiedChain = tidyFlowLayout(wiredListGraph, richValues)
    const minX = Math.min(
      ...Object.values(tidiedChain.nodes).map((n) => n.pos.x),
    )
    expect(tidiedChain.nodes.n1.pos.x).toBe(minX)
    expect(tidiedChain.nodes.n1.pos.y).toBe(
      tidiedChain.nodes[setTags.nodeId].pos.y,
    )
    // FR-AUTO-247: Compose (col 1 data node) drops below Trigger's exclusive row!
    expect(tidiedChain.nodes[composeNode.nodeId].pos.y).toBeGreaterThan(
      tidiedChain.nodes.n1.pos.y,
    )
  })
})

describe('FR-AUTO-253, FR-AUTO-254, FR-AUTO-247, FR-AUTO-255: Anchored Loop Start/End, Map List container & Tidy trigger-row exclusivity', () => {
  // FR-AUTO-253
  it('spawns non-deletable Loop Start & Loop End inside For Each with dynamic schema ports, writable field targeting, legacy synthesis, and anchored inner layout', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('for-each-anchors', 'rules')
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

    // 1. FR-AUTO-261, FR-AUTO-262: Adding `map_list` spawns anchored `loop_start` & `loop_end` (excluded from `bodyNodeIds`)
    const mapRes = must(addNode(g, 'map_list', { values }))
    g = mapRes.graph
    const mapNode = g.nodes[mapRes.nodeId]
    expect(isLoopContainerNode(mapNode)).toBe(true)
    expect(mapNode?.kind).toBe('map_list')
    if (mapNode?.kind !== 'map_list') return
    expect(mapNode.bodyNodeIds).toEqual([])
    // Shape-gated opening: disabled before list item shape is known (`FR-AUTO-261`)
    expect(canOpenMapList(mapNode, g, values)).toBe(false)

    const startNode = must(findLoopStartNode(g, mapNode.id))
    const endNode = must(findLoopEndNode(g, mapNode.id))
    expect(startNode.parentLoopId).toBe(mapNode.id)
    expect(endNode.parentLoopId).toBe(mapNode.id)

    // Non-deletable directly via `removeNode`
    expect(
      removeNode(g, startNode.id, values).nodes[startNode.id],
    ).toBeDefined()
    expect(removeNode(g, endNode.id, values).nodes[endNode.id]).toBeDefined()

    // 2. Wire checklist `#Tasks` -> unlocks Map List opening & exposes dynamic schema ports on `loop_start`
    const tasksVal = must(
      addNode(g, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, block: CHECKLIST_TASKS },
        },
        values,
      }),
    )
    g = connectPorts(
      tasksVal.graph,
      tasksVal.nodeId,
      'out',
      mapNode.id,
      'list',
      values,
    )
    const taskMap = g.nodes[mapNode.id]
    expect(taskMap?.kind).toBe('map_list')
    if (taskMap?.kind !== 'map_list') return
    expect(canOpenMapList(taskMap, g, values)).toBe(true)

    expect(resolveLoopItemType(taskMap, g, values)).toEqual({
      type: 'record',
      fields: {
        checked: { type: 'boolean' },
        label: { type: 'string' },
      },
    })
    const taskFieldOuts = loopItemFieldOutputs(taskMap, g, values)
    expect(taskFieldOuts.map((f) => [f.portId, f.label, f.type.type])).toEqual([
      ['field_out:checked', 'checked', 'boolean'],
      ['field_out:label', 'label', 'string'],
    ])
    const startPorts = computeNodePorts(startNode, g, values)
    expect(startPorts.map((p) => p.id)).toEqual([
      'item',
      'field_out:checked',
      'field_out:label',
    ])
    expect(computeNodePorts(endNode, g, values).map((p) => p.id)).toEqual([
      'result',
    ])

    // 3. FR-AUTO-262: Pass-through outer input (`pass:__add__`) spawns `MapPassInput` + separate non-deletable `MapInputNode`
    const statusVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    g = connectPorts(
      statusVal.graph,
      statusVal.nodeId,
      'out',
      mapNode.id,
      'pass:__add__',
      values,
    )
    const afterPass = g.nodes[mapNode.id]
    expect(afterPass?.kind === 'map_list' && afterPass.passInputs).toHaveLength(
      1,
    )
    const passId =
      afterPass?.kind === 'map_list' ? afterPass.passInputs?.[0]?.id ?? '' : ''
    expect(passId).toBeTruthy()
    const mapInputs = findMapInputNodes(g, mapNode.id)
    expect(mapInputs).toHaveLength(1)
    expect(mapInputs[0]?.inputId).toBe(passId)

    // FR-AUTO-260: repeat wire from same source to `pass:__add__` deduplicates silently
    const beforeDedupCount = findMapInputNodes(g, mapNode.id).length
    g = connectPorts(g, statusVal.nodeId, 'out', mapNode.id, 'pass:__add__', values)
    expect(findMapInputNodes(g, mapNode.id)).toHaveLength(beforeDedupCount)

    // `map_input` is non-deletable directly via `removeNode`
    expect(
      removeNode(g, mapInputs[0].id, values).nodes[mapInputs[0].id],
    ).toBeDefined()

    // Live rename via `renameMapPassInput`
    g = renameMapPassInput(g, mapNode.id, passId, 'statusLabel')
    const renamedMap = g.nodes[mapNode.id]
    expect(
      renamedMap?.kind === 'map_list' ? renamedMap.passInputs?.[0]?.key : '',
    ).toBe('statusLabel')

    // Disconnecting an unused pass-through wire auto-prunes the pass port and its `MapInputNode`
    const passEdge = must(
      g.edges.find(
        (e) => e.toNodeId === mapNode.id && e.toPortId === `pass:${passId}`,
      ),
    )
    const pruned = disconnectEdge(g, passEdge.id, values)
    expect(findMapInputNodes(pruned, mapNode.id)).toHaveLength(0)
    const prunedMap = pruned.nodes[mapNode.id]
    expect(
      prunedMap?.kind === 'map_list' ? (prunedMap.passInputs ?? []) : ['x'],
    ).toHaveLength(0)

    // When used inside the map canvas, disconnecting the outer wire preserves the pass port + flags a diagnostic
    const updateObj = must(
      addNode(g, 'compose', {
        parentLoopId: mapNode.id,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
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
    g = connectPorts(
      updateObj.graph,
      startNode.id,
      'item',
      updateObj.nodeId,
      'source',
      values,
    )
    g = connectPorts(
      g,
      mapInputs[0].id,
      'out',
      updateObj.nodeId,
      'field:f1',
      values,
    )
    g = must(
      spawnConstantForPort(
        g,
        updateObj.nodeId,
        'field:f2',
        { kind: 'literal', valueType: 'boolean', value: true },
        { values },
      ),
    ).graph
    g = connectPorts(g, updateObj.nodeId, 'out', endNode.id, 'result', values)

    // Wire Map List into a root Set Value action so it is active (not an unconnected draft card)
    const setTasks = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    g = connectPorts(
      setTasks.graph,
      tasksVal.nodeId,
      'out',
      setTasks.nodeId,
      'target',
      values,
    )
    g = connectPorts(g, mapNode.id, 'out', setTasks.nodeId, 'value', values)

    const unwiredUsed = disconnectEdge(g, passEdge.id, values)
    expect(findMapInputNodes(unwiredUsed, mapNode.id)).toHaveLength(1)
    expect(
      graphProblems(unwiredUsed, values).some((p) =>
        /statusLabel/i.test(p.message),
      ),
    ).toBe(true)

    // Explicit `removeMapPassInput` deletes both pass port and `MapInputNode`
    const afterExplicitRemove = removeMapPassInput(g, mapNode.id, passId, values)
    expect(findMapInputNodes(afterExplicitRemove, mapNode.id)).toHaveLength(0)

    // 4. FR-AUTO-263 & FR-AUTO-264: Pure `If / Else` (`conditional`) + whole-table `Set Value`
    let cg = createEmptyFlowGraph('cond-table', 'rules')
    cg = updateNode(cg, 'n1', (n) =>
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
    const expVal = must(
      addNode(cg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    const tMap = must(addNode(expVal.graph, 'map_list', { values }))
    cg = connectPorts(
      tMap.graph,
      expVal.nodeId,
      'out',
      tMap.nodeId,
      'list',
      values,
    )
    const tMapNode = cg.nodes[tMap.nodeId]
    expect(tMapNode?.kind).toBe('map_list')
    if (tMapNode?.kind === 'map_list') {
      // Dynamic `col_out:<uuid>` with human column labels, NEVER raw UUIDs!
      const colOuts = loopItemFieldOutputs(tMapNode, cg, values)
      expect(colOuts.map((c) => [c.portId, c.label, c.type.type])).toEqual([
        [`col_out:${COL_AMOUNT}`, '#Amount', 'float'],
        [`col_out:${COL_CATEGORY}`, '#Category', 'string'],
      ])
      for (const c of colOuts) {
        expect(c.label).not.toContain('v_col_')
        expect(c.label).not.toContain(COL_AMOUNT)
      }
    }
    const tStart = must(findLoopStartNode(cg, tMap.nodeId))
    const tEnd = must(findLoopEndNode(cg, tMap.nodeId))
    const condCheck = must(
      addNode(cg, 'condition', {
        parentLoopId: tMap.nodeId,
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
    const ifElse = must(
      addNode(condCheck.graph, 'conditional', {
        parentLoopId: tMap.nodeId,
        values,
      }),
    )
    const mergeRow = must(
      addNode(ifElse.graph, 'compose', {
        parentLoopId: tMap.nodeId,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [
            {
              id: 'f1',
              key: 'Category',
              keyColumn: COL_CATEGORY,
              value: { kind: 'empty' },
            },
          ],
        },
        values,
      }),
    )
    cg = connectPorts(
      mergeRow.graph,
      tStart.id,
      `col_out:${COL_AMOUNT}`,
      condCheck.nodeId,
      'left',
      values,
    )
    cg = connectPorts(cg, condCheck.nodeId, 'out', ifElse.nodeId, 'when', values)
    cg = connectPorts(cg, tStart.id, 'item', mergeRow.nodeId, 'source', values)
    cg = must(
      spawnConstantForPort(
        cg,
        mergeRow.nodeId,
        'field:f1',
        { kind: 'literal', valueType: 'string', value: 'High' },
        { values },
      ),
    ).graph
    cg = connectPorts(cg, mergeRow.nodeId, 'out', ifElse.nodeId, 'then', values)
    cg = connectPorts(cg, tStart.id, 'item', ifElse.nodeId, 'else', values)
    cg = connectPorts(cg, ifElse.nodeId, 'out', tEnd.id, 'result', values)

    cg = connectPorts(cg, 'n1', 'out', tMap.nodeId, 'gate', values)
    const setTable = must(
      addNode(cg, 'set', { afterNodeId: tMap.nodeId, values }),
    )
    cg = connectPorts(
      setTable.graph,
      expVal.nodeId,
      'out',
      setTable.nodeId,
      'target',
      values,
    )
    cg = connectPorts(cg, tMap.nodeId, 'out', setTable.nodeId, 'value', values)
    expect(graphProblems(cg, values)).toEqual([])
    const tableCompiled = compileFlowWithMap(cg, values)
    expect(tableCompiled.draft.rules[0].actions).toHaveLength(2)
    expect(tableCompiled.draft.rules[0].actions[0]).toMatchObject({
      kind: 'let',
      as: `_${tMap.nodeId}`,
      trace: { node_id: tMap.nodeId, kind: 'map_list' },
    })
    if (tableCompiled.draft.rules[0].actions[0].kind === 'let') {
      expect(tableCompiled.draft.rules[0].actions[0].value).toContain('if ')
      expect(tableCompiled.draft.rules[0].actions[0].value).toContain(
        `<column id="${COL_CATEGORY}"/>`,
      )
    }
    expect(tableCompiled.draft.rules[0].actions[1]).toMatchObject({
      kind: 'set',
      target: { doc: DOC, block: TABLE_EXPENSES },
      value: `<expression v="1">_${tMap.nodeId}</expression>`,
      trace: { node_id: setTable.nodeId, kind: 'set' },
    })

    // Inner scope layout anchors `loop_start` left and `loop_end` rightmost cleanly
    const innerLayout = computeFlowLayout(cg, values, undefined, tMap.nodeId)
    expect(innerLayout.nodes[tStart.id].width).toBe(LOOP_ANCHOR_WIDTH)
    expect(innerLayout.nodes[tEnd.id].width).toBe(LOOP_ANCHOR_WIDTH)

    // Scope aggregation (`aggregatedProblemsForScope`) bubbles nested errors to outer Map List
    const brokenMap = must(
      addNode(cg, 'map_list', { parentLoopId: tMap.nodeId, values }),
    )
    const brokenInner = must(
      addNode(brokenMap.graph, 'math', {
        parentLoopId: brokenMap.nodeId,
        values,
      }),
    )
    const brokenEnd = must(findLoopEndNode(brokenInner.graph, brokenMap.nodeId))
    let bg = connectPorts(
      brokenInner.graph,
      brokenInner.nodeId,
      'out',
      brokenEnd.id,
      'result',
      values,
    )
    bg = connectPorts(bg, brokenMap.nodeId, 'out', tEnd.id, 'result', values)
    const nestedProblems = mapProblemsToNodes(bg, graphProblems(bg, values))
    expect(
      aggregatedProblemsForScope(bg, tMap.nodeId, nestedProblems.byNode).length,
    ).toBeGreaterThan(0)

    // Deleting `map_list` recursively removes nested `map_list`, `loop_start`, `loop_end`, `map_input`, and all inner nodes
    const afterRemove = removeNode(bg, tMap.nodeId, values)
    expect(afterRemove.nodes[tMap.nodeId]).toBeUndefined()
    expect(afterRemove.nodes[tStart.id]).toBeUndefined()
    expect(afterRemove.nodes[tEnd.id]).toBeUndefined()
    expect(afterRemove.nodes[brokenMap.nodeId]).toBeUndefined()
    expect(afterRemove.nodes[brokenInner.nodeId]).toBeUndefined()
  })

  // FR-AUTO-254
  it('supports first-class Map List container in rules & formula modes with identity wire, + splicing, []string -> []object mapping, table row mapping, dynamic typing, scope guards, and live type checks', () => {
    const values = sampleValues()

    // 1. Allowed at top level in BOTH rule and formula modes
    const formula = createEmptyFlowGraph('formula-map', 'formula')
    expect(canAddNodeKind(formula, 'map_list').allowed).toBe(true)
    let g = createEmptyFlowGraph('rules-map', 'rules')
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

    // 2. Offered on wire-drop from ANY list output (`[]string` `#Tags`) and `+` splice on `[]string -> []string`
    const tagsVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    const setTags = must(
      addNode(tagsVal.graph, 'set', { afterNodeId: 'n1', values }),
    )
    g = connectPorts(
      setTags.graph,
      tagsVal.nodeId,
      'out',
      setTags.nodeId,
      'target',
      values,
    )
    g = connectPorts(g, tagsVal.nodeId, 'out', setTags.nodeId, 'value', values)

    expect(
      droppableStepsForPort(g, tagsVal.nodeId, 'out', 'out', values).some(
        (s) => s.kind === 'map_list' && s.connectPortId === 'list',
      ),
    ).toBe(true)

    const listWire = must(
      g.edges.find(
        (e) =>
          e.fromNodeId === tagsVal.nodeId &&
          e.toNodeId === setTags.nodeId &&
          e.toPortId === 'value',
      ),
    )
    const mapStep = must(
      insertableStepsBetween(g, listWire.id, values).find(
        (s) => s.kind === 'map_list',
      ),
    )
    const splicedMap = must(insertStepOnEdge(g, listWire.id, mapStep, values))
    g = splicedMap.graph

    const mapNode = g.nodes[splicedMap.nodeId]
    expect(mapNode?.kind).toBe('map_list')
    if (mapNode?.kind !== 'map_list') return
    expect(mapNode.bodyNodeIds).toEqual([])
    expect(mapNode.outputType).toEqual({
      type: 'list',
      item: { type: 'string' },
    })

    const mapStart = must(findLoopStartNode(g, mapNode.id))
    const mapEnd = must(findLoopEndNode(g, mapNode.id))
    // `loop_start` in `map_list` has NO `run` port; has `item` (string)
    const mapStartPorts = computeNodePorts(mapStart, g, values)
    expect(mapStartPorts.map((p) => p.id)).toEqual(['item'])
    expect(mapStartPorts[0]?.valueType).toEqual({ type: 'string' })
    expect(computeNodePorts(mapEnd, g, values).map((p) => p.id)).toEqual([
      'result',
    ])

    // Initial identity wire compiles to `#Tags.map(|item| item)`
    const identityWire = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === mapStart.id &&
          e.fromPortId === 'item' &&
          e.toNodeId === mapEnd.id &&
          e.toPortId === 'result',
      ),
    )
    expect(compileFlowWithMap(g, values).draft.rules[0].actions).toMatchObject([
      {
        kind: 'let',
        as: `_${mapNode.id}`,
        value: `<expression v="1"><value doc="${DOC}" property="${PROP_TAGS}"/>.map(|item| item)</expression>`,
        trace: { node_id: mapNode.id, kind: 'map_list' },
      },
      {
        kind: 'set',
        target: { doc: DOC, property: PROP_TAGS },
        value: `<expression v="1">_${mapNode.id}</expression>`,
        trace: { node_id: setTags.nodeId, kind: 'set' },
      },
    ])

    // Non-deletable `loop_start`/`loop_end` inside `map_list`
    expect(removeNode(g, mapStart.id, values).nodes[mapStart.id]).toBeDefined()
    expect(removeNode(g, mapEnd.id, values).nodes[mapEnd.id]).toBeDefined()

    // Construction guards inside `map_list`
    expect(
      canAddNodeKind(g, 'string_op', { parentLoopId: mapNode.id }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'compose', { parentLoopId: mapNode.id }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'condition', { parentLoopId: mapNode.id }).allowed,
    ).toBe(true)
    expect(canAddNodeKind(g, 'set', { parentLoopId: mapNode.id }).allowed).toBe(
      false,
    )
    expect(
      canAddNodeKind(g, 'append', { parentLoopId: mapNode.id }).allowed,
    ).toBe(false)
    expect(
      canAddNodeKind(g, 'map_list', { parentLoopId: mapNode.id }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'call', { parentLoopId: mapNode.id }).allowed,
    ).toBe(false)

    // 3. `+` wire-splicing Text Transform (`Uppercase`) onto `loop_start:item -> loop_end:result`
    const innerSteps = insertableStepsBetween(g, identityWire.id, values)
    expect(innerSteps.some((s) => s.preset?.stringOp === 'upper')).toBe(true)
    expect(innerSteps.some((s) => s.kind === 'compose')).toBe(true)
    expect(innerSteps.some((s) => s.kind === 'math')).toBe(false)
    const upperStep = must(
      innerSteps.find((s) => s.preset?.stringOp === 'upper'),
    )
    const splicedUpper = must(
      insertStepOnEdge(g, identityWire.id, upperStep, values),
    )
    g = splicedUpper.graph
    expect(g.nodes[splicedUpper.nodeId]?.parentLoopId).toBe(mapNode.id)
    expect(compileFlowWithMap(g, values).draft.rules[0].actions).toMatchObject([
      {
        kind: 'let',
        as: `_${mapNode.id}`,
        value: `<expression v="1"><value doc="${DOC}" property="${PROP_TAGS}"/>.map(|item| item.upper())</expression>`,
        trace: { node_id: mapNode.id, kind: 'map_list' },
      },
      {
        kind: 'set',
        target: { doc: DOC, property: PROP_TAGS },
        value: `<expression v="1">_${mapNode.id}</expression>`,
        trace: { node_id: setTags.nodeId, kind: 'set' },
      },
    ])
    expect(graphProblems(g, values)).toEqual([])

    // Scope rules: inner transform cannot wire outside; outer value cannot wire directly into `loop_end`;
    // outer value CAN wire into inner non-anchor transform; container cycles rejected
    expect(
      canConnectPorts(
        g,
        splicedUpper.nodeId,
        'out',
        setTags.nodeId,
        'value',
        values,
      ).ok,
    ).toBe(false)
    const outerStr = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    expect(
      canConnectPorts(
        outerStr.graph,
        outerStr.nodeId,
        'out',
        mapEnd.id,
        'result',
        values,
      ).ok,
    ).toBe(false)
    // FR-AUTO-262: outer nodes cannot wire directly into inner Map List steps;
    // they must enter via Map List's `+ Drop input` (`pass:__add__`) pass-through port.
    expect(
      canConnectPorts(
        outerStr.graph,
        outerStr.nodeId,
        'out',
        splicedUpper.nodeId,
        'input',
        values,
      ).ok,
    ).toBe(false)
    expect(
      canConnectPorts(
        outerStr.graph,
        outerStr.nodeId,
        'out',
        mapNode.id,
        'pass:__add__',
        values,
      ).ok,
    ).toBe(true)
    expect(
      canConnectPorts(
        g,
        mapNode.id,
        'out',
        splicedUpper.nodeId,
        'input',
        values,
      ).ok,
    ).toBe(false)

    // 4. Mapping `[]string` -> `[]object` via Compose Object (`{ label: item.upper(), checked: false }`)
    let objG = createEmptyFlowGraph('map-to-object', 'rules')
    const objTags = must(
      addNode(objG, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    const objMap = must(addNode(objTags.graph, 'map_list', { values }))
    objG = connectPorts(
      objMap.graph,
      objTags.nodeId,
      'out',
      objMap.nodeId,
      'list',
      values,
    )
    const objStart = must(findLoopStartNode(objG, objMap.nodeId))
    const objEnd = must(findLoopEndNode(objG, objMap.nodeId))
    const objUpper = must(
      addNode(objG, 'string_op', {
        parentLoopId: objMap.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    const objCompose = must(
      addNode(objUpper.graph, 'compose', {
        parentLoopId: objMap.nodeId,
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
    objG = connectPorts(
      objCompose.graph,
      objStart.id,
      'item',
      objUpper.nodeId,
      'input',
      values,
    )
    objG = connectPorts(
      objG,
      objUpper.nodeId,
      'out',
      objCompose.nodeId,
      'field:f1',
      values,
    )
    objG = must(
      spawnConstantForPort(
        objG,
        objCompose.nodeId,
        'field:f2',
        { kind: 'literal', valueType: 'boolean', value: false },
        { values },
      ),
    ).graph
    objG = connectPorts(
      objG,
      objCompose.nodeId,
      'out',
      objEnd.id,
      'result',
      values,
    )
    const objMapNode = objG.nodes[objMap.nodeId]
    expect(objMapNode?.kind).toBe('map_list')
    if (objMapNode?.kind === 'map_list') {
      expect(resolveMapListOutputType(objMapNode, objG, values)).toEqual({
        type: 'list',
        item: {
          type: 'record',
          fields: {
            label: { type: 'string' },
            checked: { type: 'boolean' },
          },
        },
      })
    }
    const setTasks = must(addNode(objG, 'set', { afterNodeId: 'n1', values }))
    objG = updateNode(setTasks.graph, setTasks.nodeId, (n) =>
      n.kind === 'set'
        ? { ...n, target: { doc: DOC, block: CHECKLIST_TASKS } }
        : n,
    )
    objG = connectPorts(
      objG,
      objMap.nodeId,
      'out',
      setTasks.nodeId,
      'value',
      values,
    )
    expect(compileFlowWithMap(objG, values).draft.rules[0].actions).toMatchObject([
      {
        kind: 'set',
        target: { doc: DOC, block: CHECKLIST_TASKS },
        value: `<expression v="1"><value doc="${DOC}" property="${PROP_TAGS}"/>.map(|item| #{ label: item.upper(), checked: false })</expression>`,
        trace: { node_id: setTasks.nodeId, kind: 'set' },
      },
    ])

    // 5. Table row mapping (`#Expenses` -> `#Expenses.map(|row| (row.<column/> * 1.1))`) + dynamic layout & round-trip
    let tblG = createEmptyFlowGraph('map-table', 'rules')
    const expSrc = must(
      addNode(tblG, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    const tblMap = must(
      addNode(expSrc.graph, 'map_list', { itemName: 'row', values }),
    )
    tblG = connectPorts(
      tblMap.graph,
      expSrc.nodeId,
      'out',
      tblMap.nodeId,
      'list',
      values,
    )
    const tblStart = must(findLoopStartNode(tblG, tblMap.nodeId))
    const tblEnd = must(findLoopEndNode(tblG, tblMap.nodeId))
    // Record item type on `loop_start` offers record transforms, not string ops
    const tblDrops = droppableStepsForPort(
      tblG,
      tblStart.id,
      'item',
      'out',
      values,
    )
    expect(tblDrops.some((d) => d.kind === 'object_transform')).toBe(true)
    expect(tblDrops.some((d) => d.kind === 'string_op')).toBe(false)
    expect(tblDrops.some((d) => d.kind === 'map_list')).toBe(false)
    expect(tblDrops.some((d) => d.kind === 'set')).toBe(false)

    const mulTx = must(
      addNode(tblG, 'math', {
        parentLoopId: tblMap.nodeId,
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'float', value: 1.1 },
        },
        values,
      }),
    )
    tblG = connectPorts(
      mulTx.graph,
      tblStart.id,
      `col_out:${COL_AMOUNT}`,
      mulTx.nodeId,
      'left',
      values,
    )
    tblG = connectPorts(tblG, mulTx.nodeId, 'out', tblEnd.id, 'result', values)
    const tblMapNode = tblG.nodes[tblMap.nodeId]
    expect(tblMapNode?.kind).toBe('map_list')
    if (tblMapNode?.kind === 'map_list') {
      expect(tblMapNode.outputType).toEqual({
        type: 'list',
        item: { type: 'float' },
      })
    }

    tblG = connectPorts(tblG, 'n1', 'out', tblMap.nodeId, 'gate', values)
    // Wire into `Column Aggregate (sum)` -> `Set #Total`
    const sumTx = must(
      addNode(tblG, 'column_aggregate', {
        afterNodeId: tblMap.nodeId,
        transformConfig: { kind: 'column_aggregate', source: null, op: 'sum' },
        values,
      }),
    )
    const vTot = must(
      addNode(sumTx.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )
    const setTot = must(
      addNode(vTot.graph, 'set', { afterNodeId: sumTx.nodeId, values }),
    )
    tblG = connectPorts(
      setTot.graph,
      vTot.nodeId,
      'out',
      setTot.nodeId,
      'target',
      values,
    )
    tblG = connectPorts(
      tblG,
      tblMap.nodeId,
      'out',
      sumTx.nodeId,
      'source',
      values,
    )
    tblG = connectPorts(
      tblG,
      sumTx.nodeId,
      'out',
      setTot.nodeId,
      'value',
      values,
    )
    expect(compileFlowWithMap(tblG, values).draft.rules[0].actions).toMatchObject([
      {
        kind: 'let',
        as: `_${tblMap.nodeId}`,
        value: `<expression v="1"><value block="${TABLE_EXPENSES}" doc="${DOC}"/>.map(|row| (row.<column id="${COL_AMOUNT}"/> * 1.1))</expression>`,
        trace: { node_id: tblMap.nodeId, kind: 'map_list' },
      },
      {
        kind: 'let',
        as: `_${sumTx.nodeId}`,
        value: `<expression v="1">_${tblMap.nodeId}.sum()</expression>`,
        trace: { node_id: sumTx.nodeId, kind: 'transform' },
      },
      {
        kind: 'set',
        target: { doc: DOC, property: PROP_TOTAL },
        value: `<expression v="1">_${sumTx.nodeId}</expression>`,
        trace: { node_id: setTot.nodeId, kind: 'set' },
      },
    ])

    // StoredFlowGraph round-trip preserves `map_list`, `loop_start`, `loop_end`, and inner nodes,
    // and migrates legacy `set` + target ref onto a unified reference write gate (`FR-AUTO-268`).
    const storedMap = must(serializeFlowGraph(tblG))
    const rehydrated = deserializeFlowGraph(
      storedMap,
      tblG.id,
      tblG.name,
      tblG.enabled,
      [],
      values,
    )
    expect(rehydrated.nodes[tblMap.nodeId]).toEqual(tblG.nodes[tblMap.nodeId])
    expect(rehydrated.nodes[tblStart.id]).toEqual(tblG.nodes[tblStart.id])
    expect(rehydrated.nodes[tblEnd.id]).toEqual(tblG.nodes[tblEnd.id])
    expect(rehydrated.nodes[mulTx.nodeId]).toEqual(tblG.nodes[mulTx.nodeId])
    expect(rehydrated.nodes[setTot.nodeId]?.kind).toBe('value_source')
    // Second round-trip after migration is 100% lossless and idempotent
    const storedMap2 = must(serializeFlowGraph(rehydrated))
    const rehydrated2 = deserializeFlowGraph(
      storedMap2,
      tblG.id,
      tblG.name,
      tblG.enabled,
      [],
      values,
    )
    expect(rehydrated2.nodes).toEqual(rehydrated.nodes)
    expect(rehydrated2.edges).toEqual(rehydrated.edges)

    // Inner scope layout anchors `loop_start` left, `mulTx` middle, `loop_end` right with >= 72px gaps after Tidy
    const tblRootLayout = computeFlowLayout(tblG, values)
    expect(tblRootLayout.nodes[tblMap.nodeId].width).toBe(NODE_WIDTH)
    const tidiedInner = tidyFlowLayout(tblG, values, undefined, tblMap.nodeId)
    const tblLayout = computeFlowLayout(tidiedInner, values, undefined, tblMap.nodeId)
    const msR = tblLayout.nodes[tblStart.id]
    const txR = tblLayout.nodes[mulTx.nodeId]
    const meR = tblLayout.nodes[tblEnd.id]
    expect(txR.x - (msR.x + msR.width)).toBeGreaterThanOrEqual(72)
    expect(meR.x - (txR.x + txR.width)).toBeGreaterThanOrEqual(72)

    // 6. Live type-mismatch check inside `map_list` & `graphProblems` deduplication (`FR-AUTO-254`, `FR-AUTO-255`)
    // Force a live mismatch by switching `#Expenses` amount (`float`) into `string_op` inside an active `map_list`
    let badG = createEmptyFlowGraph('map-mismatch', 'rules')
    const badExp = must(
      addNode(badG, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    const badMap = must(addNode(badExp.graph, 'map_list', { values }))
    badG = connectPorts(
      badMap.graph,
      badExp.nodeId,
      'out',
      badMap.nodeId,
      'list',
      values,
    )
    const badStart = must(findLoopStartNode(badG, badMap.nodeId))
    const badEnd = must(findLoopEndNode(badG, badMap.nodeId))
    const badStr = must(
      addNode(badG, 'string_op', { parentLoopId: badMap.nodeId, values }),
    )
    const badSet = must(
      addNode(badStr.graph, 'set', { afterNodeId: 'n1', values }),
    )
    badG = updateNode(badSet.graph, badSet.nodeId, (n) =>
      n.kind === 'set'
        ? { ...n, target: { doc: DOC, property: PROP_TAGS } }
        : n,
    )
    // Wire `badStr -> badEnd` and `badMap -> badSet`, and attach a mismatched float column -> string_op input
    badG = connectPorts(badG, badStr.nodeId, 'out', badEnd.id, 'result', values)
    badG = connectPorts(
      badG,
      badMap.nodeId,
      'out',
      badSet.nodeId,
      'value',
      values,
    )
    badG = {
      ...badG,
      edges: [
        ...badG.edges,
        {
          id: 'data:mismatch',
          kind: 'data',
          fromNodeId: badStart.id,
          fromPortId: `col_out:${COL_AMOUNT}`,
          toNodeId: badStr.nodeId,
          toPortId: 'input',
        },
      ],
    }
    const badProblems = graphProblems(badG, values)
    expect(
      badProblems.some(
        (p) =>
          p.nodeId === badStr.nodeId &&
          p.live === true &&
          /Type mismatch: Text expects string, got float/.test(p.message),
      ),
    ).toBe(true)
    // No bogus errors on `loop_start` or `loop_end`
    expect(badProblems.some((p) => p.nodeId === badStart.id)).toBe(false)
    expect(badProblems.some((p) => p.nodeId === badEnd.id)).toBe(false)
    // Deduplicated by `(nodeId, message)` (`FR-AUTO-255`)
    const problemKeys = badProblems.map(
      (p) => `${p.nodeId ?? ''}::${p.message}`,
    )
    expect(new Set(problemKeys).size).toBe(problemKeys.length)

    // Removing `map_list` deletes all inner nodes (`loop_start`, `loop_end`, transforms) and incident edges
    const removedMap = removeNode(tblG, tblMap.nodeId, values)
    expect(removedMap.nodes[tblMap.nodeId]).toBeUndefined()
    expect(removedMap.nodes[tblStart.id]).toBeUndefined()
    expect(removedMap.nodes[tblEnd.id]).toBeUndefined()
    expect(removedMap.nodes[mulTx.nodeId]).toBeUndefined()
    expect(
      removedMap.edges.some(
        (e) =>
          e.fromNodeId === tblMap.nodeId ||
          e.toNodeId === tblMap.nodeId ||
          e.fromNodeId === tblStart.id ||
          e.toNodeId === tblEnd.id,
      ),
    ).toBe(false)
  })

  // FR-AUTO-247
  it('Tidy keeps every trigger in column 0 on a row shared only with its connected control-flow counterpart(s), excluding other triggers and all data/transform/map_list nodes across every column', () => {
    const values = sampleValues()

    // 1. Single-trigger graph: `Trigger (col 0) -> Set Value (col 2)` with `Value (col 0) -> Text Transform (col 1) -> Set Value (col 2)`
    let sg = createEmptyFlowGraph('tidy-single-trigger', 'rules')
    const vTitle = must(
      addNode(sg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    const upper = must(addNode(vTitle.graph, 'string_op', { values }))
    const setStatus = must(
      addNode(upper.graph, 'set', { afterNodeId: 'n1', values }),
    )
    sg = connectPorts(
      setStatus.graph,
      vTitle.nodeId,
      'out',
      upper.nodeId,
      'input',
      values,
    )
    sg = connectPorts(
      sg,
      upper.nodeId,
      'out',
      setStatus.nodeId,
      'value',
      values,
    )

    const tidiedSingle = tidyFlowLayout(sg, values)
    const singleMinX = Math.min(
      ...Object.values(tidiedSingle.nodes).map((n) => n.pos.x),
    )
    // Trigger sits in leftmost column (col 0) and shares its row with connected `Set Value`
    expect(tidiedSingle.nodes.n1.pos.x).toBe(singleMinX)
    expect(tidiedSingle.nodes.n1.pos.y).toBe(
      tidiedSingle.nodes[setStatus.nodeId].pos.y,
    )
    // Intermediate column 1 (`upper`) and col 0 (`vTitle`) MUST NOT share the trigger's row!
    expect(tidiedSingle.nodes[upper.nodeId].pos.y).toBeGreaterThan(
      tidiedSingle.nodes.n1.pos.y,
    )
    expect(tidiedSingle.nodes[vTitle.nodeId].pos.y).toBeGreaterThan(
      tidiedSingle.nodes.n1.pos.y,
    )

    // 2. Multi-trigger graph with `Map List` + converging second trigger
    let mg = createEmptyFlowGraph('tidy-multi-trigger', 'rules')
    const t2 = must(addNode(mg, 'trigger', { values }))
    const t3 = must(addNode(t2.graph, 'trigger', { values }))
    const cond1 = must(addNode(t3.graph, 'condition', { values }))
    const set1 = must(addNode(cond1.graph, 'set', { values }))
    const set2 = must(addNode(set1.graph, 'set', { values }))
    const vStatus = must(
      addNode(set2.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vTags = must(
      addNode(vStatus.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    const mapTags = must(addNode(vTags.graph, 'map_list', { values }))
    mg = mapTags.graph
    // Branch 1: T1 -> Cond1 -> Set1, T3 -> Set1 (converging trigger), vStatus -> Cond1
    mg = connectPorts(mg, 'n1', 'out', cond1.nodeId, 'gate', values)
    mg = connectPorts(mg, cond1.nodeId, 'out', set1.nodeId, 'gate', values)
    mg = connectPorts(mg, t3.nodeId, 'out', set1.nodeId, 'gate', values)
    mg = connectPorts(mg, vStatus.nodeId, 'out', cond1.nodeId, 'left', values)
    // Branch 2: T2 -> Set2, vTags -> MapList -> Set2
    mg = connectPorts(mg, t2.nodeId, 'out', set2.nodeId, 'gate', values)
    mg = connectPorts(mg, vTags.nodeId, 'out', mapTags.nodeId, 'list', values)
    mg = connectPorts(mg, mapTags.nodeId, 'out', set2.nodeId, 'value', values)

    const tidiedMulti = tidyFlowLayout(mg, values)
    const topLevelNodes = Object.values(tidiedMulti.nodes).filter(
      (n) => !n.parentLoopId,
    )
    const multiMinX = Math.min(...topLevelNodes.map((n) => n.pos.x))
    const triggerNodes = topLevelNodes.filter((n) => n.kind === 'trigger')
    expect(triggerNodes).toHaveLength(3)

    // Every trigger is at col 0 on its own distinct row
    const triggerYs = new Set<number>()
    for (const trig of triggerNodes) {
      expect(trig.pos.x).toBe(multiMinX)
      expect(triggerYs.has(trig.pos.y)).toBe(false)
      triggerYs.add(trig.pos.y)
    }

    // Connected control-flow counterparts share their trigger's row
    expect(tidiedMulti.nodes[cond1.nodeId].pos.y).toBe(
      tidiedMulti.nodes.n1.pos.y,
    )
    expect(tidiedMulti.nodes[set1.nodeId].pos.y).toBe(
      tidiedMulti.nodes.n1.pos.y,
    )
    expect(tidiedMulti.nodes[set2.nodeId].pos.y).toBe(
      tidiedMulti.nodes[t2.nodeId].pos.y,
    )

    // NO data/transform/map_list node in ANY column shares ANY trigger's row
    for (const node of topLevelNodes) {
      if (
        node.kind === 'value_source' ||
        node.kind === 'transform' ||
        node.kind === 'map_list'
      ) {
        expect(triggerYs.has(node.pos.y)).toBe(false)
      }
    }
  })
})

describe('FR-AUTO-257, FR-AUTO-258, FR-AUTO-260: Plugin query When port, dynamic String template inputs & arrow deduplication', () => {
  const weatherCatalog: PluginCatalog = {
    plugins: [
      {
        id: WEATHER_ID,
        name: 'Weather',
        functions: [
          {
            name: 'current',
            wit_name: 'current',
            kind: 'query',
            about: 'Current weather for city',
            params: [{ name: 'city', type: { type: 'string' } }],
            returns: {
              type: 'record',
              fields: { summary: { type: 'string' }, temp: { type: 'float' } },
            },
          },
        ],
        triggers: [],
      },
    ],
  }

  // FR-AUTO-257
  it('exposes When (gate) on top-level plugin_query (not inside map_list), enforces FR-AUTO-133, offers bool wire-drop, inherits guards on compile, tidies cleanly, and round-trips', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('pq-when', 'rules')
    const trigId = 'n1'
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'schedule',
                  schedule: scheduleFromTrigger({
                    kind: 'schedule',
                    cron: '0 8 * * 1-5',
                    time_zone: 'UTC',
                  }),
                },
              ],
            }
          : n,
      values,
      weatherCatalog,
    )

    // 1. Bool wire-drop from scheduled Trigger offers `Plugin Query` wired into `gate`
    const boolSteps = droppableStepsForPort(
      g,
      trigId,
      'out',
      'out',
      values,
      weatherCatalog,
    )
    const pqStep = boolSteps.find(
      (s) =>
        s.kind === 'plugin_query' &&
        s.pluginInstallationId === WEATHER_ID &&
        s.functionName === 'current',
    )
    expect(pqStep).toBeDefined()
    expect(pqStep?.disabledReason).toBeNull()
    const dropped = must(
      createNodeFromWireDrop(
        g,
        trigId,
        'out',
        'out',
        must(pqStep),
        { x: 360, y: 40 },
        values,
        weatherCatalog,
      ),
    )
    g = dropped.graph
    const pqId = dropped.nodeId

    // Top-level plugin_query puts `gate` (When) at row 0 and shifts `arg:0` cleanly below it
    const pqPorts = computeNodePorts(
      g.nodes[pqId],
      g,
      values,
      weatherCatalog,
    ).filter((p) => p.side === 'in')
    expect(pqPorts.map((p) => p.id)).toEqual(['gate', 'arg:0'])
    expect(pqPorts[0].label).toBe('When')
    expect(pqPorts[0].kind).toBe('bool')
    expect(pqPorts[1].offsetY).toBeGreaterThan(pqPorts[0].offsetY)

    // Verify `map_list` keeps plugin_query pure (zero `gate` port per FR-AUTO-254)
    const mapRes = must(
      addNode(g, 'map_list', { values, catalog: weatherCatalog }),
    )
    const innerPq = must(
      addNode(mapRes.graph, 'plugin_query', {
        parentLoopId: mapRes.nodeId,
        values,
        catalog: weatherCatalog,
      }),
    )
    expect(
      computeNodePorts(
        innerPq.graph.nodes[innerPq.nodeId],
        innerPq.graph,
        values,
        weatherCatalog,
      ).some((p) => p.id === 'gate'),
    ).toBe(false)

    // 2. FR-AUTO-133: value-change trigger wired into `plugin_query.gate` is refused + flagged if pre-existing
    const valTrig = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_STATUS },
            event: 'changed',
          },
        ],
        values,
        catalog: weatherCatalog,
      }),
    )
    const badCheck = canConnectPorts(
      valTrig.graph,
      valTrig.nodeId,
      'out',
      pqId,
      'gate',
      values,
      weatherCatalog,
    )
    expect(badCheck.ok).toBe(false)
    if (!badCheck.ok) {
      expect(badCheck.reason).toContain('scheduled trigger')
    }
    const mutatedToValueTrig = updateNode(
      g,
      trigId,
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
      weatherCatalog,
    )
    const diagProblems = graphProblems(
      mutatedToValueTrig,
      values,
      weatherCatalog,
    )
    expect(
      diagProblems.some(
        (p) =>
          p.nodeId === pqId && p.message.includes('scheduled trigger'),
      ),
    ).toBe(true)
    const highlights = errorHighlightsForGraph(
      mutatedToValueTrig,
      diagProblems,
      [],
      values,
    )
    expect(highlights.nodeIds.has(pqId)).toBe(true)
    expect(highlights.edgeIds.size).toBeGreaterThan(0)

    // 3. Guard inheritance: `Schedule Trigger -> Condition -> PQ.gate` + `PQ.field_out:summary -> Set.value`
    //    (even when Set has NO direct `bool` edge from Trigger/Condition!)
    g = disconnectEdge(
      g,
      must(g.edges.find((e) => e.toNodeId === pqId && e.toPortId === 'gate')).id,
      values,
      weatherCatalog,
    )
    const cond = must(
      addNode(g, 'condition', {
        row: {
          kind: 'compare',
          id: 'c1',
          left: {
            kind: 'ref',
            ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
          },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Open' },
        },
        values,
        catalog: weatherCatalog,
      }),
    )
    g = connectPorts(cond.graph, trigId, 'out', cond.nodeId, 'gate', values, weatherCatalog)
    g = connectPorts(g, cond.nodeId, 'out', pqId, 'gate', values, weatherCatalog)
    g = updateNode(
      g,
      pqId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'plugin_query'
          ? {
              ...n,
              config: {
                ...n.config,
                args: [{ kind: 'literal', valueType: 'string', value: 'Paris' }],
              },
            }
          : n,
      values,
      weatherCatalog,
    )
    const setAct = must(addNode(g, 'set', { values, catalog: weatherCatalog }))
    g = updateNode(
      setAct.graph,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
      weatherCatalog,
    )
    // FR-AUTO-293: Plugin Query exposes a single typed object `out` port;
    // decompose fields via an explicit `Unpack Fields` (`object_extract`) block.
    const unpackPq = must(
      addNode(g, 'object_transform', { values, catalog: weatherCatalog }),
    )
    g = connectPorts(
      unpackPq.graph,
      pqId,
      'out',
      unpackPq.nodeId,
      'source',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      unpackPq.nodeId,
      'field_out:summary',
      setAct.nodeId,
      'value',
      values,
      weatherCatalog,
    )

    // FR-AUTO-269: connecting data from causal `PQ` through `Unpack Fields` into
    // `Set` automatically wires `PQ.then -> Unpack.gate` and `Unpack.then -> Set.gate`.
    // Disconnecting `Unpack.then -> Set.gate` proves FR-AUTO-267 still performs zero
    // implicit data-wire execution propagation!
    const autoWhenEdge = must(
      g.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === unpackPq.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === setAct.nodeId &&
          e.toPortId === 'gate',
      ),
    )
    const withoutWhen = disconnectEdge(g, autoWhenEdge.id, values, weatherCatalog)
    expect(
      compileFlowWithMap(withoutWhen, values, weatherCatalog).draft.rules[0]
        .actions,
    ).toEqual([])

    // Re-wiring `Unpack.then -> Set.gate` completes the explicit causality chain!
    g = connectPorts(
      withoutWhen,
      unpackPq.nodeId,
      'then',
      setAct.nodeId,
      'gate',
      values,
      weatherCatalog,
    )

    // Trigger reachability includes `trigId` through `PQ.gate`
    expect(upstreamTriggerIds(g, pqId)).toEqual([trigId])
    const compiled = compileFlowWithMap(g, values, weatherCatalog)
    expect(compiled.draft.rules).toHaveLength(1)
    expect(compiled.draft.rules[0].if).toHaveLength(1)
    expect(compiled.draft.rules[0].if[0]).toMatchObject({
      op: 'leaf',
      node_id: cond.nodeId,
      expr: expect.stringContaining('&quot;Open&quot;'),
    })
    expect(compiled.draft.rules[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'let',
      'set',
    ])

    // When `Condition` ALSO wires to `Set.gate`, guard is deduplicated cleanly
    const gBothCond = connectPorts(
      g,
      cond.nodeId,
      'out',
      setAct.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    expect(
      compileFlowWithMap(gBothCond, values, weatherCatalog).draft.rules[0].if,
    ).toHaveLength(1)

    // 4. Tidy layout places Trigger -> Condition -> PQ -> Set cleanly left-to-right
    const tidied = tidyFlowLayout(g, values, weatherCatalog)
    expect(tidied.nodes[trigId].pos.x).toBeLessThan(tidied.nodes[cond.nodeId].pos.x)
    expect(tidied.nodes[cond.nodeId].pos.x).toBeLessThan(tidied.nodes[pqId].pos.x)
    expect(tidied.nodes[pqId].pos.x).toBeLessThan(tidied.nodes[setAct.nodeId].pos.x)

    // 5. Lossless StoredFlowGraph round-trip preserves `When` wire on `plugin_query`
    const stored = must(serializeFlowGraph(g))
    const restored = deserializeFlowGraph(
      stored,
      g.id,
      g.name,
      g.enabled,
      [],
      values,
      weatherCatalog,
    )
    expect(
      restored.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === cond.nodeId &&
          e.toNodeId === pqId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
  })

  // FR-AUTO-258
  it('supports Compose-style dynamic + Drop input ports on Text template blocks, live rename, pruning vs diagnostics, compilation, and serialization', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('tpl-dynamic', 'rules')
    const trigId = 'n1'
    g = updateNode(
      g,
      trigId,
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

    const vStatus = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vTotal = must(
      addNode(vStatus.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )

    // Wire-drop from data output onto empty canvas offers `Text Template` and wires into `input:__add__` -> `input:i1`
    const dataSteps = droppableStepsForPort(
      vTotal.graph,
      vStatus.nodeId,
      'out',
      'out',
      values,
    )
    const tplStep = dataSteps.find((s) => s.id === 'drop:template')
    expect(tplStep).toBeDefined()
    const droppedTpl = must(
      createNodeFromWireDrop(
        vTotal.graph,
        vStatus.nodeId,
        'out',
        'out',
        must(tplStep),
        { x: 360, y: 200 },
        values,
      ),
    )
    g = droppedTpl.graph
    const tplId = droppedTpl.nodeId

    // Attach second input (`#Total` float) onto persistent `+ Drop input` port
    g = connectPorts(g, vTotal.nodeId, 'out', tplId, 'input:__add__', values)

    const tplPorts = computeNodePorts(g.nodes[tplId], g, values)
    expect(tplPorts.filter((p) => p.side === 'in').map((p) => p.id)).toEqual([
      'input:__add__',
      'input:i1',
      'input:i2',
    ])
    expect(tplPorts.find((p) => p.id === 'input:i1')?.editable).toBe(true)
    expect(tplPorts.find((p) => p.id === 'input:i2')?.editable).toBe(true)
    expect(tplPorts.filter((p) => p.side === 'out').map((p) => p.id)).toEqual([
      'out',
    ])

    // Author template using `{ kind: 'input', inputId }` chips & rename `i1` -> `state`
    g = updateNode(
      g,
      tplId,
      (n) =>
        n.kind === 'value_source' && n.value?.kind === 'template'
          ? {
              ...n,
              value: {
                kind: 'template',
                inputs: (n.value.inputs ?? []).map((inp) =>
                  inp.id === 'i1' ? { ...inp, key: 'state' } : inp,
                ),
                segments: [
                  { kind: 'text', text: 'Status=' },
                  { kind: 'input', inputId: 'i1' },
                  { kind: 'text', text: ' total=' },
                  { kind: 'input', inputId: 'i2' },
                ],
              },
            }
          : n,
      values,
    )
    expect(nodeSummary(g.nodes[tplId], values, g)).toBe(
      'Status=#state total=#total',
    )

    // Wire template output into Set Value and compile to canonical `<template>` XML
    const setAct = must(addNode(g, 'set', { afterNodeId: trigId, values }))
    g = updateNode(
      setAct.graph,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TITLE } }
          : n,
      values,
    )
    g = connectPorts(g, tplId, 'out', setAct.nodeId, 'value', values)

    const compiled = compileFlowWithMap(g, values, null)
    expect(compiled.draft.rules).toHaveLength(1)
    const firstAction = compiled.draft.rules[0].actions[0]
    expect(firstAction.kind).toBe('set')
    if (firstAction.kind === 'set') {
      expect(firstAction.value).toContain('<template>Status=')
      expect(firstAction.value).toContain(PROP_STATUS)
      expect(firstAction.value).toContain(PROP_TOTAL)
    }
    expect(graphProblems(g, values)).toEqual([])

    // Disconnecting a REFERENCED input retains the input port & emits actionable diagnostic
    const i2Edge = must(
      g.edges.find((e) => e.toNodeId === tplId && e.toPortId === 'input:i2'),
    )
    const gUnwiredRef = disconnectEdge(g, i2Edge.id, values)
    expect(
      gUnwiredRef.nodes[tplId].kind === 'value_source' &&
        gUnwiredRef.nodes[tplId].value?.kind === 'template' &&
        gUnwiredRef.nodes[tplId].value.inputs?.some((i) => i.id === 'i2'),
    ).toBe(true)
    expect(
      graphProblems(gUnwiredRef, values).some(
        (p) =>
          p.nodeId === tplId &&
          p.message.includes('connect a value to "#total"'),
      ),
    ).toBe(true)

    // Disconnecting an UNREFERENCED input auto-prunes it cleanly (like Compose FR-AUTO-246)
    const vExtra = must(
      addNode(g, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'extra' },
        values,
      }),
    )
    const gWithExtra = connectPorts(
      vExtra.graph,
      vExtra.nodeId,
      'out',
      tplId,
      'input:__add__',
      values,
    )
    const extraEdge = must(
      gWithExtra.edges.find(
        (e) => e.fromNodeId === vExtra.nodeId && e.toNodeId === tplId,
      ),
    )
    const gAfterPrune = disconnectEdge(gWithExtra, extraEdge.id, values)
    expect(
      gAfterPrune.nodes[tplId].kind === 'value_source' &&
        gAfterPrune.nodes[tplId].value?.kind === 'template'
        ? gAfterPrune.nodes[tplId].value.inputs?.map((i) => i.id)
        : [],
    ).toEqual(['i1', 'i2'])

    // Serialization strips ephemeral `resolvedInputs` and round-trips `inputs` & `{ kind: 'input' }` losslessly
    const stored = must(serializeFlowGraph(g))
    const rawTplData = stored.nodes.find((n) => n.id === tplId)?.data as Record<
      string,
      unknown
    >
    const rawVal = rawTplData.value as Record<string, unknown>
    expect(rawVal.resolvedInputs).toBeUndefined()
    const restored = deserializeFlowGraph(
      stored,
      g.id,
      g.name,
      g.enabled,
      [],
      values,
    )
    expect(restored.nodes[tplId]).toEqual(g.nodes[tplId])
  })

  // FR-AUTO-260
  it('deduplicates repeated arrows as silent no-ops on Compose, String template, Logic Gate, and When ports while allowing distinct named ports', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('dedupe-wires', 'rules')
    const trigId = 'n1'

    const vStatus = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vTitle = must(
      addNode(vStatus.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    const vNum = must(
      addNode(vTitle.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )

    // 1. Compose (`object_transform`): dropping same source onto `field:__add__` twice is a silent no-op (no `status_2`)
    const compose = must(addNode(vNum.graph, 'compose', { values }))
    g = connectPorts(
      compose.graph,
      vStatus.nodeId,
      'out',
      compose.nodeId,
      'field:__add__',
      values,
    )
    const composeDupCheck = canConnectPorts(
      g,
      vStatus.nodeId,
      'out',
      compose.nodeId,
      'field:__add__',
      values,
    )
    expect(composeDupCheck).toEqual({ ok: true, noop: true })
    const gAfterComposeDup = connectPorts(
      g,
      vStatus.nodeId,
      'out',
      compose.nodeId,
      'field:__add__',
      values,
    )
    expect(gAfterComposeDup).toBe(g)
    // Distinct existing field port (`field:f2`) STILL allows intentional wiring of the same source
    g = connectPorts(g, vTitle.nodeId, 'out', compose.nodeId, 'field:__add__', values)
    const distinctFieldCheck = canConnectPorts(
      g,
      vStatus.nodeId,
      'out',
      compose.nodeId,
      'field:f2',
      values,
    )
    expect(distinctFieldCheck).toEqual({ ok: true })
    // Re-wiring exact same `(vStatus:out -> compose:field:f1)` is a silent no-op
    expect(
      canConnectPorts(g, vStatus.nodeId, 'out', compose.nodeId, 'field:f1', values),
    ).toEqual({ ok: true, noop: true })

    // 2. Text template: dropping same source onto `input:__add__` twice is a silent no-op (no `status_2`)
    const tpl = must(
      addNode(g, 'value_source', {
        value: {
          kind: 'template',
          segments: [{ kind: 'text', text: '' }],
          inputs: [],
        },
        values,
      }),
    )
    g = connectPorts(
      tpl.graph,
      vStatus.nodeId,
      'out',
      tpl.nodeId,
      'input:__add__',
      values,
    )
    expect(
      canConnectPorts(
        g,
        vStatus.nodeId,
        'out',
        tpl.nodeId,
        'input:__add__',
        values,
      ),
    ).toEqual({ ok: true, noop: true })
    expect(
      connectPorts(
        g,
        vStatus.nodeId,
        'out',
        tpl.nodeId,
        'input:__add__',
        values,
      ),
    ).toBe(g)

    // 3. Logic Gate: wiring same source onto `in:add` or `in:1` when already wired to `in:0` is a silent no-op
    const cond = must(addNode(g, 'condition', { values }))
    const gate = must(addNode(cond.graph, 'logic_gate', { gateOp: 'and', values }))
    g = connectPorts(gate.graph, cond.nodeId, 'out', gate.nodeId, 'in:0', values)
    expect(
      canConnectPorts(g, cond.nodeId, 'out', gate.nodeId, 'in:add', values),
    ).toEqual({ ok: true, noop: true })
    expect(
      canConnectPorts(g, cond.nodeId, 'out', gate.nodeId, 'in:1', values),
    ).toEqual({ ok: true, noop: true })
    expect(
      connectPorts(g, cond.nodeId, 'out', gate.nodeId, 'in:add', values),
    ).toBe(g)
    expect(connectNodes(g, cond.nodeId, gate.nodeId, undefined, values)).toBe(g)

    // 4. Multi-arity `When` (`gate`) port: wiring same Trigger twice is a silent no-op
    const setAct = must(addNode(g, 'set', { afterNodeId: trigId, values }))
    g = setAct.graph
    expect(
      canConnectPorts(g, trigId, 'out', setAct.nodeId, 'gate', values),
    ).toEqual({ ok: true, noop: true })
    expect(connectPorts(g, trigId, 'out', setAct.nodeId, 'gate', values)).toBe(g)

    // 5. Math node: wiring same numeric source to BOTH `left` and `right` (distinct named ports) STILL works!
    const math = must(addNode(g, 'math', { values }))
    g = connectPorts(math.graph, vNum.nodeId, 'out', math.nodeId, 'left', values)
    expect(
      canConnectPorts(g, vNum.nodeId, 'out', math.nodeId, 'right', values),
    ).toEqual({ ok: true })
    const gBothMath = connectPorts(
      g,
      vNum.nodeId,
      'out',
      math.nodeId,
      'right',
      values,
    )
    expect(
      gBothMath.edges.filter(
        (e) => e.fromNodeId === vNum.nodeId && e.toNodeId === math.nodeId,
      ),
    ).toHaveLength(2)
  })

  // FR-AUTO-262 & live Set target validation
  it('starts fresh Map List anchors side-by-side, expands left/right symmetrically on inner wire splice, and flags Set without target live', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('map-splice-and-set-target', 'rules')
    const trigId = Object.keys(g.nodes)[0]
    g = updateNode(g, trigId, (n) =>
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

    // 1. Fresh Map List starts with Each item & Mapped item compactly side-by-side and directly connected
    const vTags = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    const mapRes = must(addNode(vTags.graph, 'map_list', { values }))
    g = connectPorts(
      mapRes.graph,
      vTags.nodeId,
      'out',
      mapRes.nodeId,
      'list',
      values,
    )
    const startBefore = must(findLoopStartNode(g, mapRes.nodeId))
    const endBefore = must(findLoopEndNode(g, mapRes.nodeId))
    expect(endBefore.pos.x - (startBefore.pos.x + LOOP_ANCHOR_WIDTH)).toBe(100)
    const initialWire = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === startBefore.id &&
          e.toNodeId === endBefore.id,
      ),
    )

    // 2. Splicing via `+` on the inner arrow grows Each item left and Mapped item right with zero overlap
    const spliceStep = must(
      insertableStepsBetween(g, initialWire.id, values).find(
        (s) => s.kind === 'string_op' && s.preset?.stringOp === 'upper',
      ),
    )
    const spliced1 = must(insertStepOnEdge(g, initialWire.id, spliceStep, values))
    const startAfter1 = must(findLoopStartNode(spliced1.graph, mapRes.nodeId))
    const endAfter1 = must(findLoopEndNode(spliced1.graph, mapRes.nodeId))
    const midNode1 = spliced1.graph.nodes[spliced1.nodeId]
    expect(startAfter1.pos.x).toBeLessThan(startBefore.pos.x)
    expect(endAfter1.pos.x).toBeGreaterThan(endBefore.pos.x)
    expect(midNode1.pos.x).toBeGreaterThanOrEqual(
      startAfter1.pos.x + LOOP_ANCHOR_WIDTH + 60,
    )
    expect(endAfter1.pos.x).toBeGreaterThanOrEqual(
      midNode1.pos.x + NODE_WIDTH + 60,
    )

    // 3. Splicing a second step on the right arrow pushes both left-side nodes left and Mapped item right
    const secondWire = must(
      spliced1.graph.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === spliced1.nodeId &&
          e.toNodeId === endAfter1.id,
      ),
    )
    const trimStep = must(
      insertableStepsBetween(spliced1.graph, secondWire.id, values).find(
        (s) => s.kind === 'string_op' && s.preset?.stringOp === 'trim',
      ),
    )
    const spliced2 = must(
      insertStepOnEdge(spliced1.graph, secondWire.id, trimStep, values),
    )
    const startAfter2 = must(findLoopStartNode(spliced2.graph, mapRes.nodeId))
    const mid1After2 = spliced2.graph.nodes[spliced1.nodeId]
    const mid2After2 = spliced2.graph.nodes[spliced2.nodeId]
    const endAfter2 = must(findLoopEndNode(spliced2.graph, mapRes.nodeId))
    expect(startAfter2.pos.x).toBeLessThan(startAfter1.pos.x)
    expect(mid1After2.pos.x).toBeLessThan(midNode1.pos.x)
    expect(endAfter2.pos.x).toBeGreaterThan(endAfter1.pos.x)
    expect(mid2After2.pos.x).toBeGreaterThanOrEqual(
      mid1After2.pos.x + NODE_WIDTH + 60,
    )
    expect(endAfter2.pos.x).toBeGreaterThanOrEqual(
      mid2After2.pos.x + NODE_WIDTH + 60,
    )

    // 4. Set without target is immediately invalid (live, visible even on brand-new flows) both when active and when wired to Value
    const setValueOnly = must(addNode(spliced2.graph, 'set', { values }))
    const gValueOnly = connectPorts(
      setValueOnly.graph,
      mapRes.nodeId,
      'out',
      setValueOnly.nodeId,
      'value',
      values,
    )
    const valueOnlyProbs = visibleFlowProblems(
      graphProblems(gValueOnly, values),
      { isNew: true, saveAttempted: false },
    )
    expect(
      valueOnlyProbs.some(
        (p) =>
          p.nodeId === setValueOnly.nodeId &&
          p.live === true &&
          /writable target/i.test(p.message),
      ),
    ).toBe(true)

    const gActiveNoTarget = connectPorts(
      gValueOnly,
      trigId,
      'out',
      setValueOnly.nodeId,
      'gate',
      values,
    )
    const activeProbs = visibleFlowProblems(
      graphProblems(gActiveNoTarget, values),
      { isNew: true, saveAttempted: false },
    )
    expect(
      activeProbs.some(
        (p) =>
          p.nodeId === setValueOnly.nodeId &&
          p.live === true &&
          /writable target/i.test(p.message),
      ),
    ).toBe(true)

    // 5. Legacy stored Set with inline target (no target edge) automatically materializes
    // a visible ValueSourceNode wired to Target on deserialize so no phantom target can exist
    const legacyStored = deserializeFlowGraph(
      {
        v: 1,
        mode: 'rules',
        nodes: [
          {
            id: 'n1',
            kind: 'trigger',
            pos: { x: 40, y: 80 },
            data: {
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
              ],
            },
          },
          {
            id: 'n2',
            kind: 'set',
            pos: { x: 420, y: 80 },
            data: {
              target: { doc: DOC, property: PROP_TITLE },
              value: { kind: 'literal', valueType: 'string', value: 'Done' },
            },
          },
        ],
        edges: [
          {
            id: 'e1',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 'n2',
            toPortId: 'gate',
          },
        ],
      },
      'legacy-inline-target',
      'Legacy inline target',
      true,
      [],
      values,
    )
    // FR-AUTO-268: legacy inline-target `set` migrates directly onto the target
    // reference block's write gate (`value_source` with `writeOp: 'set'`).
    const migratedGate = legacyStored.nodes.n2
    expect(migratedGate?.kind).toBe('value_source')
    if (migratedGate?.kind === 'value_source') {
      expect(migratedGate.ref).toEqual({
        kind: 'page_value',
        attrs: { doc: DOC, property: PROP_TITLE },
      })
      expect(migratedGate.writeOp).toBe('set')
      expect(migratedGate.writeValue).toEqual({
        kind: 'literal',
        valueType: 'string',
        value: 'Done',
      })
    }
  })

  // FR-AUTO-266
  it('requires Update/Compose Object fields to be visibly wired on the canvas and materializes legacy inline literals on deserialize (FR-AUTO-266)', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('wired-object-fields', 'rules')
    g.name = 'Wired object fields'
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
    const tasksVal = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: CHECKLIST_TASKS } },
        values,
      }),
    )
    const mapRes = must(addNode(tasksVal.graph, 'map_list', { values }))
    g = connectPorts(
      mapRes.graph,
      tasksVal.nodeId,
      'out',
      mapRes.nodeId,
      'list',
      values,
    )
    const mapStart = must(findLoopStartNode(g, mapRes.nodeId))
    const mapEnd = must(findLoopEndNode(g, mapRes.nodeId))

    // Construct an Update Object holding a hidden inline boolean literal on an unwired `checked` port
    const hiddenUpdate = must(
      addNode(g, 'compose', {
        parentLoopId: mapRes.nodeId,
        transformConfig: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'merge',
          fields: [
            {
              id: 'f1',
              key: 'checked',
              value: { kind: 'literal', valueType: 'boolean', value: true },
            },
          ],
        },
        values,
      }),
    )
    g = connectPorts(
      hiddenUpdate.graph,
      mapStart.id,
      'item',
      hiddenUpdate.nodeId,
      'source',
      values,
    )
    g = connectPorts(g, hiddenUpdate.nodeId, 'out', mapEnd.id, 'result', values)
    const setTasks = must(addNode(g, 'set', { afterNodeId: 'n1', values }))
    g = connectPorts(
      setTasks.graph,
      tasksVal.nodeId,
      'out',
      setTasks.nodeId,
      'target',
      values,
    )
    g = connectPorts(g, mapRes.nodeId, 'out', setTasks.nodeId, 'value', values)

    // 1. Live validation rejects the hidden inline value behind an unwired `checked` port
    const probs = graphProblems(g, values)
    expect(
      probs.some(
        (p) =>
          p.nodeId === hiddenUpdate.nodeId &&
          /Update Object: connect a value block for "checked"/.test(p.message),
      ),
    ).toBe(true)

    // 2. Deserializing that stored graph automatically materializes a visible boolean `true`
    //    ValueSourceNode inside the Map List wired into `field:f1`, clearing the inline value.
    const serialized = must(serializeFlowGraph(g))
    const migrated = deserializeFlowGraph(
      serialized,
      g.id,
      g.name,
      true,
      [],
      values,
    )
    const migUpdate = migrated.nodes[hiddenUpdate.nodeId]
    expect(migUpdate?.kind).toBe('transform')
    if (
      migUpdate?.kind === 'transform' &&
      migUpdate.config.kind === 'object_transform'
    ) {
      expect(migUpdate.config.fields[0]?.value).toEqual({ kind: 'empty' })
    }
    const fieldEdge = migrated.edges.find(
      (e) =>
        e.kind === 'data' &&
        e.toNodeId === hiddenUpdate.nodeId &&
        e.toPortId === 'field:f1',
    )
    expect(fieldEdge).toBeDefined()
    const materializedVal = fieldEdge
      ? migrated.nodes[fieldEdge.fromNodeId]
      : undefined
    expect(materializedVal?.kind).toBe('value_source')
    if (materializedVal?.kind === 'value_source') {
      expect(materializedVal.parentLoopId).toBe(mapRes.nodeId)
      expect(materializedVal.value).toEqual({
        kind: 'literal',
        valueType: 'boolean',
        value: true,
      })
    }
    const migMap = migrated.nodes[mapRes.nodeId]
    expect(
      migMap?.kind === 'map_list' &&
        materializedVal !== undefined &&
        migMap.bodyNodeIds.includes(materializedVal.id),
    ).toBe(true)
    expect(graphProblems(migrated, values)).toEqual([])

    // 3. Inner tidy layout places the rootless constant `true` block in column 0 alongside `Each item`
    const tidied = tidyFlowLayout(migrated, values, undefined, mapRes.nodeId)
    if (materializedVal) {
      expect(tidied.nodes[materializedVal.id]?.pos.x).toBe(
        tidied.nodes[mapStart.id]?.pos.x,
      )
      expect(tidied.nodes[hiddenUpdate.nodeId]?.pos.x).toBeGreaterThan(
        tidied.nodes[materializedVal.id]?.pos.x ?? 0,
      )
    }
  })

  // FR-AUTO-267 (DR-0089): Unified root-canvas `When` -> `Then` causality across
  // `Plugin Query`, all `Transform` kinds, `Map List`, and `If / Else` (with
  // `Condition` predicate label), strict diagnostics, diamond inlining, formula
  // mode, wire-drop/splice/Tidy, and exemptions for `Value` blocks & `Map List` interiors.
  it('enforces unified root-canvas When -> Then causality across Plugin Query, all Transforms, Map List, and If/Else while exempting Value blocks and Map List interiors (FR-AUTO-267)', () => {
    const values = sampleValues()
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: WEATHER_ID,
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
                  temp: { type: 'float' },
                  summary: { type: 'string' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }

    // 1. Port geometry in both `rules` and `formula` modes:
    //    Every root-canvas Transform kind + Map List + Plugin Query exposes `When` (`gate`) and `Then` (`then`) at index 0.
    //    `Value` blocks (ref, literal, clear, record, template) and `Map List` inner nodes NEVER expose `When`/`Then`.
    for (const mode of ['rules', 'formula'] as const) {
      let g = createEmptyFlowGraph(`causality-ports-${mode}`, mode)
      const rootKinds = [
        'math',
        'date_calc',
        'string_op',
        'filter_rows',
        'column_aggregate',
        'list_item',
        'object_transform',
        'compose',
        'conditional',
        'map_list',
        ...(mode === 'rules' ? (['plugin_query'] as const) : []),
      ] as const
      for (const kind of rootKinds) {
        const res = must(
          addNode(g, kind, { values, catalog: weatherCatalog }),
        )
        g = res.graph
        const ports = computeNodePorts(
          g.nodes[res.nodeId],
          g,
          values,
          weatherCatalog,
        )
        const ins = ports.filter((p) => p.side === 'in')
        const outs = ports.filter((p) => p.side === 'out')
        expect(ins[0]?.id, `${mode}:${kind} in[0]`).toBe('gate')
        expect(ins[0]?.label, `${mode}:${kind} in[0] label`).toBe('When')
        expect(ins[0]?.kind, `${mode}:${kind} in[0] kind`).toBe('bool')
        expect(outs[0]?.id, `${mode}:${kind} out[0]`).toBe('then')
        expect(outs[0]?.label, `${mode}:${kind} out[0] label`).toBe('Then')
        expect(outs[0]?.kind, `${mode}:${kind} out[0] kind`).toBe('bool')

        // Root-canvas `If / Else` labels its predicate port (`id: 'when'`) `Condition`, distinct from `When` (`gate`).
        if (kind === 'conditional') {
          const predPort = ins.find((p) => p.id === 'when')
          expect(predPort?.label).toBe('Condition')
          expect(predPort?.kind).toBe('bool')
        }
      }
      // Also verify `expr` Transform config exposes `When` (`gate`) and `Then` (`then`)
      const exprRes = must(
        addNode(g, 'math', {
          transformConfig: { kind: 'expr', xml: '' },
          values,
        }),
      )
      g = exprRes.graph
      const exprPorts = computeNodePorts(g.nodes[exprRes.nodeId], g, values)
      expect(exprPorts.filter((p) => p.side === 'in')[0]?.id).toBe('gate')
      expect(exprPorts.filter((p) => p.side === 'out')[0]?.id).toBe('then')

      // Value blocks (page ref, constant, template) NEVER expose `When`/`Then`
      const valRef = must(
        addNode(g, 'value_source', {
          ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
          values,
        }),
      )
      const valTpl = must(
        addNode(valRef.graph, 'value_source', {
          value: {
            kind: 'template',
            segments: [{ kind: 'text', text: 'hi' }],
            inputs: [],
          },
          values,
        }),
      )
      const valClear = must(
        addNode(valTpl.graph, 'value_source', {
          value: { kind: 'clear' },
          values,
        }),
      )
      // FR-AUTO-268: writable page reference blocks expose optional When/Set/Then write-gate ports
      // alongside Value (requiring zero When when unwired), while pure constants/templates/clear omit them!
      const refPorts = computeNodePorts(
        valClear.graph.nodes[valRef.nodeId],
        valClear.graph,
        values,
      )
      expect(refPorts.map((p) => `${p.side}:${p.id}`)).toEqual([
        'in:gate',
        'in:set',
        'out:then',
        'out:out',
      ])
      for (const vid of [valTpl.nodeId, valClear.nodeId]) {
        const vPorts = computeNodePorts(
          valClear.graph.nodes[vid],
          valClear.graph,
          values,
        )
        expect(
          vPorts.some((p) => p.id === 'gate' || p.id === 'then'),
        ).toBe(false)
      }

      // Inside `Map List`: inner transforms & `If / Else` omit `When`/`Then`, and inner `If / Else` keeps `When` label!
      const mapNode = Object.values(g.nodes).find((n) => n.kind === 'map_list')
      expect(mapNode).toBeDefined()
      if (mapNode) {
        const innerMath = must(
          addNode(g, 'math', { parentLoopId: mapNode.id, values }),
        )
        const innerIf = must(
          addNode(innerMath.graph, 'conditional', {
            parentLoopId: mapNode.id,
            values,
          }),
        )
        const innerMathPorts = computeNodePorts(
          innerIf.graph.nodes[innerMath.nodeId],
          innerIf.graph,
          values,
        )
        expect(
          innerMathPorts.some((p) => p.id === 'gate' || p.id === 'then'),
        ).toBe(false)
        const innerIfPorts = computeNodePorts(
          innerIf.graph.nodes[innerIf.nodeId],
          innerIf.graph,
          values,
        )
        expect(
          innerIfPorts.some(
            (p) => p.id === 'gate' || (p.side === 'out' && p.id === 'then'),
          ),
        ).toBe(false)
        expect(
          innerIfPorts.find((p) => p.side === 'in' && p.id === 'when')?.label,
        ).toBe('When')
      }
    }

    // 2. Strict causality compilation & diagnostics:
    //    `Schedule Trigger -> Plugin Query -> Math -> Set Value`
    let pg = createEmptyFlowGraph('causality-pq-chain', 'rules')
    pg = updateNode(
      pg,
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
      addNode(pg, 'plugin_query', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'plugin_query',
          pluginInstallationId: WEATHER_ID,
          functionName: 'current',
          args: [{ kind: 'literal', valueType: 'string', value: 'Berlin' }],
          field: 'temp',
        },
        values,
        catalog: weatherCatalog,
      }),
    )
    const mul = must(
      addNode(pq.graph, 'math', {
        afterNodeId: pq.nodeId,
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'float', value: 1.8 },
        },
        values,
        catalog: weatherCatalog,
      }),
    )
    const vTotal = must(
      addNode(mul.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
        catalog: weatherCatalog,
      }),
    )
    const setTot = must(
      addNode(vTotal.graph, 'set', {
        afterNodeId: mul.nodeId,
        values,
        catalog: weatherCatalog,
      }),
    )
    pg = connectPorts(
      setTot.graph,
      pq.nodeId,
      'out',
      mul.nodeId,
      'left',
      values,
      weatherCatalog,
    )
    pg = connectPorts(
      pg,
      vTotal.nodeId,
      'out',
      setTot.nodeId,
      'target',
      values,
      weatherCatalog,
    )
    pg = connectPorts(
      pg,
      mul.nodeId,
      'out',
      setTot.nodeId,
      'value',
      values,
      weatherCatalog,
    )

    // Unconnected draft transform on canvas MUST NOT trigger causality diagnostics!
    const draftTransform = must(
      addNode(pg, 'math', { values, catalog: weatherCatalog }),
    )
    pg = draftTransform.graph

    expect(graphProblems(pg, values, weatherCatalog)).toEqual([])
    const compiledPg = compileFlowWithMap(pg, values, weatherCatalog)
    expect(compiledPg.draft.functions).toBeUndefined()
    expect(compiledPg.draft.rules).toHaveLength(1)
    expect(compiledPg.draft.rules[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'let',
      'set',
    ])

    // Tidy aligns Trigger -> PQ -> Math -> Set left-to-right on the SAME causal spine row!
    const tidiedPg = tidyFlowLayout(pg, values, weatherCatalog)
    expect(tidiedPg.nodes.n1.pos.y).toBe(tidiedPg.nodes[pq.nodeId].pos.y)
    expect(tidiedPg.nodes[pq.nodeId].pos.y).toBe(
      tidiedPg.nodes[mul.nodeId].pos.y,
    )
    expect(tidiedPg.nodes[mul.nodeId].pos.y).toBe(
      tidiedPg.nodes[setTot.nodeId].pos.y,
    )
    expect(tidiedPg.nodes.n1.pos.x).toBeLessThan(
      tidiedPg.nodes[pq.nodeId].pos.x,
    )
    expect(tidiedPg.nodes[pq.nodeId].pos.x).toBeLessThan(
      tidiedPg.nodes[mul.nodeId].pos.x,
    )
    expect(tidiedPg.nodes[mul.nodeId].pos.x).toBeLessThan(
      tidiedPg.nodes[setTot.nodeId].pos.x,
    )

    // Out-of-order live diagnostic + errorScopeForProblem:
    // If Trigger wires to `PQ.gate` AND directly to `mul.gate` (bypassing `PQ.then -> mul.gate`),
    // `mul` reads `PQ`'s output without `PQ` causally preceding `mul`!
    const pqToMulEdge = must(
      pg.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === pq.nodeId &&
          e.toNodeId === mul.nodeId,
      ),
    )
    let outOfOrder = disconnectEdge(pg, pqToMulEdge.id, values, weatherCatalog)
    outOfOrder = connectPorts(
      outOfOrder,
      'n1',
      'out',
      mul.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    const orderProblems = graphProblems(outOfOrder, values, weatherCatalog)
    const orderErr = orderProblems.find(
      (p) =>
        p.nodeId === mul.nodeId &&
        p.live === true &&
        /Connect When after /i.test(p.message),
    )
    expect(orderErr).toBeDefined()
    if (orderErr) {
      const compiledOoo = compileFlowWithMap(outOfOrder, values, weatherCatalog)
      const scope = errorScopeForProblem(
        outOfOrder,
        orderErr,
        compiledOoo.ruleNodeMap,
        values,
        weatherCatalog,
        compiledOoo.functionNodeMap,
      )
      expect(scope.nodeIds.has(mul.nodeId)).toBe(true)
      expect(scope.nodeIds.has(pq.nodeId)).toBe(true)
      const offendingDataEdge = must(
        outOfOrder.edges.find(
          (e) =>
            e.kind === 'data' &&
            e.fromNodeId === pq.nodeId &&
            e.toNodeId === mul.nodeId,
        ),
      )
      expect(scope.edgeIds.has(offendingDataEdge.id)).toBe(true)
    }

    // Missing `When` ancestry live diagnostic on active floating transform:
    // Disconnect `n1 -> PQ.gate` so `PQ` still feeds data into active `mul` without any `When` root!
    const n1ToPqEdge = must(
      outOfOrder.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === pq.nodeId,
      ),
    )
    const floatingPq = disconnectEdge(
      outOfOrder,
      n1ToPqEdge.id,
      values,
      weatherCatalog,
    )
    const missingWhenProbs = graphProblems(floatingPq, values, weatherCatalog)
    expect(
      missingWhenProbs.some(
        (p) =>
          p.nodeId === pq.nodeId &&
          p.live === true &&
          p.message === 'Connect When from a trigger or earlier step',
      ),
    ).toBe(true)

    // 3. Pure-transform diamond compiles WITHOUT spurious `fn branch_1()`:
    //    Trigger -> Math1 -> Compose -> Set, Trigger -> Math2 -> Compose
    let dg = createEmptyFlowGraph('causality-diamond', 'rules')
    dg = updateNode(dg, 'n1', (n) =>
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
    const vConf = must(
      addNode(dg, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: PROP_CONFIDENCE },
        },
        values,
      }),
    )
    const m1 = must(
      addNode(vConf.graph, 'math', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'math',
          op: 'add',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'integer', value: 1 },
        },
        values,
      }),
    )
    const m2 = must(
      addNode(m1.graph, 'math', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'integer', value: 2 },
        },
        values,
      }),
    )
    const mSum = must(
      addNode(m2.graph, 'math', {
        afterNodeId: m1.nodeId,
        transformConfig: {
          kind: 'math',
          op: 'add',
          left: { kind: 'empty' },
          right: { kind: 'empty' },
        },
        values,
      }),
    )
    const vTot2 = must(
      addNode(mSum.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )
    const setD = must(
      addNode(vTot2.graph, 'set', { afterNodeId: mSum.nodeId, values }),
    )
    dg = connectPorts(setD.graph, m2.nodeId, 'then', mSum.nodeId, 'gate', values)
    dg = connectPorts(dg, vConf.nodeId, 'out', m1.nodeId, 'left', values)
    dg = connectPorts(dg, vConf.nodeId, 'out', m2.nodeId, 'left', values)
    dg = connectPorts(dg, m1.nodeId, 'out', mSum.nodeId, 'left', values)
    dg = connectPorts(dg, m2.nodeId, 'out', mSum.nodeId, 'right', values)
    dg = connectPorts(dg, vTot2.nodeId, 'out', setD.nodeId, 'target', values)
    dg = connectPorts(dg, mSum.nodeId, 'out', setD.nodeId, 'value', values)

    expect(graphProblems(dg, values)).toEqual([])
    const diamondCompiled = compileFlowWithMap(dg, values)
    expect(diamondCompiled.draft.functions).toBeUndefined()
    expect(diamondCompiled.draft.rules).toHaveLength(1)
    expect(diamondCompiled.draft.rules[0].actions.map((a) => a.kind)).toEqual([
      'let',
      'let',
      'let',
      'set',
    ])

    // 4. Root-canvas `If / Else` (`conditional`): `Cond -> IfElse.when` is a predicate edge
    //    (not control flow!), while `Trigger -> Cond.gate` and `Trigger -> IfElse.gate -> Set.gate`
    //    satisfy strict causality cleanly with 0 problems.
    let ig = createEmptyFlowGraph('causality-root-if-else', 'rules')
    ig = updateNode(ig, 'n1', (n) =>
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
    const vSt = must(
      addNode(ig, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const cIf = must(
      addNode(vSt.graph, 'condition', {
        afterNodeId: 'n1',
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'Open' },
        },
        values,
      }),
    )
    const ifNode = must(
      addNode(cIf.graph, 'conditional', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'conditional',
          whenTrue: { kind: 'literal', valueType: 'string', value: 'Active' },
          whenFalse: { kind: 'literal', valueType: 'string', value: 'Closed' },
        },
        values,
      }),
    )
    const vTitle = must(
      addNode(ifNode.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    const setIf = must(
      addNode(vTitle.graph, 'set', { afterNodeId: ifNode.nodeId, values }),
    )
    ig = connectPorts(setIf.graph, vSt.nodeId, 'out', cIf.nodeId, 'left', values)
    ig = connectPorts(ig, cIf.nodeId, 'out', ifNode.nodeId, 'when', values)
    ig = connectPorts(ig, vTitle.nodeId, 'out', setIf.nodeId, 'target', values)
    ig = connectPorts(ig, ifNode.nodeId, 'out', setIf.nodeId, 'value', values)

    expect(graphProblems(ig, values)).toEqual([])
    const ifCompiled = compileFlowWithMap(ig, values)
    expect(ifCompiled.draft.rules[0].if).toEqual([])
    expect(ifCompiled.draft.rules[0].actions).toMatchObject([
      {
        kind: 'let',
        as: `_${ifNode.nodeId}`,
        value: expect.stringContaining('if '),
        trace: { node_id: ifNode.nodeId, kind: 'transform' },
      },
      {
        kind: 'set',
        value: `<expression v="1">_${ifNode.nodeId}</expression>`,
        trace: { node_id: setIf.nodeId, kind: 'set' },
      },
    ])

    // 5. Wire-drop ergonomics: `droppableStepsForPort` on `bool` offers root-canvas transforms & Map List,
    //    and dragging a `data` wire from a causal producer (`m1.out`) onto a new causal consumer auto-wires `Then -> When`!
    const boolDrops = droppableStepsForPort(
      pg,
      pq.nodeId,
      'then',
      'out',
      values,
      weatherCatalog,
    )
    expect(boolDrops.some((s) => s.kind === 'math')).toBe(true)
    expect(boolDrops.some((s) => s.kind === 'map_list')).toBe(true)
    expect(boolDrops.some((s) => s.kind === 'conditional')).toBe(true)
    expect(boolDrops.some((s) => s.kind === 'plugin_query')).toBe(true)

    const mathDataDrops = droppableStepsForPort(
      dg,
      m1.nodeId,
      'out',
      'out',
      values,
    )
    const addDrop = must(mathDataDrops.find((s) => s.kind === 'math'))
    const createdDrop = must(
      createNodeFromWireDrop(
        dg,
        m1.nodeId,
        'out',
        'out',
        addDrop,
        { x: 600, y: 200 },
        values,
      ),
    )
    expect(
      createdDrop.graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === m1.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === createdDrop.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // 6. Formula mode: `Formula Inputs -> Math -> Set Value` compiles & validates cleanly,
    //    while omitting `When` on active formula `Math` triggers the Formula Inputs diagnostic!
    let fg = createEmptyFlowGraph('causality-formula', 'formula')
    const fvConf = must(
      addNode(fg, 'value_source', {
        ref: {
          kind: 'page_value',
          attrs: { doc: DOC, property: PROP_CONFIDENCE },
        },
        values,
      }),
    )
    const fMath = must(
      addNode(fvConf.graph, 'math', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'literal', valueType: 'integer', value: 2 },
        },
        values,
      }),
    )
    const fvTot = must(
      addNode(fMath.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TOTAL } },
        values,
      }),
    )
    const fSet = must(
      addNode(fvTot.graph, 'set', { afterNodeId: fMath.nodeId, values }),
    )
    fg = connectPorts(fSet.graph, fvConf.nodeId, 'out', fMath.nodeId, 'left', values)
    fg = connectPorts(fg, fvTot.nodeId, 'out', fSet.nodeId, 'target', values)
    fg = connectPorts(fg, fMath.nodeId, 'out', fSet.nodeId, 'value', values)
    expect(graphProblems(fg, values)).toEqual([])
    expect(
      compileFlowWithMap(fg, values).draft.rules[0].actions.map((a) => a.kind),
    ).toEqual(['let', 'set'])

    // Disconnect Formula Inputs -> fMath.gate and wire directly to fSet.gate -> live error on fMath
    const fInEdge = must(
      fg.edges.find(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === fMath.nodeId,
      ),
    )
    let fgBad = disconnectEdge(fg, fInEdge.id, values)
    fgBad = connectPorts(fgBad, 'n1', 'out', fSet.nodeId, 'gate', values)
    expect(
      graphProblems(fgBad, values).some(
        (p) =>
          p.nodeId === fMath.nodeId &&
          p.live === true &&
          p.message === 'Connect When from Formula Inputs or an earlier step',
      ),
    ).toBe(true)
  })

  // FR-AUTO-268
  it('turns writable page reference blocks into atomic causal Set / Add item write gates while keeping unwired reads pure (FR-AUTO-268)', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('ref-write-gates', 'rules')
    g.name = 'Reference write gates'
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

    // 1. Unwired pure-read reference `#Status` exposes When/Set/Then + Value, requires NO When
    const vStatus = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const vTags = must(
      addNode(vStatus.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    g = vTags.graph

    const statusPorts = computeNodePorts(g.nodes[vStatus.nodeId], g, values)
    expect(statusPorts.map((p) => `${p.side}:${p.id}`)).toEqual([
      'in:gate',
      'in:set',
      'out:then',
      'out:out',
    ])
    // Appendable list reference `#Tags` also exposes `Add item` (`append`) in rules mode
    const tagsPorts = computeNodePorts(g.nodes[vTags.nodeId], g, values)
    expect(tagsPorts.map((p) => `${p.side}:${p.id}`)).toEqual([
      'in:gate',
      'in:set',
      'in:append',
      'out:then',
      'out:out',
    ])
    // Pure read references have ZERO `When` errors when unwired
    expect(
      graphProblems(g, values).filter(
        (p) => p.nodeId === vStatus.nodeId || p.nodeId === vTags.nodeId,
      ),
    ).toEqual([])

    // 2. Wiring `Set` on `#Status` activates it as a causal write gate (requires `When`, compiles to `set`)
    const litDone = must(
      addNode(g, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'Done' },
        values,
      }),
    )
    g = connectPorts(
      litDone.graph,
      litDone.nodeId,
      'out',
      vStatus.nodeId,
      'set',
      values,
    )
    expect(
      graphProblems(g, values).some(
        (p) =>
          p.nodeId === vStatus.nodeId &&
          p.message === 'Connect When from a trigger or earlier step',
      ),
    ).toBe(true)

    // Connect Trigger -> #Status.gate -> 0 problems, compiles to `{ kind: 'set' }`
    g = connectPorts(g, 'n1', 'out', vStatus.nodeId, 'gate', values)
    expect(graphProblems(g, values)).toEqual([])
    expect(compileFlowWithMap(g, values).draft.rules[0].actions).toEqual([
      {
        kind: 'set',
        target: { doc: DOC, property: PROP_STATUS },
        value: '<expression v="1">&quot;Done&quot;</expression>',
        trace: { node_id: vStatus.nodeId, kind: 'set' },
      },
    ])

    // 3. `Set` and `Add item` are mutually exclusive per card on `#Tags`
    const litTag = must(
      addNode(g, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'urgent' },
        values,
      }),
    )
    g = connectPorts(litTag.graph, vStatus.nodeId, 'then', vTags.nodeId, 'gate', values)
    g = connectPorts(g, litTag.nodeId, 'out', vTags.nodeId, 'append', values)
    expect(compileFlowWithMap(g, values).draft.rules[0].actions).toEqual([
      {
        kind: 'set',
        target: { doc: DOC, property: PROP_STATUS },
        value: '<expression v="1">&quot;Done&quot;</expression>',
        trace: { node_id: vStatus.nodeId, kind: 'set' },
      },
      {
        kind: 'append',
        target: { doc: DOC, property: PROP_TAGS },
        value: '<expression v="1">&quot;urgent&quot;</expression>',
        trace: { node_id: vTags.nodeId, kind: 'append' },
      },
    ])
    // Connecting `Set` on `#Tags` disconnects `Add item` automatically!
    const vOtherList = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    g = connectPorts(vOtherList.graph, vOtherList.nodeId, 'out', vTags.nodeId, 'set', values)
    expect(
      g.edges.some((e) => e.toNodeId === vTags.nodeId && e.toPortId === 'append'),
    ).toBe(false)
    expect(
      g.edges.some((e) => e.toNodeId === vTags.nodeId && e.toPortId === 'set'),
    ).toBe(true)

    // 4. Clear `()` allowed on `Set`, refused on `Add item`
    const vClear = must(
      addNode(g, 'value_source', { value: { kind: 'clear' }, values }),
    )
    expect(
      canConnectPorts(vClear.graph, vClear.nodeId, 'out', vStatus.nodeId, 'set', values).ok,
    ).toBe(true)
    expect(
      canConnectPorts(vClear.graph, vClear.nodeId, 'out', vTags.nodeId, 'append', values).ok,
    ).toBe(false)

    // 5. Formula mode exposes `When`/`Set`/`Then` (no `Add item`) and compiles cleanly
    let fg = createEmptyFlowGraph('formula-ref-write', 'formula')
    fg.name = 'Formula ref write'
    const fvIn = must(
      addNode(fg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const fvOut = must(
      addNode(fvIn.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TAGS } },
        values,
      }),
    )
    const fvOutPorts = computeNodePorts(fvOut.graph.nodes[fvOut.nodeId], fvOut.graph, values)
    expect(fvOutPorts.some((p) => p.id === 'set')).toBe(true)
    expect(fvOutPorts.some((p) => p.id === 'append')).toBe(false)
    const fvTitle = must(
      addNode(fvOut.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    fg = connectPorts(fvTitle.graph, 'n1', 'out', fvTitle.nodeId, 'gate', values)
    fg = connectPorts(fg, fvIn.nodeId, 'out', fvTitle.nodeId, 'set', values)
    expect(graphProblems(fg, values)).toEqual([])
    expect(
      compileFlowWithMap(fg, values).draft.rules[0].actions.map((a) => a.kind),
    ).toEqual(['set'])
  })

  // FR-AUTO-269
  it('auto-connects causality on data wires and wire splices, allows forward forks/merges, and strictly rejects When loops (FR-AUTO-269)', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('auto-causality-dag', 'rules')
    g.name = 'Auto causality DAG'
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

    const vStatus = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    const txA = must(
      addNode(vStatus.graph, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: { kind: 'string_op', op: 'trim', input: { kind: 'empty' } },
        values,
      }),
    )
    const txB = must(
      addNode(txA.graph, 'string_op', {
        transformConfig: { kind: 'string_op', op: 'upper', input: { kind: 'empty' } },
        values,
      }),
    )
    const vTitle = must(
      addNode(txB.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
      }),
    )
    g = connectPorts(vTitle.graph, vStatus.nodeId, 'out', txA.nodeId, 'input', values)

    // 1. Pulling data arrow `txA.out -> txB.input` auto-connects `txA.then -> txB.gate`
    g = connectPorts(g, txA.nodeId, 'out', txB.nodeId, 'input', values)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === txA.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === txB.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // 2. Pulling data arrow `txB.out -> #Title.set` auto-connects `txB.then -> #Title.gate`
    g = connectPorts(g, txB.nodeId, 'out', vTitle.nodeId, 'set', values)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === txB.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === vTitle.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(graphProblems(g, values)).toEqual([])

    // 3. Splicing a Transform onto the data edge `txA.out -> txB.input` auto-splices causality `txA -> txC -> txB`
    const dataAB = must(
      g.edges.find(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === txA.nodeId &&
          e.toNodeId === txB.nodeId,
      ),
    )
    const spliceSteps = insertableStepsBetween(g, dataAB.id, values)
    const lowerStep = must(
      spliceSteps.find((s) => s.kind === 'string_op' && s.preset?.stringOp === 'lower'),
    )
    const spliced = must(insertStepOnEdge(g, dataAB.id, lowerStep, values))
    g = spliced.graph
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === txA.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === spliced.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === spliced.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === txB.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(graphProblems(g, values)).toEqual([])

    // 4. Strict no-loop When enforcement: direct & transitive back-edges are refused with explicit loop message
    const directBack = canConnectPorts(g, txB.nodeId, 'then', spliced.nodeId, 'gate', values)
    expect(directBack.ok).toBe(false)
    if (!directBack.ok) {
      expect(directBack.reason).toBe('Cannot connect When backward to form a loop')
    }
    const transitiveBack = canConnectPorts(g, vTitle.nodeId, 'then', txA.nodeId, 'gate', values)
    expect(transitiveBack.ok).toBe(false)
    if (!transitiveBack.ok) {
      expect(transitiveBack.reason).toBe('Cannot connect When backward to form a loop')
    }

    // 5. Forward fork & merge (`txA.then` forks to `txFork`, both `txB.then` and `txFork.then` merge into `#Title.gate`) succeeds cleanly!
    const txFork = must(
      addNode(g, 'string_op', {
        transformConfig: { kind: 'string_op', op: 'trim', input: { kind: 'empty' } },
        values,
      }),
    )
    g = connectPorts(txFork.graph, vStatus.nodeId, 'out', txFork.nodeId, 'input', values)
    g = connectPorts(g, txA.nodeId, 'then', txFork.nodeId, 'gate', values)
    const mergeCheck = canConnectPorts(g, txFork.nodeId, 'then', vTitle.nodeId, 'gate', values)
    expect(mergeCheck.ok).toBe(true)
    g = connectPorts(g, txFork.nodeId, 'then', vTitle.nodeId, 'gate', values)
    expect(graphProblems(g, values)).toEqual([])
  })

  // FR-AUTO-272, FR-AUTO-273, FR-AUTO-274 (DR-0091): Filter List sub-canvas,
  // mutually-exclusive Keep/Discard ports, pass-through inputs, mixed nesting depth,
  // card target labels without duplicate Map/Filter wording, and concurrency compilation.
  it('supports Filter List sub-canvas (Keep/Discard exclusivity, pass-throughs, mixed nesting), concise container labels, and concurrency policy', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('filter-subcanvas-1', 'rules')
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
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
              ],
            }
          : n,
      values,
    )

    // 1. Add Filter List -> spawns anchored loop_start + loop_end with Keep & Discard bool ports
    const filterAdded = must(
      addNode(g, 'filter_list', { afterNodeId: 'n1', values }),
    )
    g = filterAdded.graph
    const filterId = filterAdded.nodeId
    const filterNode = g.nodes[filterId]
    expect(filterNode?.kind).toBe('filter_list')
    expect(isLoopContainerNode(filterNode)).toBe(true)
    if (!isLoopContainerNode(filterNode)) throw new Error('expected filter_list')

    // FR-AUTO-272: unwired card target label is `Pick a list` (never repeating `Filter` / `Map`),
    // while descriptive default label keeps `Filter List` for breadcrumbs & pills.
    expect(listContainerTargetLabel(filterNode, values, g)).toBe('Pick a list')
    expect(mapListDefaultLabel(filterNode, values, g)).toBe('Filter List')
    expect(canOpenMapList(filterNode, g, values)).toBe(false)

    const startNode = must(findLoopStartNode(g, filterId))
    const endNode = must(findLoopEndNode(g, filterId))
    const endPorts = computeNodePorts(endNode, g, values)
    expect(endPorts.map((p) => `${p.side}:${p.kind}:${p.id}:${p.label}`)).toEqual([
      'in:bool:keep:Keep',
      'in:bool:discard:Discard',
    ])

    // FR-AUTO-273: Filter List starts connected end-to-end (`Each item:Always -> Keep`)
    // so it is a valid identity filter by default, mirroring Map List!
    const defaultEdge = g.edges.find(
      (e) =>
        e.kind === 'bool' &&
        e.fromNodeId === startNode.id &&
        e.fromPortId === 'always' &&
        e.toNodeId === endNode.id &&
        e.toPortId === 'keep',
    )
    expect(defaultEdge).toBeDefined()

    // Wire #Expenses into Filter List.list -> item shape becomes known, card label drops duplicate Filter word,
    // and default identity Filter List is immediately valid (`0` errors, compiles to `.filter(|item| true)`).
    const vExp = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    g = connectPorts(vExp.graph, vExp.nodeId, 'out', filterId, 'list', values)
    const wiredFilter = g.nodes[filterId]
    if (!isLoopContainerNode(wiredFilter)) throw new Error('expected filter_list')
    expect(canOpenMapList(wiredFilter, g, values)).toBe(true)
    expect(listContainerTargetLabel(wiredFilter, values, g)).toBe('#Expenses')
    expect(mapListDefaultLabel(wiredFilter, values, g)).toBe('Filter #Expenses')
    expect(nodeSummary(wiredFilter, values, g)).toBe('Keep all (identity)')
    expect(nodeSummary(endNode, values, g)).toBe('Keep all')
    expect(
      graphProblems(g, values).filter(
        (p) => p.nodeId === filterId || p.nodeId === endNode.id,
      ),
    ).toEqual([])

    // 1-click `+` splice on default `Always -> Keep` offers `Condition` and replaces `Always` with `Each item:item -> Condition -> Keep`
    if (defaultEdge) {
      const steps = insertableStepsBetween(g, defaultEdge.id, values)
      expect(steps.map((s) => s.kind)).toEqual(['condition'])
      const spliced = must(insertStepOnEdge(g, defaultEdge.id, steps[0], values))
      expect(
        spliced.graph.edges.some(
          (e) =>
            e.kind === 'data' &&
            e.fromNodeId === startNode.id &&
            e.fromPortId === 'item' &&
            e.toNodeId === spliced.nodeId &&
            e.toPortId === 'left',
        ),
      ).toBe(true)
      expect(
        spliced.graph.edges.some(
          (e) =>
            e.kind === 'bool' &&
            e.fromNodeId === spliced.nodeId &&
            e.fromPortId === 'out' &&
            e.toNodeId === endNode.id &&
            e.toPortId === 'keep',
        ),
      ).toBe(true)
    }

    // Wiring a user Condition directly onto `Discard` automatically replaces the default `Always -> Keep` wire!
    const discardTestCond = must(
      addNode(g, 'condition', { parentLoopId: filterId, values }),
    )
    expect(
      canConnectPorts(
        discardTestCond.graph,
        discardTestCond.nodeId,
        'out',
        endNode.id,
        'discard',
        values,
      ).ok,
    ).toBe(true)
    const afterDirectDiscard = connectPorts(
      discardTestCond.graph,
      discardTestCond.nodeId,
      'out',
      endNode.id,
      'discard',
      values,
    )
    expect(
      afterDirectDiscard.edges.some(
        (e) => e.toNodeId === endNode.id && e.toPortId === 'keep',
      ),
    ).toBe(false)
    expect(
      afterDirectDiscard.edges.some(
        (e) =>
          e.fromNodeId === discardTestCond.nodeId &&
          e.toNodeId === endNode.id &&
          e.toPortId === 'discard',
      ),
    ).toBe(true)

    // Output type preserves table row item schema (unlike Map List which resolves from loop_end.result)
    const outType = resolveMapListOutputType(wiredFilter, g, values)
    expect(outType.type).toBe('list')
    expect(loopItemFieldOutputs(wiredFilter, g, values).map((f) => f.label)).toContain(
      '#Amount',
    )

    // Pass-through input works identically on Filter List (`+ Drop input` -> `map_input`)
    const vLimit = must(
      addNode(g, 'value_source', {
        value: { kind: 'literal', valueType: 'float', value: 50 },
        values,
      }),
    )
    g = connectPorts(vLimit.graph, vLimit.nodeId, 'out', filterId, 'pass:__add__', values)
    const mapInputs = findMapInputNodes(g, filterId)
    expect(mapInputs).toHaveLength(1)

    // Wire Condition inside Filter List: `item.#Amount > pass_input` -> Keep
    const condAdded = must(
      addNode(g, 'condition', { parentLoopId: filterId, values }),
    )
    g = condAdded.graph
    g = connectPorts(
      g,
      startNode.id,
      `col_out:${COL_AMOUNT}`,
      condAdded.nodeId,
      'left',
      values,
    )
    g = updateNode(
      g,
      condAdded.nodeId,
      (n) =>
        n.kind === 'condition' && n.row.kind === 'compare'
          ? { ...n, row: { ...n.row, operator: 'gt' } }
          : n,
      values,
    )
    g = connectPorts(g, mapInputs[0].id, 'out', condAdded.nodeId, 'right', values)
    expect(
      canConnectPorts(g, condAdded.nodeId, 'out', endNode.id, 'keep', values).ok,
    ).toBe(true)
    g = connectPorts(g, condAdded.nodeId, 'out', endNode.id, 'keep', values)

    // Mutual exclusivity: connecting Discard while Keep is wired is refused cleanly
    const cond2 = must(addNode(g, 'condition', { parentLoopId: filterId, values }))
    const doubleWireCheck = canConnectPorts(
      cond2.graph,
      cond2.nodeId,
      'out',
      endNode.id,
      'discard',
      values,
    )
    expect(doubleWireCheck.ok).toBe(false)
    if (!doubleWireCheck.ok) {
      expect(doubleWireCheck.reason).toBe('Connect either Keep or Discard (not both)')
    }

    // Wire Filter List result into a root-canvas Set action (auto-causality links Then -> When)
    const setTarget = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
        values,
      }),
    )
    g = connectPorts(setTarget.graph, filterId, 'out', setTarget.nodeId, 'set', values)
    expect(graphProblems(g, values)).toEqual([])

    const keepDraft = compileFlowWithMap(g, values).draft
    const keepLet = keepDraft.rules[0]?.actions[0]
    const keepAction = keepDraft.rules[0]?.actions[1]
    expect(keepLet?.kind).toBe('let')
    expect(keepAction?.kind).toBe('set')
    if (keepLet?.kind === 'let') {
      expect(keepLet.value).toContain('.filter(|item| item.')
      expect(keepLet.value).toContain('&gt; 50)')
      expect(keepLet.value).not.toContain('!(')
    }

    // 1-click flip Keep -> Discard compiles to `.filter(|item| !(pred))`
    const flipped = flipFilterLoopEndPort(g, endNode.id, 'discard', values)
    expect(graphProblems(flipped, values)).toEqual([])
    const discardDraft = compileFlowWithMap(flipped, values).draft
    const discardLet = discardDraft.rules[0]?.actions[0]
    const discardAction = discardDraft.rules[0]?.actions[1]
    expect(discardLet?.kind).toBe('let')
    expect(discardAction?.kind).toBe('set')
    if (discardLet?.kind === 'let') {
      expect(discardLet.value).toContain('.filter(|item| !(item.')
      expect(discardLet.value).toContain('&gt; 50))')
    }

    // Hand-crafted graph wiring BOTH Keep and Discard surfaces a live diagnostic
    const bothWired: FlowGraph = {
      ...cond2.graph,
      edges: [
        ...cond2.graph.edges,
        {
          id: 'e_both_discard',
          kind: 'bool',
          fromNodeId: cond2.nodeId,
          fromPortId: 'out',
          toNodeId: endNode.id,
          toPortId: 'discard',
        },
      ],
    }
    expect(
      graphProblems(bothWired, values).some(
        (p) =>
          p.live === true &&
          /Connect either Keep or Discard \(not both\)/i.test(p.message),
      ),
    ).toBe(true)

    // Mixed Map List <-> Filter List nesting enforces MAX_FLOW_NESTING_DEPTH = 6
    let nestG = createEmptyFlowGraph('nest-mixed', 'rules')
    let parentId: string | undefined
    for (let depth = 0; depth < MAX_FLOW_NESTING_DEPTH; depth += 1) {
      const kind = depth % 2 === 0 ? 'filter_list' : 'map_list'
      const res = addNode(nestG, kind, { parentLoopId: parentId, values })
      expect(res).not.toBeNull()
      if (!res) break
      nestG = res.graph
      parentId = res.nodeId
    }
    expect(
      canAddNodeKind(nestG, 'filter_list', { parentLoopId: parentId }).allowed,
    ).toBe(false)
    expect(
      canAddNodeKind(nestG, 'map_list', { parentLoopId: parentId }).allowed,
    ).toBe(false)

    // FR-AUTO-274: concurrency policy compiles onto RulesDraft (omitted when default `single`)
    expect(compileFlowWithMap(g, values).draft.concurrency).toBeUndefined()
    expect(
      compileFlowWithMap({ ...g, concurrency: 'parallel' }, values).draft
        .concurrency,
    ).toBe('parallel')
    expect(
      compileFlowWithMap({ ...g, concurrency: 'abort_previous' }, values).draft
        .concurrency,
    ).toBe('abort_previous')
  })

  // FR-AUTO-278, FR-AUTO-279, FR-AUTO-133 (DR-0093): Plugin trigger ports,
  // payload pills, downstream-only scoping, and server-branch plugin call allowance.
  it('exposes typed plugin trigger payload ports, scopes payload wires downstream only, and permits plugin calls on plugin-triggered branches', () => {
    const values = sampleValues()
    const hcCatalog: PluginCatalog = {
      plugins: [
        {
          id: HC_ID,
          name: 'Healthcheck Monitor',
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
                },
              },
            },
          ],
        },
        {
          id: SLACK_ID,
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

    let g = createEmptyFlowGraph('plugin-trig-ports', 'rules')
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
                  pluginInstallationId: HC_ID,
                  triggerName: 'health_changed',
                },
              ],
            }
          : n,
      values,
      hcCatalog,
    )

    // 1. FR-AUTO-293: Trigger node exposes `When` (`bool`) + single `trigger` object payload port
    const trigPorts = computeNodePorts(g.nodes.n1, g, values, hcCatalog)
    expect(trigPorts.map((p) => `${p.id}:${p.kind}:${p.label}`)).toEqual([
      'out:bool:When',
      'payload:data:trigger',
    ])

    // 2. Plugin Calls & Queries are allowed on a plugin-triggered branch (FR-AUTO-133)
    expect(
      canAddNodeKind(g, 'call', { afterNodeId: 'n1', catalog: hcCatalog }).allowed,
    ).toBe(true)
    expect(
      canAddNodeKind(g, 'plugin_query', { afterNodeId: 'n1', catalog: hcCatalog })
        .allowed,
    ).toBe(true)

    // 3. Decomposing `payload` through `Unpack Fields` exposes typed fields and auto-wires `n1:out -> cond:gate`
    const unpackTrig = must(
      addNode(g, 'object_transform', { values, catalog: hcCatalog }),
    )
    g = connectPorts(
      unpackTrig.graph,
      'n1',
      'payload',
      unpackTrig.nodeId,
      'source',
      values,
      hcCatalog,
    )
    const cond1 = must(addNode(g, 'condition', { values, catalog: hcCatalog }))
    g = connectPorts(
      cond1.graph,
      unpackTrig.nodeId,
      'field_out:healthy',
      cond1.nodeId,
      'left',
      values,
      hcCatalog,
    )
    // Auto-wired causality chains `n1:out -> unpackTrig:gate` and `unpackTrig:then -> cond1:gate`
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.fromPortId === 'out' &&
          e.toNodeId === unpackTrig.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(
      g.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === unpackTrig.nodeId &&
          e.fromPortId === 'then' &&
          e.toNodeId === cond1.nodeId &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)

    // Data pills downstream of `n1` include `trigger` (single object pill per FR-AUTO-293)
    const downstreamPills = availableDataPills(g, cond1.nodeId, values, hcCatalog)
    expect(downstreamPills.map((p) => p.label)).toEqual(
      expect.arrayContaining(['trigger']),
    )

    // 4. FR-AUTO-279: Another trigger's branch CANNOT wire `n1`'s payload ports
    const otherTrig = must(
      addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change',
            attrs: { doc: DOC, property: PROP_STATUS },
            event: 'changed',
          },
        ],
        values,
        catalog: hcCatalog,
      }),
    )
    const otherCond = must(
      addNode(otherTrig.graph, 'condition', {
        afterNodeId: otherTrig.nodeId,
        values,
        catalog: hcCatalog,
      }),
    )
    const crossCheck = canConnectPorts(
      otherCond.graph,
      'n1',
      'payload',
      otherCond.nodeId,
      'left',
      values,
      hcCatalog,
    )
    expect(crossCheck.ok).toBe(false)
    if (!crossCheck.ok) {
      expect(crossCheck.reason).toMatch(/downstream of this plugin trigger/i)
    }

    // Data pills on the other trigger's branch do NOT expose `n1`'s trigger payload
    const otherPills = availableDataPills(
      otherCond.graph,
      otherCond.nodeId,
      values,
      hcCatalog,
    )
    expect(otherPills.some((p) => p.ref.kind === 'trigger_payload')).toBe(false)
  })

  // FR-AUTO-280: Parameterized plugin triggers expose left-hand `arg:0..N` input
  // ports, enforce pure literal/own-page input constraints, offer wire-drop
  // creation under the plugin's section, and tidy cleanly left-to-right.
  it('exposes arg input ports, enforces input restrictions, supports wire-drop, and tidies parameterized plugin triggers (FR-AUTO-280)', () => {
    const values = sampleValues()
    const hcCatalog: PluginCatalog = {
      plugins: [
        {
          id: HC_ID,
          name: 'Healthcheck Monitor',
          functions: [
            {
              name: 'check_now',
              wit_name: 'check-now',
              kind: 'query',
              about: 'Probe a URL immediately',
              params: [{ name: 'target', type: { type: 'url' } }],
              returns: { type: 'string' },
            },
          ],
          triggers: [
            {
              name: 'health_changed',
              wit_name: 'health-changed',
              about: 'Fires when a monitored endpoint changes health.',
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

    // 1. Adding a parameterized plugin trigger pre-seeds `args` and exposes `arg:0` input port
    let g = createEmptyFlowGraph('param-trig', 'rules')
    const addedTrig = must(
      addNode(g, 'trigger', {
        pluginInstallationId: HC_ID,
        triggerName: 'health_changed',
        values,
        catalog: hcCatalog,
      }),
    )
    g = addedTrig.graph
    const trigId = addedTrig.nodeId
    const trigNode = g.nodes[trigId]
    expect(trigNode.kind === 'trigger' && trigNode.events[0]).toEqual({
      kind: 'plugin_trigger',
      pluginInstallationId: HC_ID,
      triggerName: 'health_changed',
      args: [{ kind: 'empty' }],
    })

    const ports = computeNodePorts(trigNode, g, values, hcCatalog)
    expect(ports.map((p) => `${p.id}:${p.side}:${p.kind}:${p.label}`)).toEqual([
      'arg:0:in:data:target',
      'out:out:bool:When',
      'payload:out:data:trigger',
    ])

    // 2. Empty required input is flagged by live diagnostics
    const emptyProbs = graphProblems(g, values, hcCatalog).filter(
      (p) => p.nodeId === trigId,
    )
    expect(emptyProbs.some((p) => /target/i.test(p.message))).toBe(true)

    // 3. Forbidden upstream sources (clock, plugin_query, wrong type, other-page ref) are refused
    const clockRes = must(
      addNode(g, 'value_source', {
        ref: { kind: 'clock', which: 'now' },
        values,
        catalog: hcCatalog,
      }),
    )
    const clockCheck = canConnectPorts(
      clockRes.graph,
      clockRes.nodeId,
      'out',
      trigId,
      'arg:0',
      values,
      hcCatalog,
    )
    expect(clockCheck.ok).toBe(false)

    const pqRes = must(
      addNode(clockRes.graph, 'plugin_query', {
        pluginInstallationId: HC_ID,
        functionName: 'check_now',
        values,
        catalog: hcCatalog,
      }),
    )
    const pqCheck = canConnectPorts(
      pqRes.graph,
      pqRes.nodeId,
      'out',
      trigId,
      'arg:0',
      values,
      hcCatalog,
    )
    expect(pqCheck.ok).toBe(false)

    const numRes = must(
      addNode(pqRes.graph, 'value_source', {
        value: { kind: 'literal', valueType: 'integer', value: 42 },
        values,
        catalog: hcCatalog,
      }),
    )
    const numCheck = canConnectPorts(
      numRes.graph,
      numRes.nodeId,
      'out',
      trigId,
      'arg:0',
      values,
      hcCatalog,
    )
    expect(numCheck.ok).toBe(false)

    // Plain `string` literal is refused for `url`-typed trigger input
    const plainStrRes = must(
      addNode(g, 'value_source', {
        value: { kind: 'literal', valueType: 'string', value: 'hello' },
        values,
        catalog: hcCatalog,
      }),
    )
    expect(
      canConnectPorts(
        plainStrRes.graph,
        plainStrRes.nodeId,
        'out',
        trigId,
        'arg:0',
        values,
        hcCatalog,
      ).ok,
    ).toBe(false)

    // 4. Compatible `url` literal Value connects cleanly and clears the missing-arg diagnostic
    const createOpts = valueCreateOptionsForPort(
      g,
      trigId,
      'arg:0',
      values,
      hcCatalog,
    )
    expect(createOpts.map((o) => o.title)).toEqual(['New url value'])
    const urlRes = must(
      addNode(g, 'value_source', {
        value: {
          kind: 'literal',
          valueType: 'url',
          value: 'https://example.com/health',
        },
        values,
        catalog: hcCatalog,
      }),
    )
    expect(
      canConnectPorts(
        urlRes.graph,
        urlRes.nodeId,
        'out',
        trigId,
        'arg:0',
        values,
        hcCatalog,
      ).ok,
    ).toBe(true)
    g = connectPorts(
      urlRes.graph,
      urlRes.nodeId,
      'out',
      trigId,
      'arg:0',
      values,
      hcCatalog,
    )
    expect(
      graphProblems(g, values, hcCatalog).filter((p) => p.nodeId === trigId),
    ).toEqual([])

    // 5. Wire-drop from a string Value offers `healthcheck.health_changed(target)` under `Healthcheck Monitor` section
    const dropSteps = droppableStepsForPort(
      urlRes.graph,
      urlRes.nodeId,
      'out',
      'out',
      values,
      hcCatalog,
    )
    const trigDrop = dropSteps.find(
      (s) =>
        s.kind === 'trigger' &&
        s.pluginInstallationId === HC_ID &&
        s.triggerName === 'health_changed',
    )
    expect(trigDrop).toBeDefined()
    expect(trigDrop?.section).toBe('Healthcheck Monitor')
    const created = must(
      createNodeFromWireDrop(
        urlRes.graph,
        urlRes.nodeId,
        'out',
        'out',
        must(trigDrop),
        { x: 400, y: 120 },
        values,
        hcCatalog,
      ),
    )
    expect(
      created.graph.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === urlRes.nodeId &&
          e.fromPortId === 'out' &&
          e.toNodeId === created.nodeId &&
          e.toPortId === 'arg:0',
      ),
    ).toBe(true)

    // 6. Tidy layout places upstream Value to the left of the parameterized Trigger
    const unpackTidy = must(
      addNode(g, 'object_transform', { values, catalog: hcCatalog }),
    )
    g = connectPorts(
      unpackTidy.graph,
      trigId,
      'payload',
      unpackTidy.nodeId,
      'source',
      values,
      hcCatalog,
    )
    const cond = must(addNode(g, 'condition', { values, catalog: hcCatalog }))
    g = connectPorts(
      cond.graph,
      unpackTidy.nodeId,
      'field_out:healthy',
      cond.nodeId,
      'left',
      values,
      hcCatalog,
    )
    const tidied = tidyFlowLayout(g, values, hcCatalog)
    expect(tidied.nodes[urlRes.nodeId].pos.x).toBeLessThan(
      tidied.nodes[trigId].pos.x,
    )
    expect(tidied.nodes[trigId].pos.x).toBeLessThan(
      tidied.nodes[cond.nodeId].pos.x,
    )
  })

  it('wraps barrier logic_gate preLets inside prerequisite When guards for plugin_query and causal nodes (FR-AUTO-257, FR-AUTO-289)', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('barrier-guarded-pq', 'rules')
    const trigId = 'n1'
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'schedule',
                  schedule: scheduleFromTrigger({
                    kind: 'schedule',
                    cron: '0 8 * * *',
                    time_zone: 'UTC',
                  }),
                },
              ],
            }
          : n,
      values,
      weatherCatalog,
    )

    // Pure `When` guard: Status == "Open" (NOT anchored to trigger)
    const pureGuard = must(
      addNode(g, 'condition', { values, catalog: weatherCatalog }),
    )
    g = updateNode(
      pureGuard.graph,
      pureGuard.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              row: {
                kind: 'compare',
                id: 'r_guard',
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
      weatherCatalog,
    )

    // Top-level `plugin_query` guarded by BOTH `trigId` and `pureGuard`
    const pq = must(
      addNode(g, 'plugin_query', {
        pluginInstallationId: WEATHER_ID,
        functionName: 'current',
        values,
        catalog: weatherCatalog,
      }),
    )
    g = connectPorts(
      pq.graph,
      trigId,
      'out',
      pq.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      pureGuard.nodeId,
      'out',
      pq.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    g = must(
      spawnConstantForPort(
        g,
        pq.nodeId,
        'arg:0',
        { kind: 'literal', valueType: 'string', value: 'NYC' },
        { values, catalog: weatherCatalog },
      ),
    ).graph

    // Two downstream conditions fed by `pq.field_out:summary` converging on a barrier `AND` gate -> `Set`
    const c1 = must(addNode(g, 'condition', { values, catalog: weatherCatalog }))
    g = updateNode(
      c1.graph,
      c1.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              row: {
                kind: 'compare',
                id: 'r_c1',
                left: { kind: 'empty' },
                operator: 'neq',
                right: { kind: 'literal', valueType: 'string', value: '' },
              },
            }
          : n,
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      pq.nodeId,
      'then',
      c1.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      pq.nodeId,
      'field_out:summary',
      c1.nodeId,
      'left',
      values,
      weatherCatalog,
    )

    const c2 = must(addNode(g, 'condition', { values, catalog: weatherCatalog }))
    g = updateNode(
      c2.graph,
      c2.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              row: {
                kind: 'compare',
                id: 'r_c2',
                left: { kind: 'empty' },
                operator: 'neq',
                right: { kind: 'literal', valueType: 'string', value: 'Rain' },
              },
            }
          : n,
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      pq.nodeId,
      'then',
      c2.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    // Decompose `pq.out` via `Unpack Fields` (`FR-AUTO-293`)
    const unpackSummary = must(
      addNode(g, 'object_transform', { values, catalog: weatherCatalog }),
    )
    g = connectPorts(
      unpackSummary.graph,
      pq.nodeId,
      'out',
      unpackSummary.nodeId,
      'source',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      unpackSummary.nodeId,
      'field_out:summary',
      c2.nodeId,
      'left',
      values,
      weatherCatalog,
    )

    const andGate = must(
      addNode(g, 'logic_gate', {
        gateOp: 'and',
        values,
        catalog: weatherCatalog,
      }),
    )
    g = connectPorts(
      andGate.graph,
      c1.nodeId,
      'out',
      andGate.nodeId,
      'in:0',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      c2.nodeId,
      'out',
      andGate.nodeId,
      'in:1',
      values,
      weatherCatalog,
    )

    const setTitle = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_TITLE } },
        values,
        catalog: weatherCatalog,
      }),
    )
    g = connectPorts(
      setTitle.graph,
      andGate.nodeId,
      'out',
      setTitle.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    g = connectPorts(
      g,
      unpackSummary.nodeId,
      'field_out:summary',
      setTitle.nodeId,
      'set',
      values,
      weatherCatalog,
    )

    const compiled = compileFlowWithMap(g, values, weatherCatalog).draft
    expect(compiled.rules).toHaveLength(1)
    const rule = compiled.rules[0]
    // Case 1 (single-branch rule): `pureGuard` lifts into `rule.if` strictly
    // BEFORE `rule.actions[0]` (`let _n... = weather.current(...)`), and
    // `andGate` runs inside `rule.actions[1]` AFTER `let`!
    expect(rule.if).toHaveLength(1)
    expect(JSON.stringify(rule.if[0])).toContain(pureGuard.nodeId)
    expect(JSON.stringify(rule.if[0])).not.toContain(andGate.nodeId)
    expect(rule.actions[0]?.kind).toBe('let')
    expect(rule.actions[0]?.trace?.node_id).toBe(pq.nodeId)
    expect(rule.actions[1]?.kind).toBe('let')
    expect(rule.actions[1]?.trace?.node_id).toBe(unpackSummary.nodeId)
    expect(rule.actions[2]?.kind).toBe('if')
    expect(rule.actions[2]?.trace?.node_id).toBe(andGate.nodeId)

    // Case 2 (multi-branch rule where outer `if` cannot lift into `rule.if`):
    // add an unguarded sibling write off `trigId`; `pureGuard` MUST remain an
    // explicit `if` action wrapping BOTH `let _n...` and `if (andGate)`.
    const siblingWrite = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
        catalog: weatherCatalog,
      }),
    )
    let gMulti = connectPorts(
      siblingWrite.graph,
      trigId,
      'out',
      siblingWrite.nodeId,
      'gate',
      values,
      weatherCatalog,
    )
    gMulti = must(
      spawnConstantForPort(
        gMulti,
        siblingWrite.nodeId,
        'set',
        { kind: 'literal', valueType: 'string', value: 'Checked' },
        { values, catalog: weatherCatalog },
      ),
    ).graph
    const multiRule = compileFlowWithMap(gMulti, values, weatherCatalog).draft
      .rules[0]
    expect(multiRule.if).toEqual([])
    expect(multiRule.actions.some((a) => a.kind === 'let')).toBe(false)
    const guardIf = multiRule.actions.find(
      (a) => a.kind === 'if' && a.trace?.node_id === pureGuard.nodeId,
    )
    expect(guardIf?.kind).toBe('if')
    if (guardIf?.kind === 'if') {
      expect(guardIf.actions[0]?.kind).toBe('let')
      expect(guardIf.actions[0]?.trace?.node_id).toBe(pq.nodeId)
      expect(guardIf.actions[1]?.kind).toBe('let')
      expect(guardIf.actions[1]?.trace?.node_id).toBe(unpackSummary.nodeId)
      expect(guardIf.actions[2]?.kind).toBe('if')
      expect(guardIf.actions[2]?.trace?.node_id).toBe(andGate.nodeId)
    }
  })

  // FR-AUTO-293, FR-AUTO-294, FR-AUTO-296
  it('converts unwired Read Value to Trigger on When pull, suppresses draft plugin trigger errors, and formats readable math/date names', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('read-to-trigger', 'rules')
    const rv = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
        values,
      }),
    )
    g = rv.graph
    // Unwired Read Value exposes a `When` bool output port (`then`).
    const ports = computeNodePorts(g.nodes[rv.nodeId], g, values)
    expect(ports.find((p) => p.id === 'then')?.label).toBe('When')

    // Connecting `When` output to a Condition converts the Read Value into a Trigger.
    const cond = must(addNode(g, 'condition', { values }))
    g = connectPorts(cond.graph, rv.nodeId, 'then', cond.nodeId, 'gate', values)
    const converted = g.nodes[rv.nodeId]
    expect(converted.kind).toBe('trigger')
    if (converted.kind === 'trigger') {
      expect(converted.events).toHaveLength(1)
      expect(converted.events[0]?.kind).toBe('value_change')
    }

    // Human-readable math/date transform default labels (`FR-AUTO-296`).
    const mulNode = must(
      addNode(g, 'math', {
        transformConfig: {
          kind: 'math',
          op: 'mul',
          left: { kind: 'empty' },
          right: { kind: 'empty' },
        },
        values,
      }),
    )
    expect(nodeSummary(mulNode.graph.nodes[mulNode.nodeId], values, mulNode.graph)).toBe('Multiply')
    const dateNode = must(
      addNode(mulNode.graph, 'date_calc', {
        transformConfig: {
          kind: 'date_calc',
          op: 'add_days',
          base: { kind: 'empty' },
          amount: { kind: 'empty' },
        },
        values,
      }),
    )
    expect(nodeSummary(dateNode.graph.nodes[dateNode.nodeId], values, dateNode.graph)).toBe('Add days')

    // Draft plugin trigger suppresses missing-argument error until confirmed (`FR-AUTO-293`).
    const hcCatalog: PluginCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000599',
          name: 'Healthcheck',
          functions: [],
          triggers: [
            {
              name: 'changed',
              wit_name: 'changed',
              about: 'Fires on health change',
              params: [{ name: 'target', type: { type: 'url' } }],
              payload: { type: 'record', fields: { ok: { type: 'boolean' } } },
            },
          ],
        },
      ],
    }
    const trigDraft = must(
      addNode(createEmptyFlowGraph('draft-trig', 'rules'), 'trigger', {
        events: [
          {
            kind: 'plugin_trigger',
            pluginInstallationId: '0190f5c2-0000-7000-8000-000000000599',
            triggerName: 'changed',
            args: [{ kind: 'empty' }],
          },
        ],
        values,
        catalog: hcCatalog,
      }),
    )
    const rawDraftProblems = graphProblems(trigDraft.graph, values, hcCatalog)
    expect(
      visibleFlowProblems(rawDraftProblems, {
        isNew: false,
        saveAttempted: false,
        draftNodeIds: new Set([trigDraft.nodeId]),
      }).filter((p) => p.nodeId === trigDraft.nodeId),
    ).toEqual([])
    expect(
      rawDraftProblems.filter(
        (p) => p.nodeId === trigDraft.nodeId && p.portId === 'arg:0',
      ).length,
    ).toBeGreaterThan(0)

    // FR-AUTO-293: legacy `trigger.<field>` hydration unpacks via `Unpack Fields`
    // and pre-existing saved `field_out:*` edges on trigger / plugin_query preserve
    // valid data ports (never attaching onto boolean `When`/`Then`).
    const legacyDraft: RulesDraft = {
      id: 'legacy-trigger-field',
      name: 'Legacy trigger field',
      enabled: true,
      rules: [
        {
          on: '<expression v="1"><plugin id="0190f5c2-0000-7000-8000-000000000599"/>.changed("https://status.example.com")</expression>',
          if: ['<expression v="1">trigger.ok == true</expression>'],
          actions: [
            {
              kind: 'set',
              target: { kind: 'property', doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">"up"</expression>',
            },
          ],
        },
      ],
    }
    const hydratedLegacy = hydrateFlowGraph(
      legacyDraft,
      values,
      undefined,
      hcCatalog,
    )
    const unpackNodes = Object.values(hydratedLegacy.nodes).filter(
      (n) =>
        n.kind === 'transform' &&
        n.config.kind === 'object_transform' &&
        n.config.mode === 'extract',
    )
    expect(unpackNodes.length).toBe(1)
    expect(
      hydratedLegacy.edges.some(
        (e) =>
          e.kind === 'data' &&
          e.fromNodeId === unpackNodes[0].id &&
          e.fromPortId === 'field_out:ok',
      ),
    ).toBe(true)

    // Saved legacy graph with direct `field_out:ok` edge from trigger or plugin_query keeps its data port.
    const savedTriggerGraph: FlowGraph = {
      ...trigDraft.graph,
      edges: [
        ...trigDraft.graph.edges,
        {
          id: `data:${trigDraft.nodeId}:field_out:ok->dummy:left`,
          kind: 'data',
          fromNodeId: trigDraft.nodeId,
          fromPortId: 'field_out:ok',
          toNodeId: 'dummy',
          toPortId: 'left',
        },
      ],
    }
    const trigPorts = computeNodePorts(
      savedTriggerGraph.nodes[trigDraft.nodeId],
      savedTriggerGraph,
      values,
      hcCatalog,
    )
    expect(trigPorts.some((p) => p.id === 'field_out:ok' && p.kind === 'data')).toBe(
      true,
    )
  })
})
