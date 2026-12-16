import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  readLabelRichText,
  WasmCrdtDocument,
  WasmYrsDoc,
} from '@/lib/api/wasm'
import { emitCrdtLocalUpdate } from '@/lib/collab/crdtBus'
import { newDocumentId } from '@/lib/models/ids'

const pages = vi.hoisted(() => {
  const state = {
    initial: new Uint8Array() as Uint8Array,
    sent: [] as Uint8Array[],
  }
  class FakeSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      _handlers: unknown,
    ) {}
    connect(): void {}
    close(): void {}
    waitForInitial(): Promise<Uint8Array> {
      return Promise.resolve(state.initial)
    }
    sendUpdate(update: Uint8Array): string {
      state.sent.push(update)
      return `key-${state.sent.length}`
    }
    sendAwareness(): void {}
    requestAwareness(): void {}
  }
  return { state, FakeSocket }
})

vi.mock('@/lib/api/socket', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/socket')>()),
  DocumentSocket: pages.FakeSocket,
}))

const {
  closeSelectedPage,
  connectDocument,
  pageDocumentState,
  sendPageUpdate,
} = await import('./pageDocument.svelte')

beforeAll(async () => {
  await initWasm()
})

afterEach(() => {
  closeSelectedPage()
  pages.state.sent = []
})

function pageWithShout(): Uint8Array {
  const page = new WasmCrdtDocument()
  page.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  page.addBlocks(
    JSON.stringify(
      ['e1', 'e2'].map((id) => ({
        block: { id, type: 'entry', label: id, checked: false, indent: 0 },
        parent: 'list',
      })),
    ),
  )
  page.setAutomation(
    'a1',
    JSON.stringify({
      name: 'Shout',
      enabled: true,
      context: {
        tasks: {
          kind: 'list',
          block: 'list',
          in_page: true,
          fields: {
            checked: { name: 'checked', type: 'boolean' },
            label: { name: 'label', type: 'string' },
          },
          source: {
            kind: 'checklist',
            label: 'Tasks',
            block: 'list',
            fields: { checked: 'checked', label: 'label' },
          },
        },
      },
      when: [{ kind: 'changed', handle: 'tasks.checked' }],
      if: [],
      then: [
        {
          kind: 'for_each',
          list: 'tasks',
          item: 'task',
          then: [
            {
              kind: 'set',
              handle: 'task.label',
              value: 'task.label.to_upper()',
            },
          ],
        },
      ],
    }),
  )
  page.takeAutomationRuns()
  page.takeLocalChanges()
  const state = page.encodeState()
  page.free()
  return state
}

describe('the order of the open page updates', () => {
  it('sends what an automation wrote after the editor change it builds on', async () => {
    pages.state.initial = pageWithShout()
    await connectDocument(newDocumentId())
    const crdt = pageDocumentState.crdt
    if (!crdt) throw new Error('the page was not opened')

    const labelBridge = crdt.createLabelBridge('e1')
    const labelEdit = labelBridge.replaceChildren(
      [],
      0,
      1,
      JSON.stringify([
        { type: 'p', content: [{ type: 'text', text: 'plan' }] },
      ]),
    )
    emitCrdtLocalUpdate(crdt, labelEdit, {
      origin: 'local',
      fromBridge: true,
    })
    labelBridge.free()

    const checkedUpdate = crdt.setBlockFields(
      'e1',
      JSON.stringify({ checked: true }),
    )
    sendPageUpdate(checkedUpdate)

    expect(JSON.parse(crdt.block('e1')).label).toContain('PLAN')
    expect(pages.state.sent).toHaveLength(2)
    const [first, second] = pages.state.sent
    expect([...(second ?? [])]).toEqual([...checkedUpdate])

    const fromEditor = new WasmCrdtDocument()
    fromEditor.loadSnapshot(pages.state.initial)
    fromEditor.applyUpdate(first ?? new Uint8Array())
    expect(readLabelRichText(fromEditor, 'e1')).toBe(
      '<rich-text v="1"><p>plan</p></rich-text>',
    )
    fromEditor.free()

    const server = WasmYrsDoc.fromState(pages.state.initial)
    for (const update of pages.state.sent) {
      server.applyUpdate(update)
      expect(server.hasMissingUpdates()).toBe(false)
    }
    const copy = new WasmCrdtDocument()
    copy.loadSnapshot(server.encodeState())
    expect(JSON.parse(copy.block('e1')).label).toContain('PLAN')
    expect(JSON.parse(copy.block('e2')).label).toContain('E2')
    copy.free()
    server.free()

    const reversed = WasmYrsDoc.fromState(pages.state.initial)
    reversed.applyUpdate(checkedUpdate)
    expect(reversed.hasMissingUpdates()).toBe(true)
    reversed.free()
  })
})
