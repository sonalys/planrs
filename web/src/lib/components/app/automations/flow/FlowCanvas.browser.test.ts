import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cdp, page, userEvent } from 'vitest/browser'
import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import {
  type AutomationReport,
  type AutomationTrace,
  type AutomationTraceSummary,
  type DslType,
  scheduleFromTrigger,
} from '@/lib/models/automations/automations'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  insertableStepsBetween,
  insertStepOnEdge,
  spawnValueForPort,
  tidyFlowLayout,
  updateNode,
} from '@/lib/models/automations/flowGraph'
import { computeFlowLayout } from '@/lib/models/automations/flowLayout'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'
import {
  canvasEdges,
  canvasErrorNodes,
  canvasNode,
  canvasNodes,
  canvasNodesByCategory,
  clickCanvasEdge,
  clickCanvasEditablePort,
  clickCanvasEmpty,
  clickCanvasMapOpen,
  clickCanvasNode,
  clickCanvasPort,
  dragCanvasNodeBy,
  dragCanvasPortToPort,
  dragCanvasPortToWorld,
  getCanvasEngine,
  getFlowSurface,
  hoverCanvasEdge,
  portClient,
  requireCanvasNode,
  worldToClient,
} from '@/test/flowCanvasTestHelpers'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'
import FlowCanvas from './FlowCanvas.svelte'
import type { CanvasEdgeVisual } from './flowCanvasDraw'
import { resolveFlowCanvasTheme } from './flowCanvasTheme'

const DOC = '11111111-1111-4111-8111-111111111111'
const STATUS_PROP = '22222222-2222-4222-8222-222222222222'
const SUMMARY_PROP = '33333333-3333-4333-8333-333333333333'
const CONF_PROP = '33333333-3333-4333-8333-333333333334'
const TABLE_EXPENSES = '44444444-4444-4444-8444-444444444444'
const COL_AMOUNT = '55555555-5555-4555-8555-555555555555'

const VALUES: ExpressionValues = {
  values: [
    {
      node: 'value',
      attrs: { doc: DOC, property: STATUS_PROP },
      name: 'Release Status',
      path: ['Properties'],
      type: 'string',
      key: 'prop:status',
    },
    {
      node: 'value',
      attrs: { doc: DOC, property: SUMMARY_PROP },
      name: 'Executive Launch Summary',
      path: ['Properties'],
      type: 'string',
      key: 'prop:summary',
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
      attrs: { doc: DOC, block: TABLE_EXPENSES },
      name: 'Table: Expenses',
      path: [],
      type: 'table',
      key: 'list:expenses',
    },
  ],
  columns: [
    {
      node: 'column',
      attrs: { id: COL_AMOUNT },
      name: 'Amount',
      path: ['Table: Expenses'],
      type: 'float',
      table: TABLE_EXPENSES,
    },
  ],
  variables: [
    {
      key: 'prop:status',
      label: 'Release Status',
      description: 'Release Status',
      path: ['Properties'],
      name: 'Release Status',
      handle: {
        kind: 'property',
        name: 'Release Status',
        type: 'string',
        source: { kind: 'property', label: 'Release Status' },
      },
    },
    {
      key: 'prop:summary',
      label: 'Executive Launch Summary',
      description: 'Executive Launch Summary',
      path: ['Properties'],
      name: 'Executive Launch Summary',
      handle: {
        kind: 'property',
        name: 'Executive Launch Summary',
        type: 'string',
        source: { kind: 'property', label: 'Executive Launch Summary' },
      },
    },
    {
      key: 'prop:conf',
      label: 'Confidence',
      description: 'Confidence',
      path: ['Properties'],
      name: 'Confidence',
      handle: {
        kind: 'property',
        name: 'Confidence',
        type: 'integer',
        source: { kind: 'property', label: 'Confidence' },
      },
    },
    {
      key: 'list:expenses',
      label: 'Expenses',
      description: 'Expenses',
      path: [],
      name: 'Table: Expenses',
      handle: {
        kind: 'list',
        block: TABLE_EXPENSES,
        fields: { amount: { name: 'Amount', type: 'float' } },
        source: {
          kind: 'table',
          label: 'Expenses',
          block: TABLE_EXPENSES,
          fields: { amount: 'Amount' },
          columns: { amount: COL_AMOUNT },
        },
      },
    },
  ],
}

const CATALOG: PluginCatalog = { plugins: [] }

const vProp = (propId: string) =>
  `v_${DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`

const HANDLES = {
  [vProp(STATUS_PROP)]: {
    kind: 'property',
    name: 'Release Status',
    type: 'string',
  },
  [vProp(SUMMARY_PROP)]: {
    kind: 'property',
    name: 'Executive Launch Summary',
    type: 'string',
  },
  [vProp(CONF_PROP)]: {
    kind: 'property',
    name: 'Confidence',
    type: 'integer',
  },
}

const LABELS = {
  [vProp(STATUS_PROP)]: 'Release Status',
  [vProp(SUMMARY_PROP)]: 'Executive Launch Summary',
  [vProp(CONF_PROP)]: 'Confidence',
}

function analyzeDraft(draft: RulesDraft): AutomationReport {
  const auto = automationFromRulesDraft(withTargetsOnly(draft))
  const report = JSON.parse(
    analyzeAutomation(
      JSON.stringify(auto),
      DOC,
      JSON.stringify(HANDLES),
      JSON.stringify(LABELS),
    ),
  ) as AutomationReport
  const missing = untargeted(draft).map(({ rule, index }) => ({
    part: 'action' as const,
    index,
    rule,
    message: 'pick what it writes to',
  }))
  return { ...report, problems: [...missing, ...report.problems] }
}

function contextFor(): {
  env: Record<string, DslType>
  labels: Record<string, string>
} {
  return {
    env: {
      [vProp(STATUS_PROP)]: { type: 'string' },
      [vProp(SUMMARY_PROP)]: { type: 'string' },
      [vProp(CONF_PROP)]: { type: 'integer' },
    },
    labels: LABELS,
  }
}

