import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { type DocumentId, newColumnId, newDocumentId } from '@/lib/models/ids'
import { OFFLINE_REFERENCE, REDACTED_REFERENCE } from '@/lib/models/references'

/*
 * Requirements: FR-ACCESS-012, FR-ACCESS-014. A view's source preview leaves
 * out an entry the viewer cannot read; one hidden only because the device is
 * offline and knows nothing of it says it is not available offline instead.
 */

const access = vi.hoisted(() => ({
  /** How the local model sees each document a preview reads on its own. */
  visibility: new Map<string, { visible: boolean; request: boolean; offline: boolean }>(),
  /** Documents the local model denies under their parent. */
  deniedUnderParent: new Set<string>(),
  states: new Map<string, Uint8Array>(),
  connection: { networkOnline: false },
}))

vi.mock('@/lib/app/access.svelte', () => ({
  canReadReference: (id: string, parentId?: string) =>
    !parentId || !access.deniedUnderParent.has(id),
  ensureReferenceMetadata: () => {},
  referenceAccess: () => 'unknown',
  referenceVisible: (id: string) =>
    access.visibility.get(id) ?? { visible: false, request: false, offline: false },
}))

vi.mock('@/lib/app/connection.svelte', () => ({
  connectionState: access.connection,
}))

vi.mock('@/lib/api/documentSockets', () => ({
  readPageState: async (id: DocumentId) => {
    const state = access.states.get(id)
    if (!state) throw new Error('This page is not cached for offline use')
    return state
  },
}))

const { loadCanvasPreview, loadChecklistPreview, loadTablePreview } =
  await import('./viewPreviews')

function store(id: DocumentId, build: (document: WasmCrdtDocument) => void): void {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify({ checklist: 'array' }))
  build(document)
  access.states.set(id, document.encodeState())
  document.free()
}

describe('view source previews while offline', () => {
  beforeAll(async () => {
    await initWasm()
  })

  // FR-ACCESS-012
  it('shows a checklist entry unknown offline as not available offline, and leaves out an unreadable one', async () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const [readable, offline, unreadable] = [newDocumentId(), newDocumentId(), newDocumentId()]
    store(list, (document) =>
      document.setSection(
        'checklist',
        JSON.stringify(
          [readable, offline, unreadable].map(($ref) => ({
            $ref,
            properties: { label: 'title', done: 'done' },
          })),
        ),
      ),
    )
    store(readable, (document) => document.setProperty('title', JSON.stringify('Read')))
    access.visibility.set(readable, { visible: true, request: false, offline: false })
    access.visibility.set(offline, { visible: false, request: false, offline: true })
    access.visibility.set(unreadable, { visible: false, request: false, offline: false })
    access.deniedUnderParent.add(unreadable)

    const preview = await loadChecklistPreview(page, list)

    expect(preview.entries.map((entry) => [entry.id, entry.label])).toEqual([
      [readable, 'Read'],
      [offline, OFFLINE_REFERENCE],
    ])
    expect(preview.total).toBe(3)
  })

  // FR-ACCESS-014
  it('leaves out a checklist entry the local model denies under its list, not shown as not available offline', async () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const denied = newDocumentId()
    store(list, (document) =>
      document.setSection(
        'checklist',
        JSON.stringify([{ $ref: denied, properties: { label: 'title', done: 'done' } }]),
      ),
    )
    // Unknown on its own, which offline alone would read as not available
    // offline; under its list the local model denies it.
    access.visibility.set(denied, { visible: false, request: false, offline: true })
    access.deniedUnderParent.add(denied)

    const preview = await loadChecklistPreview(page, list)

    expect(preview.entries).toEqual([])
    expect(preview.total).toBe(1)
  })

  // FR-ACCESS-012
  it('shows a table cell unknown offline as not available offline, and an unreadable one empty', async () => {
    const [offline, unreadable] = [newDocumentId(), newDocumentId()]
    access.visibility.set(offline, { visible: false, request: false, offline: true })
    access.visibility.set(unreadable, { visible: false, request: false, offline: false })
    const column = newColumnId()

    const preview = await loadTablePreview({
      columns: [{ id: column, name: 'Owner', type: 'string' }],
      rows: [{ $ref: offline }, { $ref: unreadable }],
      cells: {
        [`${offline}|${column}`]: { $ref: offline, path: 'title' },
        [`${unreadable}|${column}`]: { $ref: unreadable, path: 'title' },
      },
    })

    expect(preview.rows).toEqual([[OFFLINE_REFERENCE], ['']])
    expect(preview.rows.flat()).not.toContain(REDACTED_REFERENCE)
  })
})

describe('canvas previews', () => {
  beforeAll(async () => {
    await initWasm()
  })

  // FR-CANVAS-190
  it('marks a block object by its block value, and nothing else', async () => {
    const [block, plain, broken] = [newDocumentId(), newDocumentId(), newDocumentId()]
    const at = (document: WasmCrdtDocument, x: number) => {
      document.setProperty('x', JSON.stringify({ type: 'float', value: x }))
      document.setProperty('y', JSON.stringify({ type: 'float', value: 0 }))
      document.setProperty('width', JSON.stringify({ type: 'float', value: 120 }))
      document.setProperty('height', JSON.stringify({ type: 'float', value: 80 }))
    }
    store(block, (document) => {
      at(document, 0)
      document.setProperty('shape', JSON.stringify({ type: 'string', value: 'block' }))
      document.setProperty('block', JSON.stringify({ type: 'view', view: null }))
    })
    store(plain, (document) => at(document, 200))
    store(broken, (document) => {
      at(document, 400)
      document.setProperty('block', JSON.stringify({ type: 'image' }))
    })
    for (const id of [block, plain, broken]) {
      access.visibility.set(id, { visible: true, request: false, offline: false })
    }

    const preview = await loadCanvasPreview({
      objects: [{ $ref: block }, { $ref: plain }, { $ref: broken }],
    })

    expect(preview.shapes.map((shape) => [shape.id, shape.block])).toEqual([
      [block, 'view'],
      [plain, null],
      [broken, null],
    ])
  })
})
