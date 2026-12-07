import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { scheduleFromTrigger } from '@/lib/models/automations'
import {
  addConditionToLane,
  addNodeToLane,
  addTriggerBranch,
  addValueSourceNode,
  createEmptyFlowGraph,
  updateNode,
} from '@/lib/models/flowGraph'
import {
  computeFlowLayout,
  LOOP_PORT_Y,
  NODE_PORT_Y,
} from '@/lib/models/flowLayout'
import FlowCanvas from './FlowCanvas.svelte'

const DOC = '11111111-1111-4111-8111-111111111111'
const STATUS_PROP = '22222222-2222-4222-8222-222222222222'
const TITLE_PROP = '22222222-2222-4222-8222-222222222223'
const CONF_PROP = '22222222-2222-4222-8222-222222222224'
const TABLE_BLOCK = '33333333-3333-4333-8333-333333333333'
const AMOUNT_COL = '44444444-4444-4444-8444-444444444444'

const VALUES: ExpressionValues = {
  values: [
    {
      node: 'value',
      attrs: { doc: DOC, property: STATUS_PROP },
      name: 'Status',
      path: ['Properties'],
      type: 'string',
      key: 'prop:status',
    },
    {
      node: 'value',
      attrs: { doc: DOC, property: TITLE_PROP },
      name: 'Title',
      path: ['Properties'],
      type: 'string',
      key: 'prop:title',
    },
    {
      node: 'value',
      attrs: { doc: DOC, property: CONF_PROP },
      name: 'Confidence',
      path: ['Properties'],
      type: 'integer',
      key: 'prop:conf',
    },
    {
      node: 'value',
      attrs: { doc: DOC, block: TABLE_BLOCK },
      name: 'Table: Expenses',
      path: [],
      type: 'table',
      key: 'list:expenses',
    },
  ],
  columns: [
    {
      node: 'column',
      attrs: { id: AMOUNT_COL },
      name: 'Amount',
      path: ['Table: Expenses'],
      type: 'float',
      table: TABLE_BLOCK,
    },
  ],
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
      key: 'prop:title',
      label: 'Title',
      description: 'Title',
      path: ['Properties'],
      name: 'Title',
      handle: { kind: 'property', name: 'Title', type: 'string' },
    },
    {
      key: 'prop:conf',
      label: 'Confidence',
      description: 'Confidence',
      path: ['Properties'],
      name: 'Confidence',
      handle: { kind: 'property', name: 'Confidence', type: 'integer' },
    },
    {
      key: 'list:expenses',
      label: 'Expenses',
      description: 'Expenses',
      path: [],
      name: 'Table: Expenses',
      handle: {
        kind: 'list',
        block: TABLE_BLOCK,
        fields: { amount: { name: 'Amount', type: 'float' } },
        source: {
          kind: 'table',
          label: 'Expenses',
          block: TABLE_BLOCK,
          fields: { amount: 'Amount' },
          columns: { amount: AMOUNT_COL },
        },
      },
    },
  ],
}

const CATALOG: PluginCatalog = {
  plugins: [
    {
      alias: 'slack',
      name: 'Slack',
      functions: [
        {
          name: 'post',
          wit_name: 'post',
          kind: 'command',
          params: [{ name: 'text', type: { type: 'string' } }],
          returns: { type: 'boolean' },
        },
      ],
    },
  ],
}

function buildSampleGraph() {
  let graph = createEmptyFlowGraph('a1', 'rules')
  // Add a value-change trigger on Status
  graph = updateNode(
    graph,
    graph.lanes[0].triggerNodeId,
    (node) =>
      node.kind === 'trigger'
        ? {
            ...node,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: STATUS_PROP },
                event: 'changed',
              },
            ],
          }
        : node,
    VALUES,
  )
  const c1 = addConditionToLane(graph, 0, {
    row: {
      kind: 'compare',
      id: 'c1',
      left: {
        kind: 'ref',
        ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      },
      operator: 'eq',
      right: { kind: 'literal', valueType: 'string', value: 'Ready' },
    },
    values: VALUES,
  })
  if (c1) graph = c1.graph
  const c2 = addConditionToLane(graph, 0, {
    row: {
      kind: 'compare',
      id: 'c2',
      left: {
        kind: 'ref',
        ref: { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      },
      operator: 'gte',
      right: { kind: 'literal', valueType: 'integer', value: 50 },
    },
    values: VALUES,
  })
  if (c2) graph = c2.graph

  const loop = addNodeToLane(graph, 0, 'for_each', { values: VALUES })
  if (loop) {
    graph = updateNode(
      loop.graph,
      loop.nodeId,
      (node) =>
        node.kind === 'for_each'
          ? {
              ...node,
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: TABLE_BLOCK },
                  of: 'removed',
                },
              },
            }
          : node,
      VALUES,
    )
    const inner = addNodeToLane(graph, 0, 'set', {
      parentLoopId: loop.nodeId,
      values: VALUES,
    })
    if (inner) graph = inner.graph
  }
  const branch2 = addTriggerBranch(graph, VALUES)
  if (branch2) graph = branch2.graph
  return graph
}

