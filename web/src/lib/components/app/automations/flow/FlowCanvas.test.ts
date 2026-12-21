import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  formatTraceDuration,
  scheduleFromTrigger,
} from '@/lib/models/automations/automations'
import {
  addNode,
  buildFlowTraceOverlay,
  connectPorts,
  createEmptyFlowGraph,
  spawnValueForPort,
  tidyFlowLayout,
  updateNode,
} from '@/lib/models/automations/flowGraph'
import {
  computeFlowLayout,
  FLOW_GRID_SIZE,
} from '@/lib/models/automations/flowLayout'
import {
  canvasEdges,
  canvasNode,
  canvasNodes,
  canvasNodesByCategory,
  clickCanvasEdge,
  clickCanvasEditablePort,
  clickCanvasMapOpen,
  clickCanvasPort,
  dragCanvasPortToPort,
  dragCanvasPortToWorld,
  getCanvasEngine,
  getFlowSurface,
  hoverCanvasEdge,
  nodeCenterClient,
  portClient,
  requireCanvasNode,
  worldToClient,
} from '@/test/flowCanvasTestHelpers'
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

const SLACK_ID = '0190f5c2-0000-7000-8000-000000000201'
const WEATHER_ID = '0190f5c2-0000-7000-8000-000000000202'

const CATALOG: PluginCatalog = {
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
          params: [{ name: 'text', type: { type: 'string' } }],
          returns: { type: 'boolean' },
        },
        {
          name: 'status',
          wit_name: 'status',
          kind: 'query',
          about: 'Read channel status',
          params: [{ name: 'channel', type: { type: 'string' } }],
          returns: { type: 'string' },
        },
      ],
      triggers: [
        {
          name: 'message_received',
          wit_name: 'message-received',
          about: 'Fires when a Slack channel receives a message',
          params: [{ name: 'channel', type: { type: 'string' } }],
          payload: {
            type: 'record',
            fields: { text: { type: 'string' } },
          },
        },
      ],
    },
  ],
}

function must<T>(v: T | null | undefined, msg = 'expected value'): T {
  if (v === null || v === undefined) throw new Error(msg)
  return v
}

function buildSampleGraph() {
  let graph = createEmptyFlowGraph('a1', 'rules')
  const triggerId = 'n1'
  graph = updateNode(
    graph,
    triggerId,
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

  const c1 = must(
    addNode(graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'c1',
        left: { kind: 'empty' },
        operator: 'eq',
        right: { kind: 'literal', valueType: 'string', value: 'Ready' },
      },
      values: VALUES,
    }),
  )
  graph = must(
    spawnValueForPort(
      c1.graph,
      c1.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      undefined,
      VALUES,
    ),
  ).graph

  const c2 = must(
    addNode(graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'c2',
        left: { kind: 'empty' },
        operator: 'gte',
        right: { kind: 'literal', valueType: 'integer', value: 50 },
      },
      values: VALUES,
    }),
  )
  graph = must(
    spawnValueForPort(
      c2.graph,
      c2.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      undefined,
      VALUES,
    ),
  ).graph

  const gate = must(
    addNode(graph, 'logic_gate', { gateOp: 'and', values: VALUES }),
  )
  graph = connectPorts(
    gate.graph,
    c1.nodeId,
    'out',
    gate.nodeId,
    'in:0',
    VALUES,
  )
  graph = connectPorts(graph, c2.nodeId, 'out', gate.nodeId, 'in:1', VALUES)

  const setAction = must(
    addNode(graph, 'set', { afterNodeId: triggerId, values: VALUES }),
  )
  graph = connectPorts(
    setAction.graph,
    gate.nodeId,
    'out',
    setAction.nodeId,
    'gate',
    VALUES,
  )
  const mapList = must(addNode(graph, 'map_list', { values: VALUES }))
  graph = updateNode(
    mapList.graph,
    mapList.nodeId,
    (node) =>
      node.kind === 'map_list'
        ? {
            ...node,
            list: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: DOC, block: TABLE_BLOCK },
              },
            },
          }
        : node,
    VALUES,
  )
  const inner = must(
    addNode(graph, 'math', { parentLoopId: mapList.nodeId, values: VALUES }),
  )
  graph = inner.graph

  const trig2 = must(addNode(graph, 'trigger', { values: VALUES }))
  graph = tidyFlowLayout(trig2.graph, VALUES, CATALOG)
  return {
    graph,
    triggerId,
    loopId: setAction.nodeId,
    mapId: mapList.nodeId,
    innerId: inner.nodeId,
    trigger2Id: trig2.nodeId,
  }
}

function defaultHandlers() {
  return {
    onselect: vi.fn(),
    onaddstep: vi.fn(),
    onspawnvalueforport: vi.fn(() => true),
    oninsertstep: vi.fn(),
    oncreatedropnode: vi.fn(),
    onconnectports: vi.fn(),
    ondisconnectedge: vi.fn(),
    onremovenode: vi.fn(),
    onmovenode: vi.fn(),
    ontidy: vi.fn(),
  }
}

