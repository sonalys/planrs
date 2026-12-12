import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import type {
  AutomationTrace,
  TraceStep,
} from '@/lib/models/automations/automations'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  type FlowTraceOverlay,
} from '@/lib/models/automations/flowGraph'
import type { ExpressionValues } from '@/lib/models/automations/expressionValues'
import FlowTracePanel from './FlowTracePanel.svelte'

function makeTrace(overrides: Partial<AutomationTrace> = {}): AutomationTrace {
  return {
    v: 1,
    run_id: '01950000-0000-7000-8000-000000000001',
    automation_id: 'auto-1',
    origin: 'client',
    trigger_kind: 'change',
    status: 'ran',
    started_at: 1_765_382_400_000,
    duration_us: 4_200,
    steps: [
      {
        index: 0,
        node_id: 'n1',
        kind: 'trigger',
        label: 'Status changed',
        status: 'ok',
        started_offset_us: 0,
        duration_us: 200,
        input: { Status: 'Ready' },
      },
      {
        index: 1,
        node_id: 'n2',
        kind: 'condition',
        label: 'Status == "Ready"',
        status: 'ok',
        branch: 'then',
        started_offset_us: 200,
        duration_us: 800,
        input: { Status: 'Ready' },
        output: true,
      },
      {
        index: 2,
        node_id: 'n3',
        kind: 'transform',
        label: 'Trim',
        status: 'ok',
        started_offset_us: 1_000,
        duration_us: 1_200,
        input: { text: '  Ready  ' },
        output: 'Ready',
      },
      {
        index: 3,
        node_id: 'n4',
        kind: 'set',
        label: 'Set Summary',
        status: 'ok',
        started_offset_us: 2_200,
        duration_us: 2_000,
        input: { target: 'Summary', value: 'Ready' },
        output: 'Ready',
      },
    ],
    ...overrides,
  }
}

function emptyOverlay(
  overrides: Partial<FlowTraceOverlay> = {},
): FlowTraceOverlay {
  return {
    visitedNodeIds: new Set(['n1', 'n2', 'n3', 'n4']),
    erroredNodeIds: new Set(),
    skippedNodeIds: new Set(),
    visitedEdgeIds: new Set(),
    erroredEdgeIds: new Set(),
    durationByNodeId: new Map(),
    statusByNodeId: new Map(),
    stepsByNodeId: new Map(),
    staleGraph: false,
    missingNodeIds: [],
    ...overrides,
  }
}