function defaultHandlers() {
  return {
    onselect: vi.fn(),
    onaddstep: vi.fn(),
    onaddtrigger: vi.fn(),
    oninsertstep: vi.fn(),
    onconnectports: vi.fn(),
    ondisconnectedge: vi.fn(),
    onremovenode: vi.fn(),
    onmovenode: vi.fn(),
    ontidy: vi.fn(),
  }
}

describe('FlowCanvas', () => {
  // FR-AUTO-229, FR-AUTO-230, FR-AUTO-169: Value Source cards, atomic Conditions,
  // AND/OR Logic Gate, read-only removed loop badge, ZERO "Rule 1" UI chrome,
  // and palette invalid-step prevention.
  it('renders Value, Condition, Logic Gate, and Loop nodes with zero Rule 1/2 chrome and prevents invalid steps in palette', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: graph.lanes[0].triggerNodeId,
      canEdit: true,
      ...handlers,
    })

    // Zero "Rule 1" / "Rule 2" / "Add rule" / "Move rule" strings anywhere in the rendered canvas
    expect(container.querySelector('.flow-lane-band')).toBeNull()
    expect(container.textContent).not.toMatch(
      /Rule 1|Rule 2|Add rule|Move rule/i,
    )

    // Renders far-left Value Source cards, atomic Conditions, AND Logic Gate, and read-only removed() loop
    expect(
      container.querySelectorAll('[data-category="value_source"]').length,
    ).toBeGreaterThanOrEqual(2)
    expect(
      container.querySelectorAll('[data-category="condition"]').length,
    ).toBe(2)
    expect(
      container.querySelectorAll('[data-category="logic_gate"]').length,
    ).toBe(1)
    expect(screen.getByText('Match All')).toBeInTheDocument()
    expect(screen.getByText('Read-only items')).toBeInTheDocument()

    // Branch 1 has a value-change trigger -> Plugin Call must be disabled in palette (FR-AUTO-133)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to branch 1' }),
    )
    const dialog = screen.getByRole('dialog', { name: 'Add step' })
    const pluginBtn = within(dialog).getByRole('button', {
      name: /Plugin Call/,
    })
    expect(pluginBtn).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(pluginBtn)
    expect(handlers.onaddstep).not.toHaveBeenCalled()

    // Search filters to Set Value and allows adding
    await fireEvent.input(
      within(dialog).getByRole('searchbox', { name: 'Search steps' }),
      { target: { value: 'Set Value' } },
    )
    await fireEvent.click(
      within(dialog).getByRole('button', { name: /Set Value/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({ laneIndex: 0 }, 'set')

    // Inside For-Each container -> nested For Each must be disabled by construction
    await fireEvent.click(
      screen.getByRole('button', { name: /Add step inside Each item/ }),
    )
    const innerDialog = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(innerDialog).getByRole('button', { name: /For Each Loop/ }),
    ).toHaveAttribute('aria-disabled', 'true')
  })

  // FR-AUTO-229, FR-AUTO-234, FR-AUTO-231: Floating bottom Block Add Bar,
  // roving-tabindex spatial navigation, zoom, tidy, and node dragging.
  it('supports roving-tabindex spatial navigation, floating Block Add Bar, zoom, tidy, and node dragging', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: graph.lanes[0].triggerNodeId,
      canEdit: true,
      ...handlers,
    })

    // Single tab stop on active trigger node, ArrowDown/ArrowRight moves spatially
    const triggerCell = container.querySelector<HTMLElement>(
      `[data-node-id="${graph.lanes[0].triggerNodeId}"]`,
    )
    expect(triggerCell).toHaveAttribute('tabindex', '0')
    if (!triggerCell) throw new Error('expected trigger cell')

    triggerCell.focus()
    await fireEvent.keyDown(triggerCell, { key: 'ArrowRight' })
    const movedCell = container.querySelector<HTMLElement>(
      '[role="gridcell"][tabindex="0"]',
    )
    expect(movedCell).not.toBeNull()
    expect(movedCell).not.toBe(triggerCell)
    if (movedCell) {
      await fireEvent.keyDown(movedCell, { key: 'Enter' })
      expect(handlers.onselect).toHaveBeenCalledWith(movedCell.dataset.nodeId)
    }

    // Floating Block Add Bar buttons
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Trigger' }),
    )
    expect(handlers.onaddtrigger).toHaveBeenCalledOnce()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { laneIndex: 0 },
      'value_source',
    )
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { laneIndex: 0 },
      'condition',
    )
    await fireEvent.click(
      within(blockBar).getByRole('button', {
        name: 'Add Logic Gate (AND / OR)',
      }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { laneIndex: 0 },
      'logic_gate',
    )

    // Floating Canvas Controls toolbar: Zoom in + Tidy
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas controls' })
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Zoom in' }),
    )
    expect(within(toolbar).getByText('110%')).toBeInTheDocument()
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Tidy flow layout' }),
    )
    expect(handlers.ontidy).toHaveBeenCalledOnce()

    // Dragging a node card header updates persisted manual coordinates (FR-AUTO-231)
    const header = triggerCell.querySelector<HTMLElement>('.flow-node-header')
    if (!header) throw new Error('expected node header')
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    await fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      clientX: 160,
      clientY: 140,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 1,
      clientX: 160,
      clientY: 140,
    })
    expect(handlers.onmovenode).toHaveBeenCalled()

    // Inner For-Each body cards cannot be dragged out of their container
    handlers.onmovenode.mockClear()
    const loopNode = graph.nodes[graph.lanes[0].actionNodeIds[0]]
    const innerId = loopNode?.kind === 'for_each' ? loopNode.bodyNodeIds[0] : ''
    const innerCell = container.querySelector<HTMLElement>(
      `[data-node-id="${innerId}"]`,
    )
    const innerHeader =
      innerCell?.querySelector<HTMLElement>('.flow-node-header')
    if (!innerHeader) throw new Error('expected inner loop card header')
    expect(innerHeader).not.toHaveClass('draggable')
    expect(header).toHaveClass('draggable')
    await fireEvent.pointerDown(innerHeader, {
      button: 0,
      pointerId: 2,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 2,
      clientX: 180,
      clientY: 180,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 2,
      clientX: 180,
      clientY: 180,
    })
    expect(handlers.onmovenode).not.toHaveBeenCalled()
  })

  // FR-AUTO-236, FR-AUTO-234: Interactive port wiring (click/keyboard + incompatible rejection)
  // and bidirectional type-constrained '+' wire insertion & disconnect.
  it('supports port connection with compatibility highlighting, rejects incompatible ports cleanly, and splices steps on wires', async () => {
    let graph = createEmptyFlowGraph('wire-test', 'rules')
    const setRes = addNodeToLane(graph, 0, 'set', { values: VALUES })
    if (!setRes) throw new Error('expected set')
    graph = updateNode(
      setRes.graph,
      setRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: TITLE_PROP },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: STATUS_PROP },
                },
              },
            }
          : n,
      VALUES,
    )
    // Add an extra integer Value Source (#Confidence) to test incompatible drop on #Title (string)
    const confVal = addValueSourceNode(
      graph,
      0,
      { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      { values: VALUES },
    )
    if (!confVal) throw new Error('expected confidence value')
    graph = confVal.graph
    // Add an empty Condition node so #Confidence -> Condition.left IS compatible
    const condRes = addConditionToLane(graph, 0, { values: VALUES })
    if (!condRes) throw new Error('expected condition')
    graph = condRes.graph

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: null,
      canEdit: true,
      ...handlers,
    })

    // 1. Clicking '+' on [#Status : string] -> [Set #Title : string] wire shows ONLY string->string transforms (NO is_empty!)
    const dataEdge = graph.edges.find(
      (e) => e.kind === 'data' && e.toNodeId === setRes.nodeId,
    )
    if (!dataEdge) throw new Error('expected data edge to Set')
    const spliceBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-id="${CSS.escape(dataEdge.id)}"]`,
    )
    if (!spliceBtn) throw new Error('expected + splice button on data edge')
    await fireEvent.click(spliceBtn)
    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Trim/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Length/i }),
    ).toBeNull()
    await fireEvent.click(
      within(spliceDialog).getByRole('button', { name: /Trim/i }),
    )
    expect(handlers.oninsertstep).toHaveBeenCalledWith(
      dataEdge.id,
      expect.objectContaining({ id: 'str:trim', kind: 'string_op' }),
    )

    // 2. Clicking disconnect on the data edge calls ondisconnectedge
    const disconnectBtn = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id="${CSS.escape(dataEdge.id)}"]`,
    )
    if (!disconnectBtn) throw new Error('expected disconnect button')
    await fireEvent.click(disconnectBtn)
    expect(handlers.ondisconnectedge).toHaveBeenCalledWith(dataEdge.id)

    // 3. Click-to-connect from #Confidence (integer) highlights compatible Condition.left and rejects incompatible Set #Title.value
    const confOutPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(confVal.nodeId)}"][data-port-side="out"]`,
    )
    const setValuePort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(setRes.nodeId)}"][data-port-id="value"]`,
    )
    const condLeftPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(condRes.nodeId)}"][data-port-id="left"]`,
    )
    if (!confOutPort || !setValuePort || !condLeftPort) {
      throw new Error('expected magnetic port buttons')
    }
    await fireEvent.click(confOutPort)
    expect(condLeftPort).toHaveClass('port-compatible')
    expect(setValuePort).toHaveClass('port-incompatible')

    // Clicking incompatible port shows rejection reason without mutating
    await fireEvent.click(setValuePort)
    expect(handlers.onconnectports).not.toHaveBeenCalled()
    expect(screen.getByText(/Incompatible types/i)).toBeInTheDocument()

    // Clicking compatible Condition.left calls onconnectports
    await fireEvent.click(condLeftPort)
    expect(handlers.onconnectports).toHaveBeenCalledWith(
      confVal.nodeId,
      'out',
      condRes.nodeId,
      'left',
    )
  })

  // FR-AUTO-235: remote pointers, multi-collaborator selections alongside error badges,
  // Follow banner + Stop following + automatic unfollow on manual pan/zoom/Fit/Tidy.
  it('renders remote pointers & multi-collaborator selections without hiding errors, publishes pointer/view, and cancels follow on manual motion', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const triggerId = graph.lanes[0].triggerNodeId
    const loopId = graph.lanes[0].actionNodeIds[0]
    const onpointer = vi.fn()
    const onview = vi.fn()
    const onstopfollow = vi.fn()

    const { container, unmount } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {
        [triggerId]: [
          { part: 'header', rule: 0, message: 'Trigger needs an event' },
        ],
      },
      collisionNodeIds: new Set<string>(),
      selectedNodeId: null,
      canEdit: true,
      remotePointers: [
        {
          clientId: 101,
          name: 'Alice',
          color: '#1971c2',
          x: 240,
          y: 120,
        },
      ],
      remoteSelections: [
        {
          clientId: 101,
          name: 'Alice',
          color: '#1971c2',
          nodeIds: [triggerId, loopId],
        },
        {
          clientId: 102,
          name: 'Bob',
          color: '#2f9e44',
          nodeIds: [triggerId],
        },
      ],
      followed: {
        clientId: 101,
        name: 'Alice',
        color: '#1971c2',
        x: 320,
        y: 180,
        zoom: 1.25,
      },
      ...defaultHandlers(),
      onpointer,
      onview,
      onstopfollow,
    })

    const pointerEl = container.querySelector('[data-flow-pointer="Alice"]')
    expect(pointerEl).toBeInTheDocument()
    expect(pointerEl).toHaveAttribute('aria-hidden', 'true')

    const triggerCard = container.querySelector<HTMLElement>(
      `[data-node-id="${triggerId}"]`,
    )
    if (!triggerCard) throw new Error('expected trigger card')
    expect(triggerCard).toHaveClass('has-error')
    expect(triggerCard).toHaveClass('remote-selected')
    expect(triggerCard.querySelectorAll('.flow-remote-ring').length).toBe(2)
    expect(
      triggerCard.querySelector('[data-flow-remote-selection="Alice"]'),
    ).toBeInTheDocument()
    expect(
      triggerCard.querySelector('[data-flow-remote-selection="Bob"]'),
    ).toBeInTheDocument()
    expect(within(triggerCard).getByText('1 issue')).toBeInTheDocument()

    const loopEl = container.querySelector<HTMLElement>(
      `[data-node-id="${loopId}"]`,
    )
    expect(loopEl).toHaveClass('remote-selected')
    expect(
      loopEl?.querySelector('[data-flow-remote-selection="Alice"]'),
    ).toBeInTheDocument()

    expect(container.querySelector('.flow-canvas-shell')).toHaveClass(
      'following',
    )
    expect(screen.getByText('Following Alice')).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Stop following Alice' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(1)

    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    await fireEvent.wheel(surface, { deltaX: 20, deltaY: 10 })
    expect(onstopfollow).toHaveBeenCalledTimes(2)

    const toolbar = screen.getByRole('toolbar', { name: 'Canvas controls' })
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Zoom in' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(3)
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Fit flow to view' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(4)
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Tidy flow layout' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(5)

    // Arrow-key spatial navigation panning to an off-screen node also cancels Follow
    const farFollowed = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: triggerId,
      canEdit: true,
      followed: {
        clientId: 101,
        name: 'Alice',
        color: '#1971c2',
        x: 6000,
        y: 6000,
        zoom: 1,
      },
      ...defaultHandlers(),
      onstopfollow,
    })
    const farTrigger = farFollowed.container.querySelector<HTMLElement>(
      `[data-node-id="${triggerId}"]`,
    )
    if (!farTrigger) throw new Error('expected trigger card')
    farTrigger.focus()
    await fireEvent.keyDown(farTrigger, { key: 'ArrowRight' })
    expect(onstopfollow).toHaveBeenCalledTimes(6)
    farFollowed.unmount()

    await fireEvent.pointerMove(surface, { clientX: 150, clientY: 90 })
    expect(onpointer).toHaveBeenCalledWith(
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    await fireEvent.pointerLeave(surface)
    expect(onpointer).toHaveBeenLastCalledWith(null)

    expect(onview).toHaveBeenCalledWith(
      expect.objectContaining({
        x: expect.any(Number),
        y: expect.any(Number),
        zoom: expect.any(Number),
      }),
    )
    unmount()
    expect(onpointer).toHaveBeenLastCalledWith(null)
    expect(onview).toHaveBeenLastCalledWith(null)
  })

  // FR-AUTO-231: multi-port dots and SVG edge endpoints share exact layout port.offsetY
  // anchors across Value Source, Condition, Logic Gate, For-Each, and Action cards.
  it('anchors multi-port dots and SVG markers to shared flowLayout port.offsetY', () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)

    for (const laid of layout.edges) {
      const fromRect = layout.nodes[laid.edge.fromNodeId]
      const toRect = layout.nodes[laid.edge.toNodeId]
      expect(fromRect).toBeDefined()
      expect(toRect).toBeDefined()
      const fromPort = fromRect.ports.find(
        (p) => p.side === 'out' && p.id === laid.fromPortId,
      )
      const toPort = toRect.ports.find(
        (p) => p.side === 'in' && p.id === laid.toPortId,
      )
      expect(fromPort).toBeDefined()
      expect(toPort).toBeDefined()
      expect(laid.from.x).toBeCloseTo(fromRect.x + fromRect.width, 1)
      expect(laid.from.y).toBeCloseTo(
        fromRect.y + (fromPort?.offsetY ?? fromRect.portY),
        1,
      )
      expect(laid.to.x).toBeCloseTo(toRect.x, 1)
      expect(laid.to.y).toBeCloseTo(
        toRect.y + (toPort?.offsetY ?? toRect.portY),
        1,
      )
    }

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: graph.lanes[0].triggerNodeId,
      canEdit: true,
      ...defaultHandlers(),
    })

    const triggerEl = container.querySelector<HTMLElement>(
      `[data-node-id="${graph.lanes[0].triggerNodeId}"]`,
    )
    const loopEl = container.querySelector<HTMLElement>(
      `[data-node-id="${graph.lanes[0].actionNodeIds[0]}"]`,
    )
    expect(triggerEl?.style.getPropertyValue('--flow-port-y')).toBe(
      `${NODE_PORT_Y}px`,
    )
    expect(loopEl?.style.getPropertyValue('--flow-port-y')).toBe(
      `${LOOP_PORT_Y}px`,
    )

    // All 6 SVG arrow markers (exec, bool, data × default/active) use userSpaceOnUse
    const markers = [...container.querySelectorAll<SVGMarkerElement>('marker')]
    expect(markers.length).toBe(6)
    for (const marker of markers) {
      expect(marker.getAttribute('markerUnits')).toBe('userSpaceOnUse')
      expect(marker.getAttribute('orient')).toBe('auto')
      expect(marker.getAttribute('refX')).toBe('15')
      expect(marker.getAttribute('refY')).toBe('5')
    }
  })

  // FR-AUTO-236: wiring a data output directly into a Logic Gate opens a bidirectional
  // type-checked Condition bridge palette (numeric excludes is_empty, string includes it),
  // and reloaded preset schedules keep their cron expression visible on the Trigger card.
  it('offers bidirectional data->bool bridge insertion and displays cron expression on preset schedules', async () => {
    let graph = createEmptyFlowGraph('bridge-cron')
    const trigId = graph.lanes[0].triggerNodeId
    graph = updateNode(
      graph,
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
                    cron: '0 9 * * 1-5',
                    time_zone: 'Europe/Berlin',
                  }),
                },
              ],
            }
          : n,
      VALUES,
      CATALOG,
    )
    const confRes = addValueSourceNode(
      graph,
      0,
      { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      { values: VALUES, catalog: CATALOG },
    )
    if (!confRes) throw new Error('expected #Confidence value source')
    graph = confRes.graph
    const statusRes = addValueSourceNode(
      graph,
      0,
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      { values: VALUES, catalog: CATALOG },
    )
    if (!statusRes) throw new Error('expected #Status value source')
    graph = statusRes.graph
    const gateRes = addNodeToLane(graph, 0, 'logic_gate', {
      values: VALUES,
      catalog: CATALOG,
    })
    if (!gateRes) throw new Error('expected AND logic gate')
    graph = gateRes.graph
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const oninsertbridge = vi.fn()
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: trigId,
      canEdit: true,
      ...handlers,
      oninsertbridge,
    })

    // Reloaded weekday schedule displays both human description and cron badge
    const trigText =
      container.querySelector(`[data-node-id="${trigId}"]`)?.textContent ?? ''
    expect(trigText).toContain('weekdays at 09:00')
    expect(trigText).toContain('0 9 * * 1-5')

    // Numeric #Confidence -> AND in:add highlights compatible, excludes is_empty, bridges on >=
    const confOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(confRes.nodeId)}"][data-port-side="out"]`,
    )
    const gateInAdd = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(gateRes.nodeId)}"][data-port-id="in:add"]`,
    )
    if (!confOut || !gateInAdd) throw new Error('expected bridge ports')
    await fireEvent.click(confOut)
    expect(gateInAdd).toHaveClass('port-compatible')
    await fireEvent.click(gateInAdd)

    const numDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(numDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    const gteBtn = within(numDialog).getByRole('button', {
      name: /Condition: is at least/i,
    })
    await fireEvent.click(gteBtn)
    expect(oninsertbridge).toHaveBeenCalledWith(
      confRes.nodeId,
      gateRes.nodeId,
      'gte',
    )

    // Text #Status -> AND in:add includes is empty
    const statusOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(statusRes.nodeId)}"][data-port-side="out"]`,
    )
    if (!statusOut) throw new Error('expected #Status out port')
    await fireEvent.click(statusOut)
    await fireEvent.click(gateInAdd)
    const textDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(textDialog).getByRole('button', { name: /Condition: is empty/i }),
    ).toBeInTheDocument()
  })
})
