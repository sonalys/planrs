// FR-AUTO-249: new automations always open in the visual flow editor in all
// builds (with no dev-only preview opt-in), while existing shape-2 flow
// automations open in `rules` and existing legacy shape-1 automations open in
// `draft`.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { writePageProperty } from '@/lib/api/pagePropertyWrites'
import {
  declarePage,
  initWasm,
  propertiesById,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentId } from '@/lib/models/ids'

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    pageCanWrite: true,
    pageSchemaBlocked: false,
  },
  requireLocalWrite: () => true,
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: { status: 'connected' },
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
}))

vi.mock('@/lib/app/page/pageDocument.svelte', () => ({
  pageDocumentState: pageDoc,
  refreshSnapshot: vi.fn(),
  sendPageUpdate: vi.fn(),
}))

vi.mock('./automationRunner', () => ({}))

vi.mock('./automationHandles', () => ({
  automationValuesFor: () => ({ values: {}, labels: {} }),
  tellAutomationValues: () => ({}),
}))

import { automationsState, showAutomations } from './automations.svelte'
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
            // biome-ignore lint/suspicious/noThenProperty: stored rule THEN list.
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
        // biome-ignore lint/suspicious/noThenProperty: legacy shape-1 THEN list.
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
})
