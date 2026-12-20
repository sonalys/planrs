import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'

vi.mock('@/lib/app/plugins/pluginCatalog.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/app/plugins/pluginCatalog.svelte')
    >()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

vi.mock('@/lib/app/automations/automationValues', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/app/automations/automationValues')
    >()
  return {
    ...actual,
    pageExpressionValues: vi.fn((forEach: string | null) =>
      buildPageExpressionValues(forEach),
    ),
    pageBlock: vi.fn(() => null),
  }
})
import { expressionPmFromXml, expressionXmlFromPm } from '@/lib/api/wasm'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { presenceState } from '@/lib/app/page/presence'
import { type AwarenessFlowPointer, type AwarenessFlowSelection, type AwarenessFlowView, collectAwarenessPresence, FLOW_POINTER_FIELD, FLOW_SELECTION_FIELD, FLOW_VIEW_FIELD, MAX_FLOW_SELECTION } from '@/lib/collab/awareness'
import { type AutomationHandle, conditionExprXmlValues, flattenConditionExprToXml } from '@/lib/models/automations/automations'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import { hydrateFlowGraph } from '@/lib/models/automations/flowDecompile'
import { addNode, availableDataPills, connectPorts, createEmptyFlowGraph, isReferenceWriteGate, removeNode, setNodePosition, spawnValueForPort, updateNode } from '@/lib/models/automations/flowGraph'
import {
  automationFromRulesDraft,
  type RulesDraft,
} from '@/lib/models/automations/rulesDraft'

import {
  DOC,
  CHECKLIST_TASKS,
  TABLE_EXPENSES,
  COL_AMOUNT,
  COL_APPROVED,
  PROP_STATUS,
  PROP_TITLE,
  PROP_SUMMARY,
  PROP_CONFIDENCE,
  PROP_PROGRESS,
  PROP_TOTAL,
  PROP_DONE,
  PROP_TAGS,
  vBlock,
  buildPageExpressionValues,
  newSeededCrdt,
  analyzeDraft,
  contextFor,
  roundTripThroughCrdt,
  pickValueInTreeDialog,
  nodesOfKind,
  firstTriggerId,
  firstNodeEl,
  nodeIdOf,
  clickPort,
  setupAutomationFlowUsabilityHooks
} from '@/test/automationFlowUsabilityHelpers'

setupAutomationFlowUsabilityHooks()

