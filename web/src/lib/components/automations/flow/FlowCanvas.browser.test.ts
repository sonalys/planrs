import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import {
  type AutomationReport,
  type DslType,
  scheduleFromTrigger,
} from '@/lib/models/automations'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  spawnValueForPort,
  tidyFlowLayout,
  updateNode,
} from '@/lib/models/flowGraph'
import { computeFlowLayout } from '@/lib/models/flowLayout'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/rulesDraft'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'
import FlowCanvas from './FlowCanvas.svelte'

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

/** Realistic Graph-First v3 graph (DR-0077): Cron Trigger + text/number Value Sources -> 2 atomic Conditions -> AND Gate -> Set Value. */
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

/** Parses start `(x0, y0)` and end `(x1, y1)` points from an SVG cubic bezier `d` path (with optional horizontal lead-in `L` stub). */
function parseCubicEndpoints(d: string): {
  start: { x: number; y: number }
  end: { x: number; y: number }
} {
  const m =
    /^M\s*(-?[\d.]+)\s+(-?[\d.]+)\s+C\s*-?[\d.]+\s+-?[\d.]+,\s*-?[\d.]+\s+-?[\d.]+,\s*(-?[\d.]+)\s+(-?[\d.]+)(?:\s+L\s*(-?[\d.]+)\s+(-?[\d.]+))?$/.exec(
      d.trim(),
    )
  if (!m) throw new Error(`unexpected cubic path: ${d}`)
  return {
    start: { x: Number(m[1]), y: Number(m[2]) },
    end: { x: Number(m[5] ?? m[3]), y: Number(m[6] ?? m[4]) },
  }
}

/** Converts an SVG world-space point inside `.flow-edges-svg` to viewport CSS pixels. */
function svgPointToClient(
  svg: SVGSVGElement,
  point: { x: number; y: number },
): { x: number; y: number } {
  const ctm = svg.getScreenCTM()
  if (!ctm) throw new Error('missing SVG screen CTM')
  const domPoint = new DOMPoint(point.x, point.y).matrixTransform(ctm)
  return { x: domPoint.x, y: domPoint.y }
}

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

let hosts: HTMLElement[] = []

function createHost(width: number, height: number): HTMLElement {
  const host = document.createElement('div')
  host.style.width = `${width}px`
  host.style.height = `${height}px`
  host.style.display = 'flex'
  document.body.appendChild(host)
  hosts.push(host)
  return host
}

