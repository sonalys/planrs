import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { pageBlockRoots } from '@/lib/collab/pageBlocks'
import { newDocumentId } from '@/lib/models/ids'
import { entryLabelElement, entryLabelReader, labelDocElement } from '@/lib/collab/entryLabels.svelte'

/*
 * FR-SYNC-043, FR-AUTO-087 (DR-0066): a change the editor makes to the
 * page's blocks (an undo of a tick, for one) is merged into the page's copy,
 * where the automations it fires run; what they write builds on that change
 * and is sent after it: the server, which refuses an update whose
 * predecessors it lacks, receives the editor's update first.
 */

// The open page's subscription: it hands over the page's state and keeps
// what is sent to it, in order.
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

/** A page with a checklist of two entries and an automation the core runs. */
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
  // Each entry's label in capitals, whenever a tick changes: what it writes
  // in the label the editor changed builds on that change.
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
      // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
      then: [
        {
          kind: 'for_each',
          list: 'tasks',
          item: 'task',
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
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

/** Whether a Yjs copy holds an update it parked for missing predecessors. */
function parks(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null
}

describe('the order of the open page updates', () => {
  // FR-SYNC-043, FR-AUTO-087 (DR-0066)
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

    // The editor ticks and relabels an entry, as its undo of both would:
    // the label is its label in `text:labels` (DR-0068 (d)).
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

    // The copy ran the automation inside the merge and wrote its result.
    const written = merge.mock.results[0]?.value as Uint8Array
    expect(written.length).toBeGreaterThan(0)
    expect(JSON.parse(crdt.block('e1')).label).toContain('PLAN')
    // The editor's update first, then what the automation wrote.
    expect(pages.state.sent).toHaveLength(2)
    const [first, second] = pages.state.sent
    expect([...(second ?? [])]).toEqual([...written])
    const fromEditor = new Y.Doc()
    Y.applyUpdate(fromEditor, pages.state.initial)
    Y.applyUpdate(fromEditor, first ?? new Uint8Array())
    expect(entryLabelReader(fromEditor)('e1')).toBe('plan')
    expect(editorUpdates).toHaveLength(1)

    // A server copy fed what was sent, in order, never waits on an update
    // it lacks, and ends as the page.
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

    // Sent the other way round, what the automation wrote waits on the
    // editor's update it builds on.
    const reversed = new Y.Doc()
    Y.applyUpdate(reversed, pages.state.initial)
    Y.applyUpdate(reversed, written)
    expect(parks(reversed)).toBe(true)
  })
})