describe('Adversarial usability: complex valid workflows & edge cases', () => {
  it('2a. Multi-step pipeline: Trigger -> AND + OR Conditions -> Filter Rows -> Column Aggregate (count & join) -> TemplatePillInput Set -> WASM 0 problems -> WasmCrdtDocument round-trip', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('pipeline-1', 'rules')
    g.name = 'Checklist progress report'
    const trigId = firstTriggerId(g)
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
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  field: 'checked',
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )

    const c1 = addNode(g, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'gte',
        right: { kind: 'literal', valueType: 'integer', value: 0 },
      },
      values: vals,
    })
    if (!c1) throw new Error('c1')
    const v1 = spawnValueForPort(
      c1.graph,
      c1.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_PROGRESS } },
      undefined,
      vals,
    )
    if (!v1) throw new Error('v1')

    const c2 = addNode(v1.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'is_false',
        right: { kind: 'empty' },
      },
      values: vals,
    })
    if (!c2) throw new Error('c2')
    const v2 = spawnValueForPort(
      c2.graph,
      c2.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_DONE } },
      undefined,
      vals,
    )
    if (!v2) throw new Error('v2')

    const c3 = addNode(v2.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'eq',
        right: {
          kind: 'literal',
          valueType: 'string',
          value: 'Active',
        },
      },
      values: vals,
    })
    if (!c3) throw new Error('c3')
    const v3 = spawnValueForPort(
      c3.graph,
      c3.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
      undefined,
      vals,
    )
    if (!v3) throw new Error('v3')

    const c4 = addNode(v3.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'eq',
        right: {
          kind: 'literal',
          valueType: 'string',
          value: 'Review',
        },
      },
      values: vals,
    })
    if (!c4) throw new Error('c4')
    g = connectPorts(c4.graph, v3.nodeId, 'out', c4.nodeId, 'left', vals)

    const orGate = addNode(g, 'logic_gate', { gateOp: 'or', values: vals })
    if (!orGate) throw new Error('orGate')
    g = connectPorts(
      orGate.graph,
      c3.nodeId,
      'out',
      orGate.nodeId,
      'in:0',
      vals,
    )
    g = connectPorts(g, c4.nodeId, 'out', orGate.nodeId, 'in:1', vals)

    const andGate = addNode(g, 'logic_gate', { gateOp: 'and', values: vals })
    if (!andGate) throw new Error('andGate')
    g = connectPorts(
      andGate.graph,
      c1.nodeId,
      'out',
      andGate.nodeId,
      'in:0',
      vals,
    )
    g = connectPorts(g, c2.nodeId, 'out', andGate.nodeId, 'in:1', vals)
    g = connectPorts(g, orGate.nodeId, 'out', andGate.nodeId, 'in:add', vals)

    const txFilter = addNode(g, 'filter_rows', { values: vals })
    if (!txFilter) throw new Error('txFilter')
    g = updateNode(
      txFilter.graph,
      txFilter.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'filter_rows',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                },
                itemName: 'entry',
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
                          item: 'entry',
                          field: 'checked',
                        },
                      },
                      operator: 'is_true',
                      right: { kind: 'empty' },
                    },
                  ],
                },
              },
            }
          : n,
      vals,
    )

    const txCount = addNode(g, 'column_aggregate', { values: vals })
    if (!txCount) throw new Error('txCount')
    g = updateNode(
      txCount.graph,
      txCount.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: txFilter.nodeId },
                op: 'count',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, txFilter.nodeId, 'out', txCount.nodeId, 'source', vals)

    const txJoin = addNode(g, 'column_aggregate', { values: vals })
    if (!txJoin) throw new Error('txJoin')
    g = updateNode(
      txJoin.graph,
      txJoin.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: txFilter.nodeId },
                field: 'label',
                op: 'join',
                param: ', ',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, txFilter.nodeId, 'out', txJoin.nodeId, 'source', vals)

    const setAct = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!setAct) throw new Error('setAct')
    g = connectPorts(
      setAct.graph,
      andGate.nodeId,
      'out',
      setAct.nodeId,
      'gate',
      vals,
    )
    g = updateNode(
      g,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_SUMMARY },
              value: {
                kind: 'template',
                segments: [
                  { kind: 'text', text: 'Done (' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: txCount.nodeId },
                  },
                  { kind: 'text', text: '): ' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: txJoin.nodeId },
                  },
                  { kind: 'text', text: ' [' },
                  {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: PROP_STATUS },
                    },
                  },
                  { kind: 'text', text: ']' },
                ],
              },
            }
          : n,
      vals,
    )

    const compiled = compileFlowToRules(g)
    const report = analyzeDraft(compiled)
    expect(report.problems).toEqual([])
    expect(report.analysis?.runs_offline).toBe(true)
    for (const cond of compiled.rules[0].if) {
      for (const xmlStr of conditionExprXmlValues(cond)) {
        const pm = expressionPmFromXml(xmlStr)
        expect('doc' in pm).toBe(true)
        if ('doc' in pm) {
          const xml = expressionXmlFromPm(pm.doc)
          expect('xml' in xml && xml.xml).toBe(xmlStr)
        }
      }
    }

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = hydrateFlowGraph(fromCrdt, vals)
    expect(nodesOfKind(restored, 'condition')).toHaveLength(5)
    expect(nodesOfKind(restored, 'logic_gate')).toHaveLength(2)
    expect(nodesOfKind(restored, 'filter_list')).toHaveLength(1)
    expect(nodesOfKind(restored, 'transform')).toHaveLength(2)
    expect(
      Object.values(restored.nodes).filter((n) =>
        isReferenceWriteGate(restored, n, vals),
      ),
    ).toHaveLength(1)
    expect(
      restored.edges.filter((e) => e.kind === 'data').length,
    ).toBeGreaterThanOrEqual(4)
    expect(compileFlowToRules(restored).rules).toEqual(compiled.rules)

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: fromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
  })

  it('2b. For-Each with old(entry.checked) + If/Else Value + Append to #Tags passes WASM, round-trips cleanly, AND edits conditional in UI', async () => {
    const vals = buildPageExpressionValues(CHECKLIST_TASKS)
    let g = createEmptyFlowGraph('foreach-old', 'rules')
    g.name = 'Log checked transitions'
    const trigId = firstTriggerId(g)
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
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  field: 'checked',
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )
    const mapRes = addNode(g, 'map_list', { afterNodeId: trigId, values: vals })
    if (!mapRes) throw new Error('mapRes')
    g = updateNode(
      mapRes.graph,
      mapRes.nodeId,
      (n) =>
        n.kind === 'map_list'
          ? {
              ...n,
              itemName: 'entry',
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  of: 'edited',
                },
              },
            }
          : n,
      vals,
    )
    const condTx = addNode(g, 'conditional', {
      parentLoopId: mapRes.nodeId,
      values: vals,
    })
    if (!condTx) throw new Error('condTx')

    const pills = availableDataPills(condTx.graph, condTx.nodeId, vals)
    expect(
      pills.some(
        (p) =>
          p.ref.kind === 'item_field' &&
          p.ref.field === 'checked' &&
          p.ref.old === true,
      ),
    ).toBe(true)

    const mapEnd = Object.values(condTx.graph.nodes).find(
      (n) => n.kind === 'loop_end' && n.parentLoopId === mapRes.nodeId,
    )
    if (!mapEnd) throw new Error('mapEnd')
    g = updateNode(
      condTx.graph,
      condTx.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'conditional'
          ? {
              ...n,
              config: {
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
                          kind: 'item_field',
                          item: 'entry',
                          field: 'checked',
                          old: true,
                        },
                      },
                      operator: 'is_false',
                      right: { kind: 'empty' },
                    },
                  ],
                },
                whenTrue: {
                  kind: 'ref',
                  ref: { kind: 'item_field', item: 'entry', field: 'label' },
                },
                whenFalse: {
                  kind: 'literal',
                  valueType: 'string',
                  value: 'unchecked',
                },
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, condTx.nodeId, 'out', mapEnd.id, 'result', vals)
    const setTags = addNode(g, 'set', {
      afterNodeId: mapRes.nodeId,
      values: vals,
    })
    if (!setTags) throw new Error('setTags')
    g = updateNode(
      setTags.graph,
      setTags.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TAGS } }
          : n,
      vals,
    )
    g = connectPorts(g, mapRes.nodeId, 'out', setTags.nodeId, 'value', vals)

    const compiled = compileFlowToRules(g, vals)
    const report = analyzeDraft(compiled)
    expect(report.problems).toEqual([])

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = hydrateFlowGraph(fromCrdt, vals)
    expect(compileFlowToRules(restored, vals).rules).toEqual(compiled.rules)

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: fromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    const mapCard = firstNodeEl(container, '.flow-node-map-card')
    await fireEvent.click(within(mapCard).getByRole('button', { name: /Open/ }))
    const condCard = firstNodeEl(container, `[data-node-id="${condTx.nodeId}"]`)
    await fireEvent.click(condCard)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: If \/ Else/,
    })
    expect(within(inspector).getByText('Then')).toBeInTheDocument()
    expect(within(inspector).getByText('Else')).toBeInTheDocument()
  })

  it('2c. Formula mode (on: None) updates auto-watched source card live and converts to Triggered Flow without losing actions (FR-AUTO-196)', async () => {
    const formulaDraft: RulesDraft = {
      id: 'formula-live',
      name: 'Live formula',
      enabled: true,
      rules: [
        {
          on: '',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: formulaDraft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const sourceCard = firstNodeEl(container, '[data-category="formula"]')
    expect(sourceCard).toHaveTextContent('Status')
    const existingActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Total/ },
      ),
    )
    const set2Card = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Total'))
    if (!set2Card) throw new Error('expected 2nd Set #Total card')
    await clickPort(container, nodeIdOf(sourceCard), 'out', 'out')
    await clickPort(container, nodeIdOf(set2Card), 'in', 'gate')
    await fireEvent.click(set2Card)
    const set2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Total/,
    })
    await fireEvent.click(
      within(set2Inspector).getByRole('button', {
        name: 'Connect a value to Set',
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Progress/ },
      ),
    )
    expect(existingActId).toBeTruthy()

    expect(
      sourceCard.textContent ?? '',
      'Formula auto-watched source card must update live when a new input (#Progress) is read!',
    ).toMatch(/Progress/)
    await fireEvent.click(
      screen.getAllByRole('button', { name: 'Convert to Triggered Flow' })[0],
    )
    expect(screen.queryByText('Flow')).toBeNull()
    expect(container.querySelectorAll('[data-category="action"]')).toHaveLength(
      2,
    )
  })

  it('2d. Node drag + extreme/negative ui coordinates + WasmCrdtDocument save/reload + Tidy reset', async () => {
    const initial: RulesDraft = {
      id: 'drag-ui',
      name: 'Draggable flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Dragged&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_draft: RulesDraft) => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const trigNode = firstNodeEl(container, '[data-category="trigger"]')
    const actNode = firstNodeEl(container, '[data-category="action"]')
    const trigId = nodeIdOf(trigNode)
    const actId = nodeIdOf(actNode)
    const trigHeader = trigNode.querySelector<HTMLElement>('.flow-node-header')
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!trigHeader || !surface) {
      throw new Error('expected trigger node & canvas surface')
    }
    await fireEvent.click(trigNode)
    expect(
      screen.queryByRole('complementary', { name: /Inspector: Trigger/ }),
    ).not.toBeNull()

    await fireEvent.pointerDown(trigHeader, {
      button: 0,
      pointerId: 1,
      clientX: 200,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      clientX: 40,
      clientY: 80,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 1,
      clientX: 40,
      clientY: 80,
    })
    await fireEvent.click(surface)
    expect(
      screen.queryByRole('complementary', { name: /Inspector: Trigger/ }),
      'Dragging a node should not close its inspector when the trailing click event fires on the canvas',
    ).not.toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    const savedTrigPos = saved.flow?.nodes.find((n) => n.id === trigId)?.pos
    expect(savedTrigPos).toBeDefined()
    expect(savedTrigPos?.x).toBeLessThan(0)
    unmount()

    let extremeGraph = hydrateFlowGraph(saved)
    extremeGraph = setNodePosition(extremeGraph, actId, {
      x: 999_999,
      y: -999_999,
    })
    const extremeCompiled = compileFlowToRules(extremeGraph)
    expect(
      extremeCompiled.flow?.nodes.find((n) => n.id === actId)?.pos,
    ).toEqual({
      x: 100_000,
      y: -100_000,
    })
    const restoredFromCrdt = roundTripThroughCrdt(extremeCompiled)
    expect(
      restoredFromCrdt.flow?.nodes.find((n) => n.id === trigId)?.pos,
    ).toEqual(savedTrigPos)
    expect(
      restoredFromCrdt.flow?.nodes.find((n) => n.id === actId)?.pos,
    ).toEqual({
      x: 100_000,
      y: -100_000,
    })

    const onsaveAfterTidy = vi.fn((_draft: RulesDraft) => true)
    const { container: c2 } = render(AutomationFlowEditor, {
      props: {
        draft: restoredFromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveAfterTidy,
        oncancel: vi.fn(),
      },
    })
    const restoredAct = firstNodeEl(c2, `[data-node-id="${actId}"]`)
    expect(restoredAct.style.left).toBe('100000px')
    expect(restoredAct.style.top).toBe('-100000px')

    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(restoredAct.style.left).not.toBe('100000px')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveAfterTidy).toHaveBeenCalledOnce()
    expect(
      onsaveAfterTidy.mock.calls[0][0].flow?.nodes.find((n) => n.id === actId)
        ?.pos.x,
    ).toBeLessThan(10_000)
  })

  it('2e. Keyboard-only workflow + Narrow viewport (<640px) dialog inspector + Read-only (FR-AUTO-033) immutability', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes('639px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    try {
      const twoLanes: RulesDraft = {
        id: 'kbd-narrow',
        name: 'Keyboard flow',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_SUMMARY },
                value: '<expression v="1">&quot;Initial&quot;</expression>',
              },
            ],
          },
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_DONE },
                value: '<expression v="1">true</expression>',
              },
            ],
          },
        ],
      }

      const onchange = vi.fn((_d: RulesDraft | null) => {})
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft: twoLanes,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange,
          oncancel: vi.fn(),
        },
      })

      await fireEvent.click(firstNodeEl(container, '[data-category="trigger"]'))
      const dialogInspector = screen.getByRole('dialog', {
        name: /Inspector: Trigger/,
      })
      expect(dialogInspector).toHaveAttribute('aria-modal', 'true')
      await fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: /Inspector:/ })).toBeNull()

      const trig = firstNodeEl(container, '[data-category="trigger"]')
      const act0 = firstNodeEl(container, '[data-category="action"]')
      trig.focus()
      await fireEvent.keyDown(trig, { key: 'ArrowRight' })
      expect(act0).toHaveAttribute('tabindex', '0')
      await fireEvent.keyDown(act0, { key: 'Enter' })

      const actDialog = screen.getByRole('dialog', {
        name: /Inspector: Set #Summary/,
      })
      await fireEvent.click(
        within(actDialog).getByRole('button', {
          name: /Disconnect .* from Set/,
        }),
      )
      await fireEvent.click(
        within(actDialog).getByRole('button', {
          name: 'Connect a value to Set',
        }),
      )
      await fireEvent.click(
        within(
          screen.getByRole('dialog', { name: 'Connect a value' }),
        ).getByRole('button', {
          name: /#Status string Triggered value/,
        }),
      )
      expect(act0).toHaveTextContent('#Summary')
      expect(container.textContent ?? '').toContain('#Status')
      expect(
        onchange.mock.calls.at(-1)?.[0]?.rules[0].actions[0],
      ).toMatchObject({
        kind: 'set',
      })
      unmount()

      const onChangeRo = vi.fn()
      const onSaveRo = vi.fn(() => true)
      const { container: roContainer } = render(AutomationFlowEditor, {
        props: {
          draft: twoLanes,
          page: DOC,
          pageTitle: 'QA',
          canEdit: false,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: onSaveRo,
          onchange: onChangeRo,
          oncancel: vi.fn(),
        },
      })

      expect(
        screen.queryByRole('button', { name: 'Save automation' }),
      ).toBeNull()
      expect(screen.queryByRole('button', { name: /Add step/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Add rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Move Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Remove Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Tidy/ })).toBeNull()
      expect(screen.queryByRole('toolbar', { name: 'Add blocks' })).toBeNull()
      expect(
        roContainer.querySelectorAll('.flow-edge-insert-btn'),
      ).toHaveLength(0)
      expect(
        roContainer.querySelectorAll('.flow-edge-disconnect-btn'),
      ).toHaveLength(0)

      const roAct = firstNodeEl(roContainer, '[data-category="action"]')
      const roActId = nodeIdOf(roAct)
      await fireEvent.click(roAct)
      const roInspector = screen.getByRole('dialog', {
        name: /Inspector: Set #Summary/,
      })
      expect(
        within(roInspector).queryByRole('button', { name: /Disconnect/ }),
      ).toBeNull()
      expect(
        within(roInspector).queryByRole('button', {
          name: /Connect a value/i,
        }),
      ).toBeNull()
      await fireEvent.keyDown(roAct, { key: 'Delete' })
      await fireEvent.keyDown(roAct, { key: '+' })
      expect(
        roContainer.querySelector(`[data-node-id="${roActId}"]`),
      ).not.toBeNull()
      expect(onChangeRo).not.toHaveBeenCalled()
      expect(onSaveRo).not.toHaveBeenCalled()
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('2f. Deleting an upstream Transform referenced by downstream Transform, Template, and Set degrades cleanly without silent corruption', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('del-tx', 'rules')
    g.name = 'Delete upstream transform'
    const trigId = firstTriggerId(g)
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
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )

    const f = addNode(g, 'filter_rows', { values: vals })
    if (!f) throw new Error('f')
    g = updateNode(
      f.graph,
      f.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'filter_rows',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                },
                itemName: 'entry',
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
                          item: 'entry',
                          field: 'checked',
                        },
                      },
                      operator: 'is_true',
                      right: { kind: 'empty' },
                    },
                  ],
                },
              },
            }
          : n,
      vals,
    )
    const cnt = addNode(g, 'column_aggregate', { values: vals })
    if (!cnt) throw new Error('cnt')
    g = updateNode(
      cnt.graph,
      cnt.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: f.nodeId },
                op: 'count',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, f.nodeId, 'out', cnt.nodeId, 'source', vals)

    const s1 = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!s1) throw new Error('s1')
    g = updateNode(
      s1.graph,
      s1.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_PROGRESS },
            }
          : n,
      vals,
    )
    g = connectPorts(g, cnt.nodeId, 'out', s1.nodeId, 'value', vals)

    const s2 = addNode(g, 'set', { afterNodeId: s1.nodeId, values: vals })
    if (!s2) throw new Error('s2')
    g = updateNode(
      s2.graph,
      s2.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_SUMMARY },
              value: {
                kind: 'template',
                segments: [
                  { kind: 'text', text: 'Count: ' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: cnt.nodeId },
                  },
                ],
              },
            }
          : n,
      vals,
    )

    const afterDelFilter = removeNode(g, f.nodeId)
    expect(nodesOfKind(afterDelFilter, 'transform')).toHaveLength(1)
    const reportAfterDelFilter = analyzeDraft(
      compileFlowToRules(afterDelFilter),
    )
    expect(reportAfterDelFilter.problems.length).toBeGreaterThan(0)

    const compiled = compileFlowToRules(g)
    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compiled,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    const tx1 = firstNodeEl(container, `[data-node-id="${cnt.nodeId}"]`)
    await fireEvent.click(tx1)
    const txInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(txInspector).getByRole('button', { name: /Delete/ }),
    )

    expect(
      container.querySelector(`[data-node-id="${s1.nodeId}"]`),
    ).toHaveClass('has-error')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
  })
})

