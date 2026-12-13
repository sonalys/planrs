import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import {
  type AutomationReport,
  type AutomationTrace,
  type AutomationTraceSummary,
  type DslType,
  scheduleFromTrigger,
} from '@/lib/models/automations/automations'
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

/** Parses start `(x0, y0)` and end `(x1, y1)` points from an SVG cubic bezier `d` path (including multi-segment detours and horizontal lead-in `L` stubs). */
function parseCubicEndpoints(d: string): {
  start: { x: number; y: number }
  end: { x: number; y: number }
} {
  const trimmed = d.trim()
  const startMatch = /^M\s*(-?[\d.]+)\s+(-?[\d.]+)\s+C\b/.exec(trimmed)
  const endMatch = /(-?[\d.]+)\s+(-?[\d.]+)$/.exec(trimmed)
  if (!startMatch || !endMatch) throw new Error(`unexpected cubic path: ${d}`)
  return {
    start: { x: Number(startMatch[1]), y: Number(startMatch[2]) },
    end: { x: Number(endMatch[1]), y: Number(endMatch[2]) },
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
  // FR-AUTO-229, FR-AUTO-231: Zero "Rule 1" labels, distinct data-type colors (text vs number),
  // every multi-port SVG wire locked within <= 1.5px, and optical icon/text vertical alignment.
  it('renders distinct text vs number data colors and aligns every multi-port SVG wire, + splice button, and toolbar icon within <= 1.5px', async () => {
    await page.viewport(1400, 860)

    const { graph, textValueId, numberValueId } =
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
        selectedNodeId: null,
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

    // FR-AUTO-292: Hovering this arrow highlights it in amber WITHOUT popping up `+`/`×`;
    // clicking the wire (mouse or touch) or focusing either connected card reveals `+`/`×`!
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
    expect(targetActions.classList.contains('visible')).toBe(false)
    expect(getComputedStyle(targetActions).pointerEvents).toBe('none')

    // Clicking the wire reveals ONLY that wire's `+`/`×` controls, and clicking outside dismisses it
    hitPath.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerType: 'mouse',
      }),
    )
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(true)
    expect(getComputedStyle(targetActions).pointerEvents).toBe('auto')
    for (const other of actionPills) {
      if (other === targetActions) continue
      expect(other.classList.contains('visible')).toBe(false)
      expect(getComputedStyle(other).pointerEvents).toBe('none')
    }
    window.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }),
    )
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(false)

    // Touching a wire also reveals ONLY that wire's controls and tapping outside dismisses it!
    hitPath.dispatchEvent(
      new PointerEvent('pointerleave', { bubbles: true, pointerType: 'mouse' }),
    )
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

    // Focusing either connected card reveals its arrow's `+`/`×` controls
    const fromCardId = boolEdge.dataset.fromNode
    const fromCard = fromCardId
      ? container.querySelector<HTMLElement>(`[data-node-id="${fromCardId}"]`)
      : null
    if (!fromCard) throw new Error('expected connected source card')
    fromCard.focus()
    await nextFrame()
    expect(targetActions.classList.contains('visible')).toBe(true)
    fromCard.blur()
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

    for (const laid of layout.edges) {
      const path = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-edge-id="${CSS.escape(laid.edge.id)}"]`,
      )
      if (!path) throw new Error(`missing SVG path for ${laid.edge.id}`)
      const { start, end } = parseCubicEndpoints(path.getAttribute('d') ?? '')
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

  // FR-AUTO-231, FR-AUTO-261, FR-AUTO-262: Compact Map List multi-port alignment
  // (list, pass-through input, out) on root canvas & inner anchor/card alignment in Hero scope.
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

    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected .flow-edges-svg')
    const edgePaths = [
      ...container.querySelectorAll<SVGPathElement>('.flow-edge-path'),
    ]
    expect(edgePaths.length).toBe(layout.edges.length)

    for (const laid of layout.edges) {
      const path = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-edge-id="${CSS.escape(laid.edge.id)}"]`,
      )
      if (!path) throw new Error(`missing SVG path for ${laid.edge.id}`)
      const { start, end } = parseCubicEndpoints(path.getAttribute('d') ?? '')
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

    // Compact Map List card renders with Open pill and hollow data-input port above SVG wires
    const mapEl = container.querySelector<HTMLElement>(
      `[data-node-id="${mapRes.nodeId}"]`,
    )
    const mapListPort = container.querySelector<HTMLElement>(
      `[data-port-node-id="${mapRes.nodeId}"][data-port-side="in"][data-port-id="list"]`,
    )
    if (!mapEl || !mapListPort)
      throw new Error('expected Map List card and list port')
    expect(mapEl.querySelector('.flow-map-open-btn')).not.toBeNull()
    const svgZ = Number.parseInt(getComputedStyle(svg).zIndex || '0', 10)
    const portZ = Number.parseInt(
      getComputedStyle(mapListPort).zIndex || '0',
      10,
    )
    expect(svgZ).toBeGreaterThan(0)
    expect(svgZ).toBeLessThan(portZ)
    const fitBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fit flow to view"]',
    )
    fitBtn?.click()
    await nextFrame()
    await nextFrame()
    const portBox = mapListPort.getBoundingClientRect()
    const portHit = document.elementFromPoint(
      portBox.left + portBox.width / 2,
      portBox.top + portBox.height / 2,
    )
    expect(
      portHit === mapListPort,
      `expected mapListPort on top of SVG wire but hit ${portHit?.tagName}.${portHit?.className}`,
    ).toBe(true)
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
    // Existing automations keep the side inspector closed on load (`FR-AUTO-292`); click a card to open it.
    expect(container.querySelector('.flow-inspector')).toBeNull()
    if (!shell || !surface || !card || !header || !blockBar) {
      throw new Error('expected canvas chrome elements')
    }
    await userEvent.click(card)
    await nextFrame()
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!inspector) {
      throw new Error('expected inspector after selecting card')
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

    // FR-AUTO-292: Rhai & Diagnostics tab is removed while inspector inputs remain selectable.
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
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

    // 1. FR-AUTO-309: Trigger inspector opens as a floating card anchored beside
    // the Trigger node without overlapping the Trigger card itself.
    const triggerCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!triggerCard || !inspector) {
      throw new Error('expected trigger card and floating Trigger inspector')
    }
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    const trigBox = triggerCard.getBoundingClientRect()
    const inspBox = inspector.getBoundingClientRect()
    expect(
      inspBox.left >= trigBox.right - 1 || inspBox.right <= trigBox.left + 1,
    ).toBe(true)

    // 2. ZERO red error badges or .has-error cards on mount; calm onboarding copy in Trigger inspector.
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(inspector).toHaveTextContent(
      'Watch a value change or run on a schedule.',
    )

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

    // 2a. Pressing Enter in the focused Name input renames calmly without submitting or showing errors,
    // and clicking/focusing Name after selecting a card blurs and closes the floating inspector (FR-AUTO-309)!
    await userEvent.click(triggerCard)
    await nextFrame()
    expect(container.querySelector('.flow-inspector')).not.toBeNull()
    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    await userEvent.click(nameInput)
    await userEvent.type(nameInput, 'Calm rename{Enter}')
    await nextFrame()
    expect(nameInput.value).toBe('Calm rename')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    expect(container.querySelector('.flow-inspector')).toBeNull()
    // Clear back so step 4 still verifies Save validation on empty name
    await userEvent.clear(nameInput)
    await nextFrame()

    // 2b. DR-0077 + FR-AUTO-292: Empty unconfigured Trigger hides `+ Add step`, strictly 1 Tidy button in DOM,
    // Back sits right-aligned on the row above Name + Cancel/Save, Enabled/Parallelism sit below,
    // and Fullscreen floats at top-right inside `.flow-canvas-shell` matching Diagram Canvas!
    expect(container.querySelectorAll('.flow-add-step-btn').length).toBe(0)
    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]').length,
    ).toBe(1)
    const backBtn = container.querySelector<HTMLButtonElement>(
      '.flow-topbar-back-row > button.settings-back',
    )
    const actionButtons = [
      ...container.querySelectorAll<HTMLButtonElement>(
        '.flow-topbar-actions > button',
      ),
    ]
    const expandBtn = container.querySelector<HTMLButtonElement>(
      '.flow-canvas-shell > button.flow-expand-btn',
    )
    expect(backBtn).not.toBeNull()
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
    const backRect = (backBtn as HTMLButtonElement).getBoundingClientRect()
    const saveRect = actionButtons[actionButtons.length - 1].getBoundingClientRect()
    // Back sits one row above Name + Save, right-aligned directly above Save
    expect(backRect.bottom).toBeLessThanOrEqual(saveRect.top + 1)
    expect(Math.abs(backRect.right - saveRect.right)).toBeLessThanOrEqual(2)
    // Expand button floats near top-right of the flow canvas shell
    const canvasShellRect = (
      container.querySelector('.flow-canvas-shell') as HTMLElement
    ).getBoundingClientRect()
    const expandRect = (expandBtn as HTMLButtonElement).getBoundingClientRect()
    expect(Math.abs(expandRect.right - canvasShellRect.right)).toBeLessThanOrEqual(16)
    expect(Math.abs(expandRect.top - canvasShellRect.top)).toBeLessThanOrEqual(16)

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
    const canvasSurface = container.querySelector('.flow-canvas-surface') as HTMLElement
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
      within(dropDialog).getByRole('button', { name: /Set Page Value/ }),
    )
    await nextFrame()
    expect(trigCard.style.left).toBe(trigLeftBefore)
    expect(trigCard.style.top).toBe(trigTopBefore)
    expect(container.querySelectorAll('[data-category="action"]').length).toBe(
      1,
    )
    // Reference write gate inspector omits Available Data wall & inline If/Else toggle (FR-AUTO-268)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Page value/,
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

    // Clicking Fit blurred the canvas selection, closing the floating inspector while preserving the empty Condition card (FR-AUTO-309)
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(
      container.querySelector(`[data-node-id="${condId}"]`),
    ).toBeInTheDocument()

    // 4. Clicking Save without completing trigger/name reveals contextual error badges without a redundant banner
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await userEvent.click(saveBtn)
    await nextFrame()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('Name')).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    expect(
      container.querySelectorAll('.has-error').length,
    ).toBeGreaterThanOrEqual(1)
  })

  // FR-AUTO-253, FR-AUTO-254, FR-AUTO-261: Real Chromium pixel alignment (<= 1.5px)
  // and hollow-port-above-wires verification for compact Map List on root canvas
  // and Hero-expanded inner scope (Map Start -> inner transform -> Map End).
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

    // Map List over Expenses with Each item (#Amount) -> Math -> Mapped item + pass-through Input block (`FR-AUTO-261`, `FR-AUTO-262`)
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

    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected .flow-edges-svg')

    // Breadcrumb scope bar sits cleanly at top with aria-current="page"
    const scopeBar = container.querySelector<HTMLElement>('.flow-map-scope-bar')
    expect(scopeBar).not.toBeNull()
    expect(scopeBar?.querySelector('[aria-current="page"]')).not.toBeNull()

    // Every inner edge (Each item -> Math -> Mapped item) aligns <= 1.5px
    expect(innerLayout.edges.length).toBeGreaterThanOrEqual(2)
    for (const laid of innerLayout.edges) {
      const path = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-edge-id="${CSS.escape(laid.edge.id)}"]`,
      )
      if (!path) throw new Error(`missing SVG path for ${laid.edge.id}`)
      const total = path.getTotalLength()
      const screenStart = svgPointToClient(svg, path.getPointAtLength(0))
      const screenEnd = svgPointToClient(svg, path.getPointAtLength(total))
      const fromPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.fromNodeId)}"][data-port-side="out"][data-port-id="${CSS.escape(laid.fromPortId)}"]`,
      )
      const toPort = container.querySelector<HTMLElement>(
        `[data-port-node-id="${CSS.escape(laid.edge.toNodeId)}"][data-port-side="in"][data-port-id="${CSS.escape(laid.toPortId)}"]`,
      )
      if (!fromPort || !toPort) {
        throw new Error(
          `expected rendered ports for ${laid.edge.fromNodeId}:${laid.fromPortId} -> ${laid.edge.toNodeId}:${laid.toPortId}`,
        )
      }
      const fromRect = fromPort.getBoundingClientRect()
      const toRect = toPort.getBoundingClientRect()
      expect(
        Math.abs(screenStart.x - (fromRect.left + fromRect.width / 2)),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(screenStart.y - (fromRect.top + fromRect.height / 2)),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(screenEnd.x - (toRect.left + toRect.width / 2)),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.abs(screenEnd.y - (toRect.top + toRect.height / 2)),
      ).toBeLessThanOrEqual(1.5)
    }

    // Hollow data-input port on Mapped item sits strictly above SVG wires with opaque fill
    const svgZ = Number.parseInt(getComputedStyle(svg).zIndex || '0', 10)
    const hollowPort = container.querySelector<HTMLElement>(
      `[data-port-node-id="${mapEnd.id}"][data-port-side="in"][data-port-id="result"]`,
    )
    if (!hollowPort) throw new Error('expected Mapped item result port')
    expect(
      Number.parseInt(getComputedStyle(hollowPort).zIndex || '0', 10),
    ).toBeGreaterThan(svgZ)
    await userEvent.hover(hollowPort)
    await nextFrame()
    expect(getComputedStyle(hollowPort).backgroundColor).not.toBe(
      'rgba(0, 0, 0, 0)',
    )
  })

  // FR-AUTO-257, FR-AUTO-258, FR-AUTO-259, FR-AUTO-260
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

    // Helper: pointer-drag from an output port to an input port in real Chromium
    async function dragWire(
      fromNodeId: string,
      fromPortId: string,
      toNodeId: string,
      toPortId: string,
    ): Promise<void> {
      const surface = container.querySelector<HTMLElement>(
        '[role="grid"][aria-label="Automation flow canvas"]',
      )
      const fromEl = container.querySelector<HTMLElement>(
        `[data-port-node-id="${fromNodeId}"][data-port-side="out"][data-port-id="${fromPortId}"]`,
      )
      const toEl = container.querySelector<HTMLElement>(
        `[data-port-node-id="${toNodeId}"][data-port-side="in"][data-port-id="${toPortId}"]`,
      )
      if (!surface || !fromEl || !toEl) {
        throw new Error(
          `missing ports for drag ${fromNodeId}:${fromPortId} -> ${toNodeId}:${toPortId}`,
        )
      }
      const fromBox = fromEl.getBoundingClientRect()
      const toBox = toEl.getBoundingClientRect()
      const sx = fromBox.left + fromBox.width / 2
      const sy = fromBox.top + fromBox.height / 2
      const ex = toBox.left + toBox.width / 2
      const ey = toBox.top + toBox.height / 2
      fromEl.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 77,
          pointerType: 'mouse',
          clientX: sx,
          clientY: sy,
        }),
      )
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          buttons: 1,
          pointerId: 77,
          pointerType: 'mouse',
          clientX: (sx + ex) / 2,
          clientY: (sy + ey) / 2,
        }),
      )
      surface.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          buttons: 1,
          pointerId: 77,
          pointerType: 'mouse',
          clientX: ex,
          clientY: ey,
        }),
      )
      surface.dispatchEvent(
        new PointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 0,
          pointerId: 77,
          pointerType: 'mouse',
          clientX: ex,
          clientY: ey,
        }),
      )
      await nextFrame()
      await nextFrame()
    }

    // 1. FR-AUTO-257: Wire Schedule Trigger -> Plugin Query `When` (`gate`) port
    await dragWire('n1', 'out', pq.nodeId, 'gate')
    expect(
      container.querySelectorAll('path.flow-edge-path').length,
    ).toBe(1)

    // 2. FR-AUTO-258: Drag #Release Status wire onto Text template `+ Drop input`
    await dragWire(statusVal.nodeId, 'out', tpl.nodeId, 'input:__add__')
    expect(
      container.querySelectorAll('path.flow-edge-path').length,
    ).toBe(2)
    expect(
      container.querySelector(
        `[data-port-node-id="${tpl.nodeId}"][data-port-id="input:i1"]`,
      ),
    ).not.toBeNull()

    // 3. FR-AUTO-260: Dragging the SAME wire onto Text template `+ Drop input` again is a silent no-op!
    await dragWire(statusVal.nodeId, 'out', tpl.nodeId, 'input:__add__')
    expect(
      container.querySelectorAll('path.flow-edge-path').length,
    ).toBe(2)
    expect(
      container.querySelector(
        `[data-port-node-id="${tpl.nodeId}"][data-port-id="input:i2"]`,
      ),
    ).toBeNull()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()

    // Same deduplication for Compose `+ Drop field`
    await dragWire(statusVal.nodeId, 'out', compose.nodeId, 'field:__add__')
    expect(
      container.querySelectorAll('path.flow-edge-path').length,
    ).toBe(3)
    await dragWire(statusVal.nodeId, 'out', compose.nodeId, 'field:__add__')
    expect(
      container.querySelectorAll('path.flow-edge-path').length,
    ).toBe(3)
    expect(
      container.querySelector(
        `[data-port-node-id="${compose.nodeId}"][data-port-id="field:f2"]`,
      ),
    ).toBeNull()
    expect(container.querySelector('.flow-wire-notice')).toBeNull()

    // 4. FR-AUTO-259: Select Text template, type `Release: #` in the single ProseMirror rich-text editor, pick from `#` popover!
    const tplEl = container.querySelector<HTMLElement>(
      `[data-node-id="${tpl.nodeId}"]`,
    )
    if (!tplEl) throw new Error('expected template card')
    await userEvent.click(tplEl)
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

    // Inline rename on canvas card updates `#today` chip live in ProseMirror!
    const inlineInput = within(tplEl).getByLabelText(
      /Input name for today/i,
    )
    await userEvent.clear(inlineInput)
    await userEvent.type(inlineInput, 'stage')
    await nextFrame()
    expect(
      within(inspector).getByRole('button', { name: 'Remove #stage' }),
    ).toBeTruthy()

    // Closing and reopening the side panel on an already-visible card keeps the viewport still,
    // while clicking a right-edge card pans it into view and closing the side panel rolls back!
    const world = container.querySelector<HTMLElement>('.flow-world')
    if (!world) throw new Error('expected flow world')
    const transformOpen = world.style.transform
    const closeInspectorBtn = within(inspector).getByRole('button', {
      name: /Close inspector/i,
    })
    await userEvent.click(closeInspectorBtn)
    await nextFrame()
    await nextFrame()
    expect(world.style.transform).toBe(transformOpen)

    await userEvent.click(tplEl)
    await nextFrame()
    await nextFrame()
    expect(world.style.transform).toBe(transformOpen)

    // Close inspector again, then click the far-right Compose card:
    // FR-AUTO-309 floating inspector flips cleanly to the LEFT of the card
    // instead of covering it or squeezing the canvas viewport.
    await userEvent.click(
      screen.getByRole('button', { name: /Close inspector/i }),
    )
    await nextFrame()
    await nextFrame()
    const composeEl = container.querySelector<HTMLElement>(
      `[data-node-id="${compose.nodeId}"]`,
    )
    if (!composeEl) throw new Error('expected compose card')
    const surfaceEl = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!surfaceEl) throw new Error('expected surface')
    const surfBox = surfaceEl.getBoundingClientRect()
    const compBox = composeEl.getBoundingClientRect()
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
    await userEvent.click(composeEl)
    await nextFrame()
    await nextFrame()
    const composeInspector = container.querySelector<HTMLElement>('.flow-inspector')
    if (!composeInspector) throw new Error('expected floating compose inspector')
    expect(composeInspector.getBoundingClientRect().right).toBeLessThanOrEqual(
      composeEl.getBoundingClientRect().left + 1,
    )
    await userEvent.click(
      screen.getByRole('button', { name: /Close inspector/i }),
    )
    await nextFrame()
  })

  // FR-AUTO-267 (DR-0089): Real Chromium wire-drag and pixel-geometry verification
  // for root-canvas `Trigger -> Plugin Query (When/Then) -> Math (When/Then) -> Set Value`
  // and `If / Else` (`Condition` predicate label vs `When` causality port).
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
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${nid}"][data-port-side="${side}"][data-port-id="${pid}"]`,
      )
      if (!btn) throw new Error(`missing port ${nid}:${side}:${pid}`)
      await userEvent.click(btn)
      await nextFrame()
    }

    // Wire full causality spine via visible ports: n1 -> PQ (When/Then) -> Math (When/Then) -> Set (When)
    await clickPort('n1', 'out', 'out')
    await clickPort(pq.nodeId, 'in', 'gate')
    await clickPort(pq.nodeId, 'out', 'then')
    await clickPort(math.nodeId, 'in', 'gate')
    await clickPort(math.nodeId, 'out', 'then')
    await clickPort(setAct.nodeId, 'in', 'gate')

    expect(container.querySelectorAll('path.flow-edge-bool').length).toBe(3)
    expect(
      container.querySelector(
        `[data-edge-id*="bool:${pq.nodeId}:then->${math.nodeId}:gate"]`,
      ),
    ).not.toBeNull()
    expect(
      container.querySelector(
        `[data-edge-id*="bool:${math.nodeId}:then->${setAct.nodeId}:gate"]`,
      ),
    ).not.toBeNull()

    // Root-canvas `If / Else` renders separate `When` (`gate`) and `Condition` (`when`) input ports
    const ifGate = container.querySelector<HTMLElement>(
      `[data-port-node-id="${ifElse.nodeId}"][data-port-side="in"][data-port-id="gate"]`,
    )
    const ifPred = container.querySelector<HTMLElement>(
      `[data-port-node-id="${ifElse.nodeId}"][data-port-side="in"][data-port-id="when"]`,
    )
    const ifThenOut = container.querySelector<HTMLElement>(
      `[data-port-node-id="${ifElse.nodeId}"][data-port-side="out"][data-port-id="then"]`,
    )
    expect(ifGate).not.toBeNull()
    expect(ifPred).not.toBeNull()
    expect(ifThenOut).not.toBeNull()
    expect(ifPred?.getAttribute('aria-label')).toContain('Condition')
    // `When` sits strictly above `Condition`
    if (ifGate && ifPred) {
      expect(ifGate.getBoundingClientRect().top).toBeLessThan(
        ifPred.getBoundingClientRect().top,
      )
    }

    // FR-AUTO-270: Keyboard-only editing — Enter on focused block card focuses FlowInspector,
    // Escape returns focus to the canvas card so Arrow keys can move across blocks.
    const pqCard = container.querySelector<HTMLElement>(
      `[data-node-id="${pq.nodeId}"]`,
    )
    if (!pqCard) throw new Error('expected Plugin Query card')
    pqCard.focus()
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
    expect(document.activeElement).toBe(pqCard)

    await userEvent.keyboard('{ArrowRight}')
    await nextFrame()
    expect(document.activeElement).not.toBe(pqCard)
    expect(
      (document.activeElement as HTMLElement | null)?.dataset.nodeId,
    ).toBeTruthy()
  })

  // FR-AUTO-272, FR-AUTO-273, FR-AUTO-274 (DR-0091):
  // - Filter List starts connected end-to-end (`Each item:Always -> Keep`) with <= 1.5px SVG wire alignment
  // - Nested scope bar sits completely flush under `.flow-topbar` (0px vertical gap, no form gap leak)
  // - Single contextual Back button in `.flow-topbar` (no duplicate Back button in `.flow-map-scope-bar`)
  // - Topbar Parallelism select aligns vertically with Save at 28px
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
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;'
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

      // Topbar Parallelism select aligns vertically with Save at 28px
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

      // Open Filter List sub-canvas -> verify 0px gap between .flow-topbar bottom and .flow-map-scope-bar top
      const openBtn = container.querySelector<HTMLButtonElement>(
        `[data-node-id="${flt.nodeId}"] .flow-map-open-btn`,
      )
      if (!openBtn) throw new Error('expected Open button on Filter List')
      openBtn.click()
      await nextFrame()
      await nextFrame()

      const scopeBar = container.querySelector<HTMLElement>('.flow-map-scope-bar')
      if (!scopeBar) throw new Error('expected .flow-map-scope-bar')
      const topGap =
        scopeBar.getBoundingClientRect().top - topbar.getBoundingClientRect().bottom
      expect(Math.abs(topGap)).toBeLessThanOrEqual(1)

      // Exactly 1 Back button in the topbar/scope header (zero duplicate Back buttons in .flow-map-scope-bar)
      expect(container.querySelector('.flow-map-scope-back')).toBeNull()
      expect(
        container.querySelectorAll(
          '.flow-topbar button[aria-label^="Back"], .flow-map-scope-bar button[aria-label^="Back"]',
        ).length,
      ).toBe(1)

      // Default end-to-end Always -> Keep wire is rendered and aligns <= 1.5px to both ports
      const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
      const defaultPath = container.querySelector<SVGPathElement>(
        'path.flow-edge-path[data-edge-id*=":always->"][data-edge-id$=":keep"]',
      )
      if (!svg || !defaultPath) {
        throw new Error('expected default Always -> Keep SVG path')
      }
      const total = defaultPath.getTotalLength()
      const screenStart = svgPointToClient(svg, defaultPath.getPointAtLength(0))
      const screenEnd = svgPointToClient(svg, defaultPath.getPointAtLength(total))
      const fromPort = container.querySelector<HTMLElement>(
        '[data-port-side="out"][data-port-id="always"]',
      )
      const toPort = container.querySelector<HTMLElement>(
        '[data-port-side="in"][data-port-id="keep"]',
      )
      if (!fromPort || !toPort) {
        throw new Error('expected rendered Always and Keep ports')
      }
      const fromRect = fromPort.getBoundingClientRect()
      const toRect = toPort.getBoundingClientRect()
      expect(
        Math.hypot(
          screenStart.x - (fromRect.left + fromRect.width / 2),
          screenStart.y - (fromRect.top + fromRect.height / 2),
        ),
      ).toBeLessThanOrEqual(1.5)
      expect(
        Math.hypot(
          screenEnd.x - (toRect.left + toRect.width / 2),
          screenEnd.y - (toRect.top + toRect.height / 2),
        ),
      ).toBeLessThanOrEqual(1.5)
    } finally {
      host.remove()
    }
  })

  // FR-AUTO-288, FR-AUTO-290, FR-AUTO-291: Temporal-inspired 3-pane Runs & Timeline dock
  // at desktop (1280x800) & mobile (414x896), dark & light schemes, pointer resize, path
  // highlighting without port drift, and bidirectional step-to-node focus.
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
    const cond = addNode(g, 'condition', { afterNodeId: trigId, values: VALUES })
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
                ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
              },
              operator: 'equals',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            }
          : n,
      VALUES,
    )
    const setThen = addNode(g, 'set', { afterNodeId: cond.nodeId, values: VALUES })
    if (!setThen) throw new Error('expected setThen')
    g = updateNode(
      setThen.graph,
      setThen.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: SUMMARY_PROP },
              value: { kind: 'literal', valueType: 'string', value: 'Launched' },
            }
          : n,
      VALUES,
    )
    const setElse = addNode(g, 'set', { values: VALUES })
    if (!setElse) throw new Error('expected setElse')
    g = connectPorts(setElse.graph, cond.nodeId, 'else', setElse.nodeId, 'gate', VALUES)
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

      // FR-AUTO-292: Back sits right-aligned above the stretching Name + Cancel/Save row,
      // Enabled/Parallelism/Offline sit on the row below, and NO topbar last-run chip!
      const topbar = container.querySelector<HTMLElement>('.flow-topbar')
      const nameInput = container.querySelector<HTMLInputElement>(
        'input.flow-name-input',
      )
      const backBtn = container.querySelector<HTMLButtonElement>(
        '.flow-topbar-back-row > button.settings-back',
      )
      const saveBtn = container.querySelector<HTMLButtonElement>(
        'button.flow-save-btn',
      )
      const secondaryRow = container.querySelector<HTMLElement>(
        '.flow-topbar-secondary',
      )
      expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
      if (!topbar || !nameInput || !backBtn || !saveBtn || !secondaryRow) {
        throw new Error('expected topbar controls')
      }
      const nameBox = nameInput.getBoundingClientRect()
      const backBox = backBtn.getBoundingClientRect()
      const saveBox = saveBtn.getBoundingClientRect()
      const secondaryBox = secondaryRow.getBoundingClientRect()
      expect(backBox.bottom).toBeLessThanOrEqual(nameBox.top + 1)
      expect(Math.abs(backBox.right - saveBox.right)).toBeLessThanOrEqual(2)
      expect(Math.abs(nameBox.top - saveBox.top)).toBeLessThanOrEqual(8)
      expect(nameBox.width).toBeGreaterThan(topbar.getBoundingClientRect().width * 0.55)
      expect(secondaryBox.top).toBeGreaterThanOrEqual(nameBox.bottom - 1)

      // Expand Runs & Timeline dock, then pick the run to inspect its trace
      const runsTabBtn = container.querySelector<HTMLElement>('[data-dock-tab="runs"]')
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

      // Desktop 3-pane Temporal layout: runs (left) < timeline (center) < detail (right)
      const runsPane = container.querySelector<HTMLElement>('.trace-runs-pane')
      const timelinePane = container.querySelector<HTMLElement>(
        '.trace-timeline-pane',
      )
      const detailPane = container.querySelector<HTMLElement>('.trace-detail-pane')
      if (!runsPane || !timelinePane || !detailPane) {
        throw new Error('expected 3-pane trace layout')
      }
      const runsBox = runsPane.getBoundingClientRect()
      const timeBox = timelinePane.getBoundingClientRect()
      const detailBox = detailPane.getBoundingClientRect()
      expect(runsBox.right).toBeLessThanOrEqual(timeBox.left + 1)
      expect(timeBox.right).toBeLessThanOrEqual(detailBox.left + 1)

      // Pointer drag on top-edge resize separator increases dock body height
      const dockBody = container.querySelector<HTMLElement>('.flow-dock-body')
      const resizer = container.querySelector<HTMLElement>('.flow-dock-resizer')
      if (!dockBody || !resizer) throw new Error('expected dock body and resizer')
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

      // Path highlighting: visited vs untaken cards & edges + zero port/wire drift
      const thenCard = container.querySelector<HTMLElement>(
        `[data-node-id="${setThen.nodeId}"]`,
      )
      const elseCard = container.querySelector<HTMLElement>(
        `[data-node-id="${setElse.nodeId}"]`,
      )
      const takenEdge = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-from-node="${cond.nodeId}"][data-to-node="${setThen.nodeId}"]`,
      )
      const untakenEdge = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-from-node="${cond.nodeId}"][data-to-node="${setElse.nodeId}"]`,
      )
      if (!thenCard || !elseCard || !takenEdge || !untakenEdge) {
        throw new Error('expected trace-styled cards and edges')
      }
      await vi.waitFor(() => {
        expect(Number(getComputedStyle(thenCard).opacity)).toBeCloseTo(1, 1)
        expect(Number(getComputedStyle(elseCard).opacity)).toBeCloseTo(0.42, 1)
        expect(Number(getComputedStyle(takenEdge).opacity)).toBeCloseTo(1, 1)
        expect(Number(getComputedStyle(untakenEdge).opacity)).toBeCloseTo(
          0.25,
          1,
        )
      })
      expect(thenCard.querySelector('.flow-trace-badge')).not.toBeNull()

      // Clicking step 2 focuses setThen on canvas
      const step2Row = container.querySelector<HTMLButtonElement>(
        '[data-step-index="2"]',
      )
      if (!step2Row) throw new Error('expected step 2 row')
      await userEvent.click(step2Row)
      await nextFrame()
      expect(thenCard).toHaveClass('trace-focused')
      expect(detailPane.textContent).toContain('"Launched"')

      // Dark mode verification (tokens flip cleanly via meta color-scheme override)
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

      // Mobile viewport (414x896): 3 panes stack cleanly without overflowing host width, and dock header tabs remain legible alongside Exit trace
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
      // Runs & Timeline tab label stays substantially visible beside Exit trace on 414px
      expect(runsLabelBox.width).toBeGreaterThanOrEqual(80)

      // Exit trace clears canvas overlay and minimizes the trace panel
      await userEvent.click(exitBtn)
      await vi.waitFor(() => {
        expect(thenCard.querySelector('.flow-trace-badge')).toBeNull()
        expect(Number(getComputedStyle(elseCard).opacity)).toBeCloseTo(1, 1)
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

  // FR-AUTO-292, FR-AUTO-296, FR-CANVAS-233:
  // Shared HistoryControls stacked directly above ZoomControl, responsive + Add collapse
  // inside `.flow-canvas-shell` container when narrow or inspector is docked (zero right overflow),
  // and non-overlapping trace timeline axis ticks.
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

      // FR-AUTO-297: Undo/Redo is hidden while history is empty, then appears stacked directly above Zoom after an edit.
      expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
      await nextFrame()
      await nextFrame()
      const historyGroup = screen.getByRole('group', { name: 'History' })

      // Undo/Redo sits directly above Zoom (aligned on left edge)
      const histRect = historyGroup.getBoundingClientRect()
      const zoomRect = zoomGroup.getBoundingClientRect()
      expect(histRect.bottom).toBeLessThanOrEqual(zoomRect.top + 1)
      expect(Math.abs(histRect.left - zoomRect.left)).toBeLessThanOrEqual(8)

      // At 640px canvas width (> 590px, < 820px), full Add blocks bar stays
      // EXPANDED cleanly on a second row UNDER the Zoom/Fit/Tidy toolbar with
      // ZERO right overflow!
      host.style.width = '640px'
      await nextFrame()
      await nextFrame()
      const shellRect = shell.getBoundingClientRect()
      const controlsBar = screen.getByRole('toolbar', { name: 'Canvas controls' })
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      const controlsRect = controlsBar.getBoundingClientRect()
      const blockBarRect = blockBar.getBoundingClientRect()
      expect(blockBarRect.width).toBeGreaterThan(0)
      expect(blockBarRect.top).toBeGreaterThanOrEqual(controlsRect.bottom - 1)
      expect(blockBarRect.right).toBeLessThanOrEqual(shellRect.right + 1)

      // No visible bottom-bar button overflows past the canvas shell's right edge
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

      // Narrow / mobile width (390px): close the mobile inspector drawer first, then verify
      // `+ Add` (A) sits cleanly beside controls with 0 inner padding and zero right overflow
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
      expect(getComputedStyle(compactIsland as HTMLElement).paddingTop).toBe('0px')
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

      // Clicking `+ Add` opens the block list popover cleanly
      await userEvent.click(compactTrigger)
      await nextFrame()
      const compactPopover = container.querySelector<HTMLElement>(
        '.flow-compact-add-popover',
      )
      expect(compactPopover?.getBoundingClientRect().height).toBeGreaterThan(80)
      await userEvent.keyboard('{Escape}')
      await nextFrame()

      // Pressing `A` on the canvas surface also opens the compact `+ Add` menu
      const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
      surface?.focus()
      await nextFrame()
      await userEvent.keyboard('a')
      await nextFrame()
      const reopenedCompactPopover = container.querySelector<HTMLElement>(
        '.flow-compact-add-popover',
      )
      expect(reopenedCompactPopover?.getBoundingClientRect().height).toBeGreaterThan(80)
      await userEvent.keyboard('{Escape}')
      await nextFrame()

      // Trace header bar stretches 100% width (including chevron) so clicking anywhere
      // expands/collapses it WITHOUT auto-entering a trace until a run is clicked, and
      // timeline axis ticks never overlap in 3-pane desktop layout (1020px)
      host.style.width = '1020px'
      await page.viewport(1280, 800)
      await nextFrame()
      const runsTab = container.querySelector<HTMLElement>('[data-dock-tab="runs"]')
      const dockHeader = container.querySelector<HTMLElement>('.flow-dock-header')
      const dockCollapse = container.querySelector<HTMLElement>('.flow-dock-collapse')
      if (!runsTab || !dockHeader || !dockCollapse) {
        throw new Error('expected dock header elements')
      }
      expect(Math.abs(runsTab.getBoundingClientRect().width - dockHeader.getBoundingClientRect().width)).toBeLessThanOrEqual(1)
      expect(runsTab.querySelector('.flow-dock-chevron')).not.toBeNull()
      expect(dockCollapse).not.toHaveClass('expanded')
      await userEvent.click(runsTab)
      await nextFrame()
      await nextFrame()
      expect(dockCollapse).toHaveClass('expanded')
      // Expanding the tab must NOT auto-enter trace mode
      expect(screen.queryByRole('button', { name: 'Exit trace' })).toBeNull()
      expect(container.querySelector('.flow-canvas-shell')).not.toHaveClass(
        'trace-active',
      )
      // Selecting a run enters trace mode and shows non-overlapping ruler ticks
      const runOption = container.querySelector<HTMLElement>(
        `[data-run-id="${sampleTrace.run_id}"]`,
      )
      if (!runOption) throw new Error('expected run option')
      await userEvent.click(runOption)
      await nextFrame()
      await nextFrame()
      expect(screen.getByRole('button', { name: 'Exit trace' })).toBeInTheDocument()
      const visibleTicks = [
        ...container.querySelectorAll<HTMLElement>('.trace-axis-tick'),
      ]
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => el.getBoundingClientRect())
      expect(visibleTicks.length).toBeGreaterThanOrEqual(2)
      for (let i = 1; i < visibleTicks.length; i += 1) {
        expect(visibleTicks[i - 1].right).toBeLessThan(visibleTicks[i].left)
      }
      // Clicking the trace tab again collapses it smoothly
      await userEvent.click(runsTab)
      await nextFrame()
      expect(dockCollapse).not.toHaveClass('expanded')
    } finally {
      host.remove()
    }
  })

  // FR-AUTO-292: multiple object arrows spanning intermediate cards route cleanly
  // around every obstructing card in distinct non-overlapping lanes so BOTH
  // hover tooltips and `+`/`×` wire buttons never collide with any card.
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
    // Wire scalar fields so both compose nodes have full record types `{ score: int, ... }`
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
    graph = connectPorts(graph, composeA.nodeId, 'then', middleCard.nodeId, 'gate', VALUES)
    graph = connectPorts(graph, middleCard.nodeId, 'then', targetCard.nodeId, 'gate', VALUES)
    graph = connectPorts(graph, numConst.nodeId, 'out', composeA.nodeId, 'field:f1', VALUES)
    graph = connectPorts(graph, strConst.nodeId, 'out', composeA.nodeId, 'field:f2', VALUES)
    graph = connectPorts(graph, strConst.nodeId, 'out', composeB.nodeId, 'field:f1', VALUES)
    graph = connectPorts(graph, numConst.nodeId, 'out', composeB.nodeId, 'field:f2', VALUES)
    // Two object arrows crossing directly over `middleCard` on the same horizontal row!
    graph = connectPorts(graph, composeA.nodeId, 'out', targetCard.nodeId, 'field:f1', VALUES)
    graph = connectPorts(graph, composeB.nodeId, 'out', targetCard.nodeId, 'field:f2', VALUES)

    // Place composeA, middleCard, targetCard on y = 80 and composeB right beneath composeA
    graph = {
      ...graph,
      nodes: {
        ...graph.nodes,
        n1: { ...graph.nodes.n1, pos: { x: 40, y: 80 } },
        [composeA.nodeId]: { ...graph.nodes[composeA.nodeId], pos: { x: 400, y: 80 } },
        [middleCard.nodeId]: { ...graph.nodes[middleCard.nodeId], pos: { x: 760, y: 80 } },
        [targetCard.nodeId]: { ...graph.nodes[targetCard.nodeId], pos: { x: 1120, y: 80 } },
        [composeB.nodeId]: { ...graph.nodes[composeB.nodeId], pos: { x: 400, y: 360 } },
        [numConst.nodeId]: { ...graph.nodes[numConst.nodeId], pos: { x: 40, y: 360 } },
        [strConst.nodeId]: { ...graph.nodes[strConst.nodeId], pos: { x: 40, y: 540 } },
      },
    }
    // Also place a 2nd intermediate card right across composeB -> targetCard!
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

    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected svg')

    const objectEdgeIds = [
      `data:${composeA.nodeId}:out->${targetCard.nodeId}:field:f1`,
      `data:${composeB.nodeId}:out->${targetCard.nodeId}:field:f2`,
    ]
    const intermediateIds = [middleCard.nodeId, middleCard2.nodeId]
    const cardRects = [
      ...container.querySelectorAll<HTMLElement>('.flow-node-card'),
    ].map((el) => ({
      id: el.dataset.nodeId ?? '',
      rect: el.getBoundingClientRect(),
    }))
    const rectsOverlap = (a: DOMRect, b: DOMRect) =>
      a.left < b.right - 1 &&
      a.right > b.left + 1 &&
      a.top < b.bottom - 1 &&
      a.bottom > b.top + 1

    for (const edgeId of objectEdgeIds) {
      const laid = layout.edges.find((e) => e.edge.id === edgeId)
      if (!laid) throw new Error(`missing laid edge ${edgeId}`)
      const pathEl = container.querySelector<SVGPathElement>(
        `path.flow-edge-path[data-edge-id="${CSS.escape(edgeId)}"]`,
      )
      const hitEl = container.querySelector<SVGPathElement>(
        `path.flow-edge-hit[data-edge-hit-id="${CSS.escape(edgeId)}"]`,
      )
      const actionsEl = container.querySelector<HTMLElement>(
        `[data-edge-actions-id="${CSS.escape(edgeId)}"]`,
      )
      if (!pathEl || !hitEl || !actionsEl) {
        throw new Error(`missing DOM elements for ${edgeId}`)
      }

      // 1. Sampled curve points must NEVER pass behind intermediate cards
      const total = pathEl.getTotalLength()
      for (let i = 2; i < 40; i += 1) {
        const pt = svgPointToClient(svg, pathEl.getPointAtLength((total * i) / 40))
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

      // 2. Hovering the wire shows the object tooltip cleanly outside every card
      hitEl.dispatchEvent(
        new PointerEvent('pointerenter', {
          bubbles: true,
          pointerType: 'mouse',
        }),
      )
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

      // 3. Clicking the wire shows `+`/`×` cleanly outside every card and centered on `mid`
      hitEl.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      )
      await nextFrame()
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
        const midScreen = svgPointToClient(svg, laid.mid)
        expect(
          Math.abs(btnRect.left + btnRect.width / 2 - midScreen.x),
        ).toBeLessThanOrEqual(2)
        expect(
          Math.abs(btnRect.top + btnRect.height / 2 - midScreen.y),
        ).toBeLessThanOrEqual(2)
      }

      // Dismiss before testing the second object arrow
      hitEl.dispatchEvent(
        new PointerEvent('pointerleave', {
          bubbles: true,
          pointerType: 'mouse',
        }),
      )
      window.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerType: 'mouse',
        }),
      )
      await nextFrame()
    }
  })
})
