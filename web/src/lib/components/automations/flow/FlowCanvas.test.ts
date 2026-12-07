import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import {
  addLane,
  addNodeToLane,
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
  const cond = addNodeToLane(graph, 0, 'condition', { values: VALUES })
  if (cond) graph = cond.graph
  const agg = addNodeToLane(graph, 0, 'column_aggregate', { values: VALUES })
  if (agg) graph = agg.graph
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
  const lane2 = addLane(graph, VALUES)
  if (lane2) graph = lane2.graph
  return graph
}

describe('FlowCanvas', () => {
  // FR-AUTO-229, FR-AUTO-230, FR-AUTO-169
  it('renders nodes, wires, read-only removed loop indicator, and prevents invalid steps in palette', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph)
    const onaddstep = vi.fn()

    render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: graph.lanes[0].triggerNodeId,
      canEdit: true,
      onselect: vi.fn(),
      onaddstep,
      onremovenode: vi.fn(),
      onaddlane: vi.fn(),
      onmovelane: vi.fn(),
      onremovelane: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    // Renders rule lanes and read-only badge on removed() For-Each container
    expect(screen.getByRole('row', { name: 'Rule 1' })).toBeInTheDocument()
    expect(screen.getByRole('row', { name: 'Rule 2' })).toBeInTheDocument()
    expect(screen.getByText('Read-only items')).toBeInTheDocument()

    // Rule 1 has a value-change trigger -> Plugin Call must be disabled in palette (FR-AUTO-133)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    const dialog = screen.getByRole('dialog', { name: 'Add step' })
    const pluginBtn = within(dialog).getByRole('button', {
      name: /Plugin Call/,
    })
    expect(pluginBtn).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(pluginBtn)
    expect(onaddstep).not.toHaveBeenCalled()

    // Search filters to Set Value and allows adding
    await fireEvent.input(
      within(dialog).getByRole('searchbox', { name: 'Search steps' }),
      {
        target: { value: 'Set Value' },
      },
    )
    await fireEvent.click(
      within(dialog).getByRole('button', { name: /Set Value/ }),
    )
    expect(onaddstep).toHaveBeenCalledWith({ laneIndex: 0 }, 'set')

    // Inside For-Each container -> nested For Each must be disabled by construction
    await fireEvent.click(
      screen.getByRole('button', { name: /Add step inside Each item/ }),
    )
    const innerDialog = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(innerDialog).getByRole('button', { name: /For Each Loop/ }),
    ).toHaveAttribute('aria-disabled', 'true')
  })

  // FR-AUTO-234, FR-AUTO-194, FR-AUTO-231
  it('supports roving-tabindex spatial arrow navigation, rule reorder buttons, zoom, tidy, and node dragging', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph)
    const onselect = vi.fn()
    const onmovelane = vi.fn()
    const onmovenode = vi.fn()
    const ontidy = vi.fn()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: graph.lanes[0].triggerNodeId,
      canEdit: true,
      onselect,
      onaddstep: vi.fn(),
      onremovenode: vi.fn(),
      onaddlane: vi.fn(),
      onmovelane,
      onremovelane: vi.fn(),
      onmovenode,
      ontidy,
    })

    // Single tab stop on the active trigger node, ArrowRight moves focus to Condition card
    const triggerCell = container.querySelector<HTMLElement>(
      `[data-node-id="${graph.lanes[0].triggerNodeId}"]`,
    )
    const condCell = container.querySelector<HTMLElement>(
      `[data-node-id="${graph.lanes[0].conditionNodeIds[0]}"]`,
    )
    expect(triggerCell).toHaveAttribute('tabindex', '0')
    expect(condCell).toHaveAttribute('tabindex', '-1')
    if (!triggerCell || !condCell)
      throw new Error('expected trigger and condition cells')

    triggerCell.focus()
    await fireEvent.keyDown(triggerCell, { key: 'ArrowRight' })
    expect(condCell).toHaveAttribute('tabindex', '0')
    await fireEvent.keyDown(condCell, { key: 'Enter' })
    expect(onselect).toHaveBeenCalledWith(graph.lanes[0].conditionNodeIds[0])

    // Explicit Move Rule Down button (FR-AUTO-194)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Move Rule 1 down' }),
    )
    expect(onmovelane).toHaveBeenCalledWith(0, 1)

    // Floating toolbar: Zoom in + Tidy
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas controls' })
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Zoom in' }),
    )
    expect(within(toolbar).getByText('110%')).toBeInTheDocument()
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Tidy flow layout' }),
    )
    expect(ontidy).toHaveBeenCalledOnce()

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
    expect(onmovenode).toHaveBeenCalled()

    // Inner For-Each body cards cannot be dragged out of their container
    onmovenode.mockClear()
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
    expect(onmovenode).not.toHaveBeenCalled()
  })

  // FR-AUTO-235: remote pointers, multi-collaborator selections alongside error badges,
  // Follow banner + Stop following + automatic unfollow on manual pan/zoom/Fit/Tidy.
  it('renders remote pointers & multi-collaborator selections without hiding errors, publishes pointer/view, and cancels follow on manual motion', async () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph)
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
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      onremovenode: vi.fn(),
      onaddlane: vi.fn(),
      onmovelane: vi.fn(),
      onremovelane: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
      onpointer,
      onview,
      onstopfollow,
    })

    // Remote pointer is rendered inside the world transform and hidden from AT
    const pointerEl = container.querySelector('[data-flow-pointer="Alice"]')
    expect(pointerEl).toBeInTheDocument()
    expect(pointerEl).toHaveAttribute('aria-hidden', 'true')

    // Multiple remote collaborators on the trigger card + error badge still visible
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

    // For-Each container also highlights remote selection
    const loopEl = container.querySelector<HTMLElement>(
      `[data-node-id="${loopId}"]`,
    )
    expect(loopEl).toHaveClass('remote-selected')
    expect(
      loopEl?.querySelector('[data-flow-remote-selection="Alice"]'),
    ).toBeInTheDocument()

    // Following banner & colored shell border + explicit Stop following button
    expect(container.querySelector('.flow-canvas-shell')).toHaveClass(
      'following',
    )
    expect(screen.getByRole('status')).toHaveTextContent('Following Alice')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Stop following Alice' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(1)

    // Manual Zoom, Wheel, Fit, and Tidy also trigger onstopfollow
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
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      onremovenode: vi.fn(),
      onaddlane: vi.fn(),
      onmovelane: vi.fn(),
      onremovelane: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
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

    // Local pointer move publishes coordinates, pointer leave clears them
    await fireEvent.pointerMove(surface, { clientX: 150, clientY: 90 })
    expect(onpointer).toHaveBeenCalledWith(
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    await fireEvent.pointerLeave(surface)
    expect(onpointer).toHaveBeenLastCalledWith(null)

    // Local view was published and clears on unmount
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

  // FR-AUTO-231: port rings and SVG edge endpoints share exact layout portY
  // anchors across regular cards, For-Each loop headers, and data wires.
  it('anchors regular card ports, For-Each header ports, and SVG markers to shared flowLayout portY', () => {
    const graph = buildSampleGraph()
    const layout = computeFlowLayout(graph)

    // Every laid-out edge must anchor to exact (x + width, y + portY) -> (x, y + portY)
    for (const laid of layout.edges) {
      const fromRect = layout.nodes[laid.edge.fromNodeId]
      const toRect = layout.nodes[laid.edge.toNodeId]
      expect(fromRect).toBeDefined()
      expect(toRect).toBeDefined()
      expect(laid.from.x).toBeCloseTo(fromRect.x + fromRect.width, 1)
      expect(laid.from.y).toBeCloseTo(fromRect.y + fromRect.portY, 1)
      expect(laid.to.x).toBeCloseTo(toRect.x, 1)
      expect(laid.to.y).toBeCloseTo(toRect.y + toRect.portY, 1)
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
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      onremovenode: vi.fn(),
      onaddlane: vi.fn(),
      onmovelane: vi.fn(),
      onremovelane: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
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

    // Execution arrow markers use userSpaceOnUse so tip lands cleanly on the port ring edge
    const execMarkers = [
      ...container.querySelectorAll<SVGMarkerElement>(
        'marker[id$="-arrow"], marker[id$="-arrow-active"]',
      ),
    ]
    expect(execMarkers.length).toBe(2)
    for (const marker of execMarkers) {
      expect(marker.getAttribute('markerUnits')).toBe('userSpaceOnUse')
      expect(marker.getAttribute('orient')).toBe('auto')
      expect(marker.getAttribute('refX')).toBe('15')
      expect(marker.getAttribute('refY')).toBe('5')
    }
  })
})
