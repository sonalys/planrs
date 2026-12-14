import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { pageBlockRoots } from '@/lib/collab/pageBlocks'
import { newDocumentId } from '@/lib/models/ids'
import {
  entryLabelElement,
  entryLabelReader,
  labelDocElement,
} from '@/lib/collab/entryLabels.svelte'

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

const { closeSelectedPage, connectDocument, pageDocumentState } = await import(
  './pageDocument.svelte'
)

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

function parks(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null
}

describe('the order of the open page updates', () => {
  it('sends what an automation wrote after the editor change it builds on', async () => {
    pages.state.initial = pageWithShout()
    await connectDocument(newDocumentId())
    const doc = pageDocumentState.collabDoc
    const crdt = pageDocumentState.crdt
    if (!doc || !crdt) throw new Error('the page was not opened')
    const editorUpdates: Uint8Array[] = []
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'editor') editorUpdates.push(update)
    })
    const merge = vi.spyOn(crdt, 'mergeLocalUpdate')
    doc.transact(() => {
      const { fields } = pageBlockRoots(doc)
      fields.set('e1|checked', true)
      const label = entryLabelElement(doc, 'e1')
      const inner = label ? labelDocElement(label) : null
      if (!inner) throw new Error('the entry has no label')
      inner.delete(0, inner.length)
      const paragraph = new Y.XmlElement('p')
      paragraph.insert(0, [new Y.XmlText('plan')])
      inner.insert(0, [paragraph])
    }, 'editor')
    const written = merge.mock.results[0]?.value as Uint8Array
    expect(written.length).toBeGreaterThan(0)
    expect(JSON.parse(crdt.block('e1')).label).toContain('PLAN')
    expect(pages.state.sent).toHaveLength(2)
    const [first, second] = pages.state.sent
    expect([...(second ?? [])]).toEqual([...written])
    const fromEditor = new Y.Doc()
    Y.applyUpdate(fromEditor, pages.state.initial)
    Y.applyUpdate(fromEditor, first ?? new Uint8Array())
    expect(entryLabelReader(fromEditor)('e1')).toBe('plan')
    expect(editorUpdates).toHaveLength(1)
    const server = new Y.Doc()
    Y.applyUpdate(server, pages.state.initial)
    for (const update of pages.state.sent) {
      Y.applyUpdate(server, update)
      expect(parks(server)).toBe(false)
    }
    const copy = new WasmCrdtDocument()
    copy.loadSnapshot(Y.encodeStateAsUpdate(server))
    expect(JSON.parse(copy.block('e1')).label).toContain('PLAN')
    expect(JSON.parse(copy.block('e2')).label).toContain('E2')
    copy.free()
    const reversed = new Y.Doc()
    Y.applyUpdate(reversed, pages.state.initial)
    Y.applyUpdate(reversed, written)
    expect(parks(reversed)).toBe(true)
  })
})