describe('Adversarial usability: Flow Awareness (FR-AUTO-235)', () => {
  it('3a. Malformed/NaN/NUL/out-of-bounds/self remote awareness payloads are ignored safely without crashing the flow canvas', () => {
    const autoId = 'aware-hostile'
    const draft: RulesDraft = {
      id: autoId,
      name: 'Hostile awareness test',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Safe&quot;</expression>',
            },
          ],
        },
      ],
    }
    const decompiled = hydrateFlowGraph(draft, buildPageExpressionValues(null))
    const trigId = firstTriggerId(decompiled)
    const setId = nodesOfKind(decompiled, 'set')[0]?.id ?? 'n2'
    const validNodes = [
      setId,
      ...Array.from({ length: 79 }, (_, i) => `n${100 + i}`),
    ]
    const states = new Map<number, Record<string, unknown>>([
      [
        1,
        {
          user: { name: 'Self', color: '#111111' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: 50, y: 60 },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [trigId],
          },
          [FLOW_VIEW_FIELD]: { automation: autoId, x: 100, y: 100, zoom: 1 },
        },
      ],
      [
        2,
        {
          user: { name: 'BadCoords', color: '#222222' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: Number.NaN, y: 10 },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 200_000,
            y: -200_000,
            zoom: 99,
          },
        },
      ],
      [
        3,
        {
          user: { name: 'ControlChars', color: '#333333' },
          [FLOW_POINTER_FIELD]: {
            automation: `${autoId}\u0000evil`,
            x: 10,
            y: 20,
          },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [`${trigId}\u0000`, '\u0007bad', '', 42, null],
          },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 10,
            y: 20,
            zoom: 0,
          },
        },
      ],
      [
        4,
        {
          user: { name: 'LongKey', color: '#444444' },
          [FLOW_POINTER_FIELD]: {
            automation: 'a'.repeat(200),
            x: 10,
            y: 20,
          },
        },
      ],
      [
        5,
        {
          user: { name: 'Ada', color: '#2563eb' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: 120, y: 80 },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [`${trigId}\u0000`, ...validNodes],
          },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 240,
            y: 120,
            zoom: 1.25,
          },
        },
      ],
    ])

    const collected = collectAwarenessPresence(states, 1)
    expect(collected.flowPointers[autoId]).toHaveLength(1)
    expect(collected.flowPointers[autoId]?.[0]?.name).toBe('Ada')
    expect(collected.flowViews[autoId]).toHaveLength(1)
    expect(collected.flowViews[autoId]?.[0]?.name).toBe('Ada')
    expect(collected.flowSelections[autoId]).toHaveLength(1)
    const cleanIds = collected.flowSelections[autoId]?.[0]?.nodeIds ?? []
    expect(cleanIds.length).toBeGreaterThan(0)
    expect(cleanIds.length).toBeLessThanOrEqual(MAX_FLOW_SELECTION)
    expect(cleanIds).not.toContain(`${trigId}\u0000`)

    presenceState.flowPointers = collected.flowPointers
    presenceState.flowSelections = collected.flowSelections
    presenceState.flowViews = collected.flowViews

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })
    const pointers = container.querySelectorAll('.flow-remote-pointer')
    expect(pointers).toHaveLength(1)
    expect(pointers[0]).toHaveAttribute('data-flow-pointer', 'Ada')
    expect(
      container.querySelector(
        `[data-node-id="${setId}"] .flow-remote-selector-chip`,
      )?.textContent,
    ).toContain('Ada')
  })

  it('3b. Multiple collaborators selecting the same errored node and For-Each loop coexist cleanly alongside validation error badges', () => {
    const autoId = 'aware-multi-error'
    const draft: RulesDraft = {
      id: autoId,
      name: 'Multi selector + error',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
            },
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/></expression>`,
              item: 'entry',
              actions: [],
            },
          ],
        },
      ],
    }
    const vals3b = buildPageExpressionValues(null)
    const decompiled = hydrateFlowGraph(draft, vals3b)
    const setId =
      Object.values(decompiled.nodes).find((n) =>
        isReferenceWriteGate(decompiled, n, vals3b),
      )?.id ?? ''
    const loopId = nodesOfKind(decompiled, 'map_list')[0]?.id ?? ''
    const adaSel: AwarenessFlowSelection = {
      clientId: 10,
      name: 'Ada',
      color: '#2563eb',
      nodeIds: [setId, loopId],
    }
    const bobSel: AwarenessFlowSelection = {
      clientId: 11,
      name: 'Bob',
      color: '#16a34a',
      nodeIds: [setId],
    }
    const adaPtr: AwarenessFlowPointer = {
      clientId: 10,
      name: 'Ada',
      color: '#2563eb',
      x: 320,
      y: 140,
    }
    presenceState.flowSelections = { [autoId]: [adaSel, bobSel] }
    presenceState.flowPointers = { [autoId]: [adaPtr] }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    const erroredSet = firstNodeEl(container, `[data-node-id="${setId}"]`)
    expect(erroredSet).toHaveClass('has-error')
    expect(erroredSet.querySelector('.flow-status-badge.error')).toBeNull()
    expect(
      erroredSet.querySelector(
        '.flow-port-label.has-error, .flow-node-title.has-error',
      ),
    ).not.toBeNull()
    expect(erroredSet.querySelectorAll('.flow-remote-ring')).toHaveLength(2)
    const chips = [
      ...erroredSet.querySelectorAll('.flow-remote-selector-chip'),
    ].map((el) => el.textContent?.trim() ?? '')
    expect(chips).toHaveLength(2)
    expect(chips[0]).toContain('Ada')
    expect(chips[1]).toContain('Bob')
    const label = erroredSet.getAttribute('aria-label') ?? ''
    expect(label).toMatch(/1 error/i)
    expect(label).toMatch(/Ada/)
    expect(label).toMatch(/Bob/)

    const loopNode = firstNodeEl(container, `[data-node-id="${loopId}"]`)
    expect(loopNode.querySelectorAll('.flow-remote-ring')).toHaveLength(1)
    expect(
      loopNode.querySelector('.flow-remote-selector-chip')?.textContent ?? '',
    ).toContain('Ada')
  })

  it('3c. Switching automations, cancelling, unmounting, and teammate departure clear local flow awareness and stop Following', async () => {
    const localState: Record<string, unknown> = {}
    const fakeAwareness = {
      getLocalState: () => localState,
      setLocalStateField: vi.fn((field: string, value: unknown) => {
        if (value === null) delete localState[field]
        else localState[field] = value
      }),
    }
    pageDocumentState.collabAwareness =
      fakeAwareness as unknown as typeof pageDocumentState.collabAwareness

    const adaViewA: AwarenessFlowView = {
      clientId: 20,
      name: 'Ada',
      color: '#2563eb',
      x: 400,
      y: 220,
      zoom: 1.2,
    }
    presenceState.flowViews = { 'flow-a': [adaViewA] }

    const makeDraft = (id: string): RulesDraft => ({
      id,
      name: `Flow ${id}`,
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Ok&quot;</expression>',
            },
          ],
        },
      ],
    })

    const oncancel = vi.fn()
    const { container, rerender, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: makeDraft('flow-a'),
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel,
      },
    })
    const trigAEl = firstNodeEl(container, '[data-category="trigger"]')
    const trigAId = nodeIdOf(trigAEl)
    await fireEvent.click(trigAEl)
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-a',
      nodeIds: [trigAId],
    })
    await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
    expect(screen.getByText('Following Ada')).toBeInTheDocument()
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!surface) throw new Error('expected surface')
    await fireEvent.pointerMove(surface, { clientX: 150, clientY: 120 })
    expect(localState[FLOW_POINTER_FIELD]).toMatchObject({
      automation: 'flow-a',
    })
    await fireEvent.pointerLeave(surface)
    expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()
    await rerender({ draft: makeDraft('flow-b') })
    expect(screen.queryByText('Following Ada')).toBeNull()
    const trigBId = nodeIdOf(
      firstNodeEl(container, '[data-category="trigger"]'),
    )
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-b',
      nodeIds: [trigBId],
    })
    presenceState.flowViews = {
      'flow-b': [{ ...adaViewA, x: 500 }],
    }
    const adaBtnB = await screen.findByRole('button', { name: /Follow Ada/ })
    await fireEvent.click(adaBtnB)
    expect(screen.getByText('Following Ada')).toBeInTheDocument()
    presenceState.flowViews = {}
    await vi.waitFor(() => {
      expect(screen.queryByText('Following Ada')).toBeNull()
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledOnce()
    expect(localState[FLOW_SELECTION_FIELD]).toBeUndefined()
    expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()
    expect(localState[FLOW_VIEW_FIELD]).toBeUndefined()
    unmount()
  })

  it('3d. Following syncs viewport and cancels cleanly on Stop following, wheel, pointer pan, Zoom, Fit, and top-bar Tidy', async () => {
    const autoId = 'aware-follow'
    const adaView: AwarenessFlowView = {
      clientId: 30,
      name: 'Ada',
      color: '#2563eb',
      x: 500,
      y: 250,
      zoom: 1.5,
    }
    presenceState.flowViews = { [autoId]: [adaView] }

    const draft: RulesDraft = {
      id: autoId,
      name: 'Follow viewport flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Sync&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    const shell = container.querySelector<HTMLElement>('.flow-canvas-shell')
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    const world = container.querySelector<HTMLElement>('.flow-world')
    if (!shell || !surface || !world) throw new Error('expected canvas chrome')

    const startFollow = async () => {
      await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
      expect(screen.getByText('Following Ada')).toBeInTheDocument()
      expect(shell).toHaveClass('following')
    }
    await startFollow()
    const transform1 = world.style.transform
    presenceState.flowViews = {
      [autoId]: [{ ...adaView, x: 900, y: 400, zoom: 1.25 }],
    }
    await vi.waitFor(() => {
      expect(world.style.transform).not.toBe(transform1)
    })
    const followBanner = container.querySelector<HTMLElement>(
      '.flow-following-banner',
    )
    if (!followBanner) throw new Error('expected .flow-following-banner')
    await fireEvent.click(
      within(followBanner).getByRole('button', { name: 'Stop following Ada' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()
    expect(shell).not.toHaveClass('following')
    await startFollow()
    await fireEvent.wheel(surface, { deltaX: 20, deltaY: 30 })
    expect(screen.queryByText('Following Ada')).toBeNull()
    await startFollow()
    await fireEvent.pointerDown(surface, {
      button: 0,
      pointerId: 5,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 5,
      clientX: 160,
      clientY: 130,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 5,
      clientX: 160,
      clientY: 130,
    })
    expect(screen.queryByText('Following Ada')).toBeNull()
    await startFollow()
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.queryByText('Following Ada')).toBeNull()

    await startFollow()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Fit flow to view' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Tidy layout' })).toHaveLength(
      1,
    )
    await startFollow()
    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(
      screen.queryByText('Following Ada'),
      'Clicking the canvas toolbar Tidy button while Following must cancel Follow!',
    ).toBeNull()
  })

  it('3e. Read-only viewer (canEdit: false) sees remote cursors/selections/teammates and can Follow/unfollow without mutating the draft', async () => {
    const autoId = 'aware-readonly'
    const draft: RulesDraft = {
      id: autoId,
      name: 'Read-only aware flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Locked&quot;</expression>',
            },
          ],
        },
      ],
    }
    const vals3e = buildPageExpressionValues(null)
    const roDecompiled = hydrateFlowGraph(draft, vals3e)
    const roSetId =
      Object.values(roDecompiled.nodes).find((n) =>
        isReferenceWriteGate(roDecompiled, n, vals3e),
      )?.id ?? ''
    presenceState.flowPointers = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', x: 180, y: 90 },
        { clientId: 41, name: 'Bob', color: '#16a34a', x: 260, y: 120 },
      ],
    }
    presenceState.flowSelections = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', nodeIds: [roSetId] },
      ],
    }
    presenceState.flowViews = {
      [autoId]: [
        {
          clientId: 40,
          name: 'Ada',
          color: '#2563eb',
          x: 420,
          y: 210,
          zoom: 1.1,
        },
      ],
    }

    const onchange = vi.fn()
    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: false,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        onchange,
        oncancel: vi.fn(),
      },
    })
    expect(container.querySelectorAll('.flow-remote-pointer')).toHaveLength(2)
    expect(
      container.querySelector(
        `[data-node-id="${roSetId}"] .flow-remote-selector-chip`,
      )?.textContent,
    ).toContain('Ada')
    await fireEvent.click(screen.getByRole('button', { name: /Bob/ }))
    expect(screen.queryByText(/Following/)).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
    expect(screen.getByText('Following Ada')).toBeInTheDocument()
    const roBanner = container.querySelector<HTMLElement>(
      '.flow-following-banner',
    )
    if (!roBanner) throw new Error('expected .flow-following-banner')
    await fireEvent.click(
      within(roBanner).getByRole('button', { name: 'Stop following Ada' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()
    expect(onchange).not.toHaveBeenCalled()
    expect(onsave).not.toHaveBeenCalled()
  })
})

describe('Adversarial usability v2: bidirectional type-constrained wire insertion (FR-AUTO-236)', () => {
  it('4a. [#Confidence : number] -> [AND : boolean]: excludes is_empty/is not empty, offers numeric comparisons (=, >=, etc.), and splices cleanly with 0 WASM errors', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('wire-num-bool', 'rules')
    g.name = 'Confidence check'
    const trigId = firstTriggerId(g)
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
                  attrs: { doc: DOC, property: PROP_CONFIDENCE },
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )
    const setRes = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!setRes) throw new Error('expected setRes')
    g = updateNode(
      setRes.graph,
      setRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_STATUS },
              value: {
                kind: 'literal',
                valueType: 'string',
                value: 'Reviewed',
              },
            }
          : n,
      vals,
    )
    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compileFlowToRules(g),
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Confidence')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )

    const confCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Confidence'))
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    if (!confCard) throw new Error('expected #Confidence card')
    const directHit = container.querySelector<SVGPathElement>(
      `[data-edge-hit-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directHit) {
      throw new Error('expected hit path for Trigger -> Set wire')
    }
    await fireEvent.pointerDown(directHit, { button: 0, pointerType: 'mouse' })
    const directDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directDisconnect) {
      throw new Error('expected disconnect button for Trigger -> Set wire')
    }
    await fireEvent.click(directDisconnect)
    await clickPort(container, nodeIdOf(gateCard), 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    const confOut = confCard.querySelector<HTMLButtonElement>(
      '[data-port-side="out"][data-port-id="out"]',
    )
    const gateIn = gateCard.querySelector<HTMLButtonElement>(
      '[data-port-id="in:add"]',
    )
    if (!confOut || !gateIn)
      throw new Error('expected #Confidence out and AND in:add ports')
    await fireEvent.click(confOut)
    await fireEvent.click(gateIn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is not empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /contains/i }),
    ).toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_empty"]'),
    ).toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_set"]'),
    ).toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:eq"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:gt"]'),
    ).not.toBeNull()
    const gteBtn = spliceDialog.querySelector<HTMLButtonElement>(
      '[data-step-id="cond:gte"]',
    )
    if (!gteBtn) throw new Error('expected cond:gte button')
    expect(gteBtn).toBeInTheDocument()
    await fireEvent.click(gteBtn)
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, nodeIdOf(condCard), 'in', 'gate')
    await fireEvent.click(condCard)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New int value/i },
      ),
    )
    const intValInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    const compareInput = within(intValInspector).getByLabelText('int value')
    expect(compareInput).toHaveAttribute('type', 'number')
    await fireEvent.input(compareInput, { target: { value: '50' } })

    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
  })

  it('4b. [#Status : string] -> [Set #Title : string]: excludes is_empty & all boolean comparisons, offers trim/lower/upper, and splices cleanly with 0 WASM errors', async () => {
    for (const [labelRe, expectedRhai] of [
      [/Trim spaces/i, '.trim()'],
      [/Lowercase/i, '.lower()'],
      [/Uppercase/i, '.upper()'],
    ] as const) {
      const initial: RulesDraft = {
        id: `wire-str-str-${expectedRhai}`,
        name: 'Normalize title',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_TITLE },
                value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
              },
            ],
          },
        ],
      }

      const onsave = vi.fn((_d: RulesDraft) => true)
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft: initial,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave,
          oncancel: vi.fn(),
        },
      })

      const setActId = nodeIdOf(
        firstNodeEl(container, '[data-category="action"]'),
      )
      const dataEdgePath = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-edge-kind="data"][data-to-node="${setActId}"]`,
      )
      const dataEdgeHit = dataEdgePath?.dataset.edgeId
        ? container.querySelector<SVGPathElement>(
            `[data-edge-hit-id="${CSS.escape(dataEdgePath.dataset.edgeId)}"]`,
          )
        : null
      if (!dataEdgeHit) {
        throw new Error('expected [#Status -> Set #Title] wire hit path')
      }
      await fireEvent.pointerDown(dataEdgeHit, {
        button: 0,
        pointerType: 'mouse',
      })
      const dataPlusBtn = container.querySelector<HTMLButtonElement>(
        `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${setActId}"]`,
      )
      if (!dataPlusBtn) {
        throw new Error('expected + button on [#Status -> Set #Title] wire')
      }
      await fireEvent.click(dataPlusBtn)

      const spliceDialog = screen.getByRole('dialog', {
        name: 'Insert step on wire',
      })
      expect(
        within(spliceDialog).queryByRole('button', { name: /is empty/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', { name: /is not empty/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', { name: /Condition:/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', {
          name: /Character length/i,
        }),
      ).toBeNull()
      expect(
        within(spliceDialog).getByRole('button', { name: /Trim spaces/i }),
      ).toBeInTheDocument()
      expect(
        within(spliceDialog).getByRole('button', { name: /Lowercase/i }),
      ).toBeInTheDocument()
      expect(
        within(spliceDialog).getByRole('button', { name: /Uppercase/i }),
      ).toBeInTheDocument()

      await fireEvent.click(
        within(spliceDialog).getByRole('button', { name: labelRe }),
      )
      expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save automation' }),
      )
      expect(onsave).toHaveBeenCalledOnce()
      const saved = onsave.mock.calls[0][0]
      expect(saved.rules[0].actions[0]).toMatchObject({
        kind: 'let',
        value: expect.stringContaining(expectedRhai),
      })
      expect(saved.rules[0].actions[1]).toMatchObject({
        kind: 'set',
      })
      const reloaded = roundTripThroughCrdt(saved)
      expect(reloaded.rules[0].actions).toEqual(saved.rules[0].actions)
      unmount()
    }
  })

  it('4c. [#Status : string] -> [AND : boolean]: offers is_empty, is, contains, and splices cleanly with 0 WASM errors', async () => {
    const initial: RulesDraft = {
      id: 'wire-str-bool',
      name: 'Empty status check',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value:
                '<expression v="1">&quot;Missing status&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )

    const statusCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Status'))
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    if (!statusCard) throw new Error('expected #Status card')
    const directHit = container.querySelector<SVGPathElement>(
      `[data-edge-hit-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directHit) {
      throw new Error('expected hit path for Trigger -> Set wire')
    }
    await fireEvent.pointerDown(directHit, { button: 0, pointerType: 'mouse' })
    const directDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directDisconnect) {
      throw new Error('expected disconnect button for Trigger -> Set wire')
    }
    await fireEvent.click(directDisconnect)
    await clickPort(container, nodeIdOf(gateCard), 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    const statusOut = statusCard.querySelector<HTMLButtonElement>(
      '[data-port-side="out"][data-port-id="out"]',
    )
    const gateIn = gateCard.querySelector<HTMLButtonElement>(
      '[data-port-id="in:add"]',
    )
    if (!statusOut || !gateIn) throw new Error('expected ports')

    await fireEvent.click(statusOut)
    await fireEvent.click(gateIn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_empty"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_set"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:eq"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:contains"]'),
    ).not.toBeNull()
    const isEmptyBtn = spliceDialog.querySelector<HTMLButtonElement>(
      '[data-step-id="cond:is_empty"]',
    )
    if (!isEmptyBtn) throw new Error('expected cond:is_empty button')
    await fireEvent.click(isEmptyBtn)
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, nodeIdOf(condCard), 'in', 'gate')
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(flattenConditionExprToXml(saved.rules[0].if[0])).toContain(
      '.is_empty()',
    )
  })

  it('4d. [#Expenses : []row] -> [Set #Total : float] (real Stage 3 CRDT table): offers numeric Column Aggregates (sum/avg/min/max/count), excludes is_empty/join/Filter Rows, and splices cleanly', async () => {
    const crdtProbe = newSeededCrdt()
    try {
      const probeDraft: RulesDraft = {
        id: 'probe-table',
        name: 'Probe',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_TOTAL },
                value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.sum()</expression>`,
              },
            ],
          },
        ],
      }
      const handles = JSON.parse(
        crdtProbe.automationHandles(
          JSON.stringify(automationFromRulesDraft(probeDraft)),
          DOC,
          DOC,
        ),
      ) as Record<string, AutomationHandle>
      expect(handles[vBlock(TABLE_EXPENSES)]).toMatchObject({
        kind: 'list',
        block: TABLE_EXPENSES,
        in_page: true,
        source: { kind: 'table' },
      })
    } finally {
      crdtProbe.free()
    }
    const initial: RulesDraft = {
      id: 'wire-expenses-total',
      name: 'Total expenses',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TOTAL },
              value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const dataEdgePath = container.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="data"][data-to-node="${setActId}"]`,
    )
    const dataEdgeHit = dataEdgePath?.dataset.edgeId
      ? container.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(dataEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!dataEdgeHit) {
      throw new Error('expected [#Expenses -> Set #Total] wire hit path')
    }
    await fireEvent.pointerDown(dataEdgeHit, { button: 0, pointerType: 'mouse' })
    const dataPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${setActId}"]`,
    )
    if (!dataPlusBtn) {
      throw new Error('expected + button on [#Expenses -> Set #Total] wire')
    }
    await fireEvent.click(dataPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Sum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Average of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Minimum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Maximum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Count/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Join/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Filter Rows/i }),
    ).toBeNull()
    await fireEvent.click(
      within(spliceDialog).getByRole('button', { name: /Sum of #Amount/i }),
    )
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(saved.rules[0].actions[0]).toMatchObject({
      kind: 'let',
      value: expect.stringContaining(`.sum()`),
    })
    expect(saved.rules[0].actions[1]).toMatchObject({
      kind: 'set',
    })
    expect(roundTripThroughCrdt(saved).rules[0].actions).toEqual(
      saved.rules[0].actions,
    )
  })

  it('4e. [#Expenses : []row] -> [For-Each : []row]: offers Filter Rows, excludes is_empty, sum, join, AND invalid scalar column lists', async () => {
    const initial: RulesDraft = {
      id: 'wire-expenses-foreach',
      name: 'Approve expenses',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
              item: 'row',
              actions: [
                {
                  kind: 'set',
                  target: { item: { column: COL_APPROVED } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const mapId = nodeIdOf(firstNodeEl(container, '.flow-node-map-card'))
    const mapEdgePath = container.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="data"][data-to-node="${mapId}"][data-to-port="list"]`,
    )
    const mapEdgeHit = mapEdgePath?.dataset.edgeId
      ? container.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(mapEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!mapEdgeHit) {
      throw new Error('expected [#Expenses -> Map List] wire hit path')
    }
    await fireEvent.pointerDown(mapEdgeHit, { button: 0, pointerType: 'mouse' })
    const dataPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${mapId}"][data-to-port="list"]`,
    )
    if (!dataPlusBtn) {
      throw new Error('expected + button on [#Expenses -> Map List] wire')
    }
    await fireEvent.click(dataPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Filter List/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Sum/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Join/i }),
    ).toBeNull()
  })

  it('4f. [Compare : boolean] -> [Set Value : gate]: offers AND / OR / NOT Logic Gates only, excludes non-boolean transforms, and splices cleanly', async () => {
    const initial: RulesDraft = {
      id: 'wire-bool-gate',
      name: 'Guarded action',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Closed&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Still open&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const boolEdgePath = container.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="bool"][data-to-node="${setActId}"][data-to-port="gate"]`,
    )
    const boolEdgeHit = boolEdgePath?.dataset.edgeId
      ? container.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(boolEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!boolEdgeHit) {
      throw new Error('expected [Compare -> Set Value:gate] wire hit path')
    }
    await fireEvent.pointerDown(boolEdgeHit, { button: 0, pointerType: 'mouse' })
    const boolPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${setActId}"][data-to-port="gate"]`,
    )
    if (!boolPlusBtn) {
      throw new Error('expected + button on [Compare -> Set Value:gate] wire')
    }
    await fireEvent.click(boolPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Match All \(AND\)/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Match Any \(OR\)/i }),
    ).toBeInTheDocument()
    const notBtn = within(spliceDialog).getByRole('button', {
      name: /NOT \(Invert\)/i,
    })
    expect(notBtn).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Math/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Map List/i }),
    ).toBeInTheDocument()
    await fireEvent.click(notBtn)
    expect(
      container.querySelector('[data-category="logic_gate"]'),
    ).not.toBeNull()
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(
      flattenConditionExprToXml(onsave.mock.calls[0][0].rules[0].if[0]),
    ).toContain('!(')
  })
})

