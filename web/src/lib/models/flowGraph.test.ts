// DR-0076 (FR-AUTO-229, FR-AUTO-230, FR-AUTO-231, FR-AUTO-233, FR-AUTO-234):
// Visual Automation Flow Canvas IR, type-safe operator & aggregation catalogs,
// lexical scope data-pill filtering, pure graph mutations, layout & bezier paths.
import { describe, expect, it } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import type { AutomationProblem, PageVariable } from './automations'
import {
  addLane,
  addNodeToLane,
  aggregateOpsForType,
  availableDataPills,
  canAddNodeKind,
  changeOfsForParts,
  convertFormulaToRules,
  createEmptyFlowGraph,
  graphProblems,
  isLoopReadOnly,
  isTypeCompatible,
  MAX_RULES,
  mapProblemsToNodes,
  moveActionNode,
  moveLane,
  nodeSummary,
  operatorsForType,
  removeLane,
  removeNode,
  setNodePosition,
  tidyFlowLayout,
  triggerEventsForParts,
  updateNode,
  valuePartsOf,
} from './flowGraph'
import {
  computeFlowLayout,
  cubicBezierPath,
  NODE_HEIGHT,
  NODE_WIDTH,
} from './flowLayout'
import { MAX_UI_NODES, sanitizeFlowUi } from './rulesDraft'

const DOC = '0190a000-0000-7000-8000-000000000001'
const PROP_STATUS = '0190a000-0000-7000-8000-000000000010'
const PROP_TOTAL = '0190a000-0000-7000-8000-000000000011'
const PROP_TAGS = '0190a000-0000-7000-8000-000000000012'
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
    variables: [statusVar, totalVar, tagsVar, expensesVar, tasksVar],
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
        attrs: { doc: DOC, property: PROP_TOTAL },
        name: 'Total',
        path: ['Properties'],
        type: 'float',
        key: totalVar.key,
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

describe('flowGraph type-safe catalogs and invariants (FR-AUTO-229, FR-AUTO-230)', () => {
  it('filters condition operators strictly by operand type', () => {
    expect(operatorsForType({ type: 'boolean' }).map((o) => o.id)).toEqual([
      'is_true',
      'is_false',
    ])
    expect(operatorsForType({ type: 'float' }).map((o) => o.id)).toContain(
      'gte',
    )
    expect(operatorsForType({ type: 'float' }).map((o) => o.id)).not.toContain(
      'contains',
    )
    expect(operatorsForType({ type: 'string' }).map((o) => o.id)).toContain(
      'starts_with',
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
    ).toContain('list_contains')
  })

  it('filters column aggregation operations strictly by column item type (FR-AUTO-227)', () => {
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
    expect(isTypeCompatible({ type: 'any' }, { type: 'time' })).toBe(true)
  })

  it('prevents invalid nesting, formula-forbidden actions, and value+plugin mixes by construction', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('a1', 'rules')
    const loopRes = must(addNodeToLane(g, 0, 'for_each', { values }))
    g = loopRes.graph

    // Nested For-Each and Plugin Call inside For-Each forbidden (`rules.rs:662`, `rules.rs:721`)
    expect(canAddNodeKind(g, 0, 'for_each', loopRes.nodeId).allowed).toBe(false)
    expect(
      canAddNodeKind(g, 0, 'call', loopRes.nodeId, SAMPLE_CATALOG).allowed,
    ).toBe(false)
    expect(canAddNodeKind(g, 0, 'set', loopRes.nodeId).allowed).toBe(true)

    // Value-change trigger blocks plugin Call (`FR-AUTO-133`)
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

    // Formula mode permits Set & Transform only
    const formula = createEmptyFlowGraph('f1', 'formula')
    expect(canAddNodeKind(formula, 0, 'set').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'column_aggregate').allowed).toBe(true)
    expect(canAddNodeKind(formula, 0, 'condition').allowed).toBe(false)
    expect(canAddNodeKind(formula, 0, 'for_each').allowed).toBe(false)
    expect(canAddNodeKind(formula, 0, 'append').allowed).toBe(false)
    expect(
      canAddNodeKind(formula, 0, 'call', undefined, SAMPLE_CATALOG).allowed,
    ).toBe(false)

    // Converting Formula -> Rules enables Trigger & Condition (`FR-AUTO-196`)
    const converted = convertFormulaToRules(formula, values)
    expect(converted.mode).toBe('rules')
    expect(converted.nodes['r0:trigger']?.kind).toBe('trigger')
    expect(canAddNodeKind(converted, 0, 'condition').allowed).toBe(true)

    // MAX_RULES cap enforced
    let capped = createEmptyFlowGraph('c1', 'rules')
    for (let i = 1; i < MAX_RULES; i += 1) {
      capped = must(addLane(capped, values)).graph
    }
    expect(capped.lanes).toHaveLength(MAX_RULES)
    expect(addLane(capped, values)).toBeNull()
  })
})

