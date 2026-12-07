import { render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { page, userEvent } from 'vitest/browser'
import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import type { AutomationReport, DslType } from '@/lib/models/automations'
import {
  addLane,
  addNodeToLane,
  createEmptyFlowGraph,
  updateNode,
} from '@/lib/models/flowGraph'
import { computeFlowLayout } from '@/lib/models/flowLayout'
import {
  automationFromRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/rulesDraft'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'
import FlowCanvas from './FlowCanvas.svelte'

const DOC = '11111111-1111-4111-8111-111111111111'
const STATUS_PROP = '22222222-2222-4222-8222-222222222222'
const SUMMARY_PROP = '33333333-3333-4333-8333-333333333333'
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
}

const LABELS = {
  [vProp(STATUS_PROP)]: 'Release Status',
  [vProp(SUMMARY_PROP)]: 'Executive Launch Summary',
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
    },
    labels: LABELS,
  }
}

/** Realistic 3-node lane (Trigger -> Condition -> Set Value) with multi-line summaries & badges. */
function buildThreeNodeGraph() {
  let graph = createEmptyFlowGraph('geom-1', 'rules')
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
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: SUMMARY_PROP },
                event: 'changed',
              },
            ],
          }
        : node,
    VALUES,
  )
  const cond = addNodeToLane(graph, 0, 'condition', { values: VALUES })
  if (!cond) throw new Error('expected condition')
  graph = updateNode(
    cond.graph,
    cond.nodeId,
    (node) =>
      node.kind === 'condition'
        ? {
            ...node,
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
                      attrs: { doc: DOC, property: STATUS_PROP },
                    },
                  },
                  operator: 'eq',
                  right: {
                    kind: 'literal',
                    valueType: 'string',
                    value: 'Ready for Launch Approval',
                  },
                },
                {
                  kind: 'compare',
                  id: 'r2',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: SUMMARY_PROP },
                    },
                  },
                  operator: 'is_set',
                  right: { kind: 'empty' },
                },
              ],
            },
          }
        : node,
    VALUES,
  )
  const setAct = addNodeToLane(graph, 0, 'set', { values: VALUES })
  if (!setAct) throw new Error('expected set action')
  graph = updateNode(
    setAct.graph,
    setAct.nodeId,
    (node) =>
      node.kind === 'set'
        ? {
            ...node,
            target: { doc: DOC, property: SUMMARY_PROP },
            value: {
              kind: 'literal',
              valueType: 'string',
              value: 'Approved and scheduled for customer release rollout',
            },
          }
        : node,
    VALUES,
  )
  return graph
}

