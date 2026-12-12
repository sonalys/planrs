// FR-AUTO-288, FR-AUTO-289, FR-AUTO-290 (DR-0096):
// Pure trace-to-FlowGraph path overlay projection across branching if/else,
// pass-through NOT / fan-in OR gates, short-circuit logic gates, errored nodes
// and edges, skipped steps, feeding value sources, stale-graph detection, and
// end-to-end live WasmCrdtDocument traces.
import { beforeAll, describe, expect, it } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  initWasm,
  propertiesById,
  readAutomationTraces,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentId } from '@/lib/models/ids'
import {
  type AutomationTrace,
  type PageVariable,
  variableDescription,
  variableKey,
} from './automations'
import type { ExpressionValues } from './expressionValues'
import { compileFlowToRules } from './flowCompile'
import {
  addNode,
  buildFlowTraceOverlay,
  connectPorts,
  createEmptyFlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  type FlowGraph,
  resolveTraceStepGates,
  spawnConstantForPort,
  spawnValueForPort,
  updateNode,
} from './flowGraph'
import { automationFromRulesDraft } from './rulesDraft'

const DOC = '0190a000-0000-7000-8000-000000000290' as DocumentId

function must<T>(val: T | null | undefined): T {
  if (val === null || val === undefined) {
    throw new Error('Expected value to be defined')
  }
  return val
}

function makeTrace(overrides: Partial<AutomationTrace> = {}): AutomationTrace {
  return {
    v: 1,
    run_id: '0190a000-0000-7000-8000-000000009001',
    automation_id: 'a1',
    origin: 'client',
    trigger_kind: 'change',
    status: 'ran',
    started_at: 1_760_000_000_000,
    duration_us: 250,
    steps: [],
    ...overrides,
  }
}

function edgeBetween(
  graph: FlowGraph,
  fromNodeId: string,
  toNodeId: string,
  fromPortId?: string,
): string {
  const found = graph.edges.find(
    (e) =>
      e.fromNodeId === fromNodeId &&
      e.toNodeId === toNodeId &&
      (fromPortId === undefined || e.fromPortId === fromPortId),
  )
  return must(found).id
}

function makeValues(
  doc: DocumentId,
  props: Array<{ id: string; name: string; type: 'string' | 'integer' }>,
): ExpressionValues {
  const variables: PageVariable[] = []
  const values: Array<ExpressionValues['values'][number]> = []
  for (const p of props) {
    const handle = {
      kind: 'property' as const,
      name: p.name,
      type: p.type,
      source: { kind: 'property' as const, label: p.name },
    }
    const key = variableKey(handle)
    variables.push({
      key,
      label: p.name,
      description: variableDescription(handle),
      path: ['Properties'],
      name: p.name,
      handle,
    })
    values.push({
      node: 'value',
      key,
      name: p.name,
      path: ['Properties'],
      type: p.type,
      attrs: { doc, property: p.id },
    })
  }
  return {
    variables,
    values,
    columns: [],
  }
}

