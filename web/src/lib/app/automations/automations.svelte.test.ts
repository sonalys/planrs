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
import type { AutomationServerStatus } from '@/lib/models/automations/automations'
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
  showAutomations,
} from './automations.svelte'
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
})