/** Parses start `(x0, y0)` and end `(x1, y1)` points from an SVG cubic bezier `d` path. */
function parseCubicEndpoints(d: string): {
  start: { x: number; y: number }
  end: { x: number; y: number }
} {
  const m =
    /^M\s*(-?[\d.]+)\s+(-?[\d.]+)\s+C\s*-?[\d.]+\s+-?[\d.]+,\s*-?[\d.]+\s+-?[\d.]+,\s*(-?[\d.]+)\s+(-?[\d.]+)$/.exec(
      d.trim(),
    )
  if (!m) throw new Error(`unexpected cubic path: ${d}`)
  return {
    start: { x: Number(m[1]), y: Number(m[2]) },
    end: { x: Number(m[3]), y: Number(m[4]) },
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

beforeAll(async () => {
  await initWasm()
})

afterEach(async () => {
  for (const h of hosts) h.remove()
  hosts = []
  await page.viewport(414, 896)
})

describe('FlowCanvas real Chromium geometry (DR-0076)', () => {
  // FR-AUTO-231: Rule 1 chip is single-line, and every edge aligns with rendered .flow-port centers.
  it('renders Rule 1 single-line and aligns every SVG edge and + insert button with .flow-port centers on multi-line cards', async () => {
    await page.viewport(1280, 800)

    const graph = buildThreeNodeGraph()
    const layout = computeFlowLayout(graph)
    const triggerId = graph.lanes[0].triggerNodeId
    const condId = graph.lanes[0].conditionNodeIds[0]
    const setId = graph.lanes[0].actionNodeIds[0]

    const host = createHost(1280, 760)
    const { container } = render(FlowCanvas, {
      target: host,
      props: {
        graph,
        layout,
        values: VALUES,
        catalog: CATALOG,
        problemsByNode: {
          [condId]: [
            { part: 'condition', rule: 0, index: 0, message: 'Sample badge' },
          ],
        },
        collisionNodeIds: new Set([setId]),
        selectedNodeId: triggerId,
        canEdit: true,
        onselect: vi.fn(),
        onaddstep: vi.fn(),
        onremovenode: vi.fn(),
        onaddlane: vi.fn(),
        onmovelane: vi.fn(),
        onremovelane: vi.fn(),
        onmovenode: vi.fn(),
        ontidy: vi.fn(),
      },
    })

    await nextFrame()

    // 1. Rule 1 chip renders on one single horizontal line above the Trigger card
    const laneBand = container.querySelector<HTMLElement>('.flow-lane-band')
    const triggerCard = container.querySelector<HTMLElement>(
      `[data-node-id="${triggerId}"]`,
    )
    if (!laneBand || !triggerCard) {
      throw new Error('expected lane band and trigger card')
    }
    const bandRect = laneBand.getBoundingClientRect()
    const triggerRect = triggerCard.getBoundingClientRect()
    expect(bandRect.height).toBeLessThan(32)
    expect(bandRect.width).toBeGreaterThan(44)
    expect(bandRect.bottom).toBeLessThanOrEqual(triggerRect.top)

    // Verify cards actually grew taller than NODE_HEIGHT due to multi-line content + badges
    const condCard = container.querySelector<HTMLElement>(
      `[data-node-id="${condId}"]`,
    )
    if (!condCard) throw new Error('expected condition card')
    expect(condCard.getBoundingClientRect().height).toBeGreaterThan(100)

    // 2. Every edge's SVG start/end X & Y matches rendered .flow-port center within <= 1.5px
    const svg = container.querySelector<SVGSVGElement>('.flow-edges-svg')
    if (!svg) throw new Error('expected .flow-edges-svg')
    const edgePaths = [
      ...container.querySelectorAll<SVGPathElement>('.flow-edge-path'),
    ]
    expect(edgePaths.length).toBe(layout.edges.length)
    expect(edgePaths.length).toBe(2)

    for (let i = 0; i < layout.edges.length; i += 1) {
      const laid = layout.edges[i]
      const { start, end } = parseCubicEndpoints(
        edgePaths[i].getAttribute('d') ?? '',
      )
      const screenStart = svgPointToClient(svg, start)
      const screenEnd = svgPointToClient(svg, end)

      const fromPort = container.querySelector<HTMLElement>(
        `[data-node-id="${laid.edge.fromNodeId}"] .flow-port-out`,
      )
      const toPort = container.querySelector<HTMLElement>(
        `[data-node-id="${laid.edge.toNodeId}"] .flow-port-in`,
      )
      if (!fromPort || !toPort) {
        throw new Error(
          `expected ports for edge ${laid.edge.fromNodeId} -> ${laid.edge.toNodeId}`,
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

    // 3. Inline '+' insert buttons remain centered on their horizontal execution wires
    const insertButtons = [
      ...container.querySelectorAll<HTMLButtonElement>('.flow-edge-insert-btn'),
    ]
    expect(insertButtons.length).toBe(2)
    for (let i = 0; i < insertButtons.length; i += 1) {
      const midScreen = svgPointToClient(svg, layout.edges[i].mid)
      const btnRect = insertButtons[i].getBoundingClientRect()
      const btnCenterX = btnRect.left + btnRect.width / 2
      const btnCenterY = btnRect.top + btnRect.height / 2
      expect(Math.abs(btnCenterX - midScreen.x)).toBeLessThanOrEqual(1.5)
      expect(Math.abs(btnCenterY - midScreen.y)).toBeLessThanOrEqual(1.5)
    }
  })

  // FR-AUTO-231: For-Each header ports, inner loop cards, Transform data wires, and multi-rule bands.
  it('aligns For-Each header ports, Transform data wires, and multi-rule chips within 1.5px', async () => {
    await page.viewport(1400, 900)

    let graph = buildThreeNodeGraph()
    const agg = addNodeToLane(graph, 0, 'column_aggregate', { values: VALUES })
    if (!agg) throw new Error('expected transform')
    graph = agg.graph
    const loop = addNodeToLane(graph, 0, 'for_each', { values: VALUES })
    if (!loop) throw new Error('expected loop')
    const inner = addNodeToLane(loop.graph, 0, 'set', {
      parentLoopId: loop.nodeId,
      values: VALUES,
    })
    if (!inner) throw new Error('expected inner step')
    const lane2 = addLane(inner.graph, VALUES)
    if (!lane2) throw new Error('expected second lane')
    graph = lane2.graph

    const layout = computeFlowLayout(graph)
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
      },
    })

    await nextFrame()

    // Multi-rule lane bands keep their "Rule N" labels strictly single-line and clear of each Trigger card
    const bands = [
      ...container.querySelectorAll<HTMLElement>('.flow-lane-band'),
    ]
    expect(bands.length).toBe(2)
    bands.forEach((band, idx) => {
      const label = band.querySelector<HTMLElement>('span')
      const trig = container.querySelector<HTMLElement>(
        `[data-node-id="${graph.lanes[idx].triggerNodeId}"]`,
      )
      if (!label || !trig) throw new Error('expected lane label and trigger')
      expect(label.getBoundingClientRect().height).toBeLessThan(24)
      expect(band.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        trig.getBoundingClientRect().top - 4,
      )
    })

    // Every execution & data edge (including For-Each header & Transform) hits its exact port centers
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
        `[data-node-id="${laid.edge.fromNodeId}"] > .flow-port-out`,
      )
      const toPort = container.querySelector<HTMLElement>(
        `[data-node-id="${laid.edge.toNodeId}"] > .flow-port-in`,
      )
      if (!fromPort || !toPort) {
        throw new Error(
          `expected direct ports for ${laid.edge.fromNodeId} -> ${laid.edge.toNodeId}`,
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

  // FR-AUTO-230, FR-AUTO-233, FR-AUTO-234: Desktop docked inspector column split,
  // unobstructed rightmost node / + Add step, and preserving empty Condition nodes on close.
  it('docks the desktop inspector beside .flow-canvas-surface without overlap and preserves empty Condition nodes on close', async () => {
    await page.viewport(1280, 800)

    const draft: RulesDraft = {
      id: 'desktop-geom',
      name: 'Desktop flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1"><template>Done</template></expression>',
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

    const canvasSurface = container.querySelector<HTMLElement>(
      '.flow-canvas-surface',
    )
    const inspector = container.querySelector<HTMLElement>('.flow-inspector')
    const actNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    const addStepBtn = screen.getByRole('button', {
      name: 'Add step to Rule 1',
    })
    if (!canvasSurface || !inspector || !actNode) {
      throw new Error('expected canvas surface, docked inspector, and set node')
    }

    const canvasRect = canvasSurface.getBoundingClientRect()
    const inspectorRect = inspector.getBoundingClientRect()
    const actRect = actNode.getBoundingClientRect()
    const addStepRect = addStepBtn.getBoundingClientRect()

    // Desktop (>= 1024px) docked inspector occupies its own layout column with zero overlap
    expect(canvasRect.right).toBeLessThanOrEqual(inspectorRect.left + 1)
    // Rightmost node and trailing '+ Add step' stay cleanly inside the unobstructed canvas
    expect(actRect.right).toBeLessThanOrEqual(canvasRect.right + 1)
    expect(addStepRect.right).toBeLessThanOrEqual(canvasRect.right + 1)

    // Add an empty Condition node via '+ Add step' -> palette fits in viewport and node stays visible
    await userEvent.click(addStepBtn)
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    const paletteRect = palette.getBoundingClientRect()
    expect(paletteRect.top).toBeGreaterThanOrEqual(0)
    expect(paletteRect.bottom).toBeLessThanOrEqual(window.innerHeight + 1)

    await userEvent.click(
      within(palette).getByRole('button', { name: /Condition/ }),
    )
    await nextFrame()

    const condNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:cond:0"]',
    )
    if (!condNode) throw new Error('expected empty Condition node on canvas')
    const updatedCanvasRect = canvasSurface.getBoundingClientRect()
    expect(condNode.getBoundingClientRect().right).toBeLessThanOrEqual(
      updatedCanvasRect.right + 1,
    )

    // Closing the inspector must keep the empty Condition node on the canvas
    await userEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    await nextFrame()
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(
      container.querySelector('[data-node-id="r0:cond:0"]'),
    ).toBeInTheDocument()

    // Re-opening inspector by clicking the rightmost Set Value node keeps it unobstructed
    const setCard = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!setCard) throw new Error('expected r0:act:0')
    await userEvent.click(setCard)
    await nextFrame()
    const reopenedInspector =
      container.querySelector<HTMLElement>('.flow-inspector')
    if (!reopenedInspector) throw new Error('expected reopened inspector')
    const shrunkCanvasRect = canvasSurface.getBoundingClientRect()
    expect(shrunkCanvasRect.right).toBeLessThanOrEqual(
      reopenedInspector.getBoundingClientRect().left + 1,
    )
    expect(setCard.getBoundingClientRect().right).toBeLessThanOrEqual(
      shrunkCanvasRect.right + 1,
    )
    // Empty Condition node still persists after re-selecting another node
    expect(
      container.querySelector('[data-node-id="r0:cond:0"]'),
    ).toBeInTheDocument()
  })
})