describe('buildFlowTraceOverlay (FR-AUTO-288, FR-AUTO-290)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('returns an empty non-stale overlay when trace is null', () => {
    const g = createEmptyFlowGraph('empty', 'rules')
    const overlay = buildFlowTraceOverlay(g, null)
    expect(overlay.visitedNodeIds.size).toBe(0)
    expect(overlay.erroredNodeIds.size).toBe(0)
    expect(overlay.skippedNodeIds.size).toBe(0)
    expect(overlay.visitedEdgeIds.size).toBe(0)
    expect(overlay.erroredEdgeIds.size).toBe(0)
    expect(overlay.durationByNodeId.size).toBe(0)
    expect(overlay.statusByNodeId.size).toBe(0)
    expect(overlay.stepsByNodeId.size).toBe(0)
    expect(overlay.staleGraph).toBe(false)
    expect(overlay.missingNodeIds).toEqual([])
  })

  it('highlights only the taken branch, feeding value sources, and per-node durations on an if/else graph', () => {
    const g: FlowGraph = {
      id: 'branch-1',
      name: 'Branch',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [],
        },
        n2: {
          id: 'n2',
          category: 'transform',
          pos: { x: 200, y: 0 },
          kind: 'transform',
          config: { kind: 'string_op', op: 'upper', input: { kind: 'empty' } },
        },
        n3: {
          id: 'n3',
          category: 'condition',
          pos: { x: 400, y: 0 },
          kind: 'condition',
          row: {
            kind: 'compare',
            id: 'r0',
            left: { kind: 'empty' },
            operator: 'eq',
            right: { kind: 'literal', valueType: 'string', value: 'GO' },
          },
        },
        n4: {
          id: 'n4',
          category: 'action',
          pos: { x: 600, y: 0 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
        n5: {
          id: 'n5',
          category: 'action',
          pos: { x: 600, y: 200 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
        vSrc: {
          id: 'vSrc',
          category: 'value_source',
          pos: { x: 0, y: 120 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: DOC, property: 'p1' } },
        },
        vUnused: {
          id: 'vUnused',
          category: 'value_source',
          pos: { x: 400, y: 240 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: DOC, property: 'p2' } },
        },
      },
      edges: [
        {
          id: 'e_t_tx',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e_v_tx',
          kind: 'data',
          fromNodeId: 'vSrc',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'input',
        },
        {
          id: 'e_tx_c',
          kind: 'bool',
          fromNodeId: 'n2',
          fromPortId: 'then',
          toNodeId: 'n3',
          toPortId: 'gate',
        },
        {
          id: 'e_tx_c_d',
          kind: 'data',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'left',
        },
        {
          id: 'e_c_then',
          kind: 'bool',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n4',
          toPortId: 'gate',
        },
        {
          id: 'e_c_else',
          kind: 'bool',
          fromNodeId: 'n3',
          fromPortId: 'else',
          toNodeId: 'n5',
          toPortId: 'gate',
        },
        {
          id: 'e_v_else',
          kind: 'data',
          fromNodeId: 'vUnused',
          fromPortId: 'out',
          toNodeId: 'n5',
          toPortId: 'value',
        },
      ],
    }

    const thenTrace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'Trigger',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 10,
        },
        {
          index: 1,
          node_id: 'n2',
          kind: 'transform',
          label: 'Uppercase',
          status: 'ok',
          started_offset_us: 10,
          duration_us: 40,
          output: 'GO',
        },
        {
          index: 2,
          node_id: 'n3',
          kind: 'condition',
          label: 'eq GO',
          status: 'ok',
          branch: 'then',
          started_offset_us: 50,
          duration_us: 30,
          output: true,
        },
        {
          index: 3,
          node_id: 'n4',
          kind: 'set',
          label: 'Set A',
          status: 'ok',
          started_offset_us: 80,
          duration_us: 20,
        },
      ],
    })
    const thenOverlay = buildFlowTraceOverlay(g, thenTrace)
    expect(thenOverlay.staleGraph).toBe(false)
    expect([...thenOverlay.visitedNodeIds].toSorted()).toEqual([
      'n1',
      'n2',
      'n3',
      'n4',
      'vSrc',
    ])
    expect(thenOverlay.visitedNodeIds.has('n5')).toBe(false)
    expect(thenOverlay.visitedNodeIds.has('vUnused')).toBe(false)
    expect([...thenOverlay.visitedEdgeIds].toSorted()).toEqual([
      'e_c_then',
      'e_t_tx',
      'e_tx_c',
      'e_tx_c_d',
      'e_v_tx',
    ])
    expect(thenOverlay.durationByNodeId.get('n2')).toBe(40)
    expect(thenOverlay.durationByNodeId.has('vSrc')).toBe(false)
    expect(thenOverlay.stepsByNodeId.get('n3')).toHaveLength(1)

    const elseTrace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'Trigger',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 10,
        },
        {
          index: 1,
          node_id: 'n2',
          kind: 'transform',
          label: 'Uppercase',
          status: 'ok',
          started_offset_us: 10,
          duration_us: 40,
          output: 'STOP',
        },
        {
          index: 2,
          node_id: 'n3',
          kind: 'condition',
          label: 'eq GO',
          status: 'ok',
          branch: 'else',
          started_offset_us: 50,
          duration_us: 30,
          output: false,
        },
        {
          index: 3,
          node_id: 'n5',
          kind: 'set',
          label: 'Set B',
          status: 'ok',
          started_offset_us: 80,
          duration_us: 25,
        },
      ],
    })
    const elseOverlay = buildFlowTraceOverlay(g, elseTrace)
    expect(elseOverlay.visitedNodeIds.has('n5')).toBe(true)
    expect(elseOverlay.visitedNodeIds.has('vUnused')).toBe(true)
    expect(elseOverlay.visitedNodeIds.has('n4')).toBe(false)
    expect(elseOverlay.visitedEdgeIds.has('e_c_else')).toBe(true)
    expect(elseOverlay.visitedEdgeIds.has('e_v_else')).toBe(true)
    expect(elseOverlay.visitedEdgeIds.has('e_c_then')).toBe(false)
  })

  it('bridges pass-through NOT and fan-in OR gates, highlights short-circuit AND gates, and flags errored edges', () => {
    const g: FlowGraph = {
      id: 'gates',
      name: 'Gates',
      enabled: true,
      mode: 'rules',
      nextId: 12,
      nodes: {
        t1: {
          id: 't1',
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [],
        },
        t2: {
          id: 't2',
          category: 'trigger',
          pos: { x: 0, y: 120 },
          kind: 'trigger',
          events: [],
        },
        orGate: {
          id: 'orGate',
          category: 'condition',
          pos: { x: 180, y: 60 },
          kind: 'logic_gate',
          op: 'or',
          inputCount: 2,
        },
        c1: {
          id: 'c1',
          category: 'condition',
          pos: { x: 360, y: 60 },
          kind: 'condition',
          row: { kind: 'expr', id: 'r0', xml: '' },
        },
        notGate: {
          id: 'notGate',
          category: 'condition',
          pos: { x: 540, y: 120 },
          kind: 'logic_gate',
          op: 'not',
          inputCount: 1,
        },
        actFail: {
          id: 'actFail',
          category: 'action',
          pos: { x: 720, y: 120 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e_t1_or',
          kind: 'bool',
          fromNodeId: 't1',
          fromPortId: 'out',
          toNodeId: 'orGate',
          toPortId: 'in:0',
        },
        {
          id: 'e_t2_or',
          kind: 'bool',
          fromNodeId: 't2',
          fromPortId: 'out',
          toNodeId: 'orGate',
          toPortId: 'in:1',
        },
        {
          id: 'e_or_c1',
          kind: 'bool',
          fromNodeId: 'orGate',
          fromPortId: 'out',
          toNodeId: 'c1',
          toPortId: 'gate',
        },
        {
          id: 'e_c1_not',
          kind: 'bool',
          fromNodeId: 'c1',
          fromPortId: 'out',
          toNodeId: 'notGate',
          toPortId: 'in:0',
        },
        {
          id: 'e_not_act',
          kind: 'bool',
          fromNodeId: 'notGate',
          fromPortId: 'out',
          toNodeId: 'actFail',
          toPortId: 'gate',
        },
      ],
    }

    const errTrace = makeTrace({
      status: 'failed',
      error: 'division by zero',
      steps: [
        {
          index: 0,
          node_id: 't1',
          kind: 'trigger',
          label: 'T1',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 5,
        },
        {
          index: 1,
          node_id: 'c1',
          kind: 'condition',
          label: 'C1',
          status: 'ok',
          branch: 'else',
          started_offset_us: 5,
          duration_us: 10,
          output: false,
        },
        {
          index: 2,
          node_id: 'actFail',
          kind: 'set',
          label: 'Set',
          status: 'error',
          started_offset_us: 15,
          duration_us: 20,
          error: 'division by zero',
        },
      ],
    })
    const overlay = buildFlowTraceOverlay(g, errTrace)
    // `orGate` and `notGate` were bridged cleanly; `t2` was NOT visited.
    expect(overlay.visitedNodeIds.has('orGate')).toBe(true)
    expect(overlay.visitedNodeIds.has('notGate')).toBe(true)
    expect(overlay.visitedNodeIds.has('t2')).toBe(false)
    expect(overlay.visitedEdgeIds.has('e_t1_or')).toBe(true)
    expect(overlay.visitedEdgeIds.has('e_t2_or')).toBe(false)
    expect(overlay.visitedEdgeIds.has('e_or_c1')).toBe(true)
    expect(overlay.visitedEdgeIds.has('e_c1_not')).toBe(true)
    expect(overlay.visitedEdgeIds.has('e_not_act')).toBe(true)
    expect([...overlay.erroredNodeIds]).toEqual(['actFail'])
    expect([...overlay.erroredEdgeIds]).toEqual(['e_not_act'])
    expect(overlay.statusByNodeId.get('actFail')).toBe('error')
  })

  it('tracks skipped-only nodes, prioritizes ok over skipped, avoids unexecuted write ports, and detects stale graphs', () => {
    const g: FlowGraph = {
      id: 'stale-and-skip',
      name: 'Stale',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [],
        },
        n2: {
          id: 'n2',
          category: 'condition',
          pos: { x: 200, y: 0 },
          kind: 'condition',
          row: { kind: 'expr', id: 'r0', xml: '' },
        },
        nShared: {
          id: 'nShared',
          category: 'action',
          pos: { x: 400, y: 0 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
        nSkipped: {
          id: 'nSkipped',
          category: 'action',
          pos: { x: 400, y: 120 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
        vStatus: {
          id: 'vStatus',
          category: 'value_source',
          pos: { x: 200, y: 200 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: DOC, property: 'p1' } },
          writeOp: 'set',
        },
        vLitDone: {
          id: 'vLitDone',
          category: 'value_source',
          pos: { x: 0, y: 200 },
          kind: 'value_source',
          ref: { kind: 'clock', which: 'today' },
          value: { kind: 'literal', valueType: 'string', value: 'Done' },
        },
      },
      edges: [
        {
          id: 'e_v_c',
          kind: 'data',
          fromNodeId: 'vStatus',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'left',
        },
        {
          id: 'e_lit_v',
          kind: 'data',
          fromNodeId: 'vLitDone',
          fromPortId: 'out',
          toNodeId: 'vStatus',
          toPortId: 'set',
        },
      ],
    }

    const trace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 'n2',
          kind: 'condition',
          label: 'Check',
          status: 'ok',
          branch: 'false',
          started_offset_us: 0,
          duration_us: 10,
          output: false,
        },
        {
          index: 1,
          node_id: 'nShared',
          kind: 'invoke',
          label: 'branch_1',
          status: 'ok',
          branch: 'ran',
          started_offset_us: 10,
          duration_us: 30,
        },
        {
          index: 2,
          node_id: 'nShared',
          kind: 'invoke',
          label: 'branch_1',
          status: 'skipped',
          branch: 'already_ran',
          started_offset_us: 40,
          duration_us: 5,
        },
        {
          index: 3,
          node_id: 'nSkipped',
          kind: 'invoke',
          label: 'branch_2',
          status: 'skipped',
          branch: 'already_ran',
          started_offset_us: 45,
          duration_us: 2,
        },
        {
          index: 4,
          node_id: 'nDeleted',
          kind: 'set',
          label: 'Old block',
          status: 'ok',
          started_offset_us: 47,
          duration_us: 12,
        },
      ],
    })
    const overlay = buildFlowTraceOverlay(g, trace)
    expect(overlay.staleGraph).toBe(true)
    expect(overlay.missingNodeIds).toEqual(['nDeleted'])
    expect(overlay.statusByNodeId.get('nShared')).toBe('ok')
    expect(overlay.durationByNodeId.get('nShared')).toBe(35)
    expect(overlay.skippedNodeIds.has('nShared')).toBe(false)
    expect(overlay.skippedNodeIds.has('nSkipped')).toBe(true)
    expect(overlay.visitedNodeIds.has('nSkipped')).toBe(false)
    // Reading `vStatus` into `n2` lights up `vStatus`, NOT its unexecuted `set` input `vLitDone`!
    expect(overlay.visitedNodeIds.has('vStatus')).toBe(true)
    expect(overlay.visitedEdgeIds.has('e_v_c')).toBe(true)
    expect(overlay.visitedNodeIds.has('vLitDone')).toBe(false)
    expect(overlay.visitedEdgeIds.has('e_lit_v')).toBe(false)
  })

  it('overlays a live Rust WasmCrdtDocument trace cleanly onto the compiled FlowGraph', () => {
    const page = new WasmCrdtDocument()
    declarePage(page, DOC)
    writePageProperty(page, DOC, 'Title', { type: 'string', value: 'hello' })
    writePageProperty(page, DOC, 'Upper', { type: 'string', value: '' })
    writePageProperty(page, DOC, 'Fallback', { type: 'string', value: '' })

    const props = propertiesById(page)
    const titleId = must(props.find((p) => p.name === 'Title')?.id)
    const upperId = must(props.find((p) => p.name === 'Upper')?.id)
    const fallbackId = must(props.find((p) => p.name === 'Fallback')?.id)
    const values = makeValues(DOC, [
      { id: titleId, name: 'Title', type: 'string' },
      { id: upperId, name: 'Upper', type: 'string' },
      { id: fallbackId, name: 'Fallback', type: 'string' },
    ])

    let g = createEmptyFlowGraph('live-overlay', 'rules')
    g.name = 'Uppercase Router'
    g = updateNode(g, 'n1', (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: titleId },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const upperTx = must(
      addNode(g, 'string_op', {
        afterNodeId: 'n1',
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values,
      }),
    )
    g = must(
      spawnValueForPort(
        upperTx.graph,
        upperTx.nodeId,
        'input',
        { kind: 'page_value', attrs: { doc: DOC, property: titleId } },
        undefined,
        values,
      ),
    ).graph
    const cond = must(
      addNode(g, 'condition', {
        afterNodeId: upperTx.nodeId,
        row: {
          kind: 'compare',
          id: 'row-0',
          left: { kind: 'empty' },
          operator: 'eq',
          right: { kind: 'literal', valueType: 'string', value: 'SHIP' },
        },
        values,
      }),
    )
    g = connectPorts(
      cond.graph,
      upperTx.nodeId,
      'out',
      cond.nodeId,
      'left',
      values,
    )

    const setUpper = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: upperId } },
        values,
      }),
    )
    g = connectPorts(
      setUpper.graph,
      cond.nodeId,
      'out',
      setUpper.nodeId,
      'gate',
      values,
    )
    g = connectPorts(g, upperTx.nodeId, 'out', setUpper.nodeId, 'set', values)

    const setFallback = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: fallbackId } },
        values,
      }),
    )
    g = connectPorts(
      setFallback.graph,
      cond.nodeId,
      'else',
      setFallback.nodeId,
      'gate',
      values,
    )
    g = must(
      spawnConstantForPort(
        g,
        setFallback.nodeId,
        'set',
        { kind: 'literal', valueType: 'string', value: 'other' },
        { values },
      ),
    ).graph

    const compiled = compileFlowToRules(g, values)
    page.setAutomation(
      'a-live',
      JSON.stringify(automationFromRulesDraft(compiled)),
    )
    page.takeAutomationRuns()

    writePageProperty(page, DOC, 'Title', { type: 'string', value: 'ship' })
    const summary = readAutomationTraces(page)['a-live']
    expect(summary).toBeDefined()
    expect(summary.last_status).toBe('ran')
    expect(summary.last_run_errored).toBe(false)
    expect(summary.traces).toHaveLength(1)

    const overlay = buildFlowTraceOverlay(g, summary.traces[0])
    expect(overlay.staleGraph).toBe(false)
    expect(overlay.visitedNodeIds.has('n1')).toBe(true)
    expect(overlay.visitedNodeIds.has(upperTx.nodeId)).toBe(true)
    expect(overlay.visitedNodeIds.has(cond.nodeId)).toBe(true)
    expect(overlay.visitedNodeIds.has(setUpper.nodeId)).toBe(true)
    expect(overlay.visitedNodeIds.has(setFallback.nodeId)).toBe(false)
    expect(
      overlay.visitedEdgeIds.has(
        edgeBetween(g, cond.nodeId, setUpper.nodeId, 'out'),
      ),
    ).toBe(true)
    expect(
      overlay.visitedEdgeIds.has(
        edgeBetween(g, cond.nodeId, setFallback.nodeId, 'else'),
      ),
    ).toBe(false)
  })

  it('highlights inline logic_gate predicates feeding Conditional.when and checks negative polarity for NOT after logic_gate (FR-AUTO-290)', () => {
    const g: FlowGraph = {
      id: 'cond-when-gate',
      mode: 'rules',
      name: 'Conditional when logic gate',
      enabled: true,
      nextId: 20,
      nodes: {
        t1: {
          id: 't1',
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [],
        },
        vA: {
          id: 'vA',
          category: 'value_source',
          pos: { x: 0, y: 120 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: 'd', property: 'a' } },
          value: { kind: 'literal', valueType: 'integer', value: 10 },
        },
        vB: {
          id: 'vB',
          category: 'value_source',
          pos: { x: 0, y: 220 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: 'd', property: 'b' } },
          value: { kind: 'literal', valueType: 'integer', value: 20 },
        },
        cA: {
          id: 'cA',
          category: 'condition',
          pos: { x: 160, y: 120 },
          kind: 'condition',
          row: {
            kind: 'compare',
            id: 'rcA',
            left: { kind: 'empty' },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        cB: {
          id: 'cB',
          category: 'condition',
          pos: { x: 160, y: 220 },
          kind: 'condition',
          row: {
            kind: 'compare',
            id: 'rcB',
            left: { kind: 'empty' },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        whenAnd: {
          id: 'whenAnd',
          category: 'condition',
          pos: { x: 320, y: 160 },
          kind: 'logic_gate',
          op: 'and',
          inputCount: 2,
        },
        condTx: {
          id: 'condTx',
          category: 'transform',
          pos: { x: 480, y: 60 },
          kind: 'transform',
          config: {
            kind: 'conditional',
            whenTrue: { kind: 'literal', valueType: 'string', value: 'yes' },
            whenFalse: { kind: 'literal', valueType: 'string', value: 'no' },
          },
        },
        execGate: {
          id: 'execGate',
          category: 'condition',
          pos: { x: 480, y: 260 },
          kind: 'logic_gate',
          op: 'and',
          inputCount: 2,
        },
        passNot: {
          id: 'passNot',
          category: 'condition',
          pos: { x: 640, y: 260 },
          kind: 'logic_gate',
          op: 'not',
          inputCount: 1,
        },
        act1: {
          id: 'act1',
          category: 'action',
          pos: { x: 800, y: 260 },
          kind: 'set',
          target: null,
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e_vA_cA',
          kind: 'data',
          fromNodeId: 'vA',
          fromPortId: 'out',
          toNodeId: 'cA',
          toPortId: 'left',
        },
        {
          id: 'e_vB_cB',
          kind: 'data',
          fromNodeId: 'vB',
          fromPortId: 'out',
          toNodeId: 'cB',
          toPortId: 'left',
        },
        {
          id: 'e_cA_and',
          kind: 'bool',
          fromNodeId: 'cA',
          fromPortId: 'out',
          toNodeId: 'whenAnd',
          toPortId: 'in:0',
        },
        {
          id: 'e_cB_and',
          kind: 'bool',
          fromNodeId: 'cB',
          fromPortId: 'out',
          toNodeId: 'whenAnd',
          toPortId: 'in:1',
        },
        {
          id: 'e_and_when',
          kind: 'bool',
          fromNodeId: 'whenAnd',
          fromPortId: 'out',
          toNodeId: 'condTx',
          toPortId: 'when',
        },
        {
          id: 'e_t1_tx',
          kind: 'bool',
          fromNodeId: 't1',
          fromPortId: 'out',
          toNodeId: 'condTx',
          toPortId: 'gate',
        },
        {
          id: 'e_gate_not',
          kind: 'bool',
          fromNodeId: 'execGate',
          fromPortId: 'out',
          toNodeId: 'passNot',
          toPortId: 'in:0',
        },
        {
          id: 'e_not_act',
          kind: 'bool',
          fromNodeId: 'passNot',
          fromPortId: 'out',
          toNodeId: 'act1',
          toPortId: 'gate',
        },
      ],
    }

    // 1. When `execGate` evaluates false, `passNot` bridges into `act1`; and
    //    `condTx`'s `when` inline `whenAnd` subtree lights up completely.
    const falseTrace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 't1',
          kind: 'trigger',
          label: 'Trigger',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 5,
        },
        {
          index: 1,
          node_id: 'condTx',
          kind: 'transform',
          label: 'If / Else',
          status: 'ok',
          started_offset_us: 5,
          duration_us: 10,
          output: 'yes',
        },
        {
          index: 2,
          node_id: 'execGate',
          kind: 'logic_gate',
          label: 'AND',
          status: 'ok',
          branch: 'false',
          started_offset_us: 15,
          duration_us: 5,
          output: false,
        },
        {
          index: 3,
          node_id: 'act1',
          kind: 'set',
          label: 'Set',
          status: 'ok',
          started_offset_us: 20,
          duration_us: 5,
        },
      ],
    })
    const overlayFalse = buildFlowTraceOverlay(g, falseTrace)
    for (const id of ['whenAnd', 'cA', 'cB', 'vA', 'vB', 'passNot']) {
      expect(overlayFalse.visitedNodeIds.has(id)).toBe(true)
    }
    for (const eid of [
      'e_and_when',
      'e_cA_and',
      'e_cB_and',
      'e_vA_cA',
      'e_vB_cB',
      'e_gate_not',
      'e_not_act',
    ]) {
      expect(overlayFalse.visitedEdgeIds.has(eid)).toBe(true)
    }

    // 2. When `execGate` evaluates true, `passNot` must NOT bridge.
    const trueTrace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 'execGate',
          kind: 'logic_gate',
          label: 'AND',
          status: 'ok',
          branch: 'true',
          started_offset_us: 0,
          duration_us: 5,
          output: true,
        },
        {
          index: 1,
          node_id: 'act1',
          kind: 'set',
          label: 'Set',
          status: 'ok',
          started_offset_us: 5,
          duration_us: 5,
        },
      ],
    })
    const overlayTrue = buildFlowTraceOverlay(g, trueTrace)
    expect(overlayTrue.visitedNodeIds.has('passNot')).toBe(false)
    expect(overlayTrue.visitedEdgeIds.has('e_gate_not')).toBe(false)
  })

  // FR-AUTO-296: timed reference `read` steps mark Value Source cards visited/ok
  // with duration, and `resolveTraceStepGates` maps inputs/outputs onto canvas gates.
  it('marks read reference steps green with duration and resolves gate-matched inputs and outputs', () => {
    const scoreProp = '0190a000-0000-7000-8000-000000000701'
    const vals = makeValues(DOC, [{ id: scoreProp, name: 'Score', type: 'integer' }])
    const g: FlowGraph = {
      id: 'gate-trace',
      name: 'Gate trace',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        t1: {
          id: 't1',
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [
            {
              kind: 'value_change',
              attrs: { doc: DOC, property: scoreProp },
              event: 'changed',
            },
          ],
        },
        v1: {
          id: 'v1',
          category: 'value_source',
          pos: { x: 0, y: 120 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { doc: DOC, property: scoreProp } },
        },
        m1: {
          id: 'm1',
          category: 'transform',
          pos: { x: 240, y: 0 },
          kind: 'transform',
          config: {
            kind: 'math',
            op: 'mul',
            left: { kind: 'empty' },
            right: { kind: 'literal', valueType: 'float', value: 1.5 },
          },
        },
        r1: {
          id: 'r1',
          category: 'transform',
          pos: { x: 480, y: 0 },
          kind: 'transform',
          config: {
            kind: 'math',
            op: 'round',
            left: { kind: 'empty' },
          },
        },
        obj1: {
          id: 'obj1',
          category: 'transform',
          pos: { x: 720, y: 0 },
          kind: 'transform',
          config: {
            kind: 'object_transform',
            mode: 'object',
            source: null,
            itemName: '',
            fields: [
              { id: 'f0', key: 'score', value: { kind: 'empty' } },
            ],
          },
        },
      },
      edges: [
        {
          id: 'e_t_m',
          kind: 'bool',
          fromNodeId: 't1',
          fromPortId: 'out',
          toNodeId: 'm1',
          toPortId: 'gate',
        },
        {
          id: 'e_v_m',
          kind: 'data',
          fromNodeId: 'v1',
          fromPortId: 'out',
          toNodeId: 'm1',
          toPortId: 'left',
        },
        {
          id: 'e_m_r_g',
          kind: 'bool',
          fromNodeId: 'm1',
          fromPortId: 'then',
          toNodeId: 'r1',
          toPortId: 'gate',
        },
        {
          id: 'e_m_r_d',
          kind: 'data',
          fromNodeId: 'm1',
          fromPortId: 'out',
          toNodeId: 'r1',
          toPortId: 'left',
        },
        {
          id: 'e_r_o_g',
          kind: 'bool',
          fromNodeId: 'r1',
          fromPortId: 'then',
          toNodeId: 'obj1',
          toPortId: 'gate',
        },
        {
          id: 'e_r_o_d',
          kind: 'data',
          fromNodeId: 'r1',
          fromPortId: 'out',
          toNodeId: 'obj1',
          toPortId: 'field:f0',
        },
      ],
    }

    const trace = makeTrace({
      steps: [
        {
          index: 0,
          node_id: 't1',
          kind: 'trigger',
          label: 'When Score changes',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 4,
          output: 90,
        },
        {
          index: 1,
          node_id: 'v1',
          kind: 'read',
          label: '#Score',
          status: 'ok',
          started_offset_us: 4,
          duration_us: 9,
          output: 90,
        },
        {
          index: 2,
          node_id: 'm1',
          kind: 'transform',
          label: 'Multiply',
          status: 'ok',
          started_offset_us: 13,
          duration_us: 12,
          input: { Score: 90 },
          output: 135,
        },
        {
          index: 3,
          node_id: 'r1',
          kind: 'transform',
          label: 'Round',
          status: 'ok',
          started_offset_us: 25,
          duration_us: 6,
          input: { Multiply: 135 },
          output: 135,
        },
        {
          index: 4,
          node_id: 'obj1',
          kind: 'transform',
          label: 'Object { score }',
          status: 'ok',
          started_offset_us: 31,
          duration_us: 8,
          input: { Round: 135 },
          output: { score: 135 },
        },
      ],
    })

    const overlay = buildFlowTraceOverlay(g, trace)
    expect(overlay.visitedNodeIds.has('v1')).toBe(true)
    expect(overlay.statusByNodeId.get('v1')).toBe('ok')
    expect(overlay.durationByNodeId.get('v1')).toBe(9)

    const roundGates = resolveTraceStepGates(
      trace.steps[3],
      trace,
      g,
      vals,
      null,
    )
    expect(roundGates?.inputs.map((i) => [i.label, i.value])).toEqual([
      ['When', true],
      ['Left', 135],
    ])
    expect(roundGates?.outputs.map((o) => [o.label, o.value])).toEqual([
      ['Then', true],
      ['Result', 135],
    ])

    const objGates = resolveTraceStepGates(
      trace.steps[4],
      trace,
      g,
      vals,
      null,
    )
    expect(objGates?.inputs.map((i) => [i.label, i.value])).toEqual([
      ['When', true],
      ['score', 135],
    ])
    expect(objGates?.outputs.map((o) => [o.label, o.value])).toEqual([
      ['Then', true],
      ['Object', { score: 135 }],
    ])
  })

  // FR-AUTO-298, FR-AUTO-299
  it('traces Map List and Filter List inner blocks live in WASM with zero trailing void and projects inner overlays & historical fallbacks', () => {
    const doc = new WasmCrdtDocument()
    declarePage(doc, DOC)
    writePageProperty(doc, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['alpha', 'beta'],
    })
    writePageProperty(doc, DOC, 'Normalized', {
      type: 'list',
      item_type: 'string',
      value: [],
    })
    const propIds = propertiesById(doc)
    const tagsId = must(propIds.find((p) => p.name === 'Tags')?.id)
    const normId = must(propIds.find((p) => p.name === 'Normalized')?.id)

    const listValues: ExpressionValues = {
      variables: [
        {
          key: `prop:${tagsId}`,
          label: 'Tags',
          description: 'list of text',
          path: ['Properties'],
          name: 'Tags',
          handle: {
            kind: 'property',
            name: 'Tags',
            type: 'list',
            item_type: 'string',
            source: { kind: 'property', label: 'Tags' },
          },
        },
        {
          key: `prop:${normId}`,
          label: 'Normalized',
          description: 'list of text',
          path: ['Properties'],
          name: 'Normalized',
          handle: {
            kind: 'property',
            name: 'Normalized',
            type: 'list',
            item_type: 'string',
            source: { kind: 'property', label: 'Normalized' },
          },
        },
      ],
      values: [
        {
          node: 'value',
          key: `prop:${tagsId}`,
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          attrs: { doc: DOC, property: tagsId },
        },
        {
          node: 'value',
          key: `prop:${normId}`,
          name: 'Normalized',
          path: ['Properties'],
          type: 'list',
          attrs: { doc: DOC, property: normId },
        },
      ],
      columns: [],
    }

    let g = createEmptyFlowGraph('map-wasm-trace', 'rules')
    g.name = 'Uppercase Tags'
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: tagsId },
                  event: 'changed',
                },
              ],
            }
          : n,
      listValues,
    )
    const vTags = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagsId } },
        values: listValues,
      }),
    )
    const mapStep = must(
      addNode(vTags.graph, 'map_list', { afterNodeId: 'n1', values: listValues }),
    )
    g = connectPorts(
      mapStep.graph,
      vTags.nodeId,
      'out',
      mapStep.nodeId,
      'list',
      listValues,
    )
    const startNode = must(findLoopStartNode(g, mapStep.nodeId))
    const endNode = must(findLoopEndNode(g, mapStep.nodeId))
    const upperStep = must(
      addNode(g, 'string_op', {
        parentLoopId: mapStep.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values: listValues,
      }),
    )
    g = connectPorts(
      upperStep.graph,
      startNode.id,
      'item',
      upperStep.nodeId,
      'input',
      listValues,
    )
    g = connectPorts(g, upperStep.nodeId, 'out', endNode.id, 'result', listValues)
    const vNorm = must(
      addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: normId } },
        values: listValues,
      }),
    )
    g = connectPorts(
      vNorm.graph,
      mapStep.nodeId,
      'out',
      vNorm.nodeId,
      'set',
      listValues,
    )

    const draft = compileFlowToRules(g, listValues)
    const stored = automationFromRulesDraft(draft)
    doc.setAutomation('map_auto', JSON.stringify(stored))
    doc.takeAutomationRuns()

    // Trigger live client WASM execution by mutating Tags.
    writePageProperty(doc, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['hello', 'world'],
    })

    const summary = must(readAutomationTraces(doc).map_auto)
    expect(summary.traces).toHaveLength(1)
    const trace = summary.traces[0]
    expect(trace.status).toBe('ran')
    expect(trace.steps[0].started_offset_us).toBe(0)
    const lastStep = must(trace.steps.at(-1))
    expect(lastStep.started_offset_us + lastStep.duration_us).toBe(trace.duration_us)

    // Verify inner Map List steps were recorded inside the parent span.
    const stepByNode = new Map(
      trace.steps
        .filter((s): s is typeof s & { node_id: string } => Boolean(s.node_id))
        .map((s) => [s.node_id, s]),
    )
    expect(stepByNode.has(mapStep.nodeId)).toBe(true)
    expect(stepByNode.has(startNode.id)).toBe(true)
    expect(stepByNode.has(upperStep.nodeId)).toBe(true)
    expect(stepByNode.has(endNode.id)).toBe(true)
    expect(stepByNode.get(upperStep.nodeId)?.output).toEqual(['HELLO', 'WORLD'])

    const overlay = buildFlowTraceOverlay(g, trace)
    expect(overlay.visitedNodeIds.has(startNode.id)).toBe(true)
    expect(overlay.visitedNodeIds.has(upperStep.nodeId)).toBe(true)
    expect(overlay.visitedNodeIds.has(endNode.id)).toBe(true)
    expect(overlay.statusByNodeId.get(upperStep.nodeId)).toBe('ok')
    expect(overlay.durationByNodeId.has(upperStep.nodeId)).toBe(true)
    expect(
      overlay.visitedEdgeIds.has(edgeBetween(g, startNode.id, upperStep.nodeId)),
    ).toBe(true)
    expect(
      overlay.visitedEdgeIds.has(edgeBetween(g, upperStep.nodeId, endNode.id)),
    ).toBe(true)

    // `resolveTraceStepGates` resolves `loop_end` mapped output gate cleanly.
    const endGates = resolveTraceStepGates(
      must(stepByNode.get(endNode.id)),
      trace,
      g,
      listValues,
      null,
    )
    expect(endGates.outputs.map((o) => [o.label, o.value])).toEqual([
      ['Mapped items', ['HELLO', 'WORLD']],
    ])

    // Historical fallback: pre-fix trace with only the container step highlights
    // reachable inner blocks & edges without inventing synthetic inner durations.
    const historicalTrace = makeTrace({
      duration_us: 90,
      steps: [
        {
          index: 0,
          node_id: 'n1',
          kind: 'trigger',
          label: 'When Tags changes',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 5,
        },
        {
          index: 1,
          node_id: mapStep.nodeId,
          kind: 'map_list',
          label: 'Map #Tags',
          status: 'ok',
          started_offset_us: 5,
          duration_us: 85,
          output: ['HELLO', 'WORLD'],
        },
      ],
    })
    const histOverlay = buildFlowTraceOverlay(g, historicalTrace)
    expect(histOverlay.visitedNodeIds.has(startNode.id)).toBe(true)
    expect(histOverlay.visitedNodeIds.has(upperStep.nodeId)).toBe(true)
    expect(histOverlay.visitedNodeIds.has(endNode.id)).toBe(true)
    expect(histOverlay.durationByNodeId.has(upperStep.nodeId)).toBe(false)
    expect(
      histOverlay.visitedEdgeIds.has(
        edgeBetween(g, startNode.id, upperStep.nodeId),
      ),
    ).toBe(true)

    // Historical empty-list fallback marks anchors skipped and keeps inner transforms dimmed.
    const emptyHistTrace = makeTrace({
      duration_us: 20,
      steps: [
        {
          index: 0,
          node_id: mapStep.nodeId,
          kind: 'map_list',
          label: 'Map #Tags',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 20,
          output: [],
        },
      ],
    })
    const emptyHistOverlay = buildFlowTraceOverlay(g, emptyHistTrace)
    expect(emptyHistOverlay.skippedNodeIds.has(startNode.id)).toBe(true)
    expect(emptyHistOverlay.skippedNodeIds.has(endNode.id)).toBe(true)
    expect(emptyHistOverlay.visitedNodeIds.has(upperStep.nodeId)).toBe(false)

    // Filter List live WASM test: short-circuit condition + Keep or Discard overlay.
    let fg = createEmptyFlowGraph('filter-wasm-trace', 'rules')
    fg.name = 'Filter Tags'
    fg = updateNode(
      fg,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: tagsId },
                  event: 'changed',
                },
              ],
            }
          : n,
      listValues,
    )
    const fTags = must(
      addNode(fg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: tagsId } },
        values: listValues,
      }),
    )
    const filterStep = must(
      addNode(fTags.graph, 'filter_list', { afterNodeId: 'n1', values: listValues }),
    )
    fg = connectPorts(
      filterStep.graph,
      fTags.nodeId,
      'out',
      filterStep.nodeId,
      'list',
      listValues,
    )
    const fStart = must(findLoopStartNode(fg, filterStep.nodeId))
    const fEnd = must(findLoopEndNode(fg, filterStep.nodeId))
    const fCond = must(
      addNode(fg, 'condition', {
        parentLoopId: filterStep.nodeId,
        row: {
          kind: 'compare',
          id: 'fc-0',
          left: { kind: 'empty' },
          operator: 'starts_with',
          right: { kind: 'literal', valueType: 'string', value: 'w' },
        },
        values: listValues,
      }),
    )
    fg = connectPorts(fCond.graph, fStart.id, 'item', fCond.nodeId, 'left', listValues)
    fg = connectPorts(fg, fCond.nodeId, 'out', fEnd.id, 'keep', listValues)
    const fNorm = must(
      addNode(fg, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: normId } },
        values: listValues,
      }),
    )
    fg = connectPorts(
      fNorm.graph,
      filterStep.nodeId,
      'out',
      fNorm.nodeId,
      'set',
      listValues,
    )
    const filterDraft = compileFlowToRules(fg, listValues)
    doc.setAutomation(
      'filter_auto',
      JSON.stringify(automationFromRulesDraft(filterDraft)),
    )
    doc.takeAutomationRuns()

    writePageProperty(doc, DOC, 'Tags', {
      type: 'list',
      item_type: 'string',
      value: ['alpha', 'world', 'warm'],
    })
    const fSummary = must(readAutomationTraces(doc).filter_auto)
    const fTrace = fSummary.traces[0]
    expect(fTrace.status).toBe('ran')
    const fLast = must(fTrace.steps.at(-1))
    expect(fLast.started_offset_us + fLast.duration_us).toBe(fTrace.duration_us)
    const fOverlay = buildFlowTraceOverlay(fg, fTrace)
    expect(fOverlay.visitedNodeIds.has(fStart.id)).toBe(true)
    expect(fOverlay.visitedNodeIds.has(fCond.nodeId)).toBe(true)
    expect(fOverlay.visitedNodeIds.has(fEnd.id)).toBe(true)
    expect(
      fOverlay.visitedEdgeIds.has(edgeBetween(fg, fCond.nodeId, fEnd.id, 'out')),
    ).toBe(true)
    expect(fOverlay.stepsByNodeId.get(fCond.nodeId)?.[0]?.output).toEqual({
      results: [false, true, true],
      true_count: 2,
      false_count: 1,
    })
    expect(fOverlay.stepsByNodeId.get(fEnd.id)?.[0]?.output).toEqual([
      'world',
      'warm',
    ])

    // FR-AUTO-299: Pass 4 historical fallback distinguishes a `filter_list` that
    // filtered a non-empty list down to `[]` (visited inner path, no fake durations)
    // from one whose feeding list input itself was `[]` (skipped anchors).
    const historicalFilterNonEmpty: AutomationTrace = {
      ...fTrace,
      run_id: 'hist-filter-nonempty',
      steps: fTrace.steps
        .filter((s) => s.node_id !== fStart.id && s.node_id !== fCond.nodeId && s.node_id !== fEnd.id)
        .map((s) => (s.node_id === filterStep.nodeId ? { ...s, output: [] } : s)),
    }
    const histFilterNonEmptyOv = buildFlowTraceOverlay(fg, historicalFilterNonEmpty)
    expect(histFilterNonEmptyOv.visitedNodeIds.has(fStart.id)).toBe(true)
    expect(histFilterNonEmptyOv.visitedNodeIds.has(fCond.nodeId)).toBe(true)
    expect(histFilterNonEmptyOv.visitedNodeIds.has(fEnd.id)).toBe(true)
    expect(histFilterNonEmptyOv.skippedNodeIds.has(fStart.id)).toBe(false)
    expect(histFilterNonEmptyOv.durationByNodeId.has(fCond.nodeId)).toBe(false)

    const historicalFilterEmptyInput: AutomationTrace = {
      ...historicalFilterNonEmpty,
      run_id: 'hist-filter-empty-in',
      steps: historicalFilterNonEmpty.steps.map((s) =>
        s.node_id === fTags.nodeId ? { ...s, output: [] } : s,
      ),
    }
    const histFilterEmptyOv = buildFlowTraceOverlay(fg, historicalFilterEmptyInput)
    expect(histFilterEmptyOv.skippedNodeIds.has(fStart.id)).toBe(true)
    expect(histFilterEmptyOv.skippedNodeIds.has(fEnd.id)).toBe(true)
    expect(histFilterEmptyOv.visitedNodeIds.has(fCond.nodeId)).toBe(false)

    // FR-AUTO-299: `resolveTraceStepGates` resolves `v_col_<underscored_uuid>`
    // keys on table rows for `col_out:<uuid>` ports on both `loop_start` (array
    // projection) and `map_input` (single-row projection).
    const COL_TITLE = '01950000-0000-7000-8000-00000000c001'
    const COL_SCORE = '01950000-0000-7000-8000-00000000c002'
    const TABLE_ID = '01950000-0000-7000-8000-00000000b001'
    const tableValues: ExpressionValues = {
      variables: [
        {
          key: 'v_tbl',
          label: 'Items',
          description: 'Items',
          path: ['Blocks'],
          name: 'Items',
          handle: {
            kind: 'list',
            block: TABLE_ID,
            fields: {
              [`v_col_${COL_TITLE.replaceAll('-', '_')}`]: {
                name: 'Title',
                type: 'string',
              },
              [`v_col_${COL_SCORE.replaceAll('-', '_')}`]: {
                name: 'Score',
                type: 'integer',
              },
            },
          },
        },
        {
          key: 'v_row',
          label: 'Selected row',
          description: 'Selected row',
          path: ['Blocks'],
          name: 'Selected row',
          handle: {
            kind: 'object',
            fields: {
              [`v_col_${COL_TITLE.replaceAll('-', '_')}`]: {
                name: 'Title',
                block: TABLE_ID,
                type: 'string',
              },
              [`v_col_${COL_SCORE.replaceAll('-', '_')}`]: {
                name: 'Score',
                block: TABLE_ID,
                type: 'integer',
              },
            },
          },
        },
      ],
      values: [
        {
          node: 'value',
          name: 'Items',
          path: ['Blocks', 'Items'],
          type: 'table',
          key: 'v_tbl',
          attrs: { doc: DOC, block: TABLE_ID },
        },
      ],
      columns: [
        {
          node: 'column',
          table: TABLE_ID,
          name: 'Title',
          path: ['Blocks', 'Items', 'Title'],
          type: 'string',
          attrs: { id: COL_TITLE },
        },
        {
          node: 'column',
          table: TABLE_ID,
          name: 'Score',
          path: ['Blocks', 'Items', 'Score'],
          type: 'integer',
          attrs: { id: COL_SCORE },
        },
      ],
    }
    const colGraph: FlowGraph = {
      ...createEmptyFlowGraph('col-gate-test', 'rules'),
      nodes: {
        vt1: {
          id: 'vt1',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: -260, y: 0 },
          ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_ID } },
        },
        m1: {
          id: 'm1',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 0, y: 0 },
          list: { kind: 'empty' },
          itemName: 'item',
          bodyNodeIds: ['tx1'],
          passInputs: [{ id: 'p1', key: 'Row' }],
        },
        ls1: {
          id: 'ls1',
          category: 'trigger',
          kind: 'loop_start',
          parentLoopId: 'm1',
          pos: { x: 0, y: 0 },
        },
        mi1: {
          id: 'mi1',
          category: 'value_source',
          kind: 'map_input',
          parentLoopId: 'm1',
          pos: { x: 0, y: 120 },
          inputId: 'p1',
        },
        tx1: {
          id: 'tx1',
          category: 'transform',
          kind: 'transform',
          parentLoopId: 'm1',
          pos: { x: 260, y: 0 },
          config: { kind: 'string_op', op: 'upper', input: { kind: 'empty' } },
        },
      },
      edges: [
        {
          id: 'e_tbl_list',
          kind: 'data',
          fromNodeId: 'vt1',
          fromPortId: 'out',
          toNodeId: 'm1',
          toPortId: 'list',
        },
        {
          id: 'e_col_ls',
          kind: 'data',
          fromNodeId: 'ls1',
          fromPortId: `col_out:${COL_TITLE}`,
          toNodeId: 'tx1',
          toPortId: 'input',
        },
      ],
    }
    const colTrace: AutomationTrace = {
      v: 1,
      run_id: 'col-trace',
      automation_id: 'auto-col',
      started_at: 1_700_000_000_000,
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'ran',
      duration_us: 30,
      steps: [
        {
          index: 0,
          node_id: 'ls1',
          kind: 'read',
          label: 'Each item',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 10,
          output: [
            { [`v_col_${COL_TITLE.replaceAll('-', '_')}`]: 'Alpha', [`v_col_${COL_SCORE.replaceAll('-', '_')}`]: 1 },
            { [`v_col_${COL_TITLE.replaceAll('-', '_')}`]: 'Beta', [`v_col_${COL_SCORE.replaceAll('-', '_')}`]: 2 },
          ],
        },
        {
          index: 1,
          node_id: 'mi1',
          kind: 'read',
          label: 'Row',
          status: 'ok',
          started_offset_us: 10,
          duration_us: 5,
          output: { [`v_col_${COL_TITLE.replaceAll('-', '_')}`]: 'Header', [`v_col_${COL_SCORE.replaceAll('-', '_')}`]: 99 },
        },
        {
          index: 2,
          node_id: 'tx1',
          kind: 'transform',
          label: 'Uppercase',
          status: 'ok',
          started_offset_us: 15,
          duration_us: 15,
          output: ['ALPHA', 'BETA'],
        },
      ],
    }
    const lsGates = resolveTraceStepGates(
      colTrace.steps[0],
      colTrace,
      colGraph,
      tableValues,
    )
    const lsTitleGate = lsGates.outputs.find((g) => g.portId === `col_out:${COL_TITLE}`)
    expect(lsTitleGate?.hasValue).toBe(true)
    expect(lsTitleGate?.value).toEqual(['Alpha', 'Beta'])

    const txGates = resolveTraceStepGates(
      colTrace.steps[2],
      colTrace,
      colGraph,
      tableValues,
    )
    const txInputGate = txGates.inputs.find((g) => g.portId === 'input')
    expect(txInputGate?.hasValue).toBe(true)
    expect(txInputGate?.value).toEqual(['Alpha', 'Beta'])

    // Single-row record on a `value_source` / `map_input` with a `col_out:<uuid>` port
    const singleRowTxGates = resolveTraceStepGates(
      colTrace.steps[2],
      colTrace,
      {
        ...colGraph,
        edges: [
          colGraph.edges[0],
          {
            id: 'e_col_mi',
            kind: 'data',
            fromNodeId: 'mi1',
            fromPortId: `col_out:${COL_TITLE}`,
            toNodeId: 'tx1',
            toPortId: 'input',
          },
        ],
      },
      tableValues,
    )
    expect(singleRowTxGates.inputs[0]?.hasValue).toBe(true)
    expect(singleRowTxGates.inputs[0]?.value).toBe('Header')

    doc.free()
  })
})