function buildPostmanMultiPortGraph() {
  let graph = createEmptyFlowGraph('geom-v3', 'rules')
  const triggerNode = Object.values(graph.nodes).find(
    (n) => n.kind === 'trigger',
  )
  if (!triggerNode) throw new Error('expected initial trigger')
  const triggerId = triggerNode.id

  graph = updateNode(
    graph,
    triggerId,
    (node) =>
      node.kind === 'trigger'
        ? {
            ...node,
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
        : node,
    VALUES,
    CATALOG,
  )

  const c1 = addNode(graph, 'condition', { values: VALUES, catalog: CATALOG })
  if (!c1) throw new Error('expected condition 1')
  graph = updateNode(
    c1.graph,
    c1.nodeId,
    (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              ...n.row,
              operator: 'eq',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            },
          }
        : n,
    VALUES,
    CATALOG,
  )
  const vText = spawnValueForPort(
    graph,
    c1.nodeId,
    'left',
    { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
    undefined,
    VALUES,
    CATALOG,
  )
  if (!vText) throw new Error('expected text value source')
  graph = vText.graph

  const c2 = addNode(graph, 'condition', { values: VALUES, catalog: CATALOG })
  if (!c2) throw new Error('expected condition 2')
  graph = updateNode(
    c2.graph,
    c2.nodeId,
    (n) =>
      n.kind === 'condition'
        ? {
            ...n,
            row: {
              ...n.row,
              operator: 'gte',
              right: { kind: 'literal', valueType: 'integer', value: 50 },
            },
          }
        : n,
    VALUES,
    CATALOG,
  )
  const vNum = spawnValueForPort(
    graph,
    c2.nodeId,
    'left',
    { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
    undefined,
    VALUES,
    CATALOG,
  )
  if (!vNum) throw new Error('expected number value source')
  graph = vNum.graph

  const gate = addNode(graph, 'logic_gate', {
    values: VALUES,
    catalog: CATALOG,
  })
  if (!gate) throw new Error('expected logic gate')
  graph = connectPorts(
    gate.graph,
    c1.nodeId,
    'out',
    gate.nodeId,
    'in:0',
    VALUES,
    CATALOG,
  )
  graph = connectPorts(
    graph,
    c2.nodeId,
    'out',
    gate.nodeId,
    'in:1',
    VALUES,
    CATALOG,
  )

  const setAct = addNode(graph, 'set', {
    afterNodeId: triggerId,
    values: VALUES,
    catalog: CATALOG,
  })
  if (!setAct) throw new Error('expected set action')
  graph = updateNode(
    setAct.graph,
    setAct.nodeId,
    (node) =>
      node.kind === 'set'
        ? {
            ...node,
            target: { doc: DOC, property: SUMMARY_PROP },
          }
        : node,
    VALUES,
    CATALOG,
  )
  graph = connectPorts(
    graph,
    gate.nodeId,
    'out',
    setAct.nodeId,
    'gate',
    VALUES,
    CATALOG,
  )
  graph = connectPorts(
    graph,
    vText.nodeId,
    'out',
    setAct.nodeId,
    'value',
    VALUES,
    CATALOG,
  )
  graph = tidyFlowLayout(graph, VALUES, CATALOG)
  return {
    graph,
    triggerId,
    setId: setAct.nodeId,
    textValueId: vText.nodeId,
    numberValueId: vNum.nodeId,
  }
}

function parseCssRgb(css: string): [number, number, number] {
  const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(css)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  const hex = /^#([0-9a-f]{6})$/i.exec(css.trim())
  if (hex) {
    const n = Number.parseInt(hex[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  throw new Error(`unexpected color: ${css}`)
}

function edgeEndpoints(edge: CanvasEdgeVisual): {
  start: { x: number; y: number }
  end: { x: number; y: number }
} {
  if (edge.segments.length === 0) {
    return {
      start: { x: edge.fromX, y: edge.fromY },
      end: { x: edge.toX, y: edge.toY },
    }
  }
  const first = edge.segments[0]
  const last = edge.segments[edge.segments.length - 1]
  return {
    start: { x: first.x0, y: first.y0 },
    end:
      last.kind === 'cubic'
        ? { x: last.x3, y: last.y3 }
        : { x: last.x1, y: last.y1 },
  }
}

function sampleEdgePoints(
  edge: CanvasEdgeVisual,
  stepsPerSegment = 16,
): Array<{ x: number; y: number }> {
  const pts: Array<{ x: number; y: number }> = []
  for (const seg of edge.segments) {
    if (seg.kind === 'line') {
      for (let i = 0; i <= stepsPerSegment; i += 1) {
        const t = i / stepsPerSegment
        pts.push({
          x: seg.x0 + (seg.x1 - seg.x0) * t,
          y: seg.y0 + (seg.y1 - seg.y0) * t,
        })
      }
    } else {
      for (let i = 0; i <= stepsPerSegment; i += 1) {
        const t = i / stepsPerSegment
        const u = 1 - t
        const uu = u * u
        const tt = t * t
        pts.push({
          x:
            uu * u * seg.x0 +
            3 * uu * t * seg.cx1 +
            3 * u * tt * seg.cx2 +
            tt * t * seg.x3,
          y:
            uu * u * seg.y0 +
            3 * uu * t * seg.cy1 +
            3 * u * tt * seg.cy2 +
            tt * t * seg.y3,
        })
      }
    }
  }
  return pts
}

function nodeClientRect(container: HTMLElement, nodeId: string): DOMRect {
  const node = requireCanvasNode(container, nodeId)
  const tl = worldToClient(container, node.x, node.y)
  const br = worldToClient(container, node.x + node.width, node.y + node.height)
  return new DOMRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y)
}

function sampleCanvasPixel(
  container: HTMLElement,
  clientX: number,
  clientY: number,
): [number, number, number, number] {
  const engine = getCanvasEngine(container)
  engine.flushSync()
  const canvas =
    container.querySelector<HTMLCanvasElement>('.flow-canvas-layer')
  if (!canvas) throw new Error('expected .flow-canvas-layer canvas')
  const rect = canvas.getBoundingClientRect()
  const scaleX = canvas.width / Math.max(1, rect.width)
  const scaleY = canvas.height / Math.max(1, rect.height)
  const px = Math.min(
    canvas.width - 1,
    Math.max(0, Math.round((clientX - rect.left) * scaleX)),
  )
  const py = Math.min(
    canvas.height - 1,
    Math.max(0, Math.round((clientY - rect.top) * scaleY)),
  )
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('expected 2d canvas context')
  const data = ctx.getImageData(px, py, 1, 1).data
  return [data[0], data[1], data[2], data[3]]
}

async function focusCanvasNodeViaArrows(
  container: HTMLElement,
  targetNodeId: string,
): Promise<void> {
  const surface = getFlowSurface(container)
  surface.focus()
  await nextFrame()
  const target = requireCanvasNode(container, targetNodeId)
  const targetCx = target.x + target.width / 2
  const targetCy = target.y + target.height / 2
  for (let step = 0; step < 24; step += 1) {
    const focused = canvasNodes(container).find((n) => n.focused)
    if (focused?.id === targetNodeId) return
    const cur = focused ?? canvasNodes(container)[0]
    if (!cur) throw new Error('expected at least one canvas node')
    const dx = targetCx - (cur.x + cur.width / 2)
    const dy = targetCy - (cur.y + cur.height / 2)
    const keys: Array<
      '{ArrowRight}' | '{ArrowLeft}' | '{ArrowDown}' | '{ArrowUp}'
    > =
      Math.abs(dx) >= Math.abs(dy)
        ? [
            dx >= 0 ? '{ArrowRight}' : '{ArrowLeft}',
            dy >= 0 ? '{ArrowDown}' : '{ArrowUp}',
          ]
        : [
            dy >= 0 ? '{ArrowDown}' : '{ArrowUp}',
            dx >= 0 ? '{ArrowRight}' : '{ArrowLeft}',
          ]
    let moved = false
    for (const key of keys) {
      const beforeId = canvasNodes(container).find((n) => n.focused)?.id ?? null
      await userEvent.keyboard(key)
      await nextFrame()
      const afterId = canvasNodes(container).find((n) => n.focused)?.id ?? null
      if (afterId && afterId !== beforeId) {
        moved = true
        break
      }
    }
    if (!moved) break
  }
  if (!requireCanvasNode(container, targetNodeId).focused) {
    throw new Error(`failed to focus canvas node ${targetNodeId} via arrows`)
  }
}

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

let hosts: HTMLElement[] = []

function createHost(width: number, height: number): HTMLElement {
  const host = document.createElement('div')
  host.style.width = `${width}px`
  host.style.height = `${height}px`
  host.style.display = 'grid'
  host.style.gridTemplateColumns = 'minmax(0, 1fr)'
  host.style.gridTemplateRows = 'minmax(0, 1fr)'
  document.body.appendChild(host)
  hosts.push(host)
  return host
}

function defaultCanvasHandlers() {
  return {
    onselect: vi.fn(),
    onaddstep: vi.fn(),
    onspawnvalueforport: vi.fn(),
    oninsertstep: vi.fn(),
    onconnectports: vi.fn(),
    ondisconnectedge: vi.fn(),
    onremovenode: vi.fn(),
    onmovenode: vi.fn(),
    ontidy: vi.fn(),
  }
}

beforeAll(async () => {
  await initWasm()
})

afterEach(async () => {
  for (const h of hosts) h.remove()
  hosts = []
  window.getSelection()?.removeAllRanges()
  await page.viewport(414, 896)
})

describe('FlowCanvas v3 real Chromium geometry, color tokens & UX (DR-0077)', () => {
  it('renders distinct text vs number data colors and aligns every multi-port canvas wire, + splice button, and toolbar icon within <= 1.5px', async () => {
    await page.viewport(1400, 860)

    const { graph, textValueId, numberValueId } = buildPostmanMultiPortGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)

    const host = createHost(1400, 820)
    const { container, component } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultCanvasHandlers(),
      },
    })

    await nextFrame()
    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)
    const theme = resolveFlowCanvasTheme(surface)

    expect(container.querySelector('.flow-lane-band')).toBeNull()
    expect(container.textContent).not.toMatch(/Rule 1|Rule 2|Add rule/i)
    expect(canvasNodesByCategory(container, 'value_source').length).toBe(2)
    expect(canvasNodesByCategory(container, 'condition').length).toBe(2)
    expect(canvasNodesByCategory(container, 'logic_gate').length).toBe(1)

    const textCard = requireCanvasNode(container, textValueId)
    const numCard = requireCanvasNode(container, numberValueId)
    expect(textCard.valueTypeName).toBe('string')
    expect(numCard.valueTypeName).toBe('integer')
    expect(textCard.accentColor).not.toBe(numCard.accentColor)

    const builtEdges = canvasEdges(container)
    const textEdge = builtEdges.find(
      (e) => e.kind === 'data' && e.valueTypeName === 'string',
    )
    const numEdge = builtEdges.find(
      (e) => e.kind === 'data' && e.valueTypeName === 'integer',
    )
    if (!textEdge || !numEdge)
      throw new Error('expected string & integer data wires')
    expect(textEdge.colorBucket).toBe('text')
    expect(numEdge.colorBucket).toBe('number')
    expect(theme.dataColors[textEdge.colorBucket].fg).not.toBe(
      theme.dataColors[numEdge.colorBucket].fg,
    )
    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]').length,
    ).toBe(1)
    expect(container.querySelectorAll('.flow-add-step-btn').length).toBe(0)
    expect(
      builtEdges.filter((e) => e.kind !== 'bool' && e.kind !== 'data').length,
    ).toBe(0)

    const boolEdge = builtEdges.find((e) => e.kind === 'bool')
    if (!boolEdge) throw new Error('expected boolean When wire')
    const [restR, restG, restB] = parseCssRgb(theme.edgeBool)
    expect(restR).toBeGreaterThan(restG)
    expect(restR).toBeGreaterThan(restB)
    expect(
      container.querySelectorAll<HTMLElement>('.flow-edge-actions').length,
    ).toBe(0)

    const targetEdgeId = boolEdge.id
    await hoverCanvasEdge(container, targetEdgeId)
    await nextFrame()
    expect(
      canvasEdges(container).find((e) => e.id === targetEdgeId)?.active,
    ).toBe(true)
    const [hiR, hiG, hiB] = parseCssRgb(theme.edgeBoolActive)
    expect(hiR).toBeGreaterThan(hiG)
    expect(hiR).toBeGreaterThan(hiB)

    const targetActions = container.querySelector<HTMLElement>(
      `[data-edge-actions-id="${CSS.escape(targetEdgeId)}"]`,
    )
    if (!targetActions) throw new Error('expected hovered edge actions')
    expect(targetActions.classList.contains('visible')).toBe(false)
    expect(getComputedStyle(targetActions).pointerEvents).toBe('none')

    await clickCanvasEdge(container, targetEdgeId)
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(true)
    expect(getComputedStyle(targetActions).pointerEvents).toBe('auto')
    expect(
      container.querySelectorAll<HTMLElement>('.flow-edge-actions').length,
    ).toBe(1)

    window.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }),
    )
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(false)

    await fireEvent.pointerLeave(surface, { pointerType: 'mouse' })
    const midClient = worldToClient(container, boolEdge.midX, boolEdge.midY)
    await fireEvent.pointerDown(surface, {
      pointerId: 901,
      button: 0,
      buttons: 1,
      pointerType: 'touch',
      clientX: midClient.x,
      clientY: midClient.y,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 901,
      button: 0,
      buttons: 0,
      pointerType: 'touch',
      clientX: midClient.x,
      clientY: midClient.y,
    })
    await nextFrame()
    const touchActions = container.querySelector<HTMLElement>(
      `[data-edge-actions-id="${CSS.escape(targetEdgeId)}"]`,
    )
    expect(touchActions?.classList.contains('visible')).toBe(true)

    window.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }),
    )
    await nextFrame()
    expect(touchActions?.classList.contains('visible')).toBe(false)

    component.focusNode(boolEdge.fromId, { pan: false })
    await nextFrame()
    const focusedActions = container.querySelector<HTMLElement>(
      `[data-edge-actions-id="${CSS.escape(targetEdgeId)}"]`,
    )
    expect(focusedActions?.classList.contains('visible')).toBe(true)
    surface.blur()
    await nextFrame()
    expect(
      container
        .querySelector<HTMLElement>(
          `[data-edge-actions-id="${CSS.escape(targetEdgeId)}"]`,
        )
        ?.classList.contains('visible') ?? false,
    ).toBe(false)

    const triggerBarBtn = container.querySelector<HTMLButtonElement>(
      '.flow-block-bar button[aria-label="Add Trigger"]',
    )
    if (!triggerBarBtn) throw new Error('expected + Trigger bar button')
    const barSvg = triggerBarBtn.querySelector('svg')
    const barLabel = triggerBarBtn.querySelector('span:not(.flow-tool-key)')
    if (!barSvg || !barLabel)
      throw new Error('expected icon + label in + Trigger button')
    const barSvgRect = barSvg.getBoundingClientRect()
    const barLabelRect = barLabel.getBoundingClientRect()
    expect(
      Math.abs(
        barSvgRect.top +
          barSvgRect.height / 2 -
          (barLabelRect.top + barLabelRect.height / 2),
      ),
    ).toBeLessThanOrEqual(1.5)

    expect(builtEdges.length).toBe(layout.edges.length)
    expect(builtEdges.length).toBeGreaterThanOrEqual(6)

    for (const laid of layout.edges) {
      const edge = builtEdges.find((e) => e.id === laid.edge.id)
      if (!edge) throw new Error(`missing canvas edge for ${laid.edge.id}`)
      const { start, end } = edgeEndpoints(edge)
      const screenStart = worldToClient(container, start.x, start.y)
      const screenEnd = worldToClient(container, end.x, end.y)

      const fromCenter = portClient(
        container,
        laid.edge.fromNodeId,
        'out',
        laid.fromPortId,
      )
      const toCenter = portClient(
        container,
        laid.edge.toNodeId,
        'in',
        laid.toPortId,
      )

      expect(Math.abs(screenStart.y - fromCenter.y)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.y - toCenter.y)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenStart.x - fromCenter.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.x - toCenter.x)).toBeLessThanOrEqual(1.5)

      const fromHit = engine.hitTest(start, true)
      const toHit = engine.hitTest(end, true)
      expect(fromHit.kind).toBe('port')
      expect(toHit.kind).toBe('port')
    }

    let checkedInsertCount = 0
    for (const laid of layout.edges) {
      await clickCanvasEdge(container, laid.edge.id)
      await nextFrame()
      const btn = container.querySelector<HTMLButtonElement>(
        `.flow-edge-insert-btn[data-edge-id="${CSS.escape(laid.edge.id)}"]`,
      )
      if (btn) {
        checkedInsertCount += 1
        const midScreen = worldToClient(container, laid.mid.x, laid.mid.y)
        const btnRect = btn.getBoundingClientRect()
        expect(
          Math.abs(btnRect.left + btnRect.width / 2 - midScreen.x),
        ).toBeLessThanOrEqual(1.5)
        expect(
          Math.abs(btnRect.top + btnRect.height / 2 - midScreen.y),
        ).toBeLessThanOrEqual(1.5)
      }
      await clickCanvasEmpty(container)
      await nextFrame()
    }
    expect(checkedInsertCount).toBeGreaterThanOrEqual(4)
  })
  it('aligns compact Map List multi-port wires (list, pass-through, out) and Hero-expanded inner cards within 1.5px', async () => {
    await page.viewport(1400, 900)

    const built = buildPostmanMultiPortGraph()
    let graph = built.graph
    const mapRes = addNode(graph, 'map_list', {
      values: VALUES,
      catalog: CATALOG,
    })
    if (!mapRes) throw new Error('expected map_list')
    const tableVal = spawnValueForPort(
      mapRes.graph,
      mapRes.nodeId,
      'list',
      { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      undefined,
      VALUES,
      CATALOG,
    )
    if (!tableVal) throw new Error('expected table value source')
    const statusVal = spawnValueForPort(
      tableVal.graph,
      mapRes.nodeId,
      'pass:__add__',
      { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      undefined,
      VALUES,
      CATALOG,
    )
    if (!statusVal) throw new Error('expected pass-through value source')
    graph = tidyFlowLayout(statusVal.graph, VALUES, CATALOG)

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const host = createHost(1400, 860)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: built.triggerId,
        canEdit: true,
        ...defaultCanvasHandlers(),
      },
    })

    await nextFrame()

    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)
    const builtEdges = canvasEdges(container)
    expect(builtEdges.length).toBe(layout.edges.length)

    for (const laid of layout.edges) {
      const edge = builtEdges.find((e) => e.id === laid.edge.id)
      if (!edge) throw new Error(`missing canvas edge for ${laid.edge.id}`)
      const { start, end } = edgeEndpoints(edge)
      const screenStart = worldToClient(container, start.x, start.y)
      const screenEnd = worldToClient(container, end.x, end.y)

      const fromCenter = portClient(
        container,
        laid.edge.fromNodeId,
        'out',
        laid.fromPortId,
      )
      const toCenter = portClient(
        container,
        laid.edge.toNodeId,
        'in',
        laid.toPortId,
      )
      expect(Math.abs(screenStart.y - fromCenter.y)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.y - toCenter.y)).toBeLessThanOrEqual(1.5)
    }

    const mapNode = requireCanvasNode(container, mapRes.nodeId)
    const mapListPort = mapNode.ports.find(
      (p) => p.side === 'in' && p.id === 'list',
    )
    if (!mapListPort) throw new Error('expected Map List list port')
    expect(mapNode.isMapList).toBe(true)
    expect(mapNode.canOpenMap).toBe(true)
    expect(
      engine.hitTest(
        { x: mapNode.x + mapNode.width - 18, y: mapNode.y + 20 },
        true,
      ),
    ).toEqual({ kind: 'map_open', nodeId: mapRes.nodeId })

    const fitBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fit flow to view"]',
    )
    fitBtn?.click()
    await nextFrame()
    await nextFrame()

    const portHit = engine.hitTest(
      { x: mapNode.x, y: mapNode.y + mapListPort.offsetY },
      true,
    )
    expect(portHit.kind).toBe('port')
    if (portHit.kind === 'port') {
      expect(portHit.nodeId).toBe(mapRes.nodeId)
      expect(portHit.port.id).toBe('list')
    }
    const portPt = portClient(container, mapRes.nodeId, 'in', 'list')
    const domHit = document.elementFromPoint(portPt.x, portPt.y)
    expect(domHit === surface).toBe(true)

    const theme = resolveFlowCanvasTheme(surface)
    const [expR, expG, expB] = parseCssRgb(theme.portBg)
    const [pxR, pxG, pxB, pxA] = sampleCanvasPixel(
      container,
      portPt.x,
      portPt.y,
    )
    expect(pxA).toBe(255)
    expect(Math.abs(pxR - expR)).toBeLessThanOrEqual(10)
    expect(Math.abs(pxG - expG)).toBeLessThanOrEqual(10)
    expect(Math.abs(pxB - expB)).toBeLessThanOrEqual(10)
  })
  it('prevents accidental text selection while panning canvas and dragging cards while keeping inspector & Rhai selectable', async () => {
    await page.viewport(1280, 800)

    const draft: RulesDraft = {
      id: 'no-select-flow',
      name: 'Drag test',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">"Done"</expression>',
            },
          ],
        },
      ],
    }

    const host = createHost(1280, 800)
    const { container } = render(AutomationFlowEditor, {
      target: host,
      props: {
        draft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await nextFrame()

    const shell = container.querySelector<HTMLElement>('.flow-canvas-shell')
    const surface = getFlowSurface(container)
    const firstNode = canvasNodes(container)[0]
    const blockBar = container.querySelector<HTMLElement>('.flow-block-bar')
    expect(container.querySelector('.flow-inspector')).toBeNull()
    if (!shell || !firstNode || !blockBar) {
      throw new Error('expected canvas chrome elements')
    }
    await clickCanvasNode(container, firstNode.id)
    await nextFrame()
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!inspector) {
      throw new Error('expected inspector after selecting card')
    }
    expect(getComputedStyle(shell).userSelect).toBe('none')
    expect(getComputedStyle(surface).userSelect).toBe('none')
    expect(getComputedStyle(blockBar).userSelect).toBe('none')
    expect(getComputedStyle(inspector).userSelect).toBe('text')

    const sRect = surface.getBoundingClientRect()
    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        buttons: 1,
        pointerId: 10,
        pointerType: 'mouse',
        clientX: sRect.left + 20,
        clientY: sRect.bottom - 90,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        buttons: 1,
        pointerId: 10,
        pointerType: 'mouse',
        clientX: sRect.left + 140,
        clientY: sRect.bottom - 140,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        buttons: 0,
        pointerId: 10,
        pointerType: 'mouse',
        clientX: sRect.left + 140,
        clientY: sRect.bottom - 140,
      }),
    )
    await nextFrame()
    expect(window.getSelection()?.toString() ?? '').toBe('')

    const beforeX = requireCanvasNode(container, firstNode.id).x
    await dragCanvasNodeBy(container, firstNode.id, 70, 38)
    await nextFrame()
    expect(window.getSelection()?.toString() ?? '').toBe('')
    expect(requireCanvasNode(container, firstNode.id).x).not.toBe(beforeX)
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
  })
  it('opens brand-new automation calmly with Trigger inspector open, 0 error badges, non-overlapping desktop inspector, and preserves empty nodes', async () => {
    await page.viewport(1280, 800)

    const emptyDraft = newRulesDraft('brand-new')
    const host = createHost(1280, 800)
    const { container } = render(AutomationFlowEditor, {
      target: host,
      props: {
        draft: emptyDraft,
        page: DOC,
        pageTitle: 'Launch plan',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await nextFrame()
    const triggerNode = canvasNodesByCategory(container, 'trigger')[0]
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!triggerNode || !inspector) {
      throw new Error('expected trigger card and floating Trigger inspector')
    }
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    const trigBox = nodeClientRect(container, triggerNode.id)
    const inspBox = inspector.getBoundingClientRect()
    expect(
      inspBox.left >= trigBox.right - 1 || inspBox.right <= trigBox.left + 1,
    ).toBe(true)
    expect(canvasErrorNodes(container).length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(inspector).toHaveTextContent(
      'Watch a value change or run on a schedule.',
    )
    const inspectorIconBtns = [
      ...inspector.querySelectorAll<HTMLButtonElement>(
        'button.secondary.small',
      ),
    ].filter((btn) => Boolean(btn.querySelector('svg')))
    expect(inspectorIconBtns.length).toBeGreaterThanOrEqual(2)
    for (const btn of inspectorIconBtns) {
      const svg = btn.querySelector<SVGElement>('svg')
      if (!svg) continue
      const br = btn.getBoundingClientRect()
      const sr = svg.getBoundingClientRect()
      expect(br.height).toBeLessThanOrEqual(34)
      expect(
        Math.abs(sr.top + sr.height / 2 - (br.top + br.height / 2)),
      ).toBeLessThanOrEqual(1.5)
    }
    await clickCanvasNode(container, triggerNode.id)
    await nextFrame()
    expect(container.querySelector('.flow-inspector')).not.toBeNull()
    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    await userEvent.click(nameInput)
    await userEvent.type(nameInput, 'Calm rename{Enter}')
    await nextFrame()
    expect(nameInput.value).toBe('Calm rename')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(canvasErrorNodes(container).length).toBe(0)
    expect(container.querySelector('.flow-inspector')).toBeNull()
    await userEvent.clear(nameInput)
    await nextFrame()
    expect(container.querySelectorAll('.flow-add-step-btn').length).toBe(0)
    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]').length,
    ).toBe(1)
    expect(container.querySelector('.flow-topbar-back-row')).toBeNull()
    expect(container.querySelector('button.view-back')).toBeNull()
    const actionButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '.flow-topbar-actions > button',
      ),
    ]
    const expandBtn = container.querySelector<HTMLButtonElement>(
      '.flow-canvas-shell > button.flow-expand-btn',
    )
    expect(actionButtons.length).toBe(2)
    expect(expandBtn).not.toBeNull()
    const refRect = actionButtons[0].getBoundingClientRect()
    const refCenterY = refRect.top + refRect.height / 2
    for (const btn of actionButtons) {
      const r = btn.getBoundingClientRect()
      expect(Math.abs(r.height - refRect.height)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(r.top + r.height / 2 - refCenterY)).toBeLessThanOrEqual(
        1.5,
      )
    }
    const canvasShellRect = (
      container.querySelector('.flow-canvas-shell') as HTMLElement
    ).getBoundingClientRect()
    const expandRect = (expandBtn as HTMLButtonElement).getBoundingClientRect()
    expect(
      Math.abs(expandRect.right - canvasShellRect.right),
    ).toBeLessThanOrEqual(16)
    expect(Math.abs(expandRect.top - canvasShellRect.top)).toBeLessThanOrEqual(
      16,
    )
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await userEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    await nextFrame()
    const condNode = canvasNodesByCategory(container, 'condition')[0]
    if (!condNode) throw new Error('expected Condition card')
    const condId = condNode.id
    await clickCanvasPort(container, condId, 'in', 'left')
    await nextFrame()
    const valuePickerDialog = screen.getByRole('dialog', {
      name: 'Connect a value',
    })
    expect(valuePickerDialog).toBeInTheDocument()
    const canvasSurface = getFlowSurface(container)
    expect(valuePickerDialog.getBoundingClientRect().right).toBeLessThanOrEqual(
      canvasSurface.getBoundingClientRect().right + 2,
    )
    await userEvent.keyboard('{Escape}')
    await nextFrame()
    const trigBefore = requireCanvasNode(container, triggerNode.id)
    const trigLeftBefore = trigBefore.x
    const trigTopBefore = trigBefore.y
    const trigOutPort = trigBefore.ports.find(
      (p) => p.side === 'out' && p.id === 'out',
    )
    if (!trigOutPort) throw new Error('expected Trigger output port')
    await dragCanvasPortToWorld(
      container,
      triggerNode.id,
      'out',
      'out',
      trigBefore.x + trigBefore.width + 140,
      trigBefore.y + trigOutPort.offsetY + 20,
    )
    await nextFrame()
    const dropDialog = screen.getByRole('dialog', {
      name: 'Connect new block',
    })
    expect(dropDialog).toBeInTheDocument()
    expect(dropDialog.getBoundingClientRect().right).toBeLessThanOrEqual(
      canvasSurface.getBoundingClientRect().right + 2,
    )
    await userEvent.click(
      within(dropDialog).getByRole('button', { name: /Set Page Value/ }),
    )
    await nextFrame()
    const trigAfter = requireCanvasNode(container, triggerNode.id)
    expect(trigAfter.x).toBe(trigLeftBefore)
    expect(trigAfter.y).toBe(trigTopBefore)
    expect(canvasNodesByCategory(container, 'action').length).toBe(1)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Page value/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    expect(
      within(setInspector).queryByRole('button', { name: 'If / Else value' }),
    ).toBeNull()
    await userEvent.click(
      screen.getByRole('button', { name: 'Fit flow to view' }),
    )
    await nextFrame()
    const bottomBar = container.querySelector<HTMLElement>(
      '.flow-canvas-bottom-bar',
    )
    const surfaceRect = canvasSurface.getBoundingClientRect()
    const bottomBarRect = bottomBar?.getBoundingClientRect()
    for (const node of canvasNodes(container)) {
      const cr = nodeClientRect(container, node.id)
      expect(cr.left).toBeGreaterThanOrEqual(surfaceRect.left - 2)
      expect(cr.right).toBeLessThanOrEqual(surfaceRect.right + 2)
      if (bottomBarRect && bottomBarRect.height > 0) {
        expect(cr.bottom).toBeLessThanOrEqual(bottomBarRect.top + 2)
      }
    }
    expect(container.querySelector('.flow-inspector')).not.toBeNull()
    await userEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    await nextFrame()
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(canvasNode(container, condId)).toBeDefined()
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await userEvent.click(saveBtn)
    await nextFrame()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('Name')).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    expect(canvasErrorNodes(container).length).toBeGreaterThanOrEqual(1)
  })
  it('FR-AUTO-253, FR-AUTO-254, FR-AUTO-261: aligns compact and Hero-expanded Map List wires within 1.5px and keeps hollow ports above wires', async () => {
    await page.viewport(1440, 900)

    let graph = createEmptyFlowGraph('Start/End & Map List alignment')
    const trigId = Object.keys(graph.nodes)[0]
    graph = updateNode(
      graph,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change' as const,
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed' as const,
                },
              ],
            }
          : n,
      VALUES,
      CATALOG,
    )
    const mapRes = addNode(graph, 'map_list', {
      values: VALUES,
      catalog: CATALOG,
    })
    if (!mapRes) throw new Error('expected Map List')
    const wiredMap = spawnValueForPort(
      mapRes.graph,
      mapRes.nodeId,
      'list',
      { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      undefined,
      VALUES,
      CATALOG,
    )
    if (!wiredMap) throw new Error('expected wired Map List input')
    const mapStart = findLoopStartNode(wiredMap.graph, mapRes.nodeId)
    const mapEnd = findLoopEndNode(wiredMap.graph, mapRes.nodeId)
    if (!mapStart || !mapEnd) {
      throw new Error('expected Each item and Mapped item')
    }
    let mapGraph = connectPorts(
      wiredMap.graph,
      mapStart.id,
      `col_out:${COL_AMOUNT}`,
      mapEnd.id,
      'result',
      VALUES,
      CATALOG,
    )
    const mapInnerEdge = mapGraph.edges.find(
      (e) => e.fromNodeId === mapStart.id && e.toNodeId === mapEnd.id,
    )
    if (!mapInnerEdge) throw new Error('expected Each item -> Mapped item wire')
    const spliceChoices = insertableStepsBetween(
      mapGraph,
      mapInnerEdge.id,
      VALUES,
      CATALOG,
    )
    const mathStep = spliceChoices.find((s) => s.kind === 'math')
    if (!mathStep) throw new Error('expected Math splice step inside Map List')
    const spliced = insertStepOnEdge(
      mapGraph,
      mapInnerEdge.id,
      mathStep,
      VALUES,
      CATALOG,
    )
    if (!spliced) throw new Error('expected spliced Math node')
    mapGraph = tidyFlowLayout(spliced.graph, VALUES, CATALOG, mapRes.nodeId)
    mapGraph = tidyFlowLayout(mapGraph, VALUES, CATALOG)

    const innerLayout = computeFlowLayout(
      mapGraph,
      VALUES,
      CATALOG,
      mapRes.nodeId,
    )
    const host = createHost(1440, 860)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph: mapGraph,
        layout: innerLayout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        mapStack: [mapRes.nodeId],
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

    await nextFrame()
    const fitBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fit flow to view"]',
    )
    fitBtn?.click()
    await nextFrame()
    await nextFrame()

    const surface = getFlowSurface(container)
    const engine = getCanvasEngine(container)
    const builtEdges = canvasEdges(container)
    const scopeBar = container.querySelector<HTMLElement>('.flow-map-scope-bar')
    expect(scopeBar).not.toBeNull()
    expect(scopeBar?.querySelector('[aria-current="page"]')).not.toBeNull()
    expect(innerLayout.edges.length).toBeGreaterThanOrEqual(2)
    for (const laid of innerLayout.edges) {
      const edge = builtEdges.find((e) => e.id === laid.edge.id)
      if (!edge) throw new Error(`missing canvas edge for ${laid.edge.id}`)
      const { start, end } = edgeEndpoints(edge)
      const screenStart = worldToClient(container, start.x, start.y)
      const screenEnd = worldToClient(container, end.x, end.y)
      const fromCenter = portClient(
        container,
        laid.edge.fromNodeId,
        'out',
        laid.fromPortId,
      )
      const toCenter = portClient(
        container,
        laid.edge.toNodeId,
        'in',
        laid.toPortId,
      )
      expect(Math.abs(screenStart.x - fromCenter.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenStart.y - fromCenter.y)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.x - toCenter.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.y - toCenter.y)).toBeLessThanOrEqual(1.5)
    }

    const mapEndNode = requireCanvasNode(container, mapEnd.id)
    const hollowPort = mapEndNode.ports.find(
      (p) => p.side === 'in' && p.id === 'result',
    )
    if (!hollowPort) throw new Error('expected Mapped item result port')
    const hollowHit = engine.hitTest(
      { x: mapEndNode.x, y: mapEndNode.y + hollowPort.offsetY },
      true,
    )
    expect(hollowHit.kind).toBe('port')

    const hollowClient = portClient(container, mapEnd.id, 'in', 'result')
    const theme = resolveFlowCanvasTheme(surface)
    const [portBgR, portBgG, portBgB] = parseCssRgb(theme.portBg)
    const restPixel = sampleCanvasPixel(
      container,
      hollowClient.x,
      hollowClient.y,
    )
    expect(restPixel[3]).toBe(255)
    expect(Math.abs(restPixel[0] - portBgR)).toBeLessThanOrEqual(10)
    expect(Math.abs(restPixel[1] - portBgG)).toBeLessThanOrEqual(10)
    expect(Math.abs(restPixel[2] - portBgB)).toBeLessThanOrEqual(10)

    await fireEvent.pointerMove(surface, {
      pointerId: 902,
      pointerType: 'mouse',
      clientX: hollowClient.x,
      clientY: hollowClient.y,
    })
    await nextFrame()
    expect(surface.style.cursor).toBe('crosshair')
    expect(engine.getScene()?.hoveredPortKey).toBe(`${mapEnd.id}:in:result`)
    const hoverPixel = sampleCanvasPixel(
      container,
      hollowClient.x,
      hollowClient.y,
    )
    expect(hoverPixel[3]).toBe(255)
    const diff =
      Math.abs(hoverPixel[0] - restPixel[0]) +
      Math.abs(hoverPixel[1] - restPixel[1]) +
      Math.abs(hoverPixel[2] - restPixel[2])
    expect(diff).toBeGreaterThan(8)
  })
  it('Chromium: wires Plugin Query When, attaches & renames Text template inputs with rich-text #References, and deduplicates duplicate wire drops silently', async () => {
    await page.viewport(1440, 900)
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000101',
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: { type: 'string' },
            },
          ],
          triggers: [],
        },
      ],
    }

    let g = createEmptyFlowGraph('browser-257-260', 'rules')
    g.name = 'Browser Flow Check'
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
      VALUES,
      weatherCatalog,
    )
    const pq = addNode(g, 'plugin_query', {
      pos: { x: 360, y: 40 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!pq) throw new Error('expected plugin_query')
    const statusVal = addNode(pq.graph, 'value_source', {
      pos: { x: 40, y: 240 },
      ref: { kind: 'clock', which: 'today' },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!statusVal) throw new Error('expected status value')
    const tpl = addNode(statusVal.graph, 'value_source', {
      pos: { x: 360, y: 240 },
      value: {
        kind: 'template',
        segments: [{ kind: 'text', text: '' }],
        inputs: [],
      },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!tpl) throw new Error('expected template block')
    const compose = addNode(tpl.graph, 'compose', {
      pos: { x: 360, y: 440 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!compose) throw new Error('expected compose block')
    g = compose.graph

    const compiledFlow = {
      v: 1 as const,
      mode: g.mode,
      nextId: g.nextId,
      nodes: Object.values(g.nodes).map((n) => ({
        id: n.id,
        kind: n.kind,
        pos: n.pos,
        data: n as unknown as Record<string, unknown>,
      })),
      edges: g.edges,
    }
    const draft: RulesDraft = {
      ...newRulesDraft('browser-257-260'),
      name: 'Browser Flow Check',
      flow: compiledFlow,
    }

    const host = createHost(1440, 860)
    const { container } = render(AutomationFlowEditor, {
      target: host,
      props: {
        draft,
        page: DOC,
        pageTitle: 'Launch Plan',
        canEdit: true,
        analyze: () => ({
          analysis: null,
          problems: [],
          listing: null,
        }),
        context: () => ({
          values: VALUES,
          env: {},
          labels: {},
        }),
        onsave: vi.fn(() => true),
        onchange: vi.fn(),
        oncancel: vi.fn(),
      },
    })
    await nextFrame()
    async function dragWire(
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ): Promise<void> {
      await dragCanvasPortToPort(
        container,
        fromNodeId,
        'out',
        fromPortId,
        toNodeId,
        'in',
        toPortId,
      )
      await nextFrame()
      await nextFrame()
    }
    await dragWire('n1', 'out', pq.nodeId, 'gate')
    expect(canvasEdges(container).length).toBe(1)
    await dragWire(statusVal.nodeId, 'out', tpl.nodeId, 'input:__add__')
    expect(canvasEdges(container).length).toBe(2)
    expect(
      requireCanvasNode(container, tpl.nodeId).ports.some(
        (p) => p.id === 'input:i1',
      ),
    ).toBe(true)
    await dragWire(statusVal.nodeId, 'out', tpl.nodeId, 'input:__add__')
    expect(canvasEdges(container).length).toBe(2)
    expect(
      requireCanvasNode(container, tpl.nodeId).ports.some(
        (p) => p.id === 'input:i2',
      ),
    ).toBe(false)
    expect(container.querySelector('.flow-wire-notice')).toBeNull()
    await dragWire(statusVal.nodeId, 'out', compose.nodeId, 'field:__add__')
    expect(canvasEdges(container).length).toBe(3)
    await dragWire(statusVal.nodeId, 'out', compose.nodeId, 'field:__add__')
    expect(canvasEdges(container).length).toBe(3)
    expect(
      requireCanvasNode(container, compose.nodeId).ports.some(
        (p) => p.id === 'field:f2',
      ),
    ).toBe(false)
    expect(container.querySelector('.flow-wire-notice')).toBeNull()
    await clickCanvasNode(container, tpl.nodeId)
    await nextFrame()
    const inspector = screen.getByRole('complementary', { name: /Inspector:/ })
    expect(inspector.querySelectorAll('.flow-template-text')).toHaveLength(0)

    const editorBox = within(inspector).getByRole('textbox', {
      name: 'Text template',
    })
    await userEvent.click(editorBox)
    await userEvent.keyboard('Release: #')
    await nextFrame()
    const listbox = within(inspector).getByRole('listbox', {
      name: 'Insert reference into Text template',
    })
    const opt = within(listbox).getByRole('option', {
      name: /#today/i,
    })
    expect(opt).toBeTruthy()
    await userEvent.keyboard('{Enter}')
    await nextFrame()

    expect(
      within(inspector).getByRole('button', {
        name: 'Remove #today',
      }),
    ).toBeTruthy()
    await clickCanvasEditablePort(container, tpl.nodeId, 'input:i1')
    await nextFrame()
    const inlineInput = screen.getByLabelText(/Input name for today/i)
    await userEvent.clear(inlineInput)
    await userEvent.type(inlineInput, 'stage{Enter}')
    await nextFrame()
    expect(
      within(inspector).getByRole('button', { name: 'Remove #stage' }),
    ).toBeTruthy()
    const surfaceEl = getFlowSurface(container)
    const engine = getCanvasEngine(container)
    const viewportOpen = { ...engine.getViewport() }
    const closeInspectorBtn = within(inspector).getByRole('button', {
      name: /Close inspector/i,
    })
    await userEvent.click(closeInspectorBtn)
    await nextFrame()
    await nextFrame()
    expect(engine.getViewport()).toEqual(viewportOpen)

    await clickCanvasNode(container, tpl.nodeId)
    await nextFrame()
    await nextFrame()
    expect(engine.getViewport()).toEqual(viewportOpen)
    await userEvent.click(
      screen.getByRole('button', { name: /Close inspector/i }),
    )
    await nextFrame()
    await nextFrame()
    const surfBox = surfaceEl.getBoundingClientRect()
    const compBox = nodeClientRect(container, compose.nodeId)
    const targetRight = surfBox.right - 40
    const wheelDeltaX = Math.round(compBox.right - targetRight)
    surfaceEl.dispatchEvent(
      new WheelEvent('wheel', {
        deltaX: wheelDeltaX,
        deltaY: 0,
        bubbles: true,
        cancelable: true,
      }),
    )
    await nextFrame()
    await clickCanvasNode(container, compose.nodeId)
    await nextFrame()
    await nextFrame()
    const composeInspector =
      container.querySelector<HTMLElement>('.flow-inspector')
    if (!composeInspector)
      throw new Error('expected floating compose inspector')
    expect(composeInspector.getBoundingClientRect().right).toBeLessThanOrEqual(
      nodeClientRect(container, compose.nodeId).left + 1,
    )
    await userEvent.click(
      screen.getByRole('button', { name: /Close inspector/i }),
    )
    await nextFrame()
  })
  it('wires When -> Then causality across Plugin Query, Math, and Set Value in real Chromium with 0px port drift (FR-AUTO-267)', async () => {
    await page.viewport(1440, 900)
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000102',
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
                fields: { temp: { type: 'float' } },
              },
            },
          ],
          triggers: [],
        },
      ],
    }

    let g = createEmptyFlowGraph('browser-267', 'rules')
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              pos: { x: 40, y: 40 },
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
      weatherCatalog,
    )
    const pq = addNode(g, 'plugin_query', {
      pos: { x: 340, y: 40 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!pq) throw new Error('expected plugin_query')
    const math = addNode(pq.graph, 'math', {
      pos: { x: 660, y: 40 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!math) throw new Error('expected math')
    const setAct = addNode(math.graph, 'set', {
      pos: { x: 980, y: 40 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!setAct) throw new Error('expected set')
    const ifElse = addNode(setAct.graph, 'conditional', {
      pos: { x: 340, y: 280 },
      values: VALUES,
      catalog: weatherCatalog,
    })
    if (!ifElse) throw new Error('expected conditional')
    g = ifElse.graph

    const draft: RulesDraft = {
      ...newRulesDraft('browser-267'),
      name: 'Browser Causality Check',
      flow: {
        v: 1 as const,
        mode: g.mode,
        nodes: Object.values(g.nodes).map((n) => ({
          id: n.id,
          kind: n.kind,
          pos: n.pos,
          data: n as unknown as Record<string, unknown>,
        })),
        edges: g.edges,
      },
    }

    const host = createHost(1440, 860)
    const { container } = render(AutomationFlowEditor, {
      target: host,
      props: {
        draft,
        page: DOC,
        pageTitle: 'Launch Plan',
        canEdit: true,
        analyze: () => ({ analysis: null, problems: [], listing: null }),
        context: () => ({ values: VALUES, env: {}, labels: {} }),
        onsave: vi.fn(() => true),
        onchange: vi.fn(),
        oncancel: vi.fn(),
      },
    })
    await nextFrame()

    const clickPort = async (nid: string, side: 'in' | 'out', pid: string) => {
      await clickCanvasPort(container, nid, side, pid)
      await nextFrame()
    }
    await clickPort('n1', 'out', 'out')
    await clickPort(pq.nodeId, 'in', 'gate')
    await clickPort(pq.nodeId, 'out', 'then')
    await clickPort(math.nodeId, 'in', 'gate')
    await clickPort(math.nodeId, 'out', 'then')
    await clickPort(setAct.nodeId, 'in', 'gate')

    const boolEdges = canvasEdges(container).filter((e) => e.kind === 'bool')
    expect(boolEdges.length).toBe(3)
    expect(
      boolEdges.some((e) =>
        e.id.includes(`bool:${pq.nodeId}:then->${math.nodeId}:gate`),
      ),
    ).toBe(true)
    expect(
      boolEdges.some((e) =>
        e.id.includes(`bool:${math.nodeId}:then->${setAct.nodeId}:gate`),
      ),
    ).toBe(true)
    for (const edge of boolEdges) {
      const { start, end } = edgeEndpoints(edge)
      const screenStart = worldToClient(container, start.x, start.y)
      const screenEnd = worldToClient(container, end.x, end.y)
      const fromCenter = portClient(
        container,
        edge.fromId,
        'out',
        edge.fromPortId,
      )
      const toCenter = portClient(container, edge.toId, 'in', edge.toPortId)
      expect(Math.abs(screenStart.x - fromCenter.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenStart.y - fromCenter.y)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.x - toCenter.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.y - toCenter.y)).toBeLessThanOrEqual(1.5)
    }

    const ifNode = requireCanvasNode(container, ifElse.nodeId)
    const ifGate = ifNode.ports.find((p) => p.side === 'in' && p.id === 'gate')
    const ifPred = ifNode.ports.find((p) => p.side === 'in' && p.id === 'when')
    const ifThenOut = ifNode.ports.find(
      (p) => p.side === 'out' && p.id === 'then',
    )
    expect(ifGate).toBeDefined()
    expect(ifPred).toBeDefined()
    expect(ifThenOut).toBeDefined()
    expect(ifPred?.label).toContain('Condition')
    expect(portClient(container, ifElse.nodeId, 'in', 'gate').y).toBeLessThan(
      portClient(container, ifElse.nodeId, 'in', 'when').y,
    )

    await focusCanvasNodeViaArrows(container, pq.nodeId)
    await userEvent.keyboard('{Enter}')
    await nextFrame()
    await nextFrame()
    const pqInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(pqInspector.contains(document.activeElement)).toBe(true)

    await userEvent.keyboard('{Escape}')
    await nextFrame()
    await nextFrame()
    expect(document.activeElement).toBe(getFlowSurface(container))
    expect(requireCanvasNode(container, pq.nodeId).focused).toBe(true)

    await userEvent.keyboard('{ArrowRight}')
    await nextFrame()
    expect(requireCanvasNode(container, pq.nodeId).focused).toBe(false)
    expect(canvasNodes(container).find((n) => n.focused)?.id).toBeTruthy()
  })
  it('renders flush nested Filter List scope bar with single Back button, aligned Always->Keep wire, and 28px Parallelism select (FR-AUTO-272, FR-AUTO-273, FR-AUTO-274)', async () => {
    await page.viewport(1400, 900)
    const { default: AutomationFlowEditor } = await import(
      './AutomationFlowEditor.svelte'
    )
    const { compileFlowToRules } = await import(
      '@/lib/models/automations/flowCompile'
    )

    let g = createEmptyFlowGraph('browser-filter-flush', 'rules')
    g = { ...g, name: 'Flush Filter' }
    const vStr = addNode(g, 'value_source', {
      value: { kind: 'literal', valueType: 'string', value: 'alpha' },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!vStr) throw new Error('expected value_source')
    const listComp = addNode(vStr.graph, 'compose', {
      afterNodeId: 'n1',
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'list',
        fields: [{ id: 'f0', key: '0', value: { kind: 'empty' } }],
      },
      values: VALUES,
      catalog: CATALOG,
    })
    if (!listComp) throw new Error('expected compose list')
    g = connectPorts(
      listComp.graph,
      vStr.nodeId,
      'out',
      listComp.nodeId,
      'field:f0',
      VALUES,
      CATALOG,
    )
    const flt = addNode(g, 'filter_list', {
      afterNodeId: listComp.nodeId,
      values: VALUES,
      catalog: CATALOG,
    })
    if (!flt) throw new Error('expected filter_list')
    g = connectPorts(
      flt.graph,
      listComp.nodeId,
      'out',
      flt.nodeId,
      'list',
      VALUES,
      CATALOG,
    )

    const draft = compileFlowToRules(g, VALUES, CATALOG)

    const host = document.createElement('div')
    host.style.cssText =
      'position:fixed;inset:0;display:flex;flex-direction:column;'
    document.body.appendChild(host)
    try {
      const { container } = render(AutomationFlowEditor, {
        target: host,
        props: {
          draft,
          page: DOC,
          pageTitle: 'Expenses',
          canEdit: true,
          analyze: () => ({
            problems: [],
            analysis: {
              reads: [],
              writes: [],
              every_minutes: null,
              watches: [],
              documents: [],
              runs_offline: true,
              needs_server: false,
            },
            listing: '',
          }),
          context: () => ({ env: {}, labels: {} }),
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      })
      await nextFrame()
      await nextFrame()
      const topbar = container.querySelector<HTMLElement>('.flow-topbar')
      const parallelism = container.querySelector<HTMLSelectElement>(
        'select[aria-label="Parallelism"]',
      )
      const saveBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Save automation"]',
      )
      if (!topbar || !parallelism || !saveBtn) {
        throw new Error('expected topbar, parallelism select, and save button')
      }
      expect(
        Math.abs(
          parallelism.getBoundingClientRect().height -
            saveBtn.getBoundingClientRect().height,
        ),
      ).toBeLessThanOrEqual(1)
      expect(parallelism.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        saveBtn.getBoundingClientRect().bottom - 1,
      )
      await clickCanvasMapOpen(container, flt.nodeId)
      await nextFrame()
      await nextFrame()

      const scopeBar = container.querySelector<HTMLElement>(
        '.flow-map-scope-bar',
      )
      if (!scopeBar) throw new Error('expected .flow-map-scope-bar')
      const topGap =
        scopeBar.getBoundingClientRect().top -
        topbar.getBoundingClientRect().bottom
      expect(Math.abs(topGap)).toBeLessThanOrEqual(1)
      expect(container.querySelector('.flow-map-scope-back')).toBeNull()
      expect(
        container.querySelectorAll(
          '.flow-topbar button[aria-label^="Back"], .flow-map-scope-bar button[aria-label^="Back"]',
        ).length,
      ).toBe(0)
      const defaultEdge = canvasEdges(container).find(
        (e) => e.fromPortId === 'always' && e.toPortId === 'keep',
      )
      if (!defaultEdge) {
        throw new Error('expected default Always -> Keep canvas edge')
      }
      const { start, end } = edgeEndpoints(defaultEdge)
      const screenStart = worldToClient(container, start.x, start.y)
      const screenEnd = worldToClient(container, end.x, end.y)
      const fromCenter = portClient(
        container,
        defaultEdge.fromId,
        'out',
        'always',
      )
      const toCenter = portClient(container, defaultEdge.toId, 'in', 'keep')
      expect(
        Math.hypot(screenStart.x - fromCenter.x, screenStart.y - fromCenter.y),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.hypot(screenEnd.x - toCenter.x, screenEnd.y - toCenter.y),
      ).toBeLessThanOrEqual(1.5)
    } finally {
      host.remove()
    }
  })
  it('renders resizable Temporal Runs & Timeline dock across desktop/mobile and light/dark themes with path highlighting and zero port drift', async () => {
    await page.viewport(1280, 800)

    let g = createEmptyFlowGraph('browser-trace-flow')
    g.name = 'Release gate'
    const trigId = Object.keys(g.nodes)[0]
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
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed',
                },
              ],
            }
          : n,
      VALUES,
    )
    const cond = addNode(g, 'condition', {
      afterNodeId: trigId,
      values: VALUES,
    })
    if (!cond) throw new Error('expected condition')
    g = updateNode(
      cond.graph,
      cond.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: STATUS_PROP },
                },
              },
              operator: 'equals',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            }
          : n,
      VALUES,
    )
    const setThen = addNode(g, 'set', {
      afterNodeId: cond.nodeId,
      values: VALUES,
    })
    if (!setThen) throw new Error('expected setThen')
    g = updateNode(
      setThen.graph,
      setThen.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: SUMMARY_PROP },
              value: {
                kind: 'literal',
                valueType: 'string',
                value: 'Launched',
              },
            }
          : n,
      VALUES,
    )
    const setElse = addNode(g, 'set', { values: VALUES })
    if (!setElse) throw new Error('expected setElse')
    g = connectPorts(
      setElse.graph,
      cond.nodeId,
      'else',
      setElse.nodeId,
      'gate',
      VALUES,
    )
    g = updateNode(
      g,
      setElse.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: SUMMARY_PROP },
              value: { kind: 'literal', valueType: 'string', value: 'Holding' },
            }
          : n,
      VALUES,
    )
    g = tidyFlowLayout(g, VALUES)

    const compiledDraft = {
      ...compileFlowToRules(g, VALUES),
      name: 'All features · Conditions, Gates & Transforms',
    }
    const runOk: AutomationTrace = {
      v: 1,
      run_id: '01950000-0000-7000-8000-000000000202',
      automation_id: compiledDraft.id,
      origin: 'client',
      trigger_kind: 'change',
      status: 'ran',
      started_at: Date.now() - 8_000,
      duration_us: 3_000,
      steps: [
        {
          index: 0,
          node_id: trigId,
          kind: 'trigger',
          label: 'Release Status changed',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 300,
          input: { 'Release Status': 'Ready' },
        },
        {
          index: 1,
          node_id: cond.nodeId,
          kind: 'condition',
          label: 'Release Status == "Ready"',
          status: 'ok',
          branch: 'then',
          started_offset_us: 300,
          duration_us: 900,
          input: { 'Release Status': 'Ready' },
          output: true,
        },
        {
          index: 2,
          node_id: setThen.nodeId,
          kind: 'set',
          label: 'Set Executive Launch Summary',
          status: 'ok',
          started_offset_us: 1_200,
          duration_us: 1_800,
          input: { value: 'Launched' },
          output: 'Launched',
        },
      ],
    }
    const traceSummary: AutomationTraceSummary = {
      automation_id: compiledDraft.id,
      last_run_at: runOk.started_at,
      last_run_errored: false,
      last_status: 'ran',
      last_error: null,
      traces: [runOk],
    }

    const host = createHost(1040, 800)
    const schemeMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="color-scheme"]',
    )
    const prevScheme = schemeMeta?.getAttribute('content') ?? null

    try {
      const { container } = render(AutomationFlowEditor, {
        target: host,
        props: {
          draft: compiledDraft,
          traceSummary,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      })
      await nextFrame()
      await nextFrame()
      const topbar = container.querySelector<HTMLElement>('.flow-topbar')
      const nameInput = container.querySelector<HTMLInputElement>(
        'input.flow-name-input',
      )
      expect(container.querySelector('.flow-topbar-back-row')).toBeNull()
      expect(container.querySelector('button.view-back')).toBeNull()
      const saveBtn = container.querySelector<HTMLButtonElement>(
        'button.flow-save-btn',
      )
      const secondaryRow = container.querySelector<HTMLElement>(
        '.flow-topbar-secondary',
      )
      expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
      if (!topbar || !nameInput || !saveBtn || !secondaryRow) {
        throw new Error('expected topbar controls')
      }
      const nameBox = nameInput.getBoundingClientRect()
      const saveBox = saveBtn.getBoundingClientRect()
      const secondaryBox = secondaryRow.getBoundingClientRect()
      expect(Math.abs(nameBox.top - saveBox.top)).toBeLessThanOrEqual(8)
      expect(nameBox.width).toBeGreaterThan(
        topbar.getBoundingClientRect().width * 0.55,
      )
      expect(secondaryBox.top).toBeGreaterThanOrEqual(nameBox.bottom - 1)
      const runsTabBtn = container.querySelector<HTMLElement>(
        '[data-dock-tab="runs"]',
      )
      if (!runsTabBtn) throw new Error('expected Runs & Timeline tab')
      await userEvent.click(runsTabBtn)
      await nextFrame()
      const runBtn = container.querySelector<HTMLElement>(
        `[data-run-id="${runOk.run_id}"]`,
      )
      if (!runBtn) throw new Error('expected run option')
      await userEvent.click(runBtn)
      await nextFrame()
      await nextFrame()
      const runsPane = container.querySelector<HTMLElement>('.trace-runs-pane')
      const timelinePane = container.querySelector<HTMLElement>(
        '.trace-timeline-pane',
      )
      const detailPane =
        container.querySelector<HTMLElement>('.trace-detail-pane')
      if (!runsPane || !timelinePane || !detailPane) {
        throw new Error('expected 3-pane trace layout')
      }
      const runsBox = runsPane.getBoundingClientRect()
      const timeBox = timelinePane.getBoundingClientRect()
      const detailBox = detailPane.getBoundingClientRect()
      expect(runsBox.right).toBeLessThanOrEqual(timeBox.left + 1)
      expect(timeBox.right).toBeLessThanOrEqual(detailBox.left + 1)
      const dockBody = container.querySelector<HTMLElement>('.flow-dock-body')
      const resizer = container.querySelector<HTMLElement>('.flow-dock-resizer')
      if (!dockBody || !resizer)
        throw new Error('expected dock body and resizer')
      const beforeHeight = dockBody.getBoundingClientRect().height
      const resizerRect = resizer.getBoundingClientRect()
      resizer.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerId: 31,
          button: 0,
          clientX: resizerRect.left + 40,
          clientY: resizerRect.top + 3,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 31,
          clientX: resizerRect.left + 40,
          clientY: resizerRect.top - 50,
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          pointerId: 31,
          clientX: resizerRect.left + 40,
          clientY: resizerRect.top - 50,
        }),
      )
      await nextFrame()
      expect(dockBody.getBoundingClientRect().height).toBeGreaterThan(
        beforeHeight + 30,
      )
      await vi.waitFor(() => {
        const thenNode = requireCanvasNode(container, setThen.nodeId)
        const elseNode = requireCanvasNode(container, setElse.nodeId)
        const takenEdge = canvasEdges(container).find(
          (e) => e.fromId === cond.nodeId && e.toId === setThen.nodeId,
        )
        const untakenEdge = canvasEdges(container).find(
          (e) => e.fromId === cond.nodeId && e.toId === setElse.nodeId,
        )
        if (!takenEdge || !untakenEdge) {
          throw new Error('expected trace-styled edges')
        }
        expect(thenNode.traceActive).toBe(true)
        expect(thenNode.traceVisited).toBe(true)
        expect(thenNode.traceStatus).toBe('ok')
        expect(thenNode.traceDurationUs).toBe(1_800)
        expect(elseNode.traceActive).toBe(true)
        expect(elseNode.traceVisited).toBe(false)
        expect(takenEdge.traceState).toBe('taken')
        expect(untakenEdge.traceState).toBe('dimmed')
      })
      const step2Row = container.querySelector<HTMLButtonElement>(
        '[data-step-index="2"]',
      )
      if (!step2Row) throw new Error('expected step 2 row')
      await userEvent.click(step2Row)
      await nextFrame()
      expect(requireCanvasNode(container, setThen.nodeId).traceFocused).toBe(
        true,
      )
      expect(detailPane.textContent).toContain('"Launched"')
      if (schemeMeta) {
        schemeMeta.setAttribute('content', 'dark')
      } else {
        const meta = document.createElement('meta')
        meta.name = 'color-scheme'
        meta.content = 'dark'
        document.head.append(meta)
      }
      await nextFrame()
      const darkBg = getComputedStyle(
        container.querySelector('.flow-bottom-dock') as HTMLElement,
      ).backgroundColor
      expect(darkBg).not.toBe('rgb(255, 255, 255)')
      expect(resolveFlowCanvasTheme(getFlowSurface(container)).isDark).toBe(
        true,
      )
      host.style.width = '414px'
      host.style.height = '896px'
      await page.viewport(414, 896)
      await nextFrame()
      await nextFrame()
      const mobileRunsBox = runsPane.getBoundingClientRect()
      const mobileTimeBox = timelinePane.getBoundingClientRect()
      expect(mobileTimeBox.top).toBeGreaterThanOrEqual(mobileRunsBox.bottom - 2)
      expect(mobileRunsBox.width).toBeLessThanOrEqual(416)

      const dockActions = container.querySelector<HTMLElement>(
        '.flow-dock-header-actions',
      )
      const runsTabLabel = container.querySelector<HTMLElement>(
        '.flow-dock-tab-label',
      )
      const exitBtn = screen.getByRole('button', { name: 'Exit trace' })
      if (!dockActions || !runsTabLabel) {
        throw new Error('expected mobile dock header elements')
      }
      expect(
        container.querySelector('[data-dock-tab="diagnostics"]'),
      ).toBeNull()
      const actionsBox = dockActions.getBoundingClientRect()
      const runsLabelBox = runsTabLabel.getBoundingClientRect()
      const exitBox = exitBtn.getBoundingClientRect()
      expect(runsLabelBox.right).toBeLessThanOrEqual(actionsBox.left + 1)
      expect(exitBox.right).toBeLessThanOrEqual(416)
      expect(runsLabelBox.width).toBeGreaterThanOrEqual(80)
      await userEvent.click(exitBtn)
      await vi.waitFor(() => {
        const exitedThen = requireCanvasNode(container, setThen.nodeId)
        const exitedElse = requireCanvasNode(container, setElse.nodeId)
        expect(exitedThen.traceActive).toBe(false)
        expect(exitedThen.traceStatus).toBeNull()
        expect(exitedElse.traceActive).toBe(false)
        expect(container.querySelector('.flow-dock-collapse')).not.toHaveClass(
          'expanded',
        )
      })
    } finally {
      if (schemeMeta) {
        if (prevScheme !== null) schemeMeta.setAttribute('content', prevScheme)
        else schemeMeta.removeAttribute('content')
      } else {
        document.querySelector('meta[name="color-scheme"]')?.remove()
      }
      host.remove()
    }
  })
  it('stacks Undo/Redo above Zoom, collapses Add blocks cleanly into + Add without overflow when tight, and keeps trace ruler ticks non-overlapping', async () => {
    await page.viewport(1280, 800)
    const host = createHost(1020, 760)
    const draft = newRulesDraft('tight-toolbar')
    draft.name = 'Tight layout check'
    const sampleTrace: AutomationTrace = {
      v: 1,
      run_id: 'run-tight-01',
      automation_id: draft.id,
      origin: 'client',
      trigger_kind: 'change',
      started_at: Date.parse('2026-12-10T18:58:00.000Z'),
      duration_us: 7800,
      status: 'ran',
      steps: [
        {
          index: 0,
          kind: 'trigger',
          label: 'Trigger fired',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 1200,
        },
        {
          index: 1,
          kind: 'set',
          label: 'Write value',
          status: 'ok',
          started_offset_us: 1200,
          duration_us: 6600,
        },
      ],
    }
    const traceSummary: AutomationTraceSummary = {
      automation_id: draft.id,
      last_run_at: sampleTrace.started_at,
      last_run_errored: false,
      last_status: 'ran',
      last_error: null,
      traces: [sampleTrace],
    }
    try {
      const { container } = render(AutomationFlowEditor, {
        target: host,
        props: {
          draft,
          traceSummary,
          page: DOC,
          pageTitle: 'Launch plan',
          creating: true,
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      })
      await nextFrame()
      await nextFrame()

      const shell = container.querySelector<HTMLElement>('.flow-canvas-shell')
      const zoomGroup = screen.getByRole('group', { name: 'Zoom' })
      if (!shell) throw new Error('expected .flow-canvas-shell')
      expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
      await userEvent.click(
        screen.getByRole('button', { name: 'Add Condition' }),
      )
      await nextFrame()
      await nextFrame()
      const historyGroup = screen.getByRole('group', { name: 'History' })
      const histRect = historyGroup.getBoundingClientRect()
      const zoomRect = zoomGroup.getBoundingClientRect()
      expect(histRect.bottom).toBeLessThanOrEqual(zoomRect.top + 1)
      expect(Math.abs(histRect.left - zoomRect.left)).toBeLessThanOrEqual(8)
      host.style.width = '640px'
      await nextFrame()
      await nextFrame()
      const shellRect = shell.getBoundingClientRect()
      const controlsBar = screen.getByRole('toolbar', {
        name: 'Canvas controls',
      })
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      const controlsRect = controlsBar.getBoundingClientRect()
      const blockBarRect = blockBar.getBoundingClientRect()
      expect(blockBarRect.width).toBeGreaterThan(0)
      expect(blockBarRect.top).toBeGreaterThanOrEqual(controlsRect.bottom - 1)
      expect(blockBarRect.right).toBeLessThanOrEqual(shellRect.right + 1)
      const bottomButtons = [
        ...container.querySelectorAll<HTMLButtonElement>(
          '.flow-canvas-bottom-bar button',
        ),
      ].filter((btn) => btn.getBoundingClientRect().width > 0)
      for (const btn of bottomButtons) {
        expect(btn.getBoundingClientRect().right).toBeLessThanOrEqual(
          shellRect.right + 1,
        )
      }
      const closeInspectorBtn = container.querySelector<HTMLButtonElement>(
        '.flow-inspector-header button[aria-label="Close inspector"]',
      )
      if (closeInspectorBtn) {
        await userEvent.click(closeInspectorBtn)
        await nextFrame()
      }
      host.style.width = '390px'
      await page.viewport(390, 844)
      await nextFrame()
      await nextFrame()
      const mobileShellRect = shell.getBoundingClientRect()
      const compactIsland = container.querySelector<HTMLElement>(
        '.flow-block-add-compact',
      )
      const compactTrigger = screen.getByRole('button', { name: 'Add block' })
      expect(getComputedStyle(compactIsland as HTMLElement).paddingTop).toBe(
        '0px',
      )
      expect(compactTrigger.getBoundingClientRect().width).toBeGreaterThan(0)
      for (const btn of [
        ...container.querySelectorAll<HTMLButtonElement>(
          '.flow-canvas-bottom-bar button',
        ),
      ].filter((b) => b.getBoundingClientRect().width > 0)) {
        expect(btn.getBoundingClientRect().right).toBeLessThanOrEqual(
          mobileShellRect.right + 1,
        )
      }
      await userEvent.click(compactTrigger)
      await nextFrame()
      const compactPopover = container.querySelector<HTMLElement>(
        '.flow-compact-add-popover',
      )
      expect(compactPopover?.getBoundingClientRect().height).toBeGreaterThan(80)
      await userEvent.keyboard('{Escape}')
      await nextFrame()
      const surface = container.querySelector<HTMLElement>(
        '.flow-canvas-surface',
      )
      surface?.focus()
      await nextFrame()
      await userEvent.keyboard('a')
      await nextFrame()
      const reopenedCompactPopover = container.querySelector<HTMLElement>(
        '.flow-compact-add-popover',
      )
      expect(
        reopenedCompactPopover?.getBoundingClientRect().height,
      ).toBeGreaterThan(80)
      await userEvent.keyboard('{Escape}')
      await nextFrame()
      host.style.width = '1020px'
      await page.viewport(1280, 800)
      await nextFrame()
      const runsTab = container.querySelector<HTMLElement>(
        '[data-dock-tab="runs"]',
      )
      const dockHeader =
        container.querySelector<HTMLElement>('.flow-dock-header')
      const dockCollapse = container.querySelector<HTMLElement>(
        '.flow-dock-collapse',
      )
      if (!runsTab || !dockHeader || !dockCollapse) {
        throw new Error('expected dock header elements')
      }
      expect(
        Math.abs(
          runsTab.getBoundingClientRect().width -
            dockHeader.getBoundingClientRect().width,
        ),
      ).toBeLessThanOrEqual(1)
      expect(runsTab.querySelector('.flow-dock-chevron')).not.toBeNull()
      expect(dockCollapse).not.toHaveClass('expanded')
      await userEvent.click(runsTab)
      await nextFrame()
      await nextFrame()
      expect(dockCollapse).toHaveClass('expanded')
      expect(screen.queryByRole('button', { name: 'Exit trace' })).toBeNull()
      expect(container.querySelector('.flow-canvas-shell')).not.toHaveClass(
        'trace-active',
      )
      const runOption = container.querySelector<HTMLElement>(
        `[data-run-id="${sampleTrace.run_id}"]`,
      )
      if (!runOption) throw new Error('expected run option')
      await userEvent.click(runOption)
      await nextFrame()
      await nextFrame()
      expect(
        screen.getByRole('button', { name: 'Exit trace' }),
      ).toBeInTheDocument()
      const visibleTicks = [
        ...container.querySelectorAll<HTMLElement>('.trace-axis-tick'),
      ]
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => el.getBoundingClientRect())
      expect(visibleTicks.length).toBeGreaterThanOrEqual(2)
      for (let i = 1; i < visibleTicks.length; i += 1) {
        expect(visibleTicks[i - 1].right).toBeLessThan(visibleTicks[i].left)
      }
      await userEvent.click(runsTab)
      await nextFrame()
      expect(dockCollapse).not.toHaveClass('expanded')
    } finally {
      host.remove()
    }
  })
  it('routes multiple object arrows around intermediate cards with clear hover tooltips and +/x buttons', async () => {
    await page.viewport(1400, 860)

    let graph = createEmptyFlowGraph('object-arrows-detour', 'rules')
    graph = updateNode(graph, 'n1', (node) =>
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
    )

    const composeA = addNode(graph, 'compose', {
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          { id: 'f1', key: 'score', value: { kind: 'empty' } },
          { id: 'f2', key: 'approved', value: { kind: 'empty' } },
        ],
      },
      values: VALUES,
    })
    if (!composeA) throw new Error('expected composeA')
    const composeB = addNode(composeA.graph, 'compose', {
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          { id: 'f1', key: 'status', value: { kind: 'empty' } },
          { id: 'f2', key: 'count', value: { kind: 'empty' } },
        ],
      },
      values: VALUES,
    })
    if (!composeB) throw new Error('expected composeB')
    const middleCard = addNode(composeB.graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: SUMMARY_PROP } },
      values: VALUES,
    })
    if (!middleCard) throw new Error('expected middleCard')
    const targetCard = addNode(middleCard.graph, 'compose', {
      transformConfig: {
        kind: 'object_transform',
        source: null,
        itemName: 'entry',
        mode: 'object',
        fields: [
          { id: 'f1', key: 'first', value: { kind: 'empty' } },
          { id: 'f2', key: 'second', value: { kind: 'empty' } },
        ],
      },
      values: VALUES,
    })
    if (!targetCard) throw new Error('expected targetCard')

    graph = targetCard.graph
    const numConst = addNode(graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: CONF_PROP } },
      values: VALUES,
    })
    if (!numConst) throw new Error('expected numConst')
    const strConst = addNode(numConst.graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      values: VALUES,
    })
    if (!strConst) throw new Error('expected strConst')
    graph = strConst.graph

    graph = connectPorts(graph, 'n1', 'out', composeA.nodeId, 'gate', VALUES)
    graph = connectPorts(
      graph,
      composeA.nodeId,
      'then',
      middleCard.nodeId,
      'gate',
      VALUES,
    )
    graph = connectPorts(
      graph,
      middleCard.nodeId,
      'then',
      targetCard.nodeId,
      'gate',
      VALUES,
    )
    graph = connectPorts(
      graph,
      numConst.nodeId,
      'out',
      composeA.nodeId,
      'field:f1',
      VALUES,
    )
    graph = connectPorts(
      graph,
      strConst.nodeId,
      'out',
      composeA.nodeId,
      'field:f2',
      VALUES,
    )
    graph = connectPorts(
      graph,
      strConst.nodeId,
      'out',
      composeB.nodeId,
      'field:f1',
      VALUES,
    )
    graph = connectPorts(
      graph,
      numConst.nodeId,
      'out',
      composeB.nodeId,
      'field:f2',
      VALUES,
    )
    graph = connectPorts(
      graph,
      composeA.nodeId,
      'out',
      targetCard.nodeId,
      'field:f1',
      VALUES,
    )
    graph = connectPorts(
      graph,
      composeB.nodeId,
      'out',
      targetCard.nodeId,
      'field:f2',
      VALUES,
    )
    graph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        n1: { ...graph.nodes.n1, pos: { x: 40, y: 80 } },
        [composeA.nodeId]: {
          ...graph.nodes[composeA.nodeId],
          pos: { x: 400, y: 80 },
        },
        [middleCard.nodeId]: {
          ...graph.nodes[middleCard.nodeId],
          pos: { x: 760, y: 80 },
        },
        [targetCard.nodeId]: {
          ...graph.nodes[targetCard.nodeId],
          pos: { x: 1120, y: 80 },
        },
        [composeB.nodeId]: {
          ...graph.nodes[composeB.nodeId],
          pos: { x: 400, y: 360 },
        },
        [numConst.nodeId]: {
          ...graph.nodes[numConst.nodeId],
          pos: { x: 40, y: 360 },
        },
        [strConst.nodeId]: {
          ...graph.nodes[strConst.nodeId],
          pos: { x: 40, y: 540 },
        },
      },
    }
    const middleCard2 = addNode(graph, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
      values: VALUES,
    })
    if (!middleCard2) throw new Error('expected middleCard2')
    graph = {
      ...middleCard2.graph,
      nodes: {
        ...middleCard2.graph.nodes,
        [middleCard2.nodeId]: {
          ...middleCard2.graph.nodes[middleCard2.nodeId],
          pos: { x: 760, y: 320 },
        },
      },
    }

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const host = createHost(1400, 860)

    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultCanvasHandlers(),
      },
    })
    await nextFrame()
    await nextFrame()

    const objectEdgeIds = [
      `data:${composeA.nodeId}:out->${targetCard.nodeId}:field:f1`,
      `data:${composeB.nodeId}:out->${targetCard.nodeId}:field:f2`,
    ]
    const intermediateIds = [middleCard.nodeId, middleCard2.nodeId]
    const cardRects = canvasNodes(container).map((n) => ({
      id: n.id,
      rect: nodeClientRect(container, n.id),
    }))
    const rectsOverlap = (a: DOMRect, b: DOMRect) =>
      a.left < b.right - 1 &&
      a.right > b.left + 1 &&
      a.top < b.bottom - 1 &&
      a.bottom > b.top + 1

    const surface = getFlowSurface(container)
    for (const edgeId of objectEdgeIds) {
      const laid = layout.edges.find((e) => e.edge.id === edgeId)
      if (!laid) throw new Error(`missing laid edge ${edgeId}`)
      const edge = canvasEdges(container).find((e) => e.id === edgeId)
      if (!edge) throw new Error(`missing canvas edge for ${edgeId}`)

      const sampled = sampleEdgePoints(edge, 16)
      for (let i = 2; i < sampled.length - 2; i += 1) {
        const pt = worldToClient(container, sampled[i].x, sampled[i].y)
        for (const card of cardRects) {
          if (!intermediateIds.includes(card.id)) continue
          const inside =
            pt.x > card.rect.left + 1 &&
            pt.x < card.rect.right - 1 &&
            pt.y > card.rect.top + 1 &&
            pt.y < card.rect.bottom - 1
          expect(
            inside,
            `${edgeId} curve sample ${i} passed behind ${card.id}`,
          ).toBe(false)
        }
      }

      await hoverCanvasEdge(container, edgeId)
      await nextFrame()
      const tooltipEl = container.querySelector<HTMLElement>(
        `[data-edge-tooltip-id="${CSS.escape(edgeId)}"]`,
      )
      expect(tooltipEl, `expected tooltip for ${edgeId}`).not.toBeNull()
      if (tooltipEl) {
        const tipRect = tooltipEl.getBoundingClientRect()
        expect(tipRect.width).toBeGreaterThan(40)
        for (const card of cardRects) {
          expect(
            rectsOverlap(tipRect, card.rect),
            `${edgeId} tooltip overlapped card ${card.id}`,
          ).toBe(false)
        }
      }

      await clickCanvasEdge(container, edgeId)
      await nextFrame()
      const actionsEl = container.querySelector<HTMLElement>(
        `[data-edge-actions-id="${CSS.escape(edgeId)}"]`,
      )
      if (!actionsEl) throw new Error(`missing actions element for ${edgeId}`)
      expect(actionsEl).toHaveClass('visible')
      const actionsRect = actionsEl.getBoundingClientRect()
      for (const card of cardRects) {
        expect(
          rectsOverlap(actionsRect, card.rect),
          `${edgeId} +/x actions overlapped card ${card.id}`,
        ).toBe(false)
      }
      const insertBtn = actionsEl.querySelector<HTMLButtonElement>(
        '.flow-edge-insert-btn',
      )
      if (insertBtn) {
        const btnRect = insertBtn.getBoundingClientRect()
        const midScreen = worldToClient(container, laid.mid.x, laid.mid.y)
        expect(
          Math.abs(btnRect.left + btnRect.width / 2 - midScreen.x),
        ).toBeLessThanOrEqual(2)
        expect(
          Math.abs(btnRect.top + btnRect.height / 2 - midScreen.y),
        ).toBeLessThanOrEqual(2)
      }
      await fireEvent.pointerLeave(surface, { pointerType: 'mouse' })
      await clickCanvasEmpty(container)
      await nextFrame()
    }
  })

  it('lets keyboard users Tab forward from a focused block into its lazy edge + button and open splice with Enter, and keeps edge actions interactive when FlowInspector is open', async () => {
    await page.viewport(1280, 800)

    let graph = createEmptyFlowGraph('kbd-edge-actions')
    const trigId = Object.keys(graph.nodes)[0]
    const cond = addNode(graph, 'condition', {
      afterNodeId: trigId,
      values: VALUES,
      catalog: CATALOG,
    })
    if (!cond) throw new Error('expected condition')
    const setRes = addNode(cond.graph, 'set', {
      afterNodeId: cond.nodeId,
      values: VALUES,
      catalog: CATALOG,
    })
    if (!setRes) throw new Error('expected set action')
    graph = setRes.graph

    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const { container, component } = render(FlowCanvas, {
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
    await nextFrame()

    expect(container.querySelectorAll('.flow-edge-actions').length).toBe(0)
    component.focusNode(setRes.nodeId, { pan: false })
    await nextFrame()

    let reachedFirstEdgeBtn: HTMLButtonElement | null = null
    let reachedSecondEdgeBtn: HTMLButtonElement | null = null
    for (let step = 0; step < 16; step += 1) {
      await userEvent.tab()
      const active = document.activeElement
      if (
        active instanceof HTMLButtonElement &&
        active.classList.contains('flow-edge-insert-btn')
      ) {
        if (
          active.dataset.fromNode === trigId &&
          active.dataset.toNode === cond.nodeId
        ) {
          reachedFirstEdgeBtn = active
        }
        if (
          active.dataset.fromNode === cond.nodeId &&
          active.dataset.toNode === setRes.nodeId
        ) {
          reachedSecondEdgeBtn = active
          break
        }
      }
    }
    expect(reachedFirstEdgeBtn).not.toBeNull()
    expect(reachedSecondEdgeBtn).not.toBeNull()

    await userEvent.keyboard('{Enter}')
    await nextFrame()
    expect(
      screen.getByRole('dialog', { name: 'Insert step on wire' }),
    ).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await nextFrame()
    const surfaceEl = getFlowSurface(container)
    surfaceEl.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerType: 'mouse',
      }),
    )
    await nextFrame()
    expect(container.querySelectorAll('.flow-edge-actions').length).toBe(0)
  })

  it('does not leak shortcut keys into Search steps and exposes clean Transform palette accessible names', async () => {
    await page.viewport(1280, 800)
    const host = createHost(1280, 760)
    const { container } = render(AutomationFlowEditor, {
      target: host,
      props: {
        draft: newRulesDraft('shortcut-qa'),
        page: DOC,
        pageTitle: 'Shortcut QA',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    await nextFrame()

    const canvasSurface = container.querySelector<HTMLElement>(
      '.flow-canvas-surface',
    )
    if (!canvasSurface) throw new Error('expected canvas surface')
    canvasSurface.focus()
    await nextFrame()

    for (const key of ['2', '5', '6', '1']) {
      canvasSurface.focus()
      await nextFrame()
      await userEvent.keyboard(key)
      const search = await waitFor(() => {
        const input = document.querySelector<HTMLInputElement>(
          '.flow-palette-popover input[type="search"]',
        )
        if (!input) throw new Error(`expected palette for shortcut ${key}`)
        return input
      })
      await waitFor(() => {
        expect(document.activeElement).toBe(search)
      })
      expect(search.value).toBe('')

      if (key === '5') {
        const items = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '.flow-palette-popover .flow-palette-item',
          ),
        ]
        expect(items.length).toBeGreaterThan(0)
        for (const item of items) {
          const labelledBy = item.getAttribute('aria-labelledby')
          expect(labelledBy).toBeTruthy()
          const labelEl = labelledBy
            ? document.getElementById(labelledBy)
            : null
          const accessibleTitle = labelEl?.textContent?.trim() ?? ''
          expect(accessibleTitle.length).toBeGreaterThan(0)
          expect(accessibleTitle).not.toContain('min, max')
          expect(accessibleTitle).not.toContain('abs')
          const describedBy = item.getAttribute('aria-describedby')
          expect(describedBy).toBeTruthy()
          expect(
            describedBy
              ? (document.getElementById(describedBy)?.textContent?.trim()
                  .length ?? 0)
              : 0,
          ).toBeGreaterThan(0)
        }
      }

      await userEvent.keyboard('{Escape}')
      await waitFor(() => {
        expect(
          document.querySelector('.flow-palette-popover input[type="search"]'),
        ).toBeNull()
      })
    }

    canvasSurface.focus()
    await nextFrame()
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '2',
        bubbles: true,
        cancelable: true,
      }),
    )
    const searchAfterSynthetic = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '.flow-palette-search input[type="search"]',
      )
      if (!input) throw new Error('expected palette for synthetic 2')
      return input
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(searchAfterSynthetic)
    })
    const leakedBeforeInput = new InputEvent('beforeinput', {
      data: '2',
      inputType: 'insertText',
      bubbles: true,
      cancelable: true,
    })
    searchAfterSynthetic.dispatchEvent(leakedBeforeInput)
    expect(leakedBeforeInput.defaultPrevented).toBe(true)
    expect(searchAfterSynthetic.value).toBe('')

    window.dispatchEvent(
      new KeyboardEvent('keyup', { key: '2', bubbles: true }),
    )
    await userEvent.keyboard('const')
    expect(searchAfterSynthetic.value).toBe('const')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(
        document.querySelector('.flow-palette-popover input[type="search"]'),
      ).toBeNull()
    })

    canvasSurface.focus()
    await nextFrame()
    document.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: '6',
        bubbles: true,
        cancelable: true,
      }),
    )
    const actionSearch = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '.flow-palette-popover .reference-picker-search[type="search"]',
      )
      if (!input)
        throw new Error('expected Action ReferencePicker for synthetic 6')
      return input
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(actionSearch)
    })
    const leakedSix = new InputEvent('beforeinput', {
      data: '6',
      inputType: 'insertText',
      bubbles: true,
      cancelable: true,
    })
    actionSearch.dispatchEvent(leakedSix)
    expect(leakedSix.defaultPrevented).toBe(true)
    expect(actionSearch.value).toBe('')
    window.dispatchEvent(
      new KeyboardEvent('keyup', { key: '6', bubbles: true }),
    )
    await userEvent.keyboard('Status')
    expect(actionSearch.value).toBe('Status')
    await userEvent.keyboard('{Escape}{Escape}')
    await waitFor(() => {
      expect(
        document.querySelector('.flow-palette-popover input[type="search"]'),
      ).toBeNull()
    })
  })

  it('renders Save error button with WCAG AA contrast immediately in light and dark modes', async () => {
    const parseRgb = (css: string): [number, number, number] => {
      const m = css.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i)
      if (!m) throw new Error(`unexpected color: ${css}`)
      return [Number(m[1]), Number(m[2]), Number(m[3])]
    }
    const luminance = ([r, g, b]: [number, number, number]): number => {
      const lin = [r, g, b].map((c) => {
        const s = c / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
    }
    const contrast = (fg: string, bg: string): number => {
      const l1 = luminance(parseRgb(fg))
      const l2 = luminance(parseRgb(bg))
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    const devtools = cdp() as unknown as {
      send: (method: string, params?: object) => Promise<unknown>
    }
    const meta = document.createElement('meta')
    meta.name = 'color-scheme'
    document.head.append(meta)

    try {
      await page.viewport(1280, 800)
      for (const scheme of ['light', 'dark'] as const) {
        meta.content = scheme
        await devtools.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'prefers-color-scheme', value: scheme },
            { name: 'prefers-reduced-motion', value: 'no-preference' },
          ],
        })
        const host = createHost(1280, 760)
        const view = render(AutomationFlowEditor, {
          target: host,
          props: {
            draft: newRulesDraft(`contrast-${scheme}`),
            page: DOC,
            pageTitle: `Contrast ${scheme}`,
            creating: true,
            canEdit: true,
            analyze: analyzeDraft,
            context: contextFor,
            onsave: vi.fn(() => false),
            oncancel: vi.fn(),
          },
        })
        await nextFrame()
        const saveBtn =
          view.container.querySelector<HTMLButtonElement>('[data-flow-save]')
        if (!saveBtn) throw new Error('expected save button')
        await userEvent.click(saveBtn)
        await waitFor(() => {
          expect(saveBtn.classList.contains('save-error')).toBe(true)
        })
        const style = getComputedStyle(saveBtn)
        expect(
          contrast(style.color, style.backgroundColor),
        ).toBeGreaterThanOrEqual(4.5)
        view.unmount()
      }
    } finally {
      meta.remove()
      await devtools.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: 'light' },
          { name: 'prefers-reduced-motion', value: 'reduce' },
        ],
      })
    }
  })

  it('refits FlowCanvas when resized from mobile back to desktop without overriding manual zoom', async () => {
    await page.viewport(390, 844)
    const { graph } = buildPostmanMultiPortGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)
    const host = createHost(390, 760)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: null,
        canEdit: true,
        ...defaultCanvasHandlers(),
      },
    })

    const readScale = (): number =>
      getCanvasEngine(container).getViewport().zoom

    await waitFor(() => {
      expect(readScale()).toBeLessThan(0.5)
    })
    const mobileScale = readScale()

    await page.viewport(1440, 900)
    host.style.width = '1400px'
    host.style.height = '820px'

    await waitFor(() => {
      expect(readScale()).toBeGreaterThan(mobileScale * 1.5)
    })
    const desktopFittedScale = readScale()

    const zoomInBtn = container.querySelector<HTMLButtonElement>(
      'button[title="Zoom in (+)"]',
    )
    if (!zoomInBtn) throw new Error('expected zoom in button')
    await userEvent.click(zoomInBtn)
    await waitFor(() => {
      expect(readScale()).toBeGreaterThan(desktopFittedScale)
    })
    const manualScale = readScale()

    host.style.width = '1200px'
    host.style.height = '760px'
    await nextFrame()
    await nextFrame()
    expect(readScale()).toBeCloseTo(manualScale, 3)
  })

  it('handles Escape inside FlowInspector on desktop (focus card then close) and mobile (immediate close)', async () => {
    const initial: RulesDraft = {
      id: 'esc-inspector-flow',
      name: 'Escape inspector flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Ready&quot;</expression>',
            },
          ],
        },
      ],
    }

    await page.viewport(1280, 800)
    const desktopHost = createHost(1280, 760)
    const desktopView = render(AutomationFlowEditor, {
      target: desktopHost,
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Escape Desktop',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    await nextFrame()
    const actionNode = canvasNodesByCategory(desktopView.container, 'action')[0]
    if (!actionNode) throw new Error('expected action card')
    await focusCanvasNodeViaArrows(desktopView.container, actionNode.id)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      const inspector = desktopView.container.querySelector('.flow-inspector')
      expect(inspector).not.toBeNull()
      expect(inspector?.contains(document.activeElement)).toBe(true)
    })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(document.activeElement).toBe(getFlowSurface(desktopView.container))
      expect(
        requireCanvasNode(desktopView.container, actionNode.id).focused,
      ).toBe(true)
      expect(
        desktopView.container.querySelector('.flow-inspector'),
      ).not.toBeNull()
    })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(desktopView.container.querySelector('.flow-inspector')).toBeNull()
    })
    desktopView.unmount()

    await page.viewport(390, 844)
    const mobileHost = createHost(390, 780)
    const mobileView = render(AutomationFlowEditor, {
      target: mobileHost,
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Escape Mobile',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    await nextFrame()
    const mobileAction = canvasNodesByCategory(
      mobileView.container,
      'action',
    )[0]
    if (!mobileAction) throw new Error('expected mobile action card')
    await focusCanvasNodeViaArrows(mobileView.container, mobileAction.id)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(
        mobileView.container.querySelector('.flow-inspector'),
      ).not.toBeNull()
    })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(mobileView.container.querySelector('.flow-inspector')).toBeNull()
    })
    mobileView.unmount()
  })

  it('opens 2D table grid inside Connect a value and Add Action popovers within viewport bounds and steps back on Escape', async () => {
    await page.viewport(1280, 800)
    const ROW_1 = '66666666-6666-4666-8666-666666666661'
    const COL_ITEM = '55555555-5555-4555-8555-555555555551'
    const richValues: ExpressionValues = {
      values: [
        ...VALUES.values,
        {
          node: 'value',
          attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_1 },
          name: 'Row 1',
          path: ['Table: Expenses'],
          type: 'row',
          key: 'row:1',
        },
        {
          node: 'value',
          attrs: {
            doc: DOC,
            block: TABLE_EXPENSES,
            row: ROW_1,
            column: COL_ITEM,
          },
          name: 'Item',
          path: ['Table: Expenses', 'Row 1'],
          type: 'string',
          key: 'cell:1:item',
        },
        {
          node: 'value',
          attrs: {
            doc: DOC,
            block: TABLE_EXPENSES,
            row: ROW_1,
            column: COL_AMOUNT,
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
          attrs: { id: COL_ITEM },
          name: 'Item',
          path: ['Table: Expenses'],
          type: 'string',
          table: TABLE_EXPENSES,
        },
        ...VALUES.columns,
      ],
      variables: [
        ...VALUES.variables.filter((v) => v.key !== 'list:expenses'),
        {
          key: 'list:expenses',
          label: 'Expenses',
          description: 'Expenses',
          path: [],
          name: 'Table: Expenses',
          place: { block: TABLE_EXPENSES },
          handle: {
            kind: 'list',
            block: TABLE_EXPENSES,
            in_page: true,
            fields: {
              item: { name: COL_ITEM, type: 'string', typed: true },
              amount: { name: COL_AMOUNT, type: 'float', typed: true },
            },
            source: {
              kind: 'table',
              label: 'Expenses',
              block: TABLE_EXPENSES,
              fields: { item: 'Item', amount: 'Amount' },
              columns: { item: COL_ITEM, amount: COL_AMOUNT },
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
          place: { block: TABLE_EXPENSES, row: ROW_1 },
          handle: {
            kind: 'object',
            fields: {
              item: {
                name: COL_ITEM,
                block: ROW_1,
                type: 'string',
                typed: true,
              },
              amount: {
                name: COL_AMOUNT,
                block: ROW_1,
                type: 'float',
                typed: true,
              },
            },
            source: {
              kind: 'row',
              label: 'Expenses › Row 1',
              block: TABLE_EXPENSES,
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
          place: { block: TABLE_EXPENSES, row: ROW_1, column: COL_ITEM },
          handle: {
            kind: 'property',
            name: COL_ITEM,
            block: ROW_1,
            type: 'string',
            typed: true,
            source: {
              kind: 'cell',
              label: 'Expenses › Row 1 › Item',
              block: TABLE_EXPENSES,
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
          place: { block: TABLE_EXPENSES, row: ROW_1, column: COL_AMOUNT },
          handle: {
            kind: 'property',
            name: COL_AMOUNT,
            block: ROW_1,
            type: 'float',
            typed: true,
            source: {
              kind: 'cell',
              label: 'Expenses › Row 1 › Amount',
              block: TABLE_EXPENSES,
            },
          },
        },
      ],
    }

    let graph = createEmptyFlowGraph('Browser 2D Table Picker', 'rules')
    const cond = addNode(graph, 'condition', { values: richValues })
    if (!cond) throw new Error('expected condition')
    graph = cond.graph
    const layout = computeFlowLayout(graph, richValues, null)
    const onspawnvalueforport = vi.fn()
    const onaddstep = vi.fn()

    const host = createHost(1240, 740)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: richValues,
        catalog: null,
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
    await nextFrame()

    await clickCanvasPort(container, cond.nodeId, 'in', 'left')

    const picker = await screen.findByRole('dialog', {
      name: 'Connect a value',
    })
    await userEvent.click(
      within(picker).getByRole('option', { name: /\bExpenses\b/ }),
    )
    const grid = await within(picker).findByRole('grid', { name: /Expenses/ })
    const popoverRect = picker.getBoundingClientRect()
    expect(popoverRect.left).toBeGreaterThanOrEqual(0)
    expect(popoverRect.right).toBeLessThanOrEqual(window.innerWidth)
    expect(popoverRect.bottom).toBeLessThanOrEqual(window.innerHeight)
    expect(within(grid).getByText('Flight')).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(within(picker).queryByRole('grid')).toBeNull()
    })
    expect(
      screen.getByRole('dialog', { name: 'Connect a value' }),
    ).toBeInTheDocument()

    await userEvent.click(
      within(picker).getByRole('option', { name: /\bExpenses\b/ }),
    )
    await userEvent.click(
      await within(picker).findByRole('button', {
        name: /Select column Amount/,
      }),
    )
    expect(onspawnvalueforport).toHaveBeenCalledWith(
      cond.nodeId,
      'left',
      {
        kind: 'page_value',
        attrs: { doc: DOC, block: TABLE_EXPENSES },
        column: COL_AMOUNT,
      },
      expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
    )

    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await userEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionDialog = await screen.findByRole('dialog', { name: 'Add step' })
    await userEvent.click(
      within(actionDialog).getByRole('option', { name: /\bExpenses\b/ }),
    )
    const writeGrid = await within(actionDialog).findByRole('grid', {
      name: /Expenses/,
    })
    await userEvent.click(
      within(writeGrid).getByRole('button', { name: /Item, row 1: Flight/ }),
    )
    expect(onaddstep).toHaveBeenCalledWith(
      expect.objectContaining({
        connectGate: true,
        ref: {
          kind: 'page_value',
          attrs: {
            doc: DOC,
            block: TABLE_EXPENSES,
            row: ROW_1,
            column: COL_ITEM,
          },
        },
      }),
      'value_source',
    )

    const canvasSurface = container.querySelector<HTMLElement>(
      '.flow-canvas-surface',
    )
    if (!canvasSurface) throw new Error('expected canvas surface')
    canvasSurface.focus()
    await nextFrame()
    await userEvent.keyboard('a')
    const fullSearch = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '.flow-palette-search input[type="search"]',
      )
      if (!input) throw new Error('expected full palette for shortcut a')
      return input
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(fullSearch)
    })
    const fullPalette = screen.getByRole('dialog', { name: 'Add step' })
    await userEvent.click(
      within(fullPalette).getByRole('button', { name: /Write Page Value/ }),
    )
    const writeSearch = await waitFor(() => {
      const input = document.querySelector<HTMLInputElement>(
        '.flow-palette-popover .reference-picker-search[type="search"]',
      )
      if (!input) throw new Error('expected Write Page Value ReferencePicker')
      return input
    })
    await waitFor(() => {
      expect(document.activeElement).toBe(writeSearch)
    })
    expect(
      within(fullPalette).getByRole('button', { name: 'Back' }),
    ).toHaveAttribute('title', 'Back to all steps')
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      const backInput = document.querySelector<HTMLInputElement>(
        '.flow-palette-search input[type="search"]',
      )
      expect(backInput).not.toBeNull()
      expect(document.activeElement).toBe(backInput)
    })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => {
      expect(
        document.querySelector('.flow-palette-popover input[type="search"]'),
      ).toBeNull()
    })
  })

  it('keeps active and inactive FlowInspector segmented tabs readable without backplate occlusion in forced-colors mode', async () => {
    const parseRgba = (css: string): [number, number, number, number] => {
      const m = css.match(
        /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i,
      )
      if (!m) throw new Error(`unexpected color: ${css}`)
      return [
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        m[4] !== undefined ? Number(m[4]) : 1,
      ]
    }
    const luminance = ([r, g, b]: [number, number, number]): number => {
      const lin = [r, g, b].map((c) => {
        const s = c / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]
    }
    const contrast = (fg: string, bg: string): number => {
      const [fr, fgC, fb] = parseRgba(fg)
      const [br, bgC, bb] = parseRgba(bg)
      const l1 = luminance([fr, fgC, fb])
      const l2 = luminance([br, bgC, bb])
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    const devtools = cdp() as unknown as {
      send: (method: string, params?: object) => Promise<unknown>
    }
    const draft: RulesDraft = {
      id: 'forced-colors-gate',
      name: 'Forced Colors Gate',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/> == &quot;Ready&quot;</expression>`,
            `<expression v="1"><value doc="${DOC}" property="${CONF_PROP}"/> &gt;= 80</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Approved&quot;</expression>',
            },
          ],
        },
      ],
    }

    try {
      await page.viewport(1440, 900)
      for (const scheme of ['light', 'dark'] as const) {
        await devtools.send('Emulation.setEmulatedMedia', {
          features: [
            { name: 'forced-colors', value: 'active' },
            { name: 'prefers-color-scheme', value: scheme },
          ],
        })
        const host = createHost(1440, 860)
        const view = render(AutomationFlowEditor, {
          target: host,
          props: {
            draft,
            page: DOC,
            pageTitle: `Forced Colors ${scheme}`,
            canEdit: true,
            analyze: analyzeDraft,
            context: contextFor,
            onsave: vi.fn(() => true),
            oncancel: vi.fn(),
          },
        })
        await nextFrame()
        const gateNode = canvasNodesByCategory(view.container, 'logic_gate')[0]
        if (!gateNode) throw new Error('expected logic gate card')
        await focusCanvasNodeViaArrows(view.container, gateNode.id)
        await userEvent.keyboard('{Enter}')
        const group = await waitFor(() => {
          const el = view.container.querySelector<HTMLElement>(
            '.flow-inspector .segmented-control',
          )
          if (!el) throw new Error('expected segmented control in inspector')
          return el
        })
        await nextFrame()

        const beforeStyle = getComputedStyle(group, '::before')
        expect(beforeStyle.content).toBe('none')

        const activeBtn = group.querySelector<HTMLButtonElement>(
          '.segmented-btn[aria-pressed="true"]',
        )
        const inactiveBtn = group.querySelector<HTMLButtonElement>(
          '.segmented-btn[aria-pressed="false"]',
        )
        if (!activeBtn || !inactiveBtn) {
          throw new Error('expected active and inactive segmented tabs')
        }

        const activeStyle = getComputedStyle(activeBtn)
        const activeSpan = activeBtn.querySelector('span')
        if (!activeSpan) throw new Error('expected active tab label span')
        const activeSpanStyle = getComputedStyle(activeSpan)
        const inactiveStyle = getComputedStyle(inactiveBtn)

        expect(parseRgba(activeStyle.backgroundColor)[3]).toBeGreaterThan(0.9)
        expect(
          contrast(activeStyle.color, activeStyle.backgroundColor),
        ).toBeGreaterThanOrEqual(4.5)
        expect(activeSpanStyle.color).toBe(activeStyle.color)
        expect(parseRgba(activeSpanStyle.backgroundColor)[3]).toBe(0)

        expect(parseRgba(inactiveStyle.backgroundColor)[3]).toBeGreaterThan(0.9)
        expect(
          contrast(inactiveStyle.color, inactiveStyle.backgroundColor),
        ).toBeGreaterThanOrEqual(4.5)
        expect(activeStyle.backgroundColor).not.toBe(
          inactiveStyle.backgroundColor,
        )

        expect(document.activeElement).toBe(activeBtn)
        expect(activeBtn.matches(':focus-visible')).toBe(true)
        expect(activeStyle.outlineStyle).toBe('solid')
        expect(activeStyle.outlineWidth).toBe('2px')
        expect(activeStyle.outlineOffset).toBe('2px')

        await userEvent.tab()
        await nextFrame()
        expect(document.activeElement).toBe(inactiveBtn)
        expect(inactiveBtn.matches(':focus-visible')).toBe(true)
        const focusedInactiveStyle = getComputedStyle(inactiveBtn)
        expect(focusedInactiveStyle.outlineStyle).toBe('solid')
        expect(focusedInactiveStyle.outlineWidth).toBe('2px')
        expect(focusedInactiveStyle.outlineOffset).toBe('2px')

        view.unmount()
        host.remove()

        const readonlyHost = createHost(1440, 860)
        const readonlyView = render(AutomationFlowEditor, {
          target: readonlyHost,
          props: {
            draft,
            page: DOC,
            pageTitle: `Forced Colors Readonly ${scheme}`,
            canEdit: false,
            analyze: analyzeDraft,
            context: contextFor,
            onsave: vi.fn(() => true),
            oncancel: vi.fn(),
          },
        })
        await nextFrame()
        const readonlyGateNode = canvasNodesByCategory(
          readonlyView.container,
          'logic_gate',
        )[0]
        if (!readonlyGateNode) throw new Error('expected readonly logic gate')
        await clickCanvasNode(readonlyView.container, readonlyGateNode.id)
        const readonlyGroup = await waitFor(() => {
          const el = readonlyView.container.querySelector<HTMLElement>(
            '.flow-inspector .segmented-control',
          )
          if (!el) throw new Error('expected readonly segmented control')
          return el
        })
        await nextFrame()

        const disabledActive = readonlyGroup.querySelector<HTMLButtonElement>(
          '.segmented-btn[aria-pressed="true"]',
        )
        const disabledInactive = readonlyGroup.querySelector<HTMLButtonElement>(
          '.segmented-btn[aria-pressed="false"]',
        )
        if (!disabledActive || !disabledInactive) {
          throw new Error('expected disabled active and inactive tabs')
        }
        expect(disabledActive.disabled).toBe(true)
        expect(disabledInactive.disabled).toBe(true)

        const disabledActiveStyle = getComputedStyle(disabledActive)
        const disabledInactiveStyle = getComputedStyle(disabledInactive)
        expect(disabledActiveStyle.opacity).toBe('1')
        expect(disabledInactiveStyle.opacity).toBe('1')
        expect(
          contrast(
            disabledActiveStyle.color,
            disabledActiveStyle.backgroundColor,
          ),
        ).toBeGreaterThanOrEqual(3)
        expect(
          contrast(
            disabledInactiveStyle.color,
            disabledInactiveStyle.backgroundColor,
          ),
        ).toBeGreaterThanOrEqual(3)
        expect(disabledActiveStyle.borderTopStyle).toBe('solid')
        expect(disabledActiveStyle.borderTopWidth).toBe('2px')
        expect(disabledInactiveStyle.borderTopStyle).toBe('none')

        readonlyView.unmount()
        readonlyHost.remove()
      }
    } finally {
      await devtools.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'forced-colors', value: 'none' },
          { name: 'prefers-color-scheme', value: 'light' },
          { name: 'prefers-reduced-motion', value: 'reduce' },
        ],
      })
    }
  })
})