function defaultCanvasHandlers() {
  return {
    onselect: vi.fn(),
    onaddstep: vi.fn(),
    onaddtrigger: vi.fn(),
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
  // FR-AUTO-229, FR-AUTO-231: Zero "Rule 1" labels, distinct data-type colors (text vs number),
  // every multi-port SVG wire locked within <= 1.5px, and optical icon/text vertical alignment.
  it('renders distinct text vs number data colors and aligns every multi-port SVG wire, + splice button, and toolbar icon within <= 1.5px', async () => {
    await page.viewport(1400, 860)

    const { graph, triggerId, textValueId, numberValueId } =
      buildPostmanMultiPortGraph()
    const layout = computeFlowLayout(graph, VALUES, CATALOG)

    const host = createHost(1400, 820)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {},
        collisionNodeIds: new Set<string>(),
        selectedNodeId: triggerId,
        canEdit: true,
        ...defaultCanvasHandlers(),
      },
    })

    await nextFrame()

    // 1. ZERO "Rule 1" / "Rule 2" / "Add rule" labels anywhere on the canvas
    expect(container.querySelector('.flow-lane-band')).toBeNull()
    expect(container.textContent).not.toMatch(/Rule 1|Rule 2|Add rule/i)

    // Value Sources, atomic Conditions, AND Logic Gate, and Set Value all rendered
    expect(
      container.querySelectorAll('[data-category="value_source"]').length,
    ).toBe(2)
    expect(
      container.querySelectorAll('[data-category="condition"]').length,
    ).toBe(2)
    expect(
      container.querySelectorAll('[data-category="logic_gate"]').length,
    ).toBe(1)

    // 1b. Distinct computed RGB colors for `text` vs `number` Value cards and data wires
    const textCard = container.querySelector<HTMLElement>(
      `[data-node-id="${textValueId}"]`,
    )
    const numCard = container.querySelector<HTMLElement>(
      `[data-node-id="${numberValueId}"]`,
    )
    if (!textCard || !numCard)
      throw new Error('expected text & number Value cards')
    expect(textCard.dataset.valueType).toBe('string')
    expect(numCard.dataset.valueType).toBe('integer')
    expect(getComputedStyle(textCard).borderInlineStartColor).not.toBe(
      getComputedStyle(numCard).borderInlineStartColor,
    )

    const textEdge = container.querySelector<SVGPathElement>(
      '.flow-edge-data[data-value-type="string"]',
    )
    const numEdge = container.querySelector<SVGPathElement>(
      '.flow-edge-data[data-value-type="integer"]',
    )
    if (!textEdge || !numEdge)
      throw new Error('expected string & integer data wires')
    expect(getComputedStyle(textEdge).stroke).not.toBe(
      getComputedStyle(numEdge).stroke,
    )
    expect(textEdge.getAttribute('marker-end')).toMatch(
      /^url\(#.+-arrow-data-text\)$/,
    )
    expect(numEdge.getAttribute('marker-end')).toMatch(
      /^url\(#.+-arrow-data-number\)$/,
    )

    // 1c. Strictly 1 Tidy layout button in Canvas Controls (zero duplicates), zero floating `+ Add step`
    // buttons, and zero legacy `exec` (`Run`) wires!
    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]').length,
    ).toBe(1)
    expect(container.querySelectorAll('.flow-add-step-btn').length).toBe(0)
    expect(container.querySelectorAll('.flow-edge-exec').length).toBe(0)

    // 1d. Condition / `When` (`bool`) wires stay amber/yellow in BOTH resting and highlighted states (never green!)
    const boolEdge = container.querySelector<SVGPathElement>(
      'path.flow-edge-bool',
    )
    if (!boolEdge) throw new Error('expected boolean When wire')
    const parseRgb = (color: string): [number, number, number] => {
      const m = /rgb\(\s*(\d+),\s*(\d+),\s*(\d+)\s*\)/.exec(color)
      if (!m) throw new Error(`unexpected rgb color: ${color}`)
      return [Number(m[1]), Number(m[2]), Number(m[3])]
    }
    const resolveEdgeColor = (edge: SVGPathElement): string => {
      const stroke = getComputedStyle(edge).stroke
      const grad = /^url\(["']?#([^"')]+)["']?\)$/.exec(stroke)
      if (!grad) return stroke
      const stop = container.querySelector<SVGStopElement>(
        `#${CSS.escape(grad[1])} stop[offset="55%"], #${CSS.escape(grad[1])} stop[offset="100%"]`,
      )
      if (!stop) throw new Error(`expected gradient stop for ${stroke}`)
      return getComputedStyle(stop).stopColor
    }
    const [restR, restG, restB] = parseRgb(resolveEdgeColor(boolEdge))
    expect(restR).toBeGreaterThan(restG)
    expect(restR).toBeGreaterThan(restB)

    // Hovering this arrow reveals ONLY this arrow's `+`/`×` controls AND highlights the wire in amber (NOT green!)
    const actionPills = [
      ...container.querySelectorAll<HTMLElement>('.flow-edge-actions'),
    ]
    expect(actionPills.length).toBeGreaterThanOrEqual(4)
    for (const pill of actionPills) {
      expect(getComputedStyle(pill).opacity).toBe('0')
      expect(getComputedStyle(pill).pointerEvents).toBe('none')
    }
    const targetEdgeId = boolEdge.dataset.edgeId
    if (!targetEdgeId) throw new Error('expected bool edge id')
    const hitPath = container.querySelector<SVGPathElement>(
      `[data-edge-hit-id="${CSS.escape(targetEdgeId)}"]`,
    )
    const targetActions = container.querySelector<HTMLElement>(
      `[data-edge-actions-id="${CSS.escape(targetEdgeId)}"]`,
    )
    if (!hitPath || !targetActions)
      throw new Error('expected hit path and edge actions')
    hitPath.dispatchEvent(
      new PointerEvent('pointerenter', {
        bubbles: true,
        pointerType: 'mouse',
      }),
    )
    await nextFrame()
    expect(boolEdge.classList.contains('highlighted')).toBe(true)
    const [hiR, hiG, hiB] = parseRgb(resolveEdgeColor(boolEdge))
    expect(hiR).toBeGreaterThan(hiG)
    expect(hiR).toBeGreaterThan(hiB)
    expect(targetActions.classList.contains('visible')).toBe(true)
    expect(getComputedStyle(targetActions).pointerEvents).toBe('auto')
    for (const other of actionPills) {
      if (other === targetActions) continue
      expect(other.classList.contains('visible')).toBe(false)
      expect(getComputedStyle(other).pointerEvents).toBe('none')
    }
    // Touching another wire reveals ONLY that wire's controls and tapping outside dismisses it!
    hitPath.dispatchEvent(
      new PointerEvent('pointerleave', { bubbles: true, pointerType: 'mouse' }),
    )
    await new Promise((r) => setTimeout(r, 160))
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(false)
    hitPath.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerType: 'touch',
      }),
    )
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(true)
    window.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }),
    )
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(false)

    // 1e. Real pixel vertical center alignment (<= 1.5px) for bottom bar `+ Trigger`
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

    // 2. Every edge's SVG start/end X & Y matches its exact rendered named .flow-port center within <= 1.5px
    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected .flow-edges-svg')
    const edgePaths = [
      ...container.querySelectorAll<SVGPathElement>('.flow-edge-path'),
    ]
    expect(edgePaths.length).toBe(layout.edges.length)
    expect(edgePaths.length).toBeGreaterThanOrEqual(6)

    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const { start, end } = parseCubicEndpoints(
        edgePaths[i].getAttribute('d') ?? '',
      )
      const screenStart = svgPointToClient(svg, start)
      const screenEnd = svgPointToClient(svg, end)

      const fromPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.fromNodeId)}"][data-port-side="out"][data-port-id="${CSS.escape(laid.fromPortId)}"]`,
      )
      const toPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.toNodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(laid.toPortId)}"]`,
      )
      if (!fromPort || !toPort) {
        throw new Error(
          `expected named ports for edge ${laid.edge.fromNodeId}:${laid.fromPortId} -> ${laid.edge.toNodeId}:${laid.toPortId}`,
        )
      }
      const fromRect = fromPort.getBoundingClientRect()
      const toRect = toPort.getBoundingClientRect()
      const fromCenterX = fromRect.left + fromRect.width / 2
      const fromCenterY = fromRect.top + fromRect.height / 2
      const toCenterX = toRect.left + toRect.width / 2
      const toCenterY = toRect.top + toRect.height / 2

      expect(Math.abs(screenStart.y - fromCenterY)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.y - toCenterY)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenStart.x - fromCenterX)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(screenEnd.x - toCenterX)).toBeLessThanOrEqual(1.5)
    }

    // 3. Inline '+' wire splice buttons remain centered on their edge midpoints within <= 1.5px
    const insertButtons = [
      ...container.querySelectorAll<HTMLButtonElement>('.flow-edge-insert-btn'),
    ]
    expect(insertButtons.length).toBeGreaterThanOrEqual(4)
    for (const btn of insertButtons) {
      const edgeId = btn.dataset.edgeId
      const laid = layout.edges.find((e) => e.edge.id === edgeId)
      if (!laid) throw new Error(`missing laid edge for ${edgeId}`)
      const midScreen = svgPointToClient(svg, laid.mid)
      const btnRect = btn.getBoundingClientRect()
      expect(
        Math.abs(btnRect.left + btnRect.width / 2 - midScreen.x),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(btnRect.top + btnRect.height / 2 - midScreen.y),
      ).toBeLessThanOrEqual(1.5)
    }
  })

  // FR-AUTO-231: For-Each container multi-port alignment (exec, gate, list) & loop body cards.
  it('aligns For-Each multi-port wires (exec, gate, list) and inner loop cards within 1.5px', async () => {
    await page.viewport(1400, 900)

    const built = buildPostmanMultiPortGraph()
    let graph = built.graph
    const loop = addNode(graph, 'for_each', {
      afterNodeId: built.setId,
      values: VALUES,
      catalog: CATALOG,
    })
    if (!loop) throw new Error('expected loop')
    const tableVal = spawnValueForPort(
      loop.graph,
      loop.nodeId,
      'list',
      { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      undefined,
      VALUES,
      CATALOG,
    )
    if (!tableVal) throw new Error('expected table value source')
    const inner = addNode(tableVal.graph, 'set', {
      parentLoopId: loop.nodeId,
      values: VALUES,
      catalog: CATALOG,
    })
    if (!inner) throw new Error('expected inner step')
    graph = tidyFlowLayout(inner.graph, VALUES, CATALOG)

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

    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected .flow-edges-svg')
    const edgePaths = [
      ...container.querySelectorAll<SVGPathElement>('.flow-edge-path'),
    ]
    expect(edgePaths.length).toBe(layout.edges.length)

    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const { start, end } = parseCubicEndpoints(
        edgePaths[i].getAttribute('d') ?? '',
      )
      const screenStart = svgPointToClient(svg, start)
      const screenEnd = svgPointToClient(svg, end)

      const fromPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.fromNodeId)}"][data-port-side="out"][data-port-id="${CSS.escape(laid.fromPortId)}"]`,
      )
      const toPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.toNodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(laid.toPortId)}"]`,
      )
      if (!fromPort || !toPort) {
        throw new Error(
          `expected direct ports for ${laid.edge.fromNodeId}:${laid.fromPortId} -> ${laid.edge.toNodeId}:${laid.toPortId}`,
        )
      }
      const fromRect = fromPort.getBoundingClientRect()
      const toRect = toPort.getBoundingClientRect()
      expect(
        Math.abs(screenStart.y - (fromRect.top + fromRect.height / 2)),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(screenEnd.y - (toRect.top + toRect.height / 2)),
      ).toBeLessThanOrEqual(1.5)
    }
  })

  // User request: zero accidental text selection during canvas pan & node card drag,
  // while inspector inputs and Rhai drawer remain selectable!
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
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    const card = container.querySelector<HTMLElement>('.flow-node-card')
    const header = card?.querySelector<HTMLElement>('.flow-node-header')
    const blockBar = container.querySelector<HTMLElement>('.flow-block-bar')
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!shell || !surface || !card || !header || !blockBar || !inspector) {
      throw new Error('expected canvas chrome and inspector elements')
    }

    // CSS user-select enforcement on canvas elements vs selectable inspector
    expect(getComputedStyle(shell).userSelect).toBe('none')
    expect(getComputedStyle(surface).userSelect).toBe('none')
    expect(getComputedStyle(card).userSelect).toBe('none')
    expect(getComputedStyle(blockBar).userSelect).toBe('none')
    expect(getComputedStyle(inspector).userSelect).toBe('text')

    // Drag across canvas surface to pan -> zero text selected
    const sRect = surface.getBoundingClientRect()
    surface.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 10,
        clientX: sRect.left + 20,
        clientY: sRect.bottom - 90,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerId: 10,
        clientX: sRect.left + 140,
        clientY: sRect.bottom - 140,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 10,
        clientX: sRect.left + 140,
        clientY: sRect.bottom - 140,
      }),
    )
    await nextFrame()
    expect(window.getSelection()?.toString() ?? '').toBe('')

    // Drag across card header -> zero text selected
    const hRect = header.getBoundingClientRect()
    header.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 11,
        clientX: hRect.left + 20,
        clientY: hRect.top + 12,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerId: 11,
        clientX: hRect.left + 90,
        clientY: hRect.top + 50,
      }),
    )
    surface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        pointerId: 11,
        clientX: hRect.left + 90,
        clientY: hRect.top + 50,
      }),
    )
    await nextFrame()
    expect(window.getSelection()?.toString() ?? '').toBe('')

    // Open Rhai drawer and confirm generated code block remains selectable
    await userEvent.click(
      screen.getByRole('button', { name: /Rhai & Diagnostics/ }),
    )
    await nextFrame()
    const rhaiPre = container.querySelector<HTMLElement>('.flow-rhai-code')
    if (!rhaiPre) throw new Error('expected .flow-rhai-code')
    expect(getComputedStyle(rhaiPre).userSelect).toBe('text')
  })

  // FR-AUTO-234 + User request: Calm new-automation onboarding (Trigger inspector open immediately,
  // 0 error badges until Save) + non-overlapping desktop inspector + preserving empty nodes.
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

    // 1. Trigger inspector opens immediately beside canvas with zero overlap
    const canvasSurface = container.querySelector<HTMLElement>(
      '.flow-canvas-surface',
    )
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!canvasSurface || !inspector) {
      throw new Error('expected canvas surface and docked Trigger inspector')
    }
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    expect(canvasSurface.getBoundingClientRect().right).toBeLessThanOrEqual(
      inspector.getBoundingClientRect().left + 1,
    )

    // 2. ZERO red error badges or .has-error cards on mount; calm neutral onboarding status
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(
      container.querySelector('.flow-status-badge.neutral'),
    ).toHaveTextContent('Pick a trigger to start')

    // 2a. Pressing Enter in the focused Name input renames calmly without submitting or showing errors!
    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    await userEvent.type(nameInput, 'Calm rename{Enter}')
    await nextFrame()
    expect(nameInput.value).toBe('Calm rename')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    // Clear back so step 4 still verifies Save validation on empty name
    await userEvent.clear(nameInput)
    await nextFrame()

    // 2b. DR-0077: Empty unconfigured Trigger hides `+ Add step`, strictly 1 Tidy button in DOM,
    // and topbar buttons (`Back`, `Fullscreen`, `Cancel`, `Save automation`) align on the same vertical center!
    expect(container.querySelectorAll('.flow-add-step-btn').length).toBe(0)
    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]').length,
    ).toBe(1)
    const topbarButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '.flow-topbar-left > button, .flow-topbar-right > button',
      ),
    ]
    expect(topbarButtons.length).toBe(4)
    const refRect = topbarButtons[0].getBoundingClientRect()
    const refCenterY = refRect.top + refRect.height / 2
    for (const btn of topbarButtons) {
      const r = btn.getBoundingClientRect()
      expect(Math.abs(r.height - refRect.height)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(r.top + r.height / 2 - refCenterY)).toBeLessThanOrEqual(
        1.5,
      )
    }

    // 2c. DR-0077 regression check (P1-1): Inspector `.secondary.small` icon+text buttons
    // keep SVG and text horizontally side-by-side AND vertically centered (never stacked vertically!)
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

    // 3. Adding an empty Condition via bottom Block Add Bar keeps immutable ID across inspector close
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await userEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    await nextFrame()
    const condCard = container.querySelector<HTMLElement>(
      '[data-category="condition"]',
    )
    if (!condCard?.dataset.nodeId) throw new Error('expected Condition card')
    const condId = condCard.dataset.nodeId

    // 3b. Real Chromium mouse click on unconnected Condition Input port opens Connect-a-Value
    // (proving handlePortPointerDown defers pointer capture until >= 4px drag) AND stays inside canvas!
    const condInputPort = condCard.querySelector<HTMLButtonElement>(
      '.flow-port-in[data-port-id="left"]',
    )
    if (!condInputPort) throw new Error('expected Condition Input port')
    await userEvent.click(condInputPort)
    await nextFrame()
    const valuePickerDialog = screen.getByRole('dialog', {
      name: 'Connect a value',
    })
    expect(valuePickerDialog).toBeInTheDocument()
    expect(valuePickerDialog.getBoundingClientRect().right).toBeLessThanOrEqual(
      canvasSurface.getBoundingClientRect().right + 2,
    )
    await userEvent.keyboard('{Escape}')
    await nextFrame()

    // 3c. Dragging a wire from Trigger `When` (`out`) output into empty canvas space opens Connect new block
    // clamped inside the canvas surface, spawns Set Value, and wires it without moving Trigger!
    const trigCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    const trigOutPort = trigCard?.querySelector<HTMLButtonElement>(
      '.flow-port-out[data-port-id="out"]',
    )
    if (!trigCard || !trigOutPort)
      throw new Error('expected Trigger output port')
    const trigLeftBefore = trigCard.style.left
    const trigTopBefore = trigCard.style.top
    const portRect = trigOutPort.getBoundingClientRect()
    const startX = Math.round(portRect.left + portRect.width / 2)
    const startY = Math.round(portRect.top + portRect.height / 2)
    const dropX = startX + 140
    const dropY = startY + 20
    trigOutPort.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: startX,
        clientY: startY,
      }),
    )
    canvasSurface.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        buttons: 1,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: dropX,
        clientY: dropY,
      }),
    )
    canvasSurface.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
        pointerId: 77,
        pointerType: 'mouse',
        clientX: dropX,
        clientY: dropY,
      }),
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
      within(dropDialog).getByRole('button', { name: /Set Value/ }),
    )
    await nextFrame()
    expect(trigCard.style.left).toBe(trigLeftBefore)
    expect(trigCard.style.top).toBe(trigTopBefore)
    expect(container.querySelectorAll('[data-category="action"]').length).toBe(
      1,
    )
    // Set Value inspector omits Available Data wall & inline If/Else toggle (singular action block!)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    expect(
      within(setInspector).queryByRole('button', { name: 'If / Else value' }),
    ).toBeNull()

    // 3d. Fit to view frames every node strictly ABOVE the floating bottom bar and INSIDE the canvas surface
    await userEvent.click(
      screen.getByRole('button', { name: 'Fit flow to view' }),
    )
    await nextFrame()
    const bottomBar = container.querySelector<HTMLElement>(
      '.flow-canvas-bottom-bar',
    )
    const surfaceRect = canvasSurface.getBoundingClientRect()
    const bottomBarRect = bottomBar?.getBoundingClientRect()
    for (const card of container.querySelectorAll<HTMLElement>(
      '.flow-node[data-node-id]',
    )) {
      const cr = card.getBoundingClientRect()
      expect(cr.left).toBeGreaterThanOrEqual(surfaceRect.left - 2)
      expect(cr.right).toBeLessThanOrEqual(surfaceRect.right + 2)
      if (bottomBarRect && bottomBarRect.height > 0) {
        expect(cr.bottom).toBeLessThanOrEqual(bottomBarRect.top + 2)
      }
    }

    await userEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    await nextFrame()
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(
      container.querySelector(`[data-node-id="${condId}"]`),
    ).toBeInTheDocument()

    // 4. Clicking Save without completing trigger/name reveals validation summary & error badges
    await userEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    await nextFrame()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(
      container.querySelectorAll('.has-error').length,
    ).toBeGreaterThanOrEqual(1)
  })
})