describe('flowGraph data pills, scope filtering, and loop safety (FR-AUTO-233)', () => {
  it('exposes scoped change outputs ONLY when all trigger events watch one value, and marks removed() loops read-only', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('a1', 'rules')
    // Trigger on Expenses table column changed -> scoped to Expenses!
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

    const scopedPills = availableDataPills(
      g,
      setRes.nodeId,
      values,
      SAMPLE_CATALOG,
    )
    const triggerLabels = scopedPills
      .filter((p) => p.group === 'trigger')
      .map((p) => p.label)
    expect(triggerLabels).toEqual([
      '#Expenses',
      'old(#Expenses)',
      'added(#Expenses)',
      'removed(#Expenses)',
      'edited(#Expenses)',
    ])
    // Stage 3 column projections are also surfaced as typed page pills!
    expect(
      scopedPills.find((p) => p.label === '#Expenses.#Amount')?.type,
    ).toEqual({
      type: 'list',
      item: { type: 'float' },
    })

    // Adding a For-Each over removed(#Expenses) marks loop read-only (`FR-AUTO-169`) and omits old(item.*).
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

    // Multi-value trigger drops scope -> zero scoped change pills (`FR-AUTO-162`)!
    g = updateNode(
      g,
      'r0:trigger',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                ...n.events,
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
    const unscopedPills = availableDataPills(g, setRes.nodeId, values)
    expect(unscopedPills.filter((p) => p.group === 'trigger')).toEqual([])
  })

  it('surfaces preceding Plugin Call results and their typed record fields to downstream actions', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('p1', 'rules')
    const callRes = must(
      addNodeToLane(g, 0, 'call', { values, catalog: SAMPLE_CATALOG }),
    )
    g = updateNode(
      callRes.graph,
      callRes.nodeId,
      (n) => (n.kind === 'call' ? { ...n, as: 'msg' } : n),
      values,
      SAMPLE_CATALOG,
    )
    const setRes = must(addNodeToLane(g, 0, 'set', { values }))
    g = setRes.graph

    const pills = availableDataPills(g, setRes.nodeId, values, SAMPLE_CATALOG)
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

describe('flowGraph mutations, ui coordinate remapping, and flowLayout (FR-AUTO-231, FR-AUTO-234)', () => {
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

    // Add second lane, then move lane 0 -> lane 1: coordinates and transform_output refs move together!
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

    // Removing the transform scrubs dangling transform_output ref cleanly!
    g = removeNode(g, 'r1:tx:0', values)
    const afterScrub = g.nodes['r1:act:0']
    expect(afterScrub?.kind === 'set' && afterScrub.value.kind).toBe('empty')

    // Reordering actions and removing a lane stay consistent
    const act2 = must(addNodeToLane(g, 1, 'append', { values }))
    g = moveActionNode(act2.graph, 'r1:act:1', -1, values)
    expect(g.nodes['r1:act:0']?.kind).toBe('append')
    g = removeLane(g, 0, values)
    expect(g.lanes).toHaveLength(1)
    expect(g.ui.nodes['r0:trigger']).toEqual({ x: 120.4, y: 200.6 })

    // Tidy clears all persisted coordinates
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

  it('emits item_field pills (and scoped old() pills) when inspecting a Filter Rows transform node', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('fr-1', 'rules')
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
    const filter = must(addNodeToLane(g, 0, 'filter_rows', { values }))
    g = updateNode(
      filter.graph,
      filter.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'filter_rows'
          ? {
              ...n,
              config: {
                ...n.config,
                itemName: 'row',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                },
              },
            }
          : n,
      values,
    )
    const pills = availableDataPills(g, filter.nodeId, values)
    const loopLabels = pills
      .filter((p) => p.group === 'loop')
      .map((p) => p.label)
    expect(loopLabels).toContain('row.#Amount')
    expect(loopLabels).toContain('row.#Category')
    expect(loopLabels).toContain('old(row.#Amount)')
  })

  it('computes left-to-right layout, loop container sizing, manual drag shift, bezier paths, and problem mapping', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('l1', 'rules')
    const cond = must(addNodeToLane(g, 0, 'condition', { values }))
    const loop = must(addNodeToLane(cond.graph, 0, 'for_each', { values }))
    const body1 = must(
      addNodeToLane(loop.graph, 0, 'set', {
        parentLoopId: loop.nodeId,
        values,
      }),
    )
    const body2 = must(
      addNodeToLane(body1.graph, 0, 'set', {
        parentLoopId: loop.nodeId,
        values,
      }),
    )
    g = body2.graph

    const autoLayout = computeFlowLayout(g)
    const trigRect = autoLayout.nodes['r0:trigger']
    const condRect = autoLayout.nodes['r0:cond:0']
    const loopRect = autoLayout.nodes['r0:act:0']
    const b1Rect = autoLayout.nodes['r0:act:0:body:0']
    const b2Rect = autoLayout.nodes['r0:act:0:body:1']

    expect(trigRect.x).toBeLessThan(condRect.x)
    expect(condRect.x).toBeLessThan(loopRect.x)
    expect(loopRect.width).toBeGreaterThan(NODE_WIDTH * 2)
    expect(loopRect.height).toBeGreaterThan(NODE_HEIGHT)
    expect(b1Rect.x).toBeGreaterThan(loopRect.x)
    expect(b2Rect.x).toBeGreaterThan(b1Rect.x)
    expect(autoLayout.bounds.width).toBeGreaterThan(0)
    expect(autoLayout.edges.length).toBeGreaterThanOrEqual(3)

    // Dragging the loop container shifts its auto-positioned inner cards along with it
    const dragged = setNodePosition(g, 'r0:act:0', {
      x: loopRect.x + 100,
      y: loopRect.y + 50,
    })
    const draggedLayout = computeFlowLayout(dragged)
    expect(draggedLayout.nodes['r0:act:0'].manual).toBe(true)
    expect(draggedLayout.nodes['r0:act:0:body:0'].x).toBeCloseTo(
      b1Rect.x + 100,
      1,
    )
    expect(draggedLayout.nodes['r0:act:0:body:0'].y).toBeCloseTo(
      b1Rect.y + 50,
      1,
    )

    // Cubic bezier helper produces valid SVG path and midpoint
    const curve = cubicBezierPath({ x: 0, y: 50 }, { x: 200, y: 150 })
    expect(curve.d).toMatch(/^M 0 50 C /)
    expect(curve.mid).toEqual({ x: 100, y: 100 })

    // Problem mapping routes rule/part/index diagnostics to exact node IDs
    const problems: AutomationProblem[] = [
      { part: 'header', rule: 0, message: 'needs event' },
      { part: 'condition', index: 0, rule: 0, message: 'bad cond' },
      { part: 'action', index: 0, rule: 0, message: 'bad loop' },
      { part: 'definition', message: 'too many rules' },
    ]
    const mapped = mapProblemsToNodes(g, problems)
    expect(mapped.byNode['r0:trigger']).toHaveLength(1)
    expect(mapped.byNode['r0:cond:0']).toHaveLength(1)
    expect(mapped.byNode['r0:act:0']).toHaveLength(1)
    expect(mapped.global).toHaveLength(1)

    // Card summary produces crisp human-readable text
    expect(nodeSummary(g.nodes['r0:trigger'], values, g)).toContain(
      'Pick an event',
    )
  })

  it('graphProblems catches incomplete conditions, filter predicates, transforms, and If/Else slots without silent drops', () => {
    const values = sampleValues()
    let g = createEmptyFlowGraph('incomplete-checks', 'rules')
    g.name = 'Guarded flow'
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

    // 1. Empty Condition node (1 blank row) -> flagged on r0:cond:0
    const cond = must(addNodeToLane(g, 0, 'condition', { values }))
    let probs = graphProblems(cond.graph)
    expect(
      probs.some((p) => p.nodeId === cond.nodeId && p.part === 'condition'),
    ).toBe(true)

    // 2. Multi-row Condition: row 0 valid, row 1 missing right operand -> flagged on r0:cond:0
    const partialCond = updateNode(
      cond.graph,
      cond.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              group: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'r1',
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
                      value: 'Open',
                    },
                  },
                  {
                    kind: 'compare',
                    id: 'r2',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_TOTAL },
                      },
                    },
                    operator: 'gt',
                    right: { kind: 'empty' },
                  },
                ],
              },
            }
          : n,
      values,
    )
    probs = graphProblems(partialCond)
    expect(probs).toHaveLength(1)
    expect(probs[0]?.nodeId).toBe(cond.nodeId)
    expect(probs[0]?.message).toContain('Condition 2')

    // Complete row 2 -> 0 problems on Condition
    const validCond = updateNode(
      partialCond,
      cond.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              group: {
                ...n.group,
                rows: n.group.rows.map((r) =>
                  r.id === 'r2' && r.kind === 'compare'
                    ? {
                        ...r,
                        right: {
                          kind: 'literal',
                          valueType: 'integer',
                          value: 10,
                        },
                      }
                    : r,
                ),
              },
            }
          : n,
      values,
    )
    expect(graphProblems(validCond)).toEqual([])

    // 3. Incomplete Filter Rows (source set, predicate incomplete) + incomplete binary Math -> routed to tx nodeIds
    const filter = must(addNodeToLane(validCond, 0, 'filter_rows', { values }))
    const filterWithSrc = updateNode(
      filter.graph,
      filter.nodeId,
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
              },
            }
          : n,
      values,
    )
    const math = must(addNodeToLane(filterWithSrc, 0, 'math', { values }))
    const mathHalf = updateNode(
      math.graph,
      math.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'math',
                op: 'add',
                left: {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: DOC, property: PROP_TOTAL },
                  },
                },
                right: { kind: 'empty' },
              },
            }
          : n,
      values,
    )

    const txProbs = graphProblems(mathHalf)
    const mapped = mapProblemsToNodes(mathHalf, txProbs)
    expect(mapped.byNode[filter.nodeId]?.length).toBeGreaterThan(0)
    expect(mapped.byNode[math.nodeId]?.length).toBeGreaterThan(0)
  })
})
