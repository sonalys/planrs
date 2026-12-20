import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  initWasm,
  propertiesById,
  recordAutomationTrace,
  takeAutomationTracesChanged,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type AutomationServerStatus,
  scheduleDstShiftNotice,
  scheduleProblem,
  scheduleTrigger,
} from '@/lib/models/automations/automations'
import type { DocumentId } from '@/lib/models/ids'

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    pageCanWrite: true,
    pageSchemaBlocked: false,
  },
  requireLocalWrite: () => true,
}))

const documentAutomationsMock = vi.hoisted(() =>
  vi.fn(async (): Promise<AutomationServerStatus[]> => []),
)

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: {
    status: 'connected',
    connectionOnline: false,
    networkOnline: false,
  },
  workspace: {
    documentAutomations: documentAutomationsMock,
  },
}))

vi.mock('@/lib/app/core/notices.svelte', () => ({
  noticesState: { editorError: null },
}))

vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: { selectedId: null as DocumentId | null },
  pushCurrentRoute: vi.fn(),
}))

const pageDoc = vi.hoisted(() => ({
  crdt: null as WasmCrdtDocument | null,
  socket: null as object | null,
  snapshot: null as object | null,
  tracesVersion: 0,
}))

vi.mock('@/lib/app/page/pageDocument.svelte', () => ({
  pageDocumentState: pageDoc,
  refreshSnapshot: vi.fn(),
  sendPageUpdate: vi.fn(),
}))

vi.mock('./automationRunner', () => ({}))

const automationValuesForMock = vi.hoisted(() =>
  vi.fn(() => ({ handles: {}, labels: {}, checked: [], unloaded: [] })),
)
const tellAutomationValuesMock = vi.hoisted(() =>
  vi.fn((..._args: unknown[]) => ({})),
)

vi.mock('./automationHandles', () => ({
  automationValuesFor: automationValuesForMock,
  tellAutomationValues: tellAutomationValuesMock,
}))

import {
  anyPageAutomationErrored,
  automationsState,
  loadServerStatus,
  pageAutomations,
  pageAutomationTraces,
  pageAutomationTraceSummary,
  reportForRules,
  showAutomations,
} from './automations.svelte'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import { graphProblems } from '@/lib/models/automations/flowDiagnostics'
import type { FlowGraph } from '@/lib/models/automations/flowTypes'
import { routingState } from '@/lib/app/core/routing.svelte'

const PAGE_ID = '0190a000-0000-7000-8000-000000000249' as DocumentId