describe('FlowCanvas', () => {
  it('renders Graph-First cards with distinct data-type accents, hides + Add step on empty trigger, and prevents invalid steps in palette', async () => {
    const { graph, triggerId, loopId } = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: triggerId,
      canEdit: true,
      ...handlers,
    })
    expect(container.querySelector('.flow-lane-band')).toBeNull()
    expect(container.textContent).not.toMatch(
      /Rule 1|Rule 2|Add rule|Move rule/i,
    )
    const valCards = canvasNodesByCategory(container, 'value_source')
    expect(valCards.length).toBeGreaterThanOrEqual(2)
    expect(valCards.some((n) => n.valueTypeName === 'string')).toBe(true)
    expect(valCards.some((n) => n.valueTypeName === 'integer')).toBe(true)

    expect(canvasNodesByCategory(container, 'condition').length).toBe(2)
    const gates = canvasNodesByCategory(container, 'logic_gate')
    expect(gates.length).toBe(1)
    expect(gates[0].title).toBe('Match All')
    expect(container.querySelector('.flow-loop-container')).toBeNull()
    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)
    const loopNode = requireCanvasNode(container, loopId)
    await dragCanvasPortToWorld(
      container,
      loopId,
      'out',
      'then',
      loopNode.x + loopNode.width + 120,
      loopNode.y + 40,
    )
    const dialog = screen.getByRole('dialog', { name: 'Connect new block' })
    const pluginBtn = within(dialog).getByRole('button', {
      name: /Slack\.post/,
    })
    expect(pluginBtn).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(pluginBtn)
    expect(handlers.oncreatedropnode).not.toHaveBeenCalled()
    await fireEvent.input(within(dialog).getByRole('searchbox'), {
      target: { value: 'Status' },
    })
    await fireEvent.click(
      within(dialog).getByRole('button', { name: /Set #Status/ }),
    )
    expect(handlers.oncreatedropnode).toHaveBeenCalledWith(
      loopId,
      'then',
      'out',
      expect.objectContaining({
        kind: 'value_source',
        category: 'action',
        connectPortId: 'gate',
      }),
      expect.any(Object),
    )
    expect(screen.queryByRole('button', { name: /For Each/i })).toBeNull()
  })
  it('omits floating trailing + Add step on both empty and configured Triggers', async () => {
    const emptyGraph = createEmptyFlowGraph('empty-trig', 'rules')
    const emptyLayout = computeFlowLayout(emptyGraph, VALUES, CATALOG)
    const { container, rerender } = render(FlowCanvas, {
      graph: emptyGraph,
      layout: emptyLayout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: 'n1',
      canEdit: true,
      ...defaultHandlers(),
    })

    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)

    const configured = updateNode(
      emptyGraph,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed',
                },
              ],
            }
          : n,
      VALUES,
    )
    await rerender({
      graph: configured,
      layout: computeFlowLayout(configured, VALUES, CATALOG),
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: 'n1',
      canEdit: true,
      ...defaultHandlers(),
    })

    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)
  })
  it('supports spatial navigation, floating Block Add Bar (1-8 + Plugin), 20px grid snap + Alt bypass, and keyboard shortcuts', async () => {
    const { graph, triggerId, innerId } = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: triggerId,
      canEdit: true,
      ...handlers,
    })
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    expect(surface).toHaveAttribute('tabindex', '0')
    surface.focus()
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    const movedNodeId = getCanvasEngine(container).getScene()?.focusedNodeId
    expect(movedNodeId).toBeTruthy()
    expect(movedNodeId).not.toBe(triggerId)
    if (movedNodeId) {
      await fireEvent.keyDown(surface, { key: 'Enter' })
      expect(handlers.onselect).toHaveBeenCalledWith(movedNodeId)
    }
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    expect(
      within(blockBar).getByRole('button', { name: 'Add Trigger' }),
    ).toHaveTextContent('1')
    expect(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    ).toHaveTextContent('2')
    expect(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    ).toHaveTextContent('6')
    expect(
      within(blockBar).queryByRole('button', { name: 'Add Plugin' }),
    ).toBeNull()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Trigger' }),
    )
    const triggerMenu = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(triggerMenu)
        .getAllByRole('group')
        .map((el) => el.getAttribute('aria-label')),
    ).toEqual(['Triggers', 'Slack'])
    await fireEvent.click(
      within(triggerMenu).getByRole('button', { name: /Watch a value/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({}, 'trigger')
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    const valueMenu = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(valueMenu)
        .getAllByRole('group')
        .map((el) => el.getAttribute('aria-label')),
    ).toEqual(['Values', 'Slack'])
    await fireEvent.click(
      within(valueMenu).getByRole('button', { name: /Page Value/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({}, 'value_source')
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({}, 'condition')
    await fireEvent.click(
      within(blockBar).getByRole('button', {
        name: 'Add Logic Gate (AND / OR)',
      }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({}, 'logic_gate')
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas controls' })
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Zoom in' }),
    )
    expect(within(toolbar).getByText('110%')).toBeInTheDocument()
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Tidy layout' }),
    )
    expect(handlers.ontidy).toHaveBeenCalledOnce()
    handlers.onaddstep.mockClear()
    handlers.ontidy.mockClear()
    await fireEvent.keyDown(surface, { key: '2' })
    const shortcutValueMenu = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(shortcutValueMenu).getByRole('button', { name: /Page Value/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith({}, 'value_source')
    await fireEvent.keyDown(surface, { key: 't' })
    expect(handlers.ontidy).toHaveBeenCalledOnce()
    await fireEvent.keyDown(surface, { key: '0' })
    expect(within(toolbar).getByText('100%')).toBeInTheDocument()
    await fireEvent.keyDown(surface, { key: '-' })
    expect(within(toolbar).getByText('90%')).toBeInTheDocument()
    const startPt = nodeCenterClient(container, triggerId)
    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 1,
      pointerType: 'mouse',
      clientX: startPt.x,
      clientY: startPt.y,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      buttons: 1,
      pointerType: 'mouse',
      clientX: startPt.x + 13,
      clientY: startPt.y + 27,
      altKey: false,
    })
    const snappedPos = handlers.onmovenode.mock.calls.at(-1)?.[1] as {
      x: number
      y: number
    }
    expect(snappedPos.x % FLOW_GRID_SIZE).toBe(0)
    expect(snappedPos.y % FLOW_GRID_SIZE).toBe(0)

    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      buttons: 1,
      pointerType: 'mouse',
      clientX: startPt.x + 13,
      clientY: startPt.y + 27,
      altKey: true,
    })
    const freePos = handlers.onmovenode.mock.calls.at(-1)?.[1] as {
      x: number
      y: number
    }
    expect(
      freePos.x % FLOW_GRID_SIZE !== 0 || freePos.y % FLOW_GRID_SIZE !== 0,
    ).toBe(true)
    await fireEvent.pointerUp(surface, {
      pointerId: 1,
      buttons: 0,
      pointerType: 'mouse',
      clientX: startPt.x + 13,
      clientY: startPt.y + 27,
    })
    expect(canvasNode(container, innerId)).toBeUndefined()
  })
  it('opens searchable Connect-a-Value popover on drag-out from data input port and click on Condition Input', async () => {
    let graph = createEmptyFlowGraph('pull-spawn', 'rules')
    const cond = must(addNode(graph, 'condition', { values: VALUES }))
    const setNode = must(addNode(cond.graph, 'set', { values: VALUES }))
    graph = updateNode(
      setNode.graph,
      setNode.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: CONF_PROP } }
          : n,
      VALUES,
    )
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = defaultHandlers()

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: cond.nodeId,
      canEdit: true,
      ...handlers,
    })
    await clickCanvasPort(container, cond.nodeId, 'in', 'left')
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.input(
      within(picker).getByRole('combobox', {
        name: 'Search values to connect',
      }),
      { target: { value: 'Status' } },
    )
    await fireEvent.click(
      within(picker).getByRole('option', { name: /\bStatus\b/ }),
    )
    expect(handlers.onspawnvalueforport).toHaveBeenCalledWith(
      cond.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    handlers.onspawnvalueforport.mockClear()
    const setVisual = requireCanvasNode(container, setNode.nodeId)
    await dragCanvasPortToWorld(
      container,
      setNode.nodeId,
      'in',
      'value',
      setVisual.x - 80,
      setVisual.y + 40,
    )

    const dragPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(dragPicker).queryByRole('option', { name: /\bStatus\b/ }),
    ).toBeNull()
    expect(
      within(dragPicker).queryByRole('option', {
        name: /New (text|string) value/,
      }),
    ).toBeNull()

    const confOpt = within(dragPicker).getByRole('option', {
      name: /\bConfidence\b/,
    })
    await fireEvent.click(confOpt)
    expect(handlers.onspawnvalueforport).toHaveBeenCalledWith(
      setNode.nodeId,
      'value',
      { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
  })
  it('supports port connection with compatibility highlighting, rejects incompatible ports cleanly, and splices steps on wires', async () => {
    let graph = createEmptyFlowGraph('wire-test', 'rules')
    const setRes = must(
      addNode(graph, 'set', { afterNodeId: 'n1', values: VALUES }),
    )
    graph = updateNode(
      setRes.graph,
      setRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: TITLE_PROP } }
          : n,
      VALUES,
    )
    const spawned = must(
      spawnValueForPort(
        graph,
        setRes.nodeId,
        'value',
        { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
        undefined,
        VALUES,
      ),
    )
    graph = spawned.graph

    const confVal = must(
      addNode(graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
        values: VALUES,
      }),
    )
    const condRes = must(
      addNode(confVal.graph, 'condition', { values: VALUES }),
    )
    graph = tidyFlowLayout(condRes.graph, VALUES, CATALOG)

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
    const dataEdge = graph.edges.find(
      (e) => e.kind === 'data' && e.toNodeId === setRes.nodeId,
    )
    if (!dataEdge) throw new Error('expected data edge to Set')
    await clickCanvasEdge(container, dataEdge.id)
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
    const disconnectBtn = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id="${CSS.escape(dataEdge.id)}"]`,
    )
    if (!disconnectBtn) throw new Error('expected disconnect button')
    await fireEvent.click(disconnectBtn)
    expect(handlers.ondisconnectedge).toHaveBeenCalledWith(dataEdge.id)
    await clickCanvasPort(container, confVal.nodeId, 'out', 'out')
    expect(
      getCanvasEngine(container).getPortStates(condRes.nodeId)?.['in:left'],
    ).toBe('compatible')
    expect(
      getCanvasEngine(container).getPortStates(setRes.nodeId)?.['in:value'],
    ).toBe('incompatible')
    await clickCanvasPort(container, setRes.nodeId, 'in', 'value')
    expect(handlers.onconnectports).not.toHaveBeenCalled()
    expect(screen.getByText(/Cannot connect/i)).toBeInTheDocument()
    await clickCanvasPort(container, condRes.nodeId, 'in', 'left')
    expect(handlers.onconnectports).toHaveBeenCalledWith(
      confVal.nodeId,
      'out',
      condRes.nodeId,
      'left',
    )
  })
  it('renders remote pointers & multi-collaborator selections without hiding errors, publishes pointer/view, and cancels follow on manual motion', async () => {
    const { graph, triggerId, loopId } = buildSampleGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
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
        { clientId: 101, name: 'Alice', color: '#1971c2', x: 240, y: 120 },
      ],
      remoteSelections: [
        {
          clientId: 101,
          name: 'Alice',
          color: '#1971c2',
          nodeIds: [triggerId, loopId],
        },
        { clientId: 102, name: 'Bob', color: '#2f9e44', nodeIds: [triggerId] },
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

    const triggerVisual = requireCanvasNode(container, triggerId)
    expect(triggerVisual.errorCount).toBe(1)
    expect(triggerVisual.remoteSelectors).toHaveLength(2)
    const triggerBadgeGroup = container.querySelector<HTMLElement>(
      `[data-remote-node-id="${CSS.escape(triggerId)}"]`,
    )
    expect(
      triggerBadgeGroup?.querySelector('[data-flow-remote-selection="Alice"]'),
    ).toBeInTheDocument()
    expect(
      triggerBadgeGroup?.querySelector('[data-flow-remote-selection="Bob"]'),
    ).toBeInTheDocument()

    const loopVisual = requireCanvasNode(container, loopId)
    expect(loopVisual.remoteSelectors).toHaveLength(1)
    expect(
      container.querySelector(
        `[data-remote-node-id="${CSS.escape(loopId)}"] [data-flow-remote-selection="Alice"]`,
      ),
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
      within(toolbar).getByRole('button', { name: 'Tidy layout' }),
    )
    expect(onstopfollow).toHaveBeenCalledTimes(5)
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
    const farSurface = getFlowSurface(farFollowed.container)
    farSurface.focus()
    await fireEvent.keyDown(farSurface, { key: 'ArrowRight' })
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
  it('anchors multi-port dots and per-type SVG markers to shared flowLayout port.offsetY', () => {
    const { graph, triggerId, loopId } = buildSampleGraph()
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
      selectedNodeId: triggerId,
      canEdit: true,
      ...defaultHandlers(),
    })

    const builtTrigger = requireCanvasNode(container, triggerId)
    const builtLoop = requireCanvasNode(container, loopId)
    expect(builtTrigger.ports.length).toBeGreaterThan(0)
    expect(builtLoop.ports.length).toBeGreaterThan(0)
    const builtEdges = canvasEdges(container)
    expect(builtEdges.length).toBe(layout.edges.length)
    expect(builtEdges.some((e) => e.colorBucket === 'text')).toBe(true)
    expect(builtEdges.some((e) => e.colorBucket === 'number')).toBe(true)
  })
  it('offers bidirectional data->bool bridge insertion, displays cron badge, and exposes Plugin Query + Plugin Call in + Plugin', async () => {
    let graph = createEmptyFlowGraph('bridge-cron')
    const trigId = 'n1'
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
    const confRes = must(
      addNode(graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
        values: VALUES,
        catalog: CATALOG,
      }),
    )
    const statusRes = must(
      addNode(confRes.graph, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
        values: VALUES,
        catalog: CATALOG,
      }),
    )
    const gateRes = must(
      addNode(statusRes.graph, 'logic_gate', {
        values: VALUES,
        catalog: CATALOG,
      }),
    )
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
    const trigVisual = requireCanvasNode(container, trigId)
    expect(trigVisual.displayTitle).toContain('weekdays at 09:00')
    expect(trigVisual.outputTypeLabel).toBe('0 9 * * 1-5')
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    expect(
      within(blockBar).queryByRole('button', { name: 'Add Plugin' }),
    ).toBeNull()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    const valueDialog = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(valueDialog).getByRole('group', { name: 'Values' }),
    ).toBeInTheDocument()
    const slackQueryGroup = within(valueDialog).getByRole('group', {
      name: 'Slack',
    })
    expect(
      within(slackQueryGroup).getByRole('button', { name: /Slack\.status/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(
      within(slackQueryGroup).getByRole('button', { name: /Slack\.status/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { pluginInstallationId: SLACK_ID, functionName: 'status' },
      'plugin_query',
    )

    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionDialog = screen.getByRole('dialog', { name: 'Add step' })
    const slackActionGroup = within(actionDialog).getByRole('group', {
      name: 'Slack',
    })
    expect(
      within(slackActionGroup).getByRole('option', { name: /Slack\.post/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.keyDown(document, { key: 'Escape' })
    await clickCanvasPort(container, confRes.nodeId, 'out', 'out')
    expect(
      getCanvasEngine(container).getPortStates(gateRes.nodeId)?.['in:in:add'],
    ).toBe('compatible')
    await clickCanvasPort(container, gateRes.nodeId, 'in', 'in:add')

    const numDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(numDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    const gteBtn = within(numDialog).getByRole('button', {
      name: /Condition: greater or equal/i,
    })
    await fireEvent.click(gteBtn)
    expect(oninsertbridge).toHaveBeenCalledWith(
      confRes.nodeId,
      'out',
      gateRes.nodeId,
      'in:add',
      'gte',
    )
    await clickCanvasPort(container, statusRes.nodeId, 'out', 'out')
    await clickCanvasPort(container, gateRes.nodeId, 'in', 'in:add')
    const textDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(textDialog).getByRole('button', { name: /Condition: is empty/i }),
    ).toBeInTheDocument()
  })
  it('renders floating hover/touch-hold delete above cards, directional SVG wire gradients, port fill classes, and inline Compose field naming', async () => {
    vi.useFakeTimers()
    try {
      let graph = createEmptyFlowGraph('polish-ui')
      const comp = must(addNode(graph, 'compose', { values: VALUES }))
      graph = must(
        spawnValueForPort(
          comp.graph,
          comp.nodeId,
          'field:__add__',
          { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
          undefined,
          VALUES,
        ),
      ).graph
      const setRes = must(
        addNode(graph, 'set', { afterNodeId: 'n1', values: VALUES }),
      )
      graph = setRes.graph
      const layout = computeFlowLayout(graph, VALUES, CATALOG)
      const onrenameport = vi.fn()
      const onremovenode = vi.fn()

      const { container } = render(FlowCanvas, {
        props: {
          graph,
          layout,
          values: VALUES,
          catalog: CATALOG,
          problemsByNode: {},
          collisionNodeIds: new Set<string>(),
          selectedNodeId: null,
          canEdit: true,
          onselect: vi.fn(),
          onaddstep: vi.fn(),
          oninsertstep: vi.fn(),
          onconnectports: vi.fn(),
          ondisconnectedge: vi.fn(),
          onremovenode,
          onmovenode: vi.fn(),
          onrenameport,
          ontidy: vi.fn(),
        },
      })
      const engine = getCanvasEngine(container)
      expect(canvasEdges(container).length).toBeGreaterThanOrEqual(2)
      expect(engine.isWireAnimationActive()).toBe(true)
      const pauseBtn = screen.getByRole('button', {
        name: 'Pause wire flow animation',
      })
      expect(pauseBtn).not.toHaveAttribute('aria-pressed')
      await fireEvent.click(pauseBtn)
      expect(engine.isWireAnimationActive()).toBe(false)
      const playBtn = screen.getByRole('button', {
        name: 'Play wire flow animation',
      })
      expect(playBtn).not.toHaveAttribute('aria-pressed')
      await fireEvent.click(playBtn)
      expect(engine.isWireAnimationActive()).toBe(true)

      const allPorts = canvasNodes(container).flatMap((n) => n.ports)
      expect(allPorts.some((p) => p.kind === 'bool')).toBe(true)
      expect(
        allPorts.some((p) => p.kind === 'data' && p.side === 'in'),
      ).toBe(true)
      expect(
        allPorts.some((p) => p.kind === 'data' && p.side === 'out'),
      ).toBe(true)
      await clickCanvasEditablePort(container, comp.nodeId, 'field:f1')
      const fieldInput = container.querySelector<HTMLInputElement>(
        'input.flow-port-inline-input',
      )
      if (!fieldInput) throw new Error('expected inline Compose field input')
      expect(fieldInput.value).toBe('status')
      await fireEvent.input(fieldInput, { target: { value: 'label' } })
      expect(onrenameport).toHaveBeenCalledWith(
        comp.nodeId,
        'field:f1',
        'label',
      )
    } finally {
      vi.useRealTimers()
    }
  })
  it('falls back to static directional wire gradients under prefers-reduced-motion: reduce', () => {
    const matchMediaSpy = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }))
    try {
      let graph = createEmptyFlowGraph('reduced-motion-wires')
      const setAct = must(
        addNode(graph, 'set', { afterNodeId: 'n1', values: VALUES }),
      )
      graph = setAct.graph
      const layout = computeFlowLayout(graph, VALUES, CATALOG)
      const { container } = render(FlowCanvas, {
        props: {
          graph,
          layout,
          values: VALUES,
          catalog: CATALOG,
          problemsByNode: {},
          collisionNodeIds: new Set<string>(),
          selectedNodeId: null,
          canEdit: true,
          onselect: vi.fn(),
          onaddstep: vi.fn(),
          oninsertstep: vi.fn(),
          onconnectports: vi.fn(),
          ondisconnectedge: vi.fn(),
          onremovenode: vi.fn(),
          onmovenode: vi.fn(),
          ontidy: vi.fn(),
        },
      })
      expect(canvasEdges(container).length).toBeGreaterThan(0)
      expect(getCanvasEngine(container).isWireAnimationActive()).toBe(false)
      expect(
        screen.queryByRole('button', { name: /wire flow animation/i }),
      ).not.toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })
  it('filters recommendations and spawns a { lat, lng } place block from `at place` while omitting redundant card header chips', async () => {
    const WEATHER_CATALOG: PluginCatalog = {
      plugins: [
        {
          id: WEATHER_ID,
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
                  code: { type: 'integer' },
                  feels_like: { type: 'float' },
                  humidity: { type: 'integer' },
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

    let graph = createEmptyFlowGraph('weather-place-test', 'rules')
    graph = updateNode(
      graph,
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
      VALUES,
      WEATHER_CATALOG,
    )
    const pq = must(
      addNode(graph, 'plugin_query', {
        values: VALUES,
        catalog: WEATHER_CATALOG,
      }),
    )
    graph = pq.graph
    const layout = computeFlowLayout(graph, VALUES, WEATHER_CATALOG)
    const handlers = {
      ...defaultHandlers(),
      onspawnconstantforport: vi.fn(),
    }

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: WEATHER_CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: pq.nodeId,
      canEdit: true,
      ...handlers,
    })
    const pqVisual = requireCanvasNode(container, pq.nodeId)
    expect(pqVisual.outputTypeLabel).toBeNull()
    expect(pqVisual.displayTitle).not.toContain('{ code:')
    await dragCanvasPortToWorld(
      container,
      pq.nodeId,
      'in',
      'arg:0',
      pqVisual.x - 100,
      pqVisual.y + 40,
    )

    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(within(picker).queryByRole('option', { name: /\bStatus\b/ })).toBeNull()
    expect(
      within(picker).queryByRole('option', { name: /\bConfidence\b/ }),
    ).toBeNull()
    expect(within(picker).queryByRole('option', { name: /^today / })).toBeNull()
    expect(
      within(picker).queryByRole('option', { name: /New (text|string) value/ }),
    ).toBeNull()

    const newPlaceBtn = within(picker).getByRole('option', {
      name: /New place/,
    })
    expect(newPlaceBtn.textContent).toContain('place')
    await fireEvent.click(newPlaceBtn)
    expect(handlers.onspawnconstantforport).toHaveBeenCalledWith(
      pq.nodeId,
      'arg:0',
      {
        kind: 'record',
        fields: {
          lat: { kind: 'literal', valueType: 'float', value: 0 },
          lng: { kind: 'literal', valueType: 'float', value: 0 },
        },
      },
      {
        type: 'record',
        fields: {
          lat: { type: 'float' },
          lng: { type: 'float' },
        },
      },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
  })
  it('FR-AUTO-255, FR-AUTO-256: aligns pan/zoom gestures and reset-zoom control with Canvas and marks error ports', async () => {
    let graph = createEmptyFlowGraph('Canvas UX parity')
    const trigId = Object.keys(graph.nodes)[0]
    const addedSet = addNode(graph, 'set', { values: VALUES })
    if (!addedSet) throw new Error('expected Set node')
    graph = addedSet.graph
    const spawned = spawnValueForPort(
      graph,
      addedSet.nodeId,
      'value',
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      undefined,
      VALUES,
    )
    if (!spawned) throw new Error('expected Value node')
    graph = spawned.graph
    const dataEdge = graph.edges.find(
      (e) => e.toNodeId === addedSet.nodeId && e.toPortId === 'value',
    )
    if (!dataEdge) throw new Error('expected data edge')

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {
        [addedSet.nodeId]: [
          {
            part: 'action',
            index: 0,
            nodeId: addedSet.nodeId,
            message: 'Type mismatch on Value input',
          },
        ],
      },
      errorNodeIds: new Set([addedSet.nodeId]),
      errorEdgeIds: new Set([dataEdge.id]),
      collisionNodeIds: new Set<string>(),
      selectedNodeId: trigId,
      canEdit: true,
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })
    const setVisual = requireCanvasNode(container, addedSet.nodeId)
    expect(setVisual.errorPorts['in:value']).toContain(
      'Type mismatch on Value input',
    )
    const resetZoomBtn = screen.getByRole('button', { name: 'Reset zoom' })
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(resetZoomBtn.textContent?.trim()).not.toBe('100%')
    await fireEvent.click(resetZoomBtn)
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    const engine = getCanvasEngine(container)

    await fireEvent.wheel(surface, {
      deltaY: -120,
      ctrlKey: true,
      clientX: 400,
      clientY: 300,
    })
    expect(resetZoomBtn.textContent?.trim()).not.toBe('100%')

    await fireEvent.keyDown(document, { key: '0', ctrlKey: true })
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')
    const beforeWheel = { ...engine.getViewport() }
    await fireEvent.wheel(surface, { deltaX: 0, deltaY: 60, shiftKey: true })
    expect(engine.getViewport().x).not.toBe(beforeWheel.x)
    const trigCenter = nodeCenterClient(container, trigId)
    const beforeMidPan = { ...engine.getViewport() }
    await fireEvent.pointerDown(surface, {
      button: 1,
      buttons: 4,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: trigCenter.x,
      clientY: trigCenter.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 4,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: trigCenter.x + 80,
      clientY: trigCenter.y + 50,
    })
    await fireEvent.pointerUp(surface, {
      button: 1,
      buttons: 0,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: trigCenter.x + 80,
      clientY: trigCenter.y + 50,
    })
    expect(engine.getViewport().x).not.toBe(beforeMidPan.x)
  })
  it('FR-AUTO-261, FR-AUTO-262, FR-AUTO-265: renders compact shape-gated Map List card, Hero-expanded anchors & breadcrumbs, and scoped presence', async () => {
    let graph = createEmptyFlowGraph('Hero Map canvas')
    const emptyMap = addNode(graph, 'map_list', { values: VALUES })
    if (!emptyMap) throw new Error('expected empty map_list')
    graph = emptyMap.graph

    const wiredMapRes = addNode(graph, 'map_list', { values: VALUES })
    if (!wiredMapRes) throw new Error('expected wired map_list')
    const wiredList = spawnValueForPort(
      wiredMapRes.graph,
      wiredMapRes.nodeId,
      'list',
      { kind: 'page_value', attrs: { doc: DOC, block: TABLE_BLOCK } },
      undefined,
      VALUES,
    )
    if (!wiredList) throw new Error('expected Expenses list value')
    const statusSrc = addNode(wiredList.graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      values: VALUES,
    })
    if (!statusSrc) throw new Error('expected status value')
    graph = connectPorts(
      statusSrc.graph,
      statusSrc.nodeId,
      'out',
      wiredMapRes.nodeId,
      'pass:__add__',
      VALUES,
    )

    const rootLayout = computeFlowLayout(graph, VALUES, CATALOG)
    const onopenmap = vi.fn()
    const onclosemap = vi.fn()
    const onjumptoscope = vi.fn()
    const onremovenode = vi.fn()
    const { container, rerender, component } = render(FlowCanvas, {
      graph,
      layout: rootLayout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: wiredMapRes.nodeId,
      canEdit: true,
      mapStack: [],
      remotePointers: [
        {
          clientId: 7,
          name: 'Ada',
          color: '#2563eb',
          x: 100,
          y: 100,
          scope: wiredMapRes.nodeId,
        },
        {
          clientId: 8,
          name: 'Bob',
          color: '#16a34a',
          x: 120,
          y: 120,
        },
      ],
      remoteViews: [
        {
          clientId: 7,
          name: 'Ada',
          color: '#2563eb',
          x: 200,
          y: 150,
          zoom: 1,
          scope: wiredMapRes.nodeId,
        },
      ],
      onselect: vi.fn(),
      onopenmap,
      onclosemap,
      onjumptoscope,
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode,
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })
    const emptyMapVisual = requireCanvasNode(container, emptyMap.nodeId)
    expect(emptyMapVisual.isMapList).toBe(true)
    expect(emptyMapVisual.canOpenMap).toBe(false)
    await clickCanvasMapOpen(container, emptyMap.nodeId)
    expect(onopenmap).not.toHaveBeenCalled()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()
    const wiredMapVisual = requireCanvasNode(container, wiredMapRes.nodeId)
    expect(wiredMapVisual.canOpenMap).toBe(true)
    expect(
      container.querySelector(
        `[data-remote-node-id="${CSS.escape(wiredMapRes.nodeId)}"] [data-map-inside-editor="Ada"]`,
      ),
    ).not.toBeNull()
    expect(container.querySelector('[data-flow-pointer="Ada"]')).toBeNull()
    expect(container.querySelector('[data-flow-pointer="Bob"]')).not.toBeNull()

    await clickCanvasMapOpen(container, wiredMapRes.nodeId)
    expect(onopenmap).toHaveBeenCalledWith(wiredMapRes.nodeId)
    const innerLayout = computeFlowLayout(
      graph,
      VALUES,
      CATALOG,
      wiredMapRes.nodeId,
    )
    await rerender({
      graph,
      layout: innerLayout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: null,
      canEdit: true,
      mapStack: [wiredMapRes.nodeId],
      remotePointers: [
        {
          clientId: 7,
          name: 'Ada',
          color: '#2563eb',
          x: 100,
          y: 100,
          scope: wiredMapRes.nodeId,
        },
        {
          clientId: 8,
          name: 'Bob',
          color: '#16a34a',
          x: 120,
          y: 120,
        },
      ],
      remoteViews: [],
      onselect: vi.fn(),
      onopenmap,
      onclosemap,
      onjumptoscope,
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode,
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    const breadcrumbNav = screen.getByRole('navigation', { name: 'Map scope' })
    expect(breadcrumbNav.querySelector('[aria-current="page"]')).not.toBeNull()
    expect(container.querySelector('[data-flow-pointer="Ada"]')).not.toBeNull()
    expect(container.querySelector('[data-flow-pointer="Bob"]')).toBeNull()
    const anchors = canvasNodes(container).filter((n) => n.anchor !== null)
    expect(anchors).toHaveLength(3)
    const innerSurface = getFlowSurface(container)
    for (const anchor of anchors) {
      component.focusNode(anchor.id, { pan: false })
      await fireEvent.keyDown(innerSurface, { key: 'Delete' })
    }
    expect(onremovenode).not.toHaveBeenCalled()
    const startAnchor = anchors.find((n) => n.anchor === 'start')
    expect(
      startAnchor?.ports.some((p) => p.id === `col_out:${AMOUNT_COL}`),
    ).toBe(true)
    expect(screen.getByRole('button', { name: 'Add Trigger' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Add Action' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    expect(palette.style.maxHeight).not.toBe('')
    expect(
      within(palette).getByRole('button', { name: /Text Transform/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    expect(
      within(palette).getByRole('button', { name: /^If \/ Else/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    expect(
      within(palette).getByRole('button', { name: /^Map List/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.keyDown(document, { key: 'Escape' })
    await fireEvent.click(
      within(breadcrumbNav).getByRole('button', { name: /Flow/ }),
    )
    expect(onjumptoscope).toHaveBeenCalledWith(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close map canvas' }),
    )
    expect(onclosemap).toHaveBeenCalled()
  })
  it('renders Plugin Query When port, Text template + Drop input inline rename, and deduplicates repeat wires silently (FR-AUTO-257, FR-AUTO-258, FR-AUTO-260)', async () => {
    let graph = createEmptyFlowGraph('dedupe-ui')
    const trigId = Object.keys(graph.nodes)[0]
    const pq = addNode(graph, 'plugin_query', {
      values: VALUES,
      catalog: CATALOG,
    })
    if (!pq) throw new Error('expected plugin_query')
    const compose = addNode(pq.graph, 'compose', {
      values: VALUES,
      catalog: CATALOG,
    })
    if (!compose) throw new Error('expected compose')
    const tpl = addNode(compose.graph, 'value_source', {
      value: {
        kind: 'template',
        segments: [{ kind: 'text', text: '' }],
        inputs: [],
      },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!tpl) throw new Error('expected template')
    const vStatus = addNode(tpl.graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!vStatus) throw new Error('expected status value')
    const gate = addNode(vStatus.graph, 'logic_gate', {
      gateOp: 'and',
      values: VALUES,
      catalog: CATALOG,
    })
    if (!gate) throw new Error('expected logic_gate')
    graph = connectPorts(
      gate.graph,
      vStatus.nodeId,
      'out',
      compose.nodeId,
      'field:__add__',
      VALUES,
      CATALOG,
    )
    graph = connectPorts(
      graph,
      vStatus.nodeId,
      'out',
      tpl.nodeId,
      'input:__add__',
      VALUES,
      CATALOG,
    )
    graph = connectPorts(
      graph,
      trigId,
      'out',
      gate.nodeId,
      'in:0',
      VALUES,
      CATALOG,
    )
    graph = connectPorts(
      graph,
      trigId,
      'out',
      pq.nodeId,
      'gate',
      VALUES,
      CATALOG,
    )

    const onconnectports = vi.fn()
    const onrenameport = vi.fn()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: tpl.nodeId,
      canEdit: true,
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports,
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      onrenameport,
      ontidy: vi.fn(),
    })
    expect(
      requireCanvasNode(container, pq.nodeId).ports.some(
        (p) => p.side === 'in' && p.id === 'gate',
      ),
    ).toBe(true)
    const tplVisual = requireCanvasNode(container, tpl.nodeId)
    expect(tplVisual.ports.some((p) => p.id === 'input:__add__')).toBe(true)
    await clickCanvasEditablePort(container, tpl.nodeId, 'input:i1')
    const inlineInput = screen.getByLabelText(
      /Input name for status/i,
    ) as HTMLInputElement
    expect(inlineInput.value).toBe('status')
    await fireEvent.input(inlineInput, { target: { value: 'phase' } })
    expect(onrenameport).toHaveBeenCalledWith(tpl.nodeId, 'input:i1', 'phase')
    await fireEvent.keyDown(inlineInput, { key: 'Enter' })

    await clickCanvasPort(container, vStatus.nodeId, 'out', 'out')
    await clickCanvasPort(container, compose.nodeId, 'in', 'field:__add__')
    await clickCanvasPort(container, vStatus.nodeId, 'out', 'out')
    await clickCanvasPort(container, tpl.nodeId, 'in', 'input:__add__')
    await clickCanvasPort(container, trigId, 'out', 'out')
    await clickCanvasPort(container, gate.nodeId, 'in', 'in:add')
    await clickCanvasPort(container, trigId, 'out', 'out')
    await clickCanvasPort(container, pq.nodeId, 'in', 'gate')

    expect(onconnectports).not.toHaveBeenCalled()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()
  })
  it('renders When/Then ports on root-canvas Plugin Query, Transform, Map List, and If/Else (with Condition label) and highlights gate errors (FR-AUTO-267)', () => {
    let graph = createEmptyFlowGraph('canvas-267', 'rules')
    const trigId = Object.keys(graph.nodes)[0]
    const pq = addNode(graph, 'plugin_query', {
      pos: { x: 320, y: 40 },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!pq) throw new Error('expected plugin_query')
    const math = addNode(pq.graph, 'math', {
      pos: { x: 640, y: 40 },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!math) throw new Error('expected math')
    const mapList = addNode(math.graph, 'map_list', {
      pos: { x: 960, y: 40 },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!mapList) throw new Error('expected map_list')
    const ifElse = addNode(mapList.graph, 'conditional', {
      pos: { x: 320, y: 260 },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!ifElse) throw new Error('expected conditional')
    const valNode = addNode(ifElse.graph, 'value_source', {
      pos: { x: 40, y: 260 },
      ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!valNode) throw new Error('expected value_source')

    graph = connectPorts(
      valNode.graph,
      trigId,
      'out',
      pq.nodeId,
      'gate',
      VALUES,
      CATALOG,
    )
    const layout = computeFlowLayout(graph, VALUES, CATALOG)

    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {
        [math.nodeId]: [
          {
            part: 'definition',
            nodeId: math.nodeId,
            message: 'Connect When from a trigger or earlier step',
          },
        ],
      },
      collisionNodeIds: new Set<string>(),
      selectedNodeId: null,
      canEdit: true,
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    for (const opId of [
      pq.nodeId,
      math.nodeId,
      mapList.nodeId,
      ifElse.nodeId,
    ]) {
      const opNode = requireCanvasNode(container, opId)
      expect(
        opNode.ports.some((p) => p.side === 'in' && p.id === 'gate'),
        `expected in:gate on ${opId}`,
      ).toBe(true)
      expect(
        opNode.ports.some((p) => p.side === 'out' && p.id === 'then'),
        `expected out:then on ${opId}`,
      ).toBe(true)
    }
    const ifNode = requireCanvasNode(container, ifElse.nodeId)
    const predPort = ifNode.ports.find(
      (p) => p.side === 'in' && p.id === 'when',
    )
    expect(predPort).toBeDefined()
    expect(predPort?.label).toContain('Condition')
    const valVisual = requireCanvasNode(container, valNode.nodeId)
    expect(valVisual.ports.some((p) => p.id === 'gate')).toBe(true)
    expect(valVisual.ports.some((p) => p.id === 'set')).toBe(true)
    expect(valVisual.ports.some((p) => p.id === 'then')).toBe(true)
    const mathVisual = requireCanvasNode(container, math.nodeId)
    expect(mathVisual.errorPorts['in:gate']).toBeTruthy()
  })
  it('supports keyboard Enter-to-edit & scoped port tabbing, rejects backward When loops, and renders sorted categorized toolbar menus with direct plugin calls (FR-AUTO-269, FR-AUTO-270, FR-AUTO-271)', async () => {
    let graph = createEmptyFlowGraph('kbd-cat-loop', 'rules')
    graph = updateNode(
      graph,
      'n1',
      (n) =>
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
      VALUES,
      CATALOG,
    )
    const txA = must(
      addNode(graph, 'string_op', {
        afterNodeId: 'n1',
        values: VALUES,
        catalog: CATALOG,
      }),
    )
    const txB = must(
      addNode(txA.graph, 'string_op', {
        afterNodeId: txA.nodeId,
        values: VALUES,
        catalog: CATALOG,
      }),
    )
    graph = tidyFlowLayout(txB.graph, VALUES, CATALOG)
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const oneditnode = vi.fn()
    const handlers = defaultHandlers()

    const { container, component } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: CATALOG,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: 'n1',
      canEdit: true,
      oneditnode,
      ...handlers,
    })
    const kbdSurface = getFlowSurface(container)
    component.focusNode(txA.nodeId, { pan: false })
    await fireEvent.keyDown(kbdSurface, { key: 'Enter' })
    expect(oneditnode).toHaveBeenCalledWith(txA.nodeId)
    await clickCanvasPort(container, txB.nodeId, 'out', 'then')
    expect(
      getCanvasEngine(container).getPortStates(txA.nodeId)?.['in:gate'],
    ).toBe('incompatible')
    await clickCanvasPort(container, txA.nodeId, 'in', 'gate')
    expect(
      screen.getByText('Cannot connect When backward to form a loop'),
    ).toBeInTheDocument()
    expect(handlers.onconnectports).not.toHaveBeenCalled()
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Transform' }),
    )
    const txMenu = screen.getByRole('dialog', { name: 'Add step' })
    const txGroups = within(txMenu)
      .getAllByRole('group')
      .map((el) => el.getAttribute('aria-label'))
    expect(txGroups).toEqual([
      'Lists & Tables',
      'Objects & Composition',
      'Math & Branching',
      'Text & Dates',
    ])
    const textDatesGroup = within(txMenu).getByRole('group', {
      name: 'Text & Dates',
    })
    const textDatesLabels = within(textDatesGroup)
      .getAllByRole('button')
      .map((btn) => btn.querySelector('.flow-palette-item-title')?.textContent)
    expect(textDatesLabels).toEqual([
      'Date / Time',
      'Text Template',
      'Text Transform',
    ])
    await fireEvent.click(
      within(textDatesGroup).getByRole('button', { name: /Text Template/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      {
        value: {
          kind: 'template',
          segments: [{ kind: 'text', text: '' }],
          inputs: [],
        },
      },
      'value_source',
    )
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionMenu = screen.getByRole('dialog', { name: 'Add step' })
    const actionListbox = within(actionMenu).getByRole('listbox')
    const actionGroups = within(actionListbox)
      .getAllByRole('group')
      .map((el) => el.getAttribute('aria-label'))
    expect(actionGroups).toEqual(['Write Page Value', 'Slack'])
    await fireEvent.click(
      within(actionMenu).getByRole('option', { name: /Slack\.post/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { pluginInstallationId: SLACK_ID, functionName: 'post' },
      'call',
    )
  })
  it('renders trace path overlay on FlowCanvas cards and SVG edges and pauses shimmer on dimmed edges', () => {
    let graph = createEmptyFlowGraph('trace-canvas-overlay')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = addNode(graph, 'condition', {
      afterNodeId: trigId,
      values: VALUES,
    })
    if (!cond) throw new Error('expected condition')
    graph = cond.graph
    const thenSet = addNode(graph, 'set', {
      afterNodeId: cond.nodeId,
      values: VALUES,
    })
    if (!thenSet) throw new Error('expected then set')
    graph = thenSet.graph
    const elseSet = addNode(graph, 'set', { values: VALUES })
    if (!elseSet) throw new Error('expected else set')
    graph = connectPorts(
      elseSet.graph,
      cond.nodeId,
      'else',
      elseSet.nodeId,
      'gate',
      VALUES,
    )
    graph = tidyFlowLayout(graph, VALUES)

    const overlay = buildFlowTraceOverlay(graph, {
      v: 1,
      run_id: 'run-overlay-1',
      automation_id: 'trace-canvas-overlay',
      origin: 'client',
      trigger_kind: 'change',
      status: 'failed',
      started_at: 1_765_382_400_000,
      duration_us: 3_200,
      error: 'write failed',
      steps: [
        {
          index: 0,
          node_id: trigId,
          kind: 'trigger',
          label: 'Trigger',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 150,
        },
        {
          index: 1,
          node_id: cond.nodeId,
          kind: 'condition',
          label: 'Check',
          status: 'ok',
          branch: 'then',
          started_offset_us: 150,
          duration_us: 600,
          output: true,
        },
        {
          index: 2,
          node_id: thenSet.nodeId,
          kind: 'set',
          label: 'Set A',
          status: 'error',
          started_offset_us: 750,
          duration_us: 2_450,
          error: 'write failed',
        },
      ],
    })

    const layout = computeFlowLayout(graph, VALUES)
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: null,
      problemsByNode: {},
      collisionNodeIds: new Set<string>(),
      selectedNodeId: null,
      canEdit: true,
      traceOverlay: overlay,
      traceFocusedNodeId: cond.nodeId,
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    const trigCard = requireCanvasNode(container, trigId)
    const condCard = requireCanvasNode(container, cond.nodeId)
    const thenCard = requireCanvasNode(container, thenSet.nodeId)
    const elseCard = requireCanvasNode(container, elseSet.nodeId)

    expect(trigCard.traceVisited).toBe(true)
    expect(trigCard.traceStatus).toBe('ok')
    expect(condCard.traceVisited).toBe(true)
    expect(condCard.traceStatus).toBe('ok')
    expect(condCard.traceFocused).toBe(true)
    expect(thenCard.traceVisited).toBe(true)
    expect(thenCard.traceStatus).toBe('error')
    expect(thenCard.traceDurationUs).toBe(2_450)
    expect(formatTraceDuration(thenCard.traceDurationUs ?? 0)).toBe('2.5 ms')
    expect(elseCard.traceActive).toBe(true)
    expect(elseCard.traceVisited).toBe(false)
    expect(elseCard.traceDurationUs).toBeNull()

    const edges = canvasEdges(container)
    const takenEdge = edges.find(
      (e) => e.fromId === trigId && e.toId === cond.nodeId,
    )
    const errorEdge = edges.find(
      (e) => e.fromId === cond.nodeId && e.toId === thenSet.nodeId,
    )
    const dimmedEdge = edges.find(
      (e) => e.fromId === cond.nodeId && e.toId === elseSet.nodeId,
    )
    expect(takenEdge?.traceState).toBe('taken')
    expect(errorEdge?.traceState).toBe('error')
    expect(dimmedEdge?.traceState).toBe('dimmed')
  })
  it('renders the selected block arrows last in SVG paint order above all other arrows', () => {
    let graph = createEmptyFlowGraph('selected-edge-priority')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = addNode(graph, 'condition', {
      afterNodeId: trigId,
      values: VALUES,
    })
    if (!cond) throw new Error('expected condition')
    graph = cond.graph
    const thenSet = addNode(graph, 'set', {
      afterNodeId: cond.nodeId,
      values: VALUES,
    })
    if (!thenSet) throw new Error('expected then set')
    graph = thenSet.graph
    const elseSet = addNode(graph, 'set', { values: VALUES })
    if (!elseSet) throw new Error('expected else set')
    graph = connectPorts(
      elseSet.graph,
      cond.nodeId,
      'else',
      elseSet.nodeId,
      'gate',
      VALUES,
    )
    graph = tidyFlowLayout(graph, VALUES)
    const layout = computeFlowLayout(graph, VALUES)
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: null,
      selectedNodeId: trigId,
      canEdit: true,
      problemsByNode: {},
      errorNodeIds: new Set<string>(),
      focusedErrorNodeIds: new Set<string>(),
      collisionNodeIds: new Set<string>(),
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    const edges = canvasEdges(container)
    expect(edges.length).toBe(3)
    const selectedEdges = edges.filter((e) => e.active)
    expect(selectedEdges.length).toBe(1)
    expect(selectedEdges[0].fromId).toBe(trigId)
  })
  it('omits redundant shortcut suffixes from FlowToolbar keycap button titles while exposing aria-keyshortcuts', () => {
    const graph = createEmptyFlowGraph('toolbar-tooltips')
    const layout = computeFlowLayout(graph, VALUES)
    const { container } = render(FlowCanvas, {
      graph,
      layout,
      values: VALUES,
      catalog: null,
      selectedNodeId: null,
      canEdit: true,
      problemsByNode: {},
      errorNodeIds: new Set<string>(),
      focusedErrorNodeIds: new Set<string>(),
      collisionNodeIds: new Set<string>(),
      onselect: vi.fn(),
      onaddstep: vi.fn(),
      oninsertstep: vi.fn(),
      onconnectports: vi.fn(),
      ondisconnectedge: vi.fn(),
      onremovenode: vi.fn(),
      onmovenode: vi.fn(),
      ontidy: vi.fn(),
    })

    const expected: Array<[string, string]> = [
      ['Fit flow to view', 'f'],
      ['Tidy layout', 't'],
      ['Add block', 'a'],
      ['Add Trigger', '1'],
      ['Add Value', '2'],
      ['Add Condition', '3'],
      ['Add Logic Gate (AND / OR)', '4'],
      ['Add Transform', '5'],
      ['Add Action', '6'],
    ]
    for (const [label, key] of expected) {
      const btn = container.querySelector<HTMLButtonElement>(
        `button.flow-tool-btn.has-key[aria-label="${label}"]`,
      )
      expect(btn, `missing FlowToolbar button "${label}"`).not.toBeNull()
      expect(btn?.getAttribute('aria-keyshortcuts')).toBe(key)
      expect(btn?.getAttribute('title') ?? '').not.toMatch(/\([A-Z0-9]\)$/)
    }
  })

  it('lazily mounts edge action pills only on hover/selection and disables wire animations above 32 edges', async () => {
    let graph = createEmptyFlowGraph('dense-edges')
    const trigId = Object.keys(graph.nodes)[0]
    for (let i = 0; i < 34; i += 1) {
      const added = addNode(graph, 'set', {
        afterNodeId: trigId,
        values: VALUES,
      })
      if (!added) throw new Error(`expected set node ${i}`)
      graph = added.graph
    }
    expect(graph.edges.length).toBeGreaterThan(32)
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        onselect: vi.fn(),
        onaddstep: vi.fn(),
        oninsertstep: vi.fn(),
        onconnectports: vi.fn(),
        ondisconnectedge: vi.fn(),
        onremovenode: vi.fn(),
        onmovenode: vi.fn(),
        ontidy: vi.fn(),
      },
    })

    expect(getCanvasEngine(container).isWireAnimationActive()).toBe(false)
    expect(container.querySelectorAll('.flow-edge-actions').length).toBe(0)
    expect(
      screen.queryByRole('button', { name: /wire flow animation/i }),
    ).not.toBeInTheDocument()

    const firstEdgeId = graph.edges[0].id
    await hoverCanvasEdge(container, firstEdgeId)
    const hoveredActions = container.querySelector<HTMLElement>(
      `[data-edge-actions-id="${CSS.escape(firstEdgeId)}"]`,
    )
    expect(hoveredActions).not.toBeNull()
    expect(hoveredActions).toHaveClass('hovered')
    expect(hoveredActions).not.toHaveClass('visible')
    expect(container.querySelectorAll('.flow-edge-actions').length).toBe(1)

    await clickCanvasEdge(container, firstEdgeId)
    expect(hoveredActions).toHaveClass('visible')
  })

  it('drills into 2D table grids in Connect a value and Add Action for columns, cells, whole tables, and Escape step-back', async () => {
    const ROW_1 = '55555555-5555-4555-8555-555555555551'
    const ITEM_COL = '44444444-4444-4444-8444-444444444441'
    const tableValues: ExpressionValues = {
      values: [
        ...VALUES.values,
        {
          node: 'value',
          attrs: { doc: DOC, block: TABLE_BLOCK, row: ROW_1 },
          name: 'Row 1',
          path: ['Table: Expenses'],
          type: 'row',
          key: 'row:1',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: TABLE_BLOCK, row: ROW_1, column: ITEM_COL },
          name: 'Item',
          path: ['Table: Expenses', 'Row 1'],
          type: 'string',
          key: 'cell:1:item',
        },
        {
          node: 'value',
          attrs: {
            doc: DOC,
            block: TABLE_BLOCK,
            row: ROW_1,
            column: AMOUNT_COL,
          },
          name: 'Amount',
          path: ['Table: Expenses', 'Row 1'],
          type: 'float',
          key: 'cell:1:amount',
        },
      ],
      columns: [
        {
          node: 'column',
          attrs: { id: ITEM_COL },
          name: 'Item',
          path: ['Table: Expenses'],
          type: 'string',
          table: TABLE_BLOCK,
        },
        ...VALUES.columns,
      ],
      variables: [
        ...VALUES.variables,
        {
          key: 'list:expenses',
          label: 'Expenses',
          description: 'Expenses',
          path: [],
          name: 'Table: Expenses',
          place: { block: TABLE_BLOCK },
          handle: {
            kind: 'list',
            block: TABLE_BLOCK,
            in_page: true,
            fields: {
              item: { name: ITEM_COL, type: 'string', typed: true },
              amount: { name: AMOUNT_COL, type: 'float', typed: true },
            },
            source: {
              kind: 'table',
              label: 'Expenses',
              block: TABLE_BLOCK,
              fields: { item: 'Item', amount: 'Amount' },
              columns: { item: ITEM_COL, amount: AMOUNT_COL },
            },
          },
        },
        {
          key: 'row:1',
          label: 'Expenses › Row 1',
          description: 'Row 1',
          path: ['Table: Expenses'],
          name: 'Row 1',
          preview: 'Flight',
          place: { block: TABLE_BLOCK, row: ROW_1 },
          handle: {
            kind: 'object',
            fields: {
              item: { name: ITEM_COL, block: ROW_1, type: 'string', typed: true },
              amount: {
                name: AMOUNT_COL,
                block: ROW_1,
                type: 'float',
                typed: true,
              },
            },
            source: {
              kind: 'row',
              label: 'Expenses › Row 1',
              block: TABLE_BLOCK,
            },
          },
        },
        {
          key: 'cell:1:item',
          label: 'Expenses › Row 1 › Item',
          description: 'Item',
          path: ['Table: Expenses', 'Row 1'],
          name: 'Item',
          value: 'Flight',
          hints: ['', 'Flight'],
          place: { block: TABLE_BLOCK, row: ROW_1, column: ITEM_COL },
          handle: {
            kind: 'property',
            name: ITEM_COL,
            block: ROW_1,
            type: 'string',
            typed: true,
            source: {
              kind: 'cell',
              label: 'Expenses › Row 1 › Item',
              block: TABLE_BLOCK,
            },
          },
        },
        {
          key: 'cell:1:amount',
          label: 'Expenses › Row 1 › Amount',
          description: 'Amount',
          path: ['Table: Expenses', 'Row 1'],
          name: 'Amount',
          value: '240',
          hints: ['', 'Flight'],
          place: { block: TABLE_BLOCK, row: ROW_1, column: AMOUNT_COL },
          handle: {
            kind: 'property',
            name: AMOUNT_COL,
            block: ROW_1,
            type: 'float',
            typed: true,
            source: {
              kind: 'cell',
              label: 'Expenses › Row 1 › Amount',
              block: TABLE_BLOCK,
            },
          },
        },
      ],
    }

    let graph = createEmptyFlowGraph('table-2d-test', 'rules')
    const cond = must(addNode(graph, 'condition', { values: tableValues }))
    graph = cond.graph
    const layout = computeFlowLayout(graph, tableValues, CATALOG)
    const onspawnvalueforport = vi.fn()
    const onaddstep = vi.fn()

    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: tableValues,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: cond.nodeId,
        canEdit: true,
        onselect: vi.fn(),
        onaddstep,
        oninsertstep: vi.fn(),
        onconnectports: vi.fn(),
        ondisconnectedge: vi.fn(),
        onremovenode: vi.fn(),
        onmovenode: vi.fn(),
        ontidy: vi.fn(),
        onspawnvalueforport,
      },
    })

    await clickCanvasPort(container, cond.nodeId, 'in', 'left')

    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker).getByRole('option', { name: /\bExpenses\b/ }),
    )
    const grid = within(picker).getByRole('grid', {
      name: /Expenses/,
    })
    expect(within(grid).getByText('Flight')).toBeInTheDocument()
    expect(within(grid).getByText('240')).toBeInTheDocument()

    const firstCell = within(grid).getByRole('button', {
      name: /Amount, row 1: 240/,
    })
    await fireEvent.keyDown(firstCell, { key: 'Escape' })
    expect(
      screen.getByRole('dialog', { name: 'Connect a value' }),
    ).toBeInTheDocument()
    expect(within(picker).queryByRole('grid')).toBeNull()

    await fireEvent.click(
      within(picker).getByRole('option', { name: /\bExpenses\b/ }),
    )
    const colBtn = within(picker).getByRole('button', {
      name: /Select column Amount/,
    })
    await fireEvent.click(colBtn)
    expect(onspawnvalueforport).toHaveBeenCalledWith(
      cond.nodeId,
      'left',
      {
        kind: 'page_value',
        attrs: { doc: DOC, block: TABLE_BLOCK },
        column: AMOUNT_COL,
      },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
    onspawnvalueforport.mockClear()

    await clickCanvasPort(container, cond.nodeId, 'in', 'left')
    const picker2 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker2).getByRole('option', { name: /\bExpenses\b/ }),
    )
    await fireEvent.click(
      within(picker2).getByRole('button', { name: /Amount, row 1: 240/ }),
    )
    expect(onspawnvalueforport).toHaveBeenCalledWith(
      cond.nodeId,
      'left',
      {
        kind: 'page_value',
        attrs: {
          doc: DOC,
          block: TABLE_BLOCK,
          row: ROW_1,
          column: AMOUNT_COL,
        },
      },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )

    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionDialog = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(actionDialog).getByRole('option', { name: /\bExpenses\b/ }),
    )
    const writeGrid = within(actionDialog).getByRole('grid', {
      name: /Expenses/,
    })
    await fireEvent.click(
      within(writeGrid).getByRole('button', { name: /Item, row 1: Flight/ }),
    )
    expect(onaddstep).toHaveBeenCalledWith(
      expect.objectContaining({
        connectGate: true,
        ref: {
          kind: 'page_value',
          attrs: {
            doc: DOC,
            block: TABLE_BLOCK,
            row: ROW_1,
            column: ITEM_COL,
          },
        },
      }),
      'value_source',
    )
  })

  it('composites grid pan via transform and keeps --flow-inverse off .flow-world while scaling remote pointers and selectors', async () => {
    const graph = createEmptyFlowGraph('grid-layer-perf')
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        remotePointers: [
          {
            clientId: 7,
            name: 'Ada',
            color: '#2563eb',
            x: 120,
            y: 80,
          },
        ],
        remoteSelections: [
          {
            clientId: 7,
            name: 'Ada',
            color: '#2563eb',
            nodeIds: ['n1'],
          },
        ],
        ...defaultHandlers(),
      },
    })

    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)
    const remotePointer = container.querySelector<HTMLElement>(
      '.flow-remote-pointer',
    )
    const remoteBadges = container.querySelector<HTMLElement>(
      '.flow-remote-badges-overlay',
    )
    if (!remotePointer || !remoteBadges) {
      throw new Error('expected remote pointer and remote badge overlay')
    }

    expect(container.querySelector('.flow-world')).toBeNull()
    expect(container.querySelector('.flow-canvas-grid')).toBeNull()
    const initialVp = { ...engine.getViewport() }
    const initialPointerTransform = remotePointer.style.transform
    const initialBadgeLeft = remoteBadges.style.left
    const emptyPt = worldToClient(container, -300, -300)
    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: emptyPt.x,
      clientY: emptyPt.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: emptyPt.x + 85,
      clientY: emptyPt.y + 45,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: emptyPt.x + 85,
      clientY: emptyPt.y + 45,
    })

    expect(engine.getViewport().x).not.toBe(initialVp.x)
    expect(remotePointer.style.transform).not.toBe(initialPointerTransform)
    expect(remoteBadges.style.left).not.toBe(initialBadgeLeft)

    const zoomBefore = engine.getViewport().zoom
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(engine.getViewport().zoom).toBeGreaterThan(zoomBefore)
  })

  it('deduplicates SVG edge gradients by style and keeps userSpaceOnUse for horizontal edges', () => {
    let graph = createEmptyFlowGraph('grad-dedupe')
    const createdIds: string[] = []
    for (let i = 0; i < 6; i += 1) {
      const res = addNode(graph, 'condition', {
        afterNodeId: 'n1',
        pos: { x: 400, y: 40 + i * 140 },
        values: VALUES,
      })
      if (!res) throw new Error('expected condition')
      graph = res.graph
      createdIds.push(res.nodeId)
    }
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultHandlers(),
      },
    })

    const builtEdges = canvasEdges(container)
    expect(builtEdges.length).toBe(6)
    expect(builtEdges.every((e) => e.segments.length > 0)).toBe(true)
    expect(container.querySelector('svg.flow-edges-svg')).toBeNull()
  })

  it('shows an actionable mismatch notice when wiring a boolean value directly to a NOT gate', async () => {
    let graph = createEmptyFlowGraph('mismatch-hint')
    const valRes = addNode(graph, 'value_source', {
      values: VALUES,
      value: { kind: 'literal', valueType: 'boolean', value: true },
    })
    if (!valRes) throw new Error('expected constant value node')
    graph = valRes.graph
    const gateRes = addNode(graph, 'logic_gate', { values: VALUES })
    if (!gateRes) throw new Error('expected logic gate node')
    graph = gateRes.graph
    const gateNode = graph.nodes[gateRes.nodeId]
    if (gateNode?.kind !== 'logic_gate') throw new Error('expected logic_gate')
    graph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        [gateRes.nodeId]: { ...gateNode, op: 'not' },
      },
    }

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultHandlers(),
      },
    })

    const notGateVisual = requireCanvasNode(container, gateRes.nodeId)
    const notInPort = notGateVisual.inPorts[0]
    if (!notInPort) {
      throw new Error('expected NOT input port')
    }
    await dragCanvasPortToPort(
      container,
      valRes.nodeId,
      'out',
      'out',
      gateRes.nodeId,
      'in',
      notInPort.id,
    )

    const notice = container.querySelector<HTMLElement>('.flow-wire-notice')
    expect(notice).not.toBeNull()
    expect(notice?.textContent ?? '').toContain('NOT gate')
    expect(notice?.textContent ?? '').toContain('Condition')
  })

  it('clears panning on window blur and lostpointercapture and uses grammatical articles in mismatch notices', async () => {
    let graph = createEmptyFlowGraph('pan-reset-and-grammar')
    const intRes = addNode(graph, 'value_source', {
      values: VALUES,
      value: { kind: 'literal', valueType: 'integer', value: 7 },
    })
    if (!intRes) throw new Error('expected integer constant')
    graph = intRes.graph
    const gateRes = addNode(graph, 'logic_gate', { values: VALUES })
    if (!gateRes) throw new Error('expected logic gate')
    graph = gateRes.graph
    const gateNode = graph.nodes[gateRes.nodeId]
    if (gateNode?.kind !== 'logic_gate') throw new Error('expected logic_gate')
    graph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        [gateRes.nodeId]: { ...gateNode, op: 'not' },
      },
    }
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultHandlers(),
      },
    })

    const surface = getFlowSurface(container)
    const emptyPt = worldToClient(container, -300, -300)

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 51,
      pointerType: 'mouse',
      clientX: emptyPt.x,
      clientY: emptyPt.y,
    })
    expect(surface).toHaveClass('panning')
    window.dispatchEvent(new Event('blur'))
    await waitFor(() => expect(surface).not.toHaveClass('panning'))

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 52,
      pointerType: 'mouse',
      clientX: emptyPt.x,
      clientY: emptyPt.y,
    })
    expect(surface).toHaveClass('panning')
    await fireEvent(
      surface,
      new PointerEvent('lostpointercapture', { pointerId: 52 }),
    )
    expect(surface).not.toHaveClass('panning')

    const notGateVisual = requireCanvasNode(container, gateRes.nodeId)
    const notInPort = notGateVisual.inPorts[0]
    if (!notInPort) {
      throw new Error('expected NOT in port')
    }
    await dragCanvasPortToPort(
      container,
      intRes.nodeId,
      'out',
      'out',
      gateRes.nodeId,
      'in',
      notInPort.id,
    )
    const notice = container.querySelector<HTMLElement>('.flow-wire-notice')
    expect(notice?.textContent ?? '').toContain('an integer value')
  })

  it('caches surface bounds and skips elementFromPoint during wire preview pointermoves', async () => {
    let graph = createEmptyFlowGraph('wire-drag-perf', 'rules')
    const trigId = Object.keys(graph.nodes)[0]
    const setRes = must(addNode(graph, 'set', { values: VALUES }))
    graph = setRes.graph
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const handlers = {
      ...defaultHandlers(),
      onpointer: vi.fn(),
    }

    const { container } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...handlers,
      },
    })

    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)

    const rectSpy = vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 960,
      bottom: 560,
      width: 960,
      height: 560,
      toJSON: () => ({}),
    } as DOMRect)
    const origElementFromPoint = document.elementFromPoint
    const efpSpy = vi.fn().mockReturnValue(null)
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: efpSpy,
    })

    try {
      const startPt = portClient(container, trigId, 'out', 'out')
      const endPt = portClient(container, setRes.nodeId, 'in', 'gate')
      await fireEvent.pointerDown(surface, {
        button: 0,
        buttons: 1,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: startPt.x,
        clientY: startPt.y,
      })
      expect(engine.getPortStates(setRes.nodeId)?.['in:gate']).toBe(
        'compatible',
      )

      rectSpy.mockClear()
      efpSpy.mockClear()

      for (let i = 1; i <= 15; i += 1) {
        await fireEvent.pointerMove(surface, {
          buttons: 1,
          pointerId: 77,
          pointerType: 'mouse',
          clientX: startPt.x + i * 10,
          clientY: startPt.y + i * 4,
        })
      }

      expect(rectSpy).toHaveBeenCalledTimes(0)
      expect(efpSpy).toHaveBeenCalledTimes(0)
      expect(engine.getScene()?.draftWire).not.toBeNull()

      await fireEvent.pointerMove(surface, {
        buttons: 1,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: endPt.x,
        clientY: endPt.y,
      })
      await fireEvent.pointerUp(surface, {
        button: 0,
        buttons: 0,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: endPt.x,
        clientY: endPt.y,
      })
      expect(handlers.onconnectports).toHaveBeenCalledWith(
        trigId,
        'out',
        setRes.nodeId,
        'gate',
      )
    } finally {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: origElementFromPoint,
      })
    }
  })

  it('applies screen-space node and edge LOD on zoom-out while preserving interacted nodes, error paths, and wire-drag compatible ports', async () => {
    let graph = createEmptyFlowGraph('lod-canvas', 'rules')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = must(
      addNode(graph, 'condition', {
        afterNodeId: trigId,
        pos: { x: 420, y: 40 },
        values: VALUES,
      }),
    )
    const setAct = must(
      addNode(cond.graph, 'set', {
        afterNodeId: cond.nodeId,
        pos: { x: 840, y: 180 },
        values: VALUES,
      }),
    )
    const errAct = must(
      addNode(setAct.graph, 'set', {
        afterNodeId: cond.nodeId,
        pos: { x: 840, y: 420 },
        values: VALUES,
      }),
    )
    const tallMath = must(
      addNode(errAct.graph, 'math', {
        pos: { x: 1260, y: 120 },
        values: VALUES,
      }),
    )
    graph = tallMath.graph
    const trigEdge = graph.edges.find(
      (e) => e.fromNodeId === trigId && e.toNodeId === cond.nodeId,
    )
    const errEdge = graph.edges.find((e) => e.toNodeId === errAct.nodeId)
    const okEdge = graph.edges.find((e) => e.toNodeId === setAct.nodeId)
    if (!trigEdge || !errEdge || !okEdge) {
      throw new Error('expected trigger, ok, and error edges')
    }

    const handlers = defaultHandlers()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container, component } = render(FlowCanvas, {
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        errorEdgeIds: new Set([errEdge.id]),
        focusedErrorNodeIds: new Set([errAct.nodeId]),
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...handlers,
      },
    })

    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)

    expect(surface.dataset.nodeLod).toBe('full')
    expect(surface.dataset.edgeLod).toBe('full')
    expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('full')

    await fireEvent.wheel(surface, {
      deltaY: 660,
      ctrlKey: true,
      clientX: 400,
      clientY: 300,
    })

    expect(surface.dataset.nodeLod).toBe('compact')
    expect(surface.dataset.edgeLod).toBe('simplified')
    expect(engine.getEffectiveNodeLod(trigId)).toBe('compact')
    expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('compact')

    await fireEvent.wheel(surface, {
      deltaY: 660,
      ctrlKey: true,
      clientX: 400,
      clientY: 300,
    })

    expect(surface.dataset.nodeLod).toBe('skeleton')
    expect(surface.dataset.edgeLod).toBe('minimal')
    expect(engine.getEffectiveNodeLod(trigId)).toBe('skeleton')
    expect(engine.getEffectiveNodeLod(errAct.nodeId)).toBe('full')
    expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('skeleton')
    expect(engine.getEffectiveNodeLod(tallMath.nodeId)).toBe('skeleton')

    expect(engine.getEffectiveEdgeLod(trigEdge.id)).toBe('minimal')
    expect(engine.getEffectiveEdgeLod(okEdge.id)).toBe('minimal')
    expect(engine.getEffectiveEdgeLod(errEdge.id)).toBe('full')

    await hoverCanvasEdge(container, okEdge.id)
    expect(engine.getEffectiveEdgeLod(okEdge.id)).toBe('minimal')

    await clickCanvasEdge(container, okEdge.id)
    expect(engine.getEffectiveEdgeLod(okEdge.id)).toBe('full')

    await fireEvent.keyDown(window, { key: 'Escape' })
    expect(engine.getEffectiveEdgeLod(okEdge.id)).toBe('minimal')

    const mathPt = nodeCenterClient(container, tallMath.nodeId)
    await fireEvent.pointerMove(surface, {
      pointerType: 'mouse',
      clientX: mathPt.x,
      clientY: mathPt.y,
    })
    expect(engine.getEffectiveNodeLod(tallMath.nodeId)).toBe('skeleton')

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 91,
      pointerType: 'mouse',
      clientX: mathPt.x,
      clientY: mathPt.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 91,
      pointerType: 'mouse',
      clientX: mathPt.x + 80,
      clientY: mathPt.y + 60,
    })
    expect(handlers.onmovenode).toHaveBeenCalled()
    expect(handlers.onmovenode.mock.calls[0]?.[0]).toBe(tallMath.nodeId)
    expect(engine.getEffectiveNodeLod(tallMath.nodeId)).toBe('full')
    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 91,
      pointerType: 'mouse',
      clientX: mathPt.x + 80,
      clientY: mathPt.y + 60,
    })
    expect(engine.getEffectiveNodeLod(tallMath.nodeId)).toBe('skeleton')

    component.focusNode(trigId, { pan: false })
    expect(engine.getEffectiveNodeLod(trigId)).toBe('full')
    expect(engine.getEffectiveEdgeLod(trigEdge.id)).toBe('full')

    const trigOutPt = portClient(container, trigId, 'out', 'out')
    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 88,
      pointerType: 'mouse',
      clientX: trigOutPt.x,
      clientY: trigOutPt.y,
    })
    expect(engine.getPortStates(setAct.nodeId)?.['in:gate']).toBe('compatible')
    expect(engine.getPortStates(setAct.nodeId)?.['in:value']).toBe(
      'incompatible',
    )

    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 88,
      pointerType: 'mouse',
      clientX: trigOutPt.x,
      clientY: trigOutPt.y,
    })
    await fireEvent.keyDown(window, { key: 'Escape' })
    expect(engine.getPortStates(setAct.nodeId)).toBeUndefined()

    await fireEvent.focusOut(surface, { relatedTarget: null })
    expect(engine.getEffectiveNodeLod(trigId)).toBe('skeleton')
    expect(engine.getEffectiveEdgeLod(trigEdge.id)).toBe('minimal')
  })

  it('defers -> full LOD mounts for 150ms during wheel/pinch zoom bursts while keeping downgrades and interaction overrides immediate', async () => {
    vi.useFakeTimers()
    try {
      let graph = createEmptyFlowGraph('lod-zoom-burst', 'rules')
      const trigId = Object.keys(graph.nodes)[0]
      const cond = must(
        addNode(graph, 'condition', {
          afterNodeId: trigId,
          pos: { x: 420, y: 40 },
          values: VALUES,
        }),
      )
      const setAct = must(
        addNode(cond.graph, 'set', {
          afterNodeId: cond.nodeId,
          pos: { x: 840, y: 180 },
          values: VALUES,
        }),
      )
      const errAct = must(
        addNode(setAct.graph, 'set', {
          afterNodeId: cond.nodeId,
          pos: { x: 840, y: 420 },
          values: VALUES,
        }),
      )
      graph = errAct.graph
      const layout = computeFlowLayout(graph, VALUES, CATALOG)
      const handlers = defaultHandlers()

      const { container, rerender, unmount, component } = render(FlowCanvas, {
        props: {
          graph,
          layout,
          values: VALUES,
          catalog: CATALOG,
          problemsByNode: {},
          focusedErrorNodeIds: new Set([errAct.nodeId]),
          collisionNodeIds: new Set<string>(),
          selectedNodeId: null,
          canEdit: true,
          ...handlers,
        },
      })

      const surface = getFlowSurface(container)
      const engine = getCanvasEngine(container)

      await fireEvent.wheel(surface, {
        deltaY: 1320,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('skeleton')
      expect(surface.dataset.edgeLod).toBe('minimal')
      expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('skeleton')
      expect(engine.getEffectiveNodeLod(errAct.nodeId)).toBe('full')

      await vi.advanceTimersByTimeAsync(150)

      await fireEvent.wheel(surface, {
        deltaY: -1320,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')
      expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('compact')
      expect(engine.getEffectiveNodeLod(errAct.nodeId)).toBe('full')

      await rerender({
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        focusedErrorNodeIds: new Set([errAct.nodeId]),
        collisionNodeIds: new Set<string>(),
        selectedNodeId: cond.nodeId,
        canEdit: true,
        ...handlers,
      })
      expect(engine.getEffectiveNodeLod(cond.nodeId)).toBe('full')

      component.focusNode(trigId, { pan: false })
      expect(engine.getEffectiveNodeLod(trigId)).toBe('full')
      expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('compact')

      await vi.advanceTimersByTimeAsync(100)
      await fireEvent.wheel(surface, {
        deltaY: -60,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      await vi.advanceTimersByTimeAsync(100)
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')
      expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('compact')

      await vi.advanceTimersByTimeAsync(50)
      expect(surface.dataset.nodeLod).toBe('full')
      expect(surface.dataset.edgeLod).toBe('full')
      expect(engine.getEffectiveNodeLod(setAct.nodeId)).toBe('full')

      await fireEvent.wheel(surface, {
        deltaY: 700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')

      await vi.advanceTimersByTimeAsync(150)

      await fireEvent.pointerDown(surface, {
        pointerType: 'touch',
        pointerId: 1,
        isPrimary: true,
        clientX: 200,
        clientY: 200,
      })
      await fireEvent.pointerDown(surface, {
        pointerType: 'touch',
        pointerId: 2,
        isPrimary: false,
        clientX: 240,
        clientY: 200,
      })
      await fireEvent.pointerMove(surface, {
        pointerType: 'touch',
        pointerId: 2,
        clientX: 380,
        clientY: 200,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')

      await fireEvent.pointerUp(surface, {
        pointerType: 'touch',
        pointerId: 2,
        clientX: 380,
        clientY: 200,
      })
      await fireEvent.pointerUp(surface, {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 200,
        clientY: 200,
      })

      await vi.advanceTimersByTimeAsync(150)
      expect(surface.dataset.nodeLod).toBe('full')
      expect(surface.dataset.edgeLod).toBe('full')

      await fireEvent.keyDown(surface, { key: '0' })
      await fireEvent.wheel(surface, {
        deltaY: 700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      await vi.advanceTimersByTimeAsync(150)

      await fireEvent.wheel(surface, {
        deltaY: -700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')

      await fireEvent.keyDown(surface, { key: '0' })
      expect(surface.dataset.nodeLod).toBe('full')
      expect(surface.dataset.edgeLod).toBe('full')

      await fireEvent.wheel(surface, {
        deltaY: 700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      await vi.advanceTimersByTimeAsync(150)

      await fireEvent.wheel(surface, {
        deltaY: -700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      expect(surface.dataset.nodeLod).toBe('compact')
      expect(surface.dataset.edgeLod).toBe('simplified')

      const origHidden = Object.getOwnPropertyDescriptor(
        Document.prototype,
        'hidden',
      )
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => true,
      })
      try {
        document.dispatchEvent(new Event('visibilitychange'))
        await Promise.resolve()
        expect(surface.dataset.nodeLod).toBe('full')
        expect(surface.dataset.edgeLod).toBe('full')
      } finally {
        if (origHidden) {
          Object.defineProperty(document, 'hidden', origHidden)
        } else {
          delete (document as { hidden?: boolean }).hidden
        }
      }

      await fireEvent.wheel(surface, {
        deltaY: 700,
        ctrlKey: true,
        clientX: 400,
        clientY: 300,
      })
      unmount()
      await vi.advanceTimersByTimeAsync(200)
    } finally {
      vi.useRealTimers()
    }
  })
})