describe('FlowTracePanel', () => {
  // FR-AUTO-291
  it('renders a calm empty state when zero runs exist', () => {
    render(FlowTracePanel, {
      id: 'runs-empty',
      traces: [],
      selectedRunId: null,
      selectedStepIndex: null,
      overlay: null,
      graphNodeIds: new Set<string>(),
      onselectrun: vi.fn(),
      onselectstep: vi.fn(),
    })

    expect(screen.getByText('No runs recorded yet')).toBeInTheDocument()
    expect(screen.queryByRole('listbox', { name: 'Recent runs' })).toBeNull()
  })

  // FR-AUTO-290, FR-AUTO-291
  it('renders the 3-pane Temporal waterfall, proportional timing bars, keyboard navigation, and Input/Output/Error detail with copy', async () => {
    const run1 = makeTrace({
      run_id: 'run-newer',
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'failed',
      started_at: 1_765_382_460_000,
      duration_us: 5_000,
      error: 'division by zero',
      truncated: true,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'Every hour',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 500,
        },
        {
          index: 1,
          node_id: 'n_deleted',
          kind: 'set',
          label: 'Set Ratio',
          status: 'error',
          started_offset_us: 500,
          duration_us: 4_500,
          input: { num: 1, den: 0 },
          error: 'division by zero',
        },
      ],
    })
    const run2 = makeTrace({
      run_id: 'run-older',
      origin: 'client',
      trigger_kind: 'change',
      status: 'ran',
      started_at: 1_765_382_400_000,
      duration_us: 4_200,
    })

    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const onselectrun = vi.fn()
    const onselectstep = vi.fn()

    const { container, rerender } = render(FlowTracePanel, {
      id: 'runs-active',
      traces: [run1, run2],
      selectedRunId: run1.run_id,
      selectedStepIndex: 1,
      overlay: emptyOverlay({
        staleGraph: true,
        missingNodeIds: ['n_deleted'],
      }),
      graphNodeIds: new Set(['n1', 'n2', 'n3', 'n4']),
      now: 1_765_382_520_000,
      onselectrun,
      onselectstep,
    })

    // Pane 1: Recent runs listbox with aria-selected and keyboard navigation
    const runsListbox = screen.getByRole('listbox', { name: 'Recent runs' })
    const runOptions = within(runsListbox).getAllByRole('option')
    expect(runOptions).toHaveLength(2)
    expect(runOptions[0]).toHaveAttribute('aria-selected', 'true')
    expect(runOptions[0]).toHaveTextContent('Server')
    expect(runOptions[0]).toHaveTextContent('5.0 ms')
    expect(runOptions[1]).toHaveAttribute('aria-selected', 'false')
    expect(runOptions[1]).toHaveTextContent('Client')

    await fireEvent.keyDown(runOptions[0], { key: 'ArrowDown' })
    expect(onselectrun).toHaveBeenCalledWith('run-older')

    // Pane 2: Summary strip shows Truncated chip, stale-graph warning, and run-level error
    expect(screen.getByText('Truncated')).toBeInTheDocument()
    expect(
      screen.getByText(/Graph changed since this run/i),
    ).toBeInTheDocument()
    expect(container.querySelector('.trace-notice.bad')?.textContent).toContain(
      'division by zero',
    )

    // Waterfall bars carry proportional left & width styling
    const stepList = screen.getByRole('listbox', { name: 'Execution steps' })
    const stepRows = within(stepList).getAllByRole('option')
    expect(stepRows).toHaveLength(2)
    expect(stepRows[1]).toHaveAttribute('aria-selected', 'true')
    const errorBar = stepRows[1].querySelector<HTMLElement>('.trace-bar')
    expect(errorBar).not.toBeNull()
    expect(errorBar).toHaveClass('is-error')
    expect(errorBar?.style.left).toContain('10%')
    expect(errorBar?.style.width).toContain('90%')

    // Keyboard ArrowUp selects previous step
    await fireEvent.keyDown(stepRows[1], { key: 'ArrowUp' })
    expect(onselectstep).toHaveBeenCalledWith(run1.steps[0] as TraceStep)

    // Pane 3: Step Detail shows missing-block warning, error message, per-gate Inputs + Copy, empty Outputs
    const detailPane = screen.getByRole('region', { name: 'Step details' })
    expect(detailPane).toHaveTextContent(
      'This block is no longer on the current canvas.',
    )
    expect(detailPane).toHaveTextContent('division by zero')
    expect(detailPane).toHaveTextContent('den')
    expect(detailPane).toHaveTextContent('0')
    expect(detailPane).toHaveTextContent('No outputs recorded')

    const copyDenBtn = within(detailPane).getByRole('button', {
      name: 'Copy den',
    })
    await fireEvent.click(copyDenBtn)
    expect(writeText).toHaveBeenCalledWith('0')
    expect(copyDenBtn).toHaveTextContent('Copied')

    // Switching to run2 & step 2 shows per-gate input and output values
    await rerender({
      id: 'runs-active',
      traces: [run1, run2],
      selectedRunId: run2.run_id,
      selectedStepIndex: 2,
      overlay: emptyOverlay(),
      graphNodeIds: new Set(['n1', 'n2', 'n3', 'n4']),
      now: 1_765_382_520_000,
      onselectrun,
      onselectstep,
    })
    expect(screen.queryByText(/Graph changed since this run/i)).toBeNull()
    expect(detailPane.textContent).toContain('"  Ready  "')
    expect(detailPane.textContent).toContain('"Ready"')
  })

  // FR-AUTO-291, NFR-AUTO-003
  it('handles rejected clipboard copy, zero-duration axis/offset formatting, already_ran tag dedup, and out-of-range started_at safely', async () => {
    const zeroRun = makeTrace({
      run_id: 'run-zero',
      started_at: 9e18, // out-of-range Date ms must never throw RangeError
      duration_us: 0,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'condition',
          label: 'Guard',
          status: 'skipped',
          branch: 'already_ran',
          started_offset_us: 0,
          duration_us: 0,
          input: { ok: true },
        },
      ],
    })

    const writeText = vi.fn(async () => {
      throw new Error('Clipboard denied')
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })

    const { container } = render(FlowTracePanel, {
      id: 'runs-edge',
      traces: [zeroRun],
      selectedRunId: zeroRun.run_id,
      selectedStepIndex: 0,
      overlay: emptyOverlay(),
      graphNodeIds: new Set(['n1']),
      now: 1_765_382_520_000,
      onselectrun: vi.fn(),
      onselectstep: vi.fn(),
    })

    // Zero-duration run collapses axis ticks to a single `0 µs` tick (no duplicate ticks)
    const ticks = [...container.querySelectorAll('.trace-axis-tick')].map((el) =>
      el.textContent?.trim(),
    )
    expect(ticks).toEqual(['0 µs'])

    // Step Detail uses `+0 µs` offset, muted `already ran` without duplicate `skipped` pill
    const detailPane = screen.getByRole('region', { name: 'Step details' })
    expect(detailPane).toHaveTextContent('+0 µs')
    const tags = [...detailPane.querySelectorAll('.trace-tag')].map((el) => ({
      text: el.textContent?.trim(),
      variant: el.getAttribute('data-variant'),
    }))
    expect(tags).toEqual([{ text: 'already ran', variant: 'muted' }])

    // Rejected clipboard write must NOT display "Copied"; announces copy failure
    const copyBtn = within(detailPane).getByRole('button', {
      name: 'Copy ok',
    })
    await fireEvent.click(copyBtn)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(copyBtn).not.toHaveTextContent('Copied')
    expect(copyBtn).toHaveTextContent('Failed')
    expect(within(detailPane).getByRole('status')).toHaveTextContent(
      'Copy failed for ok',
    )
  })

  // FR-AUTO-296
  it('omits boolean True/False chips, displays < 1 µs on server zero-duration steps, and maps step inputs/outputs to exact flow editor gates', () => {
    const values: ExpressionValues = { variables: [], values: [], columns: [] }
    let g = createEmptyFlowGraph('gate-trace', 'rules')
    const mul = addNode(g, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'mul',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      },
      values,
    })
    if (!mul) throw new Error('expected mul node')
    const round = addNode(mul.graph, 'math', {
      transformConfig: {
        kind: 'math',
        op: 'round',
        left: { kind: 'empty' },
        right: { kind: 'empty' },
      },
      values,
    })
    if (!round) throw new Error('expected round node')
    g = connectPorts(round.graph, 'n1', 'out', mul.nodeId, 'gate', values)
    g = connectPorts(g, mul.nodeId, 'then', round.nodeId, 'gate', values)
    g = connectPorts(g, mul.nodeId, 'out', round.nodeId, 'left', values)

    const trace: AutomationTrace = {
      v: 1,
      run_id: 'run-gates',
      automation_id: 'auto-1',
      origin: 'server',
      trigger_kind: 'change',
      status: 'ran',
      started_at: 1_765_382_400_000,
      duration_us: 120,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'When Score changes',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 0,
        },
        {
          index: 1,
          kind: 'condition',
          label: '#Score >= 80',
          status: 'ok',
          branch: 'true',
          started_offset_us: 10,
          duration_us: 40,
          output: true,
        },
        {
          index: 2,
          node_id: mul.nodeId,
          kind: 'transform',
          label: 'Multiply',
          status: 'ok',
          started_offset_us: 50,
          duration_us: 35,
          input: { Score: 90 },
          output: 135,
        },
        {
          index: 3,
          node_id: round.nodeId,
          kind: 'transform',
          label: 'Round',
          status: 'ok',
          started_offset_us: 85,
          duration_us: 35,
          input: { Multiply: 135 },
          output: 135,
        },
      ],
    }

    render(FlowTracePanel, {
      id: 'runs-gates',
      traces: [trace],
      selectedRunId: trace.run_id,
      selectedStepIndex: 3,
      overlay: emptyOverlay(),
      graphNodeIds: new Set(Object.keys(g.nodes)),
      graph: g,
      values,
      now: 1_765_382_520_000,
      onselectrun: vi.fn(),
      onselectstep: vi.fn(),
    })

    // No random `true` chip on condition timeline row.
    const stepRows = within(
      screen.getByRole('listbox', { name: 'Execution steps' }),
    ).getAllByRole('option')
    expect(stepRows[1].querySelector('.trace-tag')).toBeNull()
    // Server zero-duration step shows `< 1 µs`.
    expect(stepRows[0]).toHaveTextContent('< 1 µs')

    // Round step Detail shows exact canvas gate names (`When`, `Left` -> `Then`, `Result`), NOT `"Multiply": 135`.
    const detailPane = screen.getByRole('region', { name: 'Step details' })
    const gateNames = [...detailPane.querySelectorAll('.trace-gate-name')].map(
      (el) => el.textContent?.trim(),
    )
    expect(gateNames).toEqual(['When', 'Left', 'Then', 'Result'])
    expect(detailPane.textContent).not.toContain('"Multiply"')
    expect(detailPane).toHaveTextContent('135')
  })

  // FR-AUTO-299
  it('indents nested Map List inner sub-steps with branch cues and selects them cleanly', async () => {
    const values: ExpressionValues = { variables: [], values: [], columns: [] }
    let g = createEmptyFlowGraph('nested-steps', 'rules')
    const mapStep = addNode(g, 'map_list', { afterNodeId: 'n1', values })
    if (!mapStep) throw new Error('expected map_list')
    g = mapStep.graph
    const startNode = findLoopStartNode(g, mapStep.nodeId)
    const endNode = findLoopEndNode(g, mapStep.nodeId)
    if (!startNode || !endNode) throw new Error('expected loop anchors')
    const upper = addNode(g, 'string_op', {
      parentLoopId: mapStep.nodeId,
      transformConfig: { kind: 'string_op', op: 'upper', input: { kind: 'empty' } },
      values,
    })
    if (!upper) throw new Error('expected upper')
    g = upper.graph

    const trace: AutomationTrace = {
      v: 1,
      run_id: 'run-nested',
      automation_id: 'auto-1',
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'ran',
      started_at: 1_765_382_400_000,
      duration_us: 100,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'Schedule',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 2,
        },
        {
          index: 1,
          node_id: mapStep.nodeId,
          kind: 'map_list',
          label: 'Map #Tags',
          status: 'ok',
          started_offset_us: 2,
          duration_us: 98,
          output: ['A', 'B'],
        },
        {
          index: 2,
          node_id: startNode.id,
          kind: 'read',
          label: 'Each item',
          status: 'ok',
          started_offset_us: 2,
          duration_us: 4,
          output: ['a', 'b'],
        },
        {
          index: 3,
          node_id: upper.nodeId,
          kind: 'transform',
          label: 'Uppercase',
          status: 'ok',
          started_offset_us: 6,
          duration_us: 80,
          output: ['A', 'B'],
        },
        {
          index: 4,
          node_id: endNode.id,
          kind: 'transform',
          label: 'Mapped item',
          status: 'ok',
          started_offset_us: 86,
          duration_us: 14,
          output: ['A', 'B'],
        },
      ],
    }

    const onselectstep = vi.fn()
    render(FlowTracePanel, {
      id: 'runs-nested',
      traces: [trace],
      selectedRunId: trace.run_id,
      selectedStepIndex: 1,
      overlay: emptyOverlay(),
      graphNodeIds: new Set(Object.keys(g.nodes)),
      graph: g,
      values,
      now: 1_765_382_520_000,
      onselectrun: vi.fn(),
      onselectstep,
    })

    const rows = within(
      screen.getByRole('listbox', { name: 'Execution steps' }),
    ).getAllByRole('option')
    expect(rows[0].getAttribute('data-step-depth')).toBe('0')
    expect(rows[1].getAttribute('data-step-depth')).toBe('0')
    expect(rows[2].getAttribute('data-step-depth')).toBe('1')
    expect(rows[3].getAttribute('data-step-depth')).toBe('1')
    expect(rows[3]).toHaveClass('is-nested')
    expect(rows[3].querySelector('.trace-step-branch-cue')).toHaveAttribute(
      'aria-hidden',
      'true',
    )

    await fireEvent.click(rows[3])
    expect(onselectstep).toHaveBeenCalledWith(trace.steps[3])
  })

  // FR-AUTO-306: server-executed poll deadline runs display `Poll deadline` in the trace list and summary.
  it('labels poll_deadline runs as Poll deadline in recent runs and header summary', () => {
    const trace: AutomationTrace = {
      v: 1,
      run_id: 'run-poll-deadline',
      automation_id: 'auto-poll',
      origin: 'server',
      trigger_kind: 'poll_deadline',
      status: 'ran',
      started_at: 1_765_382_400_000,
      duration_us: 42,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'Poll deadline',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 10,
        },
      ],
    }

    render(FlowTracePanel, {
      id: 'runs-poll-deadline',
      traces: [trace],
      selectedRunId: trace.run_id,
      selectedStepIndex: 0,
      overlay: emptyOverlay(),
      graphNodeIds: new Set(['n1']),
      now: 1_765_382_520_000,
      onselectrun: vi.fn(),
      onselectstep: vi.fn(),
    })

    const runRow = within(
      screen.getByRole('listbox', { name: 'Recent runs' }),
    ).getByRole('option')
    expect(runRow).toHaveTextContent('Poll deadline')
    expect(runRow).toHaveTextContent('Server')
  })
})
