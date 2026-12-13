import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import { scheduleFromTrigger } from '@/lib/models/automations/automations'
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
  NODE_PORT_Y,
} from '@/lib/models/automations/flowLayout'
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
  // FR-AUTO-229, FR-AUTO-230, FR-AUTO-169, DR-0077: Value Source cards (distinct text vs number types),
  // atomic Conditions, AND Logic Gate, read-only removed loop badge, ZERO "Rule 1" chrome,
  // empty Trigger hides + Add step, and palette invalid-step prevention.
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

    // Zero "Rule 1" / "Rule 2" / "Add rule" / "Move rule" strings anywhere in the rendered canvas
    expect(container.querySelector('.flow-lane-band')).toBeNull()
    expect(container.textContent).not.toMatch(
      /Rule 1|Rule 2|Add rule|Move rule/i,
    )

    // Value Source cards expose distinct `data-value-type` attributes (`string` vs `integer`)
    const valCards = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ]
    expect(valCards.length).toBeGreaterThanOrEqual(2)
    expect(valCards.some((el) => el.dataset.valueType === 'string')).toBe(true)
    expect(valCards.some((el) => el.dataset.valueType === 'integer')).toBe(true)

    expect(
      container.querySelectorAll('[data-category="condition"]').length,
    ).toBe(2)
    expect(
      container.querySelectorAll('[data-category="logic_gate"]').length,
    ).toBe(1)
    expect(screen.getByText('Match All')).toBeInTheDocument()
    // Compact Map List card renders without inline dashed loop container chrome (FR-AUTO-261)
    expect(container.querySelector('.flow-loop-container')).toBeNull()

    // Floating trailing `+ Add step` button is removed now that pulling wires creates blocks
    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)

    // Pulling a wire from `loopId` (`Then` output on a value-change trigger branch) disables Plugin Call (FR-AUTO-133)
    const loopThenPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(loopId)}"][data-port-side="out"][data-port-id="then"]`,
    )
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!loopThenPort || !surface)
      throw new Error('expected loop Then port and canvas surface')
    await fireEvent.pointerDown(loopThenPort, {
      button: 0,
      buttons: 1,
      pointerId: 12,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 12,
      clientX: 220,
      clientY: 100,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 12,
      clientX: 220,
      clientY: 100,
    })
    const dialog = screen.getByRole('dialog', { name: 'Connect new block' })
    const pluginBtn = within(dialog).getByRole('button', {
      name: /Slack\.post/,
    })
    expect(pluginBtn).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(pluginBtn)
    expect(handlers.oncreatedropnode).not.toHaveBeenCalled()

    // Search filters to Write #Status reference gate and allows creating+connecting after loopId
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

    // Toolbar does not offer retired For Each Loop (`DR-0087`)
    expect(
      screen.queryByRole('button', { name: /For Each/i }),
    ).toBeNull()
  })

  // Floating trailing `+ Add step` button stays omitted on both empty and configured Triggers (users pull wires or use Block Add Bar).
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

  // FR-AUTO-229, FR-AUTO-234, FR-AUTO-231, DR-0077: Floating Block Add Bar (+ Plugin 8),
  // 20px magnetic grid snap (+ Alt bypass), Canvas shortcuts (1–8, F, T, +, -, 0),
  // roving-tabindex spatial navigation, and non-draggable inner loop cards.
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

    // Single tab stop on active trigger node, ArrowRight moves spatially
    const triggerCell = container.querySelector<HTMLElement>(
      `[data-node-id="${triggerId}"]`,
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

    // Floating Block Add Bar buttons + corner keycaps (1-6, no standalone + Plugin per FR-AUTO-281)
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

    // + Trigger opens palette with `Triggers` + per-plugin section (`Slack`)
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

    // + Value opens palette with `Values` + per-plugin section (`Slack`)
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

    // Floating Canvas Controls toolbar: Zoom in + single Tidy layout button
    const toolbar = screen.getByRole('toolbar', { name: 'Canvas controls' })
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Zoom in' }),
    )
    expect(within(toolbar).getByText('110%')).toBeInTheDocument()
    await fireEvent.click(
      within(toolbar).getByRole('button', { name: 'Tidy layout' }),
    )
    expect(handlers.ontidy).toHaveBeenCalledOnce()

    // Single-key Canvas shortcuts (`2` Value palette, `t` Tidy, `0` reset zoom 100%, `-` Zoom out)
    handlers.onaddstep.mockClear()
    handlers.ontidy.mockClear()
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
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

    // Dragging a node card snaps magnetically to FLOW_GRID_SIZE (20px) unless Alt is held
    const header = triggerCell.querySelector<HTMLElement>('.flow-node-header')
    if (!header) throw new Error('expected node header')
    await fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      clientX: 113,
      clientY: 127,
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
      clientX: 113,
      clientY: 127,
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
      clientX: 113,
      clientY: 127,
    })

    // Inner Map List cards are not rendered on the root canvas (they live inside their own Hero-expanded scope)
    expect(container.querySelector(`[data-node-id="${innerId}"]`)).toBeNull()
    expect(header).toHaveClass('draggable')
  })

  // DR-0077: Pull-to-spawn from a data input port (drag out to empty canvas) AND click on
  // an unconnected Condition Input port open the searchable `Connect a value` popover.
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

    // 1. Clicking unconnected Condition Input port opens Connect-a-Value popover
    const condLeft = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${cond.nodeId}"][data-port-id="left"]`,
    )
    if (!condLeft) throw new Error('expected Condition left port')
    await fireEvent.click(condLeft)
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.input(
      within(picker).getByRole('searchbox', {
        name: 'Search values to connect',
      }),
      { target: { value: 'Status' } },
    )
    await fireEvent.click(
      within(picker).getByRole('button', { name: /#Status/ }),
    )
    expect(handlers.onspawnvalueforport).toHaveBeenCalledWith(
      cond.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )

    // 2. Dragging left from Set #Confidence (integer) `value` port onto empty canvas opens Connect-a-Value
    //    and strictly omits incompatible string #Status while offering integer #Confidence (FR-AUTO-251)!
    handlers.onspawnvalueforport.mockClear()
    const setValPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${setNode.nodeId}"][data-port-id="value"]`,
    )
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    if (!setValPort) throw new Error('expected Set value port')
    await fireEvent.pointerDown(setValPort, {
      button: 0,
      pointerId: 7,
      clientX: 300,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 7,
      clientX: 220,
      clientY: 200,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 7,
      clientX: 220,
      clientY: 200,
    })

    const dragPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(dragPicker).queryByRole('button', { name: /#Status/ }),
    ).toBeNull()
    expect(
      within(dragPicker).queryByRole('button', {
        name: /New (text|string) value/,
      }),
    ).toBeNull()

    const confOpt = within(dragPicker).getByRole('button', {
      name: /#Confidence/,
    })
    await fireEvent.click(confOpt)
    expect(handlers.onspawnvalueforport).toHaveBeenCalledWith(
      setNode.nodeId,
      'value',
      { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )
  })

  // FR-AUTO-236, FR-AUTO-234: Interactive port wiring (click/keyboard + incompatible rejection)
  // and bidirectional type-constrained '+' wire insertion & disconnect.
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

    // 1. Clicking '+' on [#Status : string] -> [Set #Title : string] wire shows ONLY string->string transforms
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
      `[data-port-node-id="${CSS.escape(confVal.nodeId)}"][data-port-side="out"][data-port-id="out"]`,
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
    expect(screen.getByText(/Cannot connect/i)).toBeInTheDocument()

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
    // FR-AUTO-295: header omits the old `1 issue` chip; error state stays via `.has-error` and aria-label.
    expect(within(triggerCard).queryByText('1 issue')).toBeNull()
    expect(triggerCard.getAttribute('aria-label')).toContain('1 error')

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
      within(toolbar).getByRole('button', { name: 'Tidy layout' }),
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

  // FR-AUTO-231, DR-0077: multi-port dots and per-type SVG markers lock to shared port.offsetY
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

    const triggerEl = container.querySelector<HTMLElement>(
      `[data-node-id="${triggerId}"]`,
    )
    const loopEl = container.querySelector<HTMLElement>(
      `[data-node-id="${loopId}"]`,
    )
    expect(triggerEl?.style.getPropertyValue('--flow-port-y')).toBe(
      `${NODE_PORT_Y}px`,
    )
    expect(loopEl?.style.getPropertyValue('--flow-port-y')).toBe(
      `${NODE_PORT_Y}px`,
    )

    // 2 bool (`When`) markers + 1 red error marker + 1 green trace-ok marker + 7 per-type data markers (text, number, boolean, time, list, object, default)
    const markers = [...container.querySelectorAll<SVGMarkerElement>('marker')]
    expect(markers.length).toBe(11)
    for (const marker of markers) {
      expect(marker.getAttribute('markerUnits')).toBe('userSpaceOnUse')
      expect(marker.getAttribute('orient')).toBe('auto')
      expect(marker.getAttribute('refX')).toBe('15')
      expect(marker.getAttribute('refY')).toBe('5')
    }
    expect(markers.some((m) => m.id.endsWith('-arrow-data-text'))).toBe(true)
    expect(markers.some((m) => m.id.endsWith('-arrow-data-number'))).toBe(true)
  })

  // FR-AUTO-236: wiring a data output directly into a Logic Gate opens a bidirectional
  // type-checked Condition bridge palette, cron expression stays visible, and `+ Plugin` opens both.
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

    // Reloaded weekday schedule displays both human description and cron badge
    const trigText =
      container.querySelector(`[data-node-id="${trigId}"]`)?.textContent ?? ''
    expect(trigText).toContain('weekdays at 09:00')
    expect(trigText).toContain('0 9 * * 1-5')

    // FR-AUTO-281: `+ Value` (2) exposes installed Plugin Queries under per-plugin section (`Slack`),
    // and `+ Action` (6) exposes installed Plugin Calls under per-plugin section (`Slack`)!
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
      within(slackActionGroup).getByRole('button', { name: /Slack\.post/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.keyDown(document, { key: 'Escape' })

    // Numeric #Confidence -> AND in:add highlights compatible, excludes is_empty, bridges on >=
    const confOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(confRes.nodeId)}"][data-port-side="out"][data-port-id="out"]`,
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

    // Text #Status -> AND in:add includes is empty
    const statusOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(statusRes.nodeId)}"][data-port-side="out"][data-port-id="out"]`,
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

  // FR-AUTO-244, FR-AUTO-245, FR-AUTO-246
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

      // 1. FR-AUTO-244, FR-AUTO-309: cards omit both inline header delete buttons and pop-under floating delete trails (deletion lives in FlowInspector header & Delete key)
      const compCard = container.querySelector<HTMLElement>(
        `[data-node-id="${CSS.escape(comp.nodeId)}"]`,
      )
      if (!compCard) throw new Error('expected compose card')
      expect(compCard.querySelector('.flow-node-floating-actions')).toBeNull()
      expect(compCard.querySelector('.flow-node-floating-trail')).toBeNull()
      expect(compCard.querySelector('.flow-node-floating-delete')).toBeNull()

      // 2. FR-AUTO-245: animated directional progress-bar SVG wire gradients + pause/play toggle + filled/hollow port classes
      const edgePaths = container.querySelectorAll<SVGPathElement>(
        'path.flow-edge-path',
      )
      expect(edgePaths.length).toBeGreaterThanOrEqual(2)
      for (const pathEl of edgePaths) {
        expect(pathEl.style.stroke).toMatch(/^url\("?#.*-edge-grad-\d+"?\)$/)
      }
      const repeatingGradients =
        container.querySelectorAll<SVGLinearGradientElement>(
          'svg.flow-edges-svg defs linearGradient[gradientUnits="userSpaceOnUse"][spreadMethod="repeat"]',
        )
      expect(repeatingGradients.length).toBe(edgePaths.length)
      const animators = container.querySelectorAll(
        'svg.flow-edges-svg defs linearGradient animateTransform[attributeName="gradientTransform"][type="translate"][repeatCount="indefinite"]',
      )
      expect(animators.length).toBe(edgePaths.length)
      for (const anim of animators) {
        expect(anim.getAttribute('from')).toBe('0 0')
        const [toX, toY] = (anim.getAttribute('to') ?? '')
          .split(' ')
          .map(Number)
        expect(Math.hypot(toX, toY)).toBeCloseTo(160, 0)
      }

      // Pause/Play control toggles animated shimmer to static directional gradient without `aria-pressed` (WCAG 2.2.2)
      const pauseBtn = screen.getByRole('button', {
        name: 'Pause wire flow animation',
      })
      expect(pauseBtn).not.toHaveAttribute('aria-pressed')
      await fireEvent.click(pauseBtn)
      expect(
        container.querySelectorAll(
          'svg.flow-edges-svg defs linearGradient animateTransform',
        ).length,
      ).toBe(0)
      expect(
        container.querySelectorAll(
          'svg.flow-edges-svg defs linearGradient[gradientUnits="userSpaceOnUse"]',
        ).length,
      ).toBe(edgePaths.length)
      const playBtn = screen.getByRole('button', {
        name: 'Play wire flow animation',
      })
      expect(playBtn).not.toHaveAttribute('aria-pressed')
      await fireEvent.click(playBtn)
      expect(
        container.querySelectorAll(
          'svg.flow-edges-svg defs linearGradient animateTransform',
        ).length,
      ).toBe(edgePaths.length)

      expect(
        container.querySelectorAll('.flow-port.flow-port-bool').length,
      ).toBeGreaterThan(0)
      expect(
        container.querySelectorAll('.flow-port.flow-port-data.flow-port-in')
          .length,
      ).toBeGreaterThan(0)
      expect(
        container.querySelectorAll('.flow-port.flow-port-data.flow-port-out')
          .length,
      ).toBeGreaterThan(0)

      // 3. FR-AUTO-246: inline field name input on Compose card updates key without triggering card actions
      const fieldInput = compCard.querySelector<HTMLInputElement>(
        'input.flow-port-name-input',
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

  // FR-AUTO-245: prefers-reduced-motion falls back to static directional gradients and omits the pause toggle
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
      expect(
        container.querySelectorAll(
          'svg.flow-edges-svg defs linearGradient[gradientUnits="userSpaceOnUse"]',
        ).length,
      ).toBeGreaterThan(0)
      expect(
        container.querySelectorAll(
          'svg.flow-edges-svg defs linearGradient animateTransform',
        ).length,
      ).toBe(0)
      expect(
        screen.queryByRole('button', { name: /wire flow animation/i }),
      ).not.toBeInTheDocument()
    } finally {
      matchMediaSpy.mockRestore()
    }
  })

  // FR-AUTO-251, FR-AUTO-252: Dragging from `at place` on weather.current(...) strictly filters
  // recommendations, offers a `{ lat, lng }` place object (never `New text value`), and
  // multi-port Transform / Plugin Query cards omit redundant header type chips.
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

    // FR-AUTO-252: Plugin Query header omits redundant `{ code: ... }` / `object` chip
    const pqCard = container.querySelector<HTMLElement>(
      `[data-node-id="${pq.nodeId}"]`,
    )
    if (!pqCard) throw new Error('expected Plugin Query card')
    expect(
      pqCard.querySelector('.flow-node-header .flow-type-badge'),
    ).toBeNull()
    expect(pqCard.textContent).not.toContain('{ code:')

    // FR-AUTO-251: Dragging left from `at place` opens Connect a value with `New place`, no text fallback, and no incompatible pills
    const atPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${pq.nodeId}"][data-port-id="arg:0"]`,
    )
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    if (!atPort) throw new Error('expected at place port')
    await fireEvent.pointerDown(atPort, {
      button: 0,
      pointerId: 11,
      clientX: 300,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 11,
      clientX: 200,
      clientY: 200,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 11,
      clientX: 200,
      clientY: 200,
    })

    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(within(picker).queryByRole('button', { name: /#Status/ })).toBeNull()
    expect(
      within(picker).queryByRole('button', { name: /#Confidence/ }),
    ).toBeNull()
    expect(within(picker).queryByRole('button', { name: /^today / })).toBeNull()
    expect(
      within(picker).queryByRole('button', { name: /New (text|string) value/ }),
    ).toBeNull()

    const newPlaceBtn = within(picker).getByRole('button', {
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

  // FR-AUTO-255, FR-AUTO-256: workspace Canvas pan/zoom parity (middle-mouse pan,
  // smooth Ctrl+wheel zoom, Shift+wheel horizontal pan, clickable Reset zoom button,
  // Ctrl+/-/0 shortcuts) and contextual port error ring on offending input ports.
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

    // FR-AUTO-255, FR-AUTO-295: offending input port gets `.port-error` and red gate label
    // with accessible `aria-label`, and omits native `title` tooltips on gates.
    const errPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${addedSet.nodeId}"][data-port-side="in"][data-port-id="value"]`,
    )
    expect(errPort).toHaveClass('port-error')
    expect(errPort?.getAttribute('title')).toBeNull()
    expect(errPort?.getAttribute('aria-label')).toContain(
      'Type mismatch on Value input',
    )

    // FR-AUTO-256: clickable Reset zoom readout resets zoom to 100% (matching CanvasBlock)
    const resetZoomBtn = screen.getByRole('button', { name: 'Reset zoom' })
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(resetZoomBtn.textContent?.trim()).not.toBe('100%')
    await fireEvent.click(resetZoomBtn)
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')

    // Ctrl+wheel smoothly zooms; Ctrl+0 resets back to 100%
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    const world = container.querySelector<HTMLElement>('.flow-world')
    if (!world) throw new Error('expected flow-world')

    await fireEvent.wheel(surface, {
      deltaY: -120,
      ctrlKey: true,
      clientX: 400,
      clientY: 300,
    })
    expect(resetZoomBtn.textContent?.trim()).not.toBe('100%')

    await fireEvent.keyDown(document, { key: '0', ctrlKey: true })
    expect(resetZoomBtn.textContent?.trim()).toBe('100%')

    // Shift+wheel pans horizontally when deltaX is 0
    const beforeWheelTransform = world.style.transform
    await fireEvent.wheel(surface, { deltaX: 0, deltaY: 60, shiftKey: true })
    expect(world.style.transform).not.toBe(beforeWheelTransform)

    // Middle-mouse drag pans even when started over a node card
    const trigCard = container.querySelector<HTMLElement>(
      `[data-node-id="${trigId}"]`,
    )
    if (!trigCard) throw new Error('expected trigger card')
    const beforeMidPan = world.style.transform
    await fireEvent.pointerDown(trigCard, {
      button: 1,
      buttons: 4,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 4,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: 180,
      clientY: 150,
    })
    await fireEvent.pointerUp(surface, {
      button: 1,
      buttons: 0,
      pointerId: 42,
      pointerType: 'mouse',
      clientX: 180,
      clientY: 150,
    })
    expect(world.style.transform).not.toBe(beforeMidPan)
  })

  // FR-AUTO-254, FR-AUTO-261, FR-AUTO-262, FR-AUTO-265:
  // Compact Map List card gates opening via aria-disabled="true" until item shape
  // is known, renders Hero-expanded canvas with accessible breadcrumbs, non-deletable
  // Each item / Mapped item / Input anchors, remote "editing inside" avatars, and
  // allows nested Map List while disabling side-effect actions inside Map scope.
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
    // Attach a pass-through outer value via `pass:__add__` -> spawns separate Input block (`FR-AUTO-262`)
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
    const { container, rerender } = render(FlowCanvas, {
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

    // 1. Fresh empty Map List disables Open via aria-disabled="true" + tooltip on the button (and no top error banner)
    const emptyMapEl = container.querySelector<HTMLElement>(
      `[data-node-id="${emptyMap.nodeId}"]`,
    )
    if (!emptyMapEl) throw new Error('expected empty Map List card')
    const emptyOpenBtn = within(emptyMapEl).getByRole('button', { name: /Open/ })
    expect(emptyOpenBtn).toHaveAttribute('aria-disabled', 'true')
    expect(
      emptyMapEl.querySelector('.flow-map-open-tooltip')?.textContent?.trim(),
    ).toBe('Connect a list first')
    await fireEvent.click(emptyOpenBtn)
    expect(onopenmap).not.toHaveBeenCalled()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()

    // 2. Wired Map List enables Open, shows Ada's "editing inside" avatar, and hides Ada's inner pointer from root canvas
    const wiredMapEl = container.querySelector<HTMLElement>(
      `[data-node-id="${wiredMapRes.nodeId}"]`,
    )
    if (!wiredMapEl) throw new Error('expected wired Map List card')
    expect(
      wiredMapEl.querySelector('[data-map-inside-editor="Ada"]'),
    ).not.toBeNull()
    expect(container.querySelector('[data-flow-pointer="Ada"]')).toBeNull()
    expect(container.querySelector('[data-flow-pointer="Bob"]')).not.toBeNull()

    const wiredOpenBtn = within(wiredMapEl).getByRole('button', { name: /Open/ })
    expect(wiredOpenBtn).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(wiredOpenBtn)
    expect(onopenmap).toHaveBeenCalledWith(wiredMapRes.nodeId)

    // 3. Inside expanded Hero Map Canvas: breadcrumb nav, Back/Close, non-deletable Each item / Mapped item / Input anchors, Ada's pointer visible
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

    // Anchors: Each item (start), Mapped item (end), and separate Input block (input) — all non-deletable
    const anchors = container.querySelectorAll<HTMLElement>('.flow-node-anchor')
    expect(anchors).toHaveLength(3)
    for (const anchor of anchors) {
      expect(anchor.querySelector('.flow-node-floating-delete')).toBeNull()
      await fireEvent.keyDown(anchor, { key: 'Delete' })
    }
    expect(onremovenode).not.toHaveBeenCalled()

    // Dynamic #Amount column output is exposed on Each item
    expect(
      container.querySelector(
        `.flow-node-anchor[data-anchor="start"] [data-port-id="col_out:${AMOUNT_COL}"]`,
      ),
    ).not.toBeNull()

    // Toolbar inside Map scope disables Trigger & Action, allows nested Map List & If / Else in Transform palette
    expect(
      screen.getByRole('button', { name: 'Add Trigger' }),
    ).toHaveAttribute('aria-disabled', 'true')
    expect(
      screen.getByRole('button', { name: 'Add Action' }),
    ).toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Transform' }),
    )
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

    // Clicking root breadcrumb jumps to scope 0; Back/Close calls onclosemap
    await fireEvent.keyDown(document, { key: 'Escape' }) // dismisses palette
    await fireEvent.click(
      within(breadcrumbNav).getByRole('button', { name: /Flow/ }),
    )
    expect(onjumptoscope).toHaveBeenCalledWith(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close map canvas' }),
    )
    expect(onclosemap).toHaveBeenCalled()
  })

  // FR-AUTO-257, FR-AUTO-258, FR-AUTO-260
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

    // Wire once to Compose, Template, Logic Gate, and Plugin Query When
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

    // FR-AUTO-257: Plugin Query card renders `When` (`gate`) bool input port
    expect(
      container.querySelector(
        `[data-port-node-id="${pq.nodeId}"][data-port-side="in"][data-port-id="gate"]`,
      ),
    ).not.toBeNull()

    // FR-AUTO-258: Text template card renders `+ Drop input` and inline-editable input name
    const tplCard = container.querySelector<HTMLElement>(
      `[data-node-id="${tpl.nodeId}"]`,
    )
    if (!tplCard) throw new Error('expected Text template card')
    expect(
      tplCard.querySelector(
        `[data-port-node-id="${tpl.nodeId}"][data-port-id="input:__add__"]`,
      ),
    ).not.toBeNull()
    const inlineInput = within(tplCard).getByLabelText(
      /Input name for status/i,
    ) as HTMLInputElement
    expect(inlineInput.value).toBe('status')
    await fireEvent.input(inlineInput, { target: { value: 'phase' } })
    expect(onrenameport).toHaveBeenCalledWith(tpl.nodeId, 'input:i1', 'phase')

    // FR-AUTO-260: Click-connecting duplicate wires onto Compose `field:__add__`,
    // Template `input:__add__`, Logic Gate `in:add`, and PQ `gate` all no-op silently
    const statusOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${vStatus.nodeId}"][data-port-side="out"][data-port-id="out"]`,
    )
    const composeAdd = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${compose.nodeId}"][data-port-side="in"][data-port-id="field:__add__"]`,
    )
    const tplAdd = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${tpl.nodeId}"][data-port-side="in"][data-port-id="input:__add__"]`,
    )
    const trigOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${trigId}"][data-port-side="out"][data-port-id="out"]`,
    )
    const gateAdd = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${gate.nodeId}"][data-port-side="in"][data-port-id="in:add"]`,
    )
    const pqGate = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${pq.nodeId}"][data-port-side="in"][data-port-id="gate"]`,
    )
    if (!statusOut || !composeAdd || !tplAdd || !trigOut || !gateAdd || !pqGate) {
      throw new Error('expected ports for duplicate wire checks')
    }

    await fireEvent.click(statusOut)
    await fireEvent.click(composeAdd)
    await fireEvent.click(statusOut)
    await fireEvent.click(tplAdd)
    await fireEvent.click(trigOut)
    await fireEvent.click(gateAdd)
    await fireEvent.click(trigOut)
    await fireEvent.click(pqGate)

    expect(onconnectports).not.toHaveBeenCalled()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()
  })

  // FR-AUTO-267 (DR-0089): Renders `When` (`in:gate`) and `Then` (`out:then`) ports on
  // root-canvas `Plugin Query`, `Transform`, `Map List`, and `If / Else` (with `Condition`
  // predicate label), omits them on `Value` blocks, and highlights `in:gate` on causality errors.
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

    for (const opId of [pq.nodeId, math.nodeId, mapList.nodeId, ifElse.nodeId]) {
      expect(
        container.querySelector(
          `[data-port-node-id="${opId}"][data-port-side="in"][data-port-id="gate"]`,
        ),
        `expected in:gate on ${opId}`,
      ).not.toBeNull()
      expect(
        container.querySelector(
          `[data-port-node-id="${opId}"][data-port-side="out"][data-port-id="then"]`,
        ),
        `expected out:then on ${opId}`,
      ).not.toBeNull()
    }

    // Root-canvas `If / Else` predicate port (`when`) is labeled `Condition`
    const ifCard = container.querySelector<HTMLElement>(
      `[data-node-id="${ifElse.nodeId}"]`,
    )
    if (!ifCard) throw new Error('expected If / Else card')
    const predPort = ifCard.querySelector<HTMLElement>(
      `[data-port-node-id="${ifElse.nodeId}"][data-port-side="in"][data-port-id="when"]`,
    )
    expect(predPort).not.toBeNull()
    expect(predPort?.getAttribute('aria-label')).toContain('Condition')

    // Writable page reference block (`#Status`) exposes optional write-gate ports (`When`/`Set`/`Then`),
    // while pure inline literal / Clear `()` Value blocks omit `gate` and `then` (`FR-AUTO-268`).
    expect(
      container.querySelector(
        `[data-port-node-id="${valNode.nodeId}"][data-port-id="gate"]`,
      ),
    ).not.toBeNull()
    expect(
      container.querySelector(
        `[data-port-node-id="${valNode.nodeId}"][data-port-id="set"]`,
      ),
    ).not.toBeNull()
    expect(
      container.querySelector(
        `[data-port-node-id="${valNode.nodeId}"][data-port-id="then"]`,
      ),
    ).not.toBeNull()

    // Causality problem highlights `in:gate` port in error state directly on `math` card
    const mathGatePort = container.querySelector<HTMLElement>(
      `[data-port-node-id="${math.nodeId}"][data-port-side="in"][data-port-id="gate"]`,
    )
    expect(mathGatePort).toHaveClass('port-error')
  })

  // FR-AUTO-269, FR-AUTO-270, FR-AUTO-271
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

    const { container } = render(FlowCanvas, {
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

    // 1. FR-AUTO-270: scoped port tabbing — active card (`n1`) ports have tabindex="0",
    //    inactive card (`txB`) ports have tabindex="-1", and Enter triggers `oneditnode`.
    const n1Out = container.querySelector<HTMLButtonElement>(
      '[data-port-node-id="n1"][data-port-id="out"]',
    )
    const txBGate = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${txB.nodeId}"][data-port-id="gate"]`,
    )
    expect(n1Out).toHaveAttribute('tabindex', '0')
    expect(txBGate).toHaveAttribute('tabindex', '-1')

    const txACell = container.querySelector<HTMLElement>(
      `[data-node-id="${txA.nodeId}"]`,
    )
    if (!txACell) throw new Error('expected txA card')
    await fireEvent.keyDown(txACell, { key: 'Enter' })
    expect(oneditnode).toHaveBeenCalledWith(txA.nodeId)

    // 2. FR-AUTO-269: clicking `txB.then` then `txA.gate` rejects backward loop with explicit status notice!
    const txBThen = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${txB.nodeId}"][data-port-id="then"]`,
    )
    const txAGate = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${txA.nodeId}"][data-port-id="gate"]`,
    )
    if (!txBThen || !txAGate) throw new Error('expected causal ports')
    await fireEvent.click(txBThen)
    expect(txAGate).toHaveClass('port-incompatible')
    await fireEvent.click(txAGate)
    expect(
      screen.getByText('Cannot connect When backward to form a loop'),
    ).toBeInTheDocument()
    expect(handlers.onconnectports).not.toHaveBeenCalled()

    // 3. FR-AUTO-271: `+ Transform` displays the 4 sorted transform categories with separators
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

    // 4. FR-AUTO-271, FR-AUTO-281: `+ Action` displays `Write Page Value` (sorted) + per-plugin `Slack` (`slack.post`)
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionMenu = screen.getByRole('dialog', { name: 'Add step' })
    const actionGroups = within(actionMenu)
      .getAllByRole('group')
      .map((el) => el.getAttribute('aria-label'))
    expect(actionGroups).toEqual(['Write Page Value', 'Slack'])
    await fireEvent.click(
      within(actionMenu).getByRole('button', { name: /Slack\.post/ }),
    )
    expect(handlers.onaddstep).toHaveBeenCalledWith(
      { pluginInstallationId: SLACK_ID, functionName: 'post' },
      'call',
    )
  })

  // FR-AUTO-290
  it('renders trace path overlay on FlowCanvas cards and SVG edges and pauses shimmer on dimmed edges', () => {
    let graph = createEmptyFlowGraph('trace-canvas-overlay')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = addNode(graph, 'condition', { afterNodeId: trigId, values: VALUES })
    if (!cond) throw new Error('expected condition')
    graph = cond.graph
    const thenSet = addNode(graph, 'set', { afterNodeId: cond.nodeId, values: VALUES })
    if (!thenSet) throw new Error('expected then set')
    graph = thenSet.graph
    const elseSet = addNode(graph, 'set', { values: VALUES })
    if (!elseSet) throw new Error('expected else set')
    graph = connectPorts(elseSet.graph, cond.nodeId, 'else', elseSet.nodeId, 'gate', VALUES)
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

    const trigCard = container.querySelector(`[data-node-id="${trigId}"]`)
    const condCard = container.querySelector(`[data-node-id="${cond.nodeId}"]`)
    const thenCard = container.querySelector(`[data-node-id="${thenSet.nodeId}"]`)
    const elseCard = container.querySelector(`[data-node-id="${elseSet.nodeId}"]`)

    expect(trigCard).toHaveClass('trace-visited', 'trace-ok')
    expect(condCard).toHaveClass('trace-visited', 'trace-ok', 'trace-focused')
    expect(thenCard).toHaveClass('trace-visited', 'trace-error')
    expect(elseCard).toHaveClass('trace-dimmed')
    expect(thenCard?.querySelector('.flow-trace-badge')?.textContent).toContain('2.5 ms')
    expect(elseCard?.querySelector('.flow-trace-badge')).toBeNull()

    // Edges: trigger->cond taken, cond->thenSet errored, cond->elseSet dimmed
    const takenEdge = container.querySelector(
      `path.flow-edge-path[data-from-node="${trigId}"][data-to-node="${cond.nodeId}"]`,
    )
    const errorEdge = container.querySelector(
      `path.flow-edge-path[data-from-node="${cond.nodeId}"][data-to-node="${thenSet.nodeId}"]`,
    )
    const dimmedEdge = container.querySelector(
      `path.flow-edge-path[data-from-node="${cond.nodeId}"][data-to-node="${elseSet.nodeId}"]`,
    )
    expect(takenEdge).toHaveClass('trace-taken')
    expect(errorEdge).toHaveClass('trace-error')
    expect(dimmedEdge).toHaveClass('trace-dimmed')

    // Dimmed edge gradient pauses directional <animateTransform> shimmer
    const animCount = container.querySelectorAll('linearGradient animateTransform').length
    expect(animCount).toBe(2)
  })

  // FR-AUTO-292: when a block is selected, its connected arrows paint strictly above all other arrows
  it('renders the selected block arrows last in SVG paint order above all other arrows', () => {
    let graph = createEmptyFlowGraph('selected-edge-priority')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = addNode(graph, 'condition', { afterNodeId: trigId, values: VALUES })
    if (!cond) throw new Error('expected condition')
    graph = cond.graph
    const thenSet = addNode(graph, 'set', { afterNodeId: cond.nodeId, values: VALUES })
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

    // Select the Trigger block (whose edge was added FIRST in graph.edges):
    // SVG paint order must raise trigId's edge strictly above cond->thenSet and cond->elseSet.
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

    const paths = [...container.querySelectorAll<SVGPathElement>('path.flow-edge-path')]
    expect(paths.length).toBe(3)
    const lastPath = paths[paths.length - 1]
    expect(lastPath.dataset.fromNode).toBe(trigId)
    expect(lastPath).toHaveClass('highlighted')
  })

  // FR-AUTO-310: keycap-bearing FlowToolbar buttons expose aria-keyshortcuts and
  // omit redundant shortcut suffixes from their title tooltips.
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
})