describe('automations default visual flow routing (FR-AUTO-249)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  beforeEach(() => {
    const crdt = new WasmCrdtDocument()
    declarePage(crdt, PAGE_ID)
    pageDoc.crdt = crdt
    pageDoc.socket = {}
    routingState.selectedId = PAGE_ID
    showAutomations(null)
  })

  it('opens new automations directly in the visual flow editor without any preview flag', () => {
    showAutomations({ view: 'new' })

    expect(automationsState.creating).toBe(true)
    expect(automationsState.rules).not.toBeNull()
    expect(automationsState.draft).toBeNull()
  })

  it('opens stored shape-2 automations in flow mode and legacy shape-1 automations in legacy mode', () => {
    const crdt = pageDoc.crdt
    if (!crdt) throw new Error('expected CRDT document')

    writePageProperty(crdt, PAGE_ID, 'Note', {
      type: 'string',
      value: 'Initial',
    })
    const noteId = propertiesById(crdt).find((p) => p.name === 'Note')?.id
    if (!noteId) throw new Error('expected Note property')

    crdt.setAutomation(
      'flow-1',
      JSON.stringify({
        name: 'Flow rule',
        enabled: true,
        rules: [
          {
            on: '<expression v="1">every(time.day)</expression>',
            if: [],
            then: [
              {
                kind: 'set',
                target: { value: { doc: PAGE_ID, property: noteId } },
                value: '<expression v="1">&quot;Updated&quot;</expression>',
              },
            ],
          },
        ],
      }),
    )
    crdt.setAutomation(
      'legacy-1',
      JSON.stringify({
        name: 'Legacy rule',
        enabled: true,
        context: {
          status: { kind: 'property', name: 'Status', type: 'string' },
          note: { kind: 'property', name: 'Note', type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'status' }],
        if: [],
        then: [{ kind: 'set', handle: 'note', value: '"Updated"' }],
      }),
    )

    showAutomations({ view: 'edit', id: 'flow-1' })
    expect(automationsState.creating).toBe(false)
    expect(automationsState.rules?.id).toBe('flow-1')
    expect(automationsState.draft).toBeNull()

    showAutomations({ view: 'edit', id: 'legacy-1' })
    expect(automationsState.creating).toBe(false)
    expect(automationsState.draft?.id).toBe('legacy-1')
    expect(automationsState.rules).toBeNull()
  })
  it('projects CRDT trace summaries onto pageAutomations and isolates trace-only remote updates (FR-AUTO-284, FR-AUTO-287, NFR-AUTO-004)', () => {
    const crdt = pageDoc.crdt
    if (!crdt) throw new Error('expected CRDT document')

    writePageProperty(crdt, PAGE_ID, 'Note', {
      type: 'string',
      value: 'Initial',
    })
    const noteId = propertiesById(crdt).find((p) => p.name === 'Note')?.id
    if (!noteId) throw new Error('expected Note property')

    crdt.setAutomation(
      'auto-1',
      JSON.stringify({
        name: 'Tracked rule',
        enabled: true,
        rules: [
          {
            on: '<expression v="1">every(time.day)</expression>',
            if: [],
            then: [
              {
                kind: 'set',
                target: { value: { doc: PAGE_ID, property: noteId } },
                value: '<expression v="1">&quot;Updated&quot;</expression>',
              },
            ],
          },
        ],
      }),
    )
    expect(anyPageAutomationErrored()).toBe(false)
    expect(pageAutomationTraceSummary('auto-1')).toEqual({
      automation_id: 'auto-1',
      last_run_at: null,
      last_run_errored: false,
      last_status: null,
      last_error: null,
      traces: [],
    })
    const peer = new WasmCrdtDocument()
    peer.loadSnapshot(crdt.encodeState())
    takeAutomationTracesChanged(crdt)
    const remoteTraceUpdate = recordAutomationTrace(peer, 'auto-1', {
      v: 1,
      run_id: '0190a000-0000-7000-8000-000000009001',
      automation_id: 'auto-1',
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'failed',
      started_at: 1_760_000_000_000,
      duration_us: 420,
      error: 'Plugin timeout',
      steps: [],
    })
    expect(crdt.mergeTrustedUpdate(remoteTraceUpdate)).toBe(false)
    expect(takeAutomationTracesChanged(crdt)).toBe(true)
    expect(takeAutomationTracesChanged(crdt)).toBe(false)
    pageDoc.tracesVersion += 1

    expect(anyPageAutomationErrored()).toBe(true)
    expect(pageAutomationTraces()['auto-1']?.last_run_errored).toBe(true)
    expect(pageAutomationTraceSummary('auto-1')).toMatchObject({
      automation_id: 'auto-1',
      last_run_at: 1_760_000_000_000,
      last_run_errored: true,
      last_status: 'failed',
      last_error: 'Plugin timeout',
    })

    const listed = pageAutomations().find((entry) => entry.id === 'auto-1')
    expect(listed?.lastRunAt).toBe(1_760_000_000_000)
    expect(listed?.lastRunErrored).toBe(true)
    expect(listed?.lastStatus).toBe('failed')
    expect(listed?.lastError).toBe('Plugin timeout')
    expect(listed?.traces).toHaveLength(1)
    const recoveryUpdate = recordAutomationTrace(peer, 'auto-1', {
      v: 1,
      run_id: '0190a000-0000-7000-8000-000000009002',
      automation_id: 'auto-1',
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'ran',
      started_at: 1_760_000_060_000,
      duration_us: 110,
      steps: [],
    })
    expect(crdt.mergeTrustedUpdate(recoveryUpdate)).toBe(false)
    expect(takeAutomationTracesChanged(crdt)).toBe(true)
    pageDoc.tracesVersion += 1

    expect(anyPageAutomationErrored()).toBe(false)
    expect(pageAutomationTraceSummary('auto-1')).toMatchObject({
      last_run_at: 1_760_000_060_000,
      last_run_errored: false,
      last_status: 'ran',
      last_error: null,
    })
    expect(pageAutomationTraceSummary('auto-1').traces).toHaveLength(2)
  })
  it('loads cached automation server statuses offline via workspace.documentAutomations', async () => {
    documentAutomationsMock.mockResolvedValueOnce([
      {
        automation: 'auto-offline',
        every_minutes: 30,
        next_run_at: '2026-12-13T18:00:00Z',
        schedule_error: null,
        anchor_at: null,
        last_run_at: null,
        last_result: null,
        plugin_triggers: [],
      },
    ])

    await loadServerStatus()

    expect(documentAutomationsMock).toHaveBeenCalledWith(PAGE_ID)
    expect(automationsState.serverStatus['auto-offline']).toMatchObject({
      automation: 'auto-offline',
      every_minutes: 30,
      next_run_at: '2026-12-13T18:00:00Z',
    })
  })

  it('computes automationValuesFor once per automation in pageAutomations and reuses it across report and labels', () => {
    const crdt = pageDoc.crdt
    expect(crdt).not.toBeNull()
    if (!crdt) return
    for (let i = 1; i <= 4; i += 1) {
      writePageProperty(crdt, PAGE_ID, `Note${i}`, {
        type: 'string',
        value: 'initial',
      })
    }
    const props = propertiesById(crdt)
    for (let i = 1; i <= 4; i += 1) {
      const noteId = props.find((p) => p.name === `Note${i}`)?.id
      expect(noteId).toBeDefined()
      if (!noteId) return
      crdt.setAutomation(
        `auto-perf-${i}`,
        JSON.stringify({
          name: `Auto ${i}`,
          enabled: true,
          rules: [
            {
              on: '<expression v="1">every(time.day)</expression>',
              if: [],
              then: [
                {
                  kind: 'set',
                  target: { value: { doc: PAGE_ID, property: noteId } },
                  value: `<expression v="1">&quot;v${i}&quot;</expression>`,
                },
              ],
            },
          ],
        }),
      )
    }

    automationValuesForMock.mockClear()
    tellAutomationValuesMock.mockClear()
    const list = pageAutomations()
    expect(list).toHaveLength(4)
    expect(automationValuesForMock).toHaveBeenCalledTimes(4)
    expect(tellAutomationValuesMock).toHaveBeenCalledTimes(1)
    const passedResolved = tellAutomationValuesMock.mock.calls[0]?.[2] as
      | unknown[]
      | undefined
    expect(passedResolved).toHaveLength(4)
    for (let i = 0; i < 4; i += 1) {
      expect(passedResolved?.[i]).toBe(
        automationValuesForMock.mock.results[i]?.value,
      )
    }
  })

  it('normalizes WASM cron header errors in reportForRules to match graphProblems so client and WASM deduplicate', () => {
    const crdt = pageDoc.crdt
    expect(crdt).not.toBeNull()
    if (!crdt) return
    writePageProperty(crdt, PAGE_ID, 'Out', { type: 'integer', value: 0 })
    const outId = propertiesById(crdt).find((p) => p.name === 'Out')?.id
    expect(outId).toBeDefined()
    if (!outId) return

    const graph: FlowGraph = {
      id: 'auto-cron-dedup',
      name: 'Invalid cron dedup',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'schedule',
              schedule: {
                kind: 'schedule',
                mode: 'cron',
                cron: '0 0 30 2 *',
                time_zone: 'UTC',
              },
            },
          ],
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 240, y: 0 },
          target: { doc: PAGE_ID, property: outId },
          value: { kind: 'literal', valueType: 'integer', value: 1 },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }

    const draft = compileFlowToRules(graph)
    const clientProbs = graphProblems(graph).filter((p) => p.nodeId === 'n1')
    const wasmProbs = reportForRules(draft).problems.filter(
      (p) => p.part === 'header',
    )
    expect(clientProbs).toHaveLength(1)
    expect(wasmProbs).toHaveLength(1)
    expect(wasmProbs[0]?.message).toBe(clientProbs[0]?.message)

    const mixedGraph: FlowGraph = {
      ...graph,
      id: 'auto-cron-plus-missing-fields',
      nodes: {
        ...graph.nodes,
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'schedule',
              schedule: {
                kind: 'schedule',
                mode: 'cron',
                cron: '0 0 30 2 *',
                time_zone: 'UTC',
              },
            },
            {
              kind: 'value_change',
              attrs: {
                doc: PAGE_ID,
                property: '0190a000-0000-7000-8000-000000009999',
              },
              event: 'changed',
              field: 'Fields',
            },
          ],
        },
      },
    }
    const mixedDraft = compileFlowToRules(mixedGraph)
    const mixedHeaderProbs = reportForRules(mixedDraft).problems.filter(
      (p) => p.part === 'header',
    )
    expect(mixedHeaderProbs.length).toBeGreaterThanOrEqual(2)
    expect(
      mixedHeaderProbs.some(
        (p) =>
          p.message ===
          'Schedule: cron day and month never match a valid calendar date',
      ),
    ).toBe(true)
    expect(
      mixedHeaderProbs.some((p) => !p.message.startsWith('Schedule:')),
    ).toBe(true)
  })

  it('normalizes flow action diagnostics and previews cron, monthly, and DST once schedules', async () => {
    const { previewSchedule, reportForRules } = await import(
      './automations.svelte'
    )
    const { compileFlowToRules } = await import(
      '@/lib/models/automations/flowCompile'
    )
    const { addNode, connectPorts, createEmptyFlowGraph, updateNode } =
      await import('@/lib/models/automations/flowGraphMutations')

    const crdt = pageDoc.crdt
    expect(crdt).not.toBeNull()
    if (!crdt) return
    writePageProperty(crdt, PAGE_ID, 'x', { type: 'integer', value: 1 })
    writePageProperty(crdt, PAGE_ID, 'out', { type: 'integer', value: 0 })
    const props = propertiesById(crdt)
    const xId = props.find((p) => p.name === 'x')?.id
    const outId = props.find((p) => p.name === 'out')?.id
    expect(xId).toBeDefined()
    expect(outId).toBeDefined()
    if (!xId || !outId) return

    const vKey = (id: string) =>
      `v_${PAGE_ID.replaceAll('-', '_')}_prop_${id.replaceAll('-', '_')}`
    const prevImpl = automationValuesForMock.getMockImplementation()
    automationValuesForMock.mockImplementation(() => ({
      handles: {
        [vKey(xId)]: { kind: 'property', name: 'x', type: 'integer' },
        [vKey(outId)]: { kind: 'property', name: 'out', type: 'integer' },
      },
      labels: {},
      checked: [],
      unloaded: [],
    }))
    try {
      let emptyGraph = createEmptyFlowGraph('auto-needs-action', 'rules')
      emptyGraph.name = 'NoAction'
      const trigId = Object.keys(emptyGraph.nodes)[0]
      emptyGraph = updateNode(emptyGraph, trigId, (nd) =>
        nd.kind === 'trigger'
          ? {
              ...nd,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: PAGE_ID, property: xId },
                  event: 'changed',
                },
              ],
            }
          : nd,
      )
      const emptyReport = reportForRules(compileFlowToRules(emptyGraph))
      expect(
        emptyReport.problems.some((p) => p.message === 'needs an action'),
      ).toBe(false)
      expect(
        emptyReport.problems.some(
          (p) =>
            p.nodeId === trigId &&
            p.message === 'Connect a trigger to at least one action',
        ),
      ).toBe(true)

      let branchGraph = emptyGraph
      const cond = addNode(branchGraph, 'condition')!
      branchGraph = updateNode(cond.graph, cond.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: PAGE_ID, property: xId },
                  },
                },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const notify = addNode(branchGraph, 'notify')!
      branchGraph = notify.graph
      const condTx = addNode(branchGraph, 'conditional')!
      branchGraph = condTx.graph
      const setOut = addNode(branchGraph, 'set')!
      branchGraph = updateNode(setOut.graph, setOut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: PAGE_ID, property: outId },
              value: { kind: 'empty' },
            }
          : nd,
      )
      branchGraph = connectPorts(branchGraph, trigId, 'out', cond.nodeId, 'gate')
      branchGraph = connectPorts(
        branchGraph,
        cond.nodeId,
        'out',
        notify.nodeId,
        'gate',
      )
      branchGraph = connectPorts(
        branchGraph,
        cond.nodeId,
        'else',
        condTx.nodeId,
        'gate',
      )
      branchGraph = connectPorts(
        branchGraph,
        condTx.nodeId,
        'then',
        setOut.nodeId,
        'gate',
      )
      branchGraph = connectPorts(
        branchGraph,
        condTx.nodeId,
        'out',
        setOut.nodeId,
        'value',
      )
      const branchReport = reportForRules(compileFlowToRules(branchGraph))
      expect(
        branchReport.problems.filter((p) => p.nodeId === cond.nodeId),
      ).toEqual([])
      expect(
        branchReport.problems.filter((p) => p.nodeId === setOut.nodeId),
      ).toEqual([])
      expect(
        branchReport.problems.some(
          (p) =>
            p.nodeId === notify.nodeId &&
            p.message.includes('notification title'),
        ),
      ).toBe(true)
      expect(
        branchReport.problems.some((p) => p.nodeId === condTx.nodeId),
      ).toBe(true)
    } finally {
      if (prevImpl) automationValuesForMock.mockImplementation(prevImpl)
      else
        automationValuesForMock.mockImplementation(() => ({
          handles: {},
          labels: {},
          checked: [],
          unloaded: [],
        }))
    }

    const cronPatterns = [
      '0 9 * * *',
      '0 9 * * 1-5',
      '0 9 L * *',
      '0 9 * * 1#2',
      '0 14 L * *',
    ]
    for (const cron of cronPatterns) {
      const block = {
        kind: 'schedule' as const,
        mode: 'cron' as const,
        cron,
        time_zone: 'UTC',
      }
      expect(scheduleProblem(block)).toBeNull()
      const preview = previewSchedule(scheduleTrigger(block))
      expect('next' in preview && preview.next.length).toBe(5)
    }

    const monthlyFirst = {
      kind: 'schedule' as const,
      mode: 'monthly' as const,
      day: '1',
      time: '09:00',
      time_zone: 'UTC',
    }
    expect(scheduleProblem(monthlyFirst)).toBeNull()
    const monthlyPreview = previewSchedule(scheduleTrigger(monthlyFirst))
    expect('next' in monthlyPreview && monthlyPreview.next.length).toBe(5)

    const dstOnce = {
      kind: 'schedule' as const,
      mode: 'once' as const,
      date: '2027-03-14',
      time: '02:30',
      time_zone: 'America/New_York',
    }
    expect(scheduleProblem(dstOnce)).toBeNull()
    const dstPreview = previewSchedule(scheduleTrigger(dstOnce))
    expect('next' in dstPreview ? dstPreview.next : []).toEqual([
      '2027-03-14T07:30:00.000Z',
    ])
    expect(
      scheduleDstShiftNotice(
        dstOnce,
        'next' in dstPreview ? dstPreview.next[0] : null,
      ),
    ).toBe(
      '02:30 does not exist on 2027-03-14 in America/New_York due to daylight saving time; runs at 03:30',
    )
    expect(
      scheduleDstShiftNotice(
        {
          kind: 'schedule',
          mode: 'once',
          date: '2027-03-14',
          time: '09:00',
          time_zone: 'America/New_York',
        },
        '2027-03-15T13:00:00.000Z',
      ),
    ).toBeNull()
    expect(
      scheduleDstShiftNotice(
        {
          kind: 'schedule',
          mode: 'once',
          date: '2027-03-14',
          time: '02:30',
          time_zone: 'Mars/Olympus',
        },
        '2027-03-14T07:30:00.000Z',
      ),
    ).toBeNull()
    expect(
      scheduleDstShiftNotice(dstOnce, '2027-03-15T07:30:00.000Z'),
    ).toBeNull()
    expect(
      scheduleDstShiftNotice(
        {
          kind: 'schedule',
          mode: 'once',
          date: '2027-03-14',
          time: '02:30',
          time_zone: 'Pacific/Kiritimati',
        },
        '2027-03-13T12:30:00.000Z',
      ),
    ).toBeNull()
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'cron',
        cron: '0 9 * * *',
        time_zone: '',
      }),
    ).toBe('needs a time zone')
  })
})
