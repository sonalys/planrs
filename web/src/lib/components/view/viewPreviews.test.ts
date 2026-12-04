import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { normalizePageBlock } from '@/lib/models/blockFields'
import { type DocumentId, newColumnId, newDocumentId } from '@/lib/models/ids'
import { OFFLINE_REFERENCE, REDACTED_REFERENCE } from '@/lib/models/references'
import type { CoreBlock } from '@/lib/models/types'
import { arbitraryJson, seededRandom } from '@/test/arbitraryJson'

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

const {
  blockCountLabel,
  blockKindLabel,
  loadCanvasPreview,
  loadChecklistPreview,
  loadEntryChecklistPreview,
  loadTablePreview,
  textPreviewLines,
} = await import('./viewPreviews')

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

  // DR-0067: an entry the list names twice is previewed once, at its first
  // place, as a canvas's objects are.
  it('previews an entry its list names twice once', async () => {
    const page = newDocumentId()
    const list = newDocumentId()
    const [first, second] = [newDocumentId(), newDocumentId()]
    const entry = ($ref: DocumentId) => ({ $ref, properties: { label: 'title', done: 'done' } })
    store(list, (document) =>
      document.setSection('checklist', JSON.stringify([entry(first), entry(second), entry(first)])),
    )
    for (const [id, title] of [
      [first, 'First'],
      [second, 'Second'],
    ] as const) {
      store(id, (document) => document.setProperty('title', JSON.stringify(title)))
      access.visibility.set(id, { visible: true, request: false, offline: false })
    }

    const preview = await loadChecklistPreview(page, list)

    expect(preview.entries.map((item) => [item.id, item.label])).toEqual([
      [first, 'First'],
      [second, 'Second'],
    ])
    expect(preview.total).toBe(2)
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

/*
 * Requirements: FR-AUTO-098, FR-AUTO-093. The value picker draws a table of
 * the open page from the values the page holds, as its "Now" reads them,
 * and reads only the documents it does not hold.
 */
describe('a table preview from values its caller holds', () => {
  // FR-AUTO-098
  it('draws a held row from what is held, an empty path as its title, and reads the rest', async () => {
    const [heldRow, other] = [newDocumentId(), newDocumentId()]
    access.visibility.set(other, { visible: false, request: false, offline: true })
    const [title, owner] = [newColumnId(), newColumnId()]
    const held = vi.fn((id: DocumentId) =>
      id === heldRow ? { title: 'Write spec', Owner: { type: 'string', value: 'Ana' } } : undefined,
    )

    const preview = await loadTablePreview(
      {
        columns: [
          { id: title, name: 'Name', type: 'string' },
          { id: owner, name: 'Owner', type: 'string' },
        ],
        rows: [{ $ref: heldRow }, { $ref: other }],
        cells: {
          [`${heldRow}|${title}`]: { $ref: heldRow, path: '' },
          [`${heldRow}|${owner}`]: { $ref: heldRow, path: 'Owner' },
          [`${other}|${title}`]: { $ref: other, path: 'title' },
        },
      },
      { entries: 50, rows: 50, columns: 8 },
      held,
    )

    expect(preview.rows).toEqual([
      ['Write spec', 'Ana'],
      [OFFLINE_REFERENCE, ''],
    ])
    expect(preview.rowIds).toEqual([heldRow, other])
    expect(held).toHaveBeenCalledWith(other)
  })
})

/*
 * Requirements: FR-SECTION-117, FR-ACCESS-012, FR-ACCESS-014. A checklist
 * whose entries are blocks of its page (DR-0060) previews them as the page
 * holds them; an entry that points at a page shows that page's label and
 * tick, judged by that page's own access.
 */
describe('previews of a checklist whose entries are blocks of its page', () => {
  beforeAll(async () => {
    await initWasm()
  })

  const entry = (id: string, fields: Record<string, unknown>) => ({
    id,
    type: 'entry',
    parent: 'list',
    ...fields,
  })

  // FR-SECTION-117
  it('shows the first entries in order with their label and tick, and counts them all', async () => {
    const preview = await loadEntryChecklistPreview([
      entry('e1', { checked: true, label: '<p>Buy <strong>milk</strong></p>' }),
      entry('e2', { label: 'Call Ana', indent: 1 }),
      // Not an entry: neither shown nor counted.
      { id: 'x', type: 'text', parent: 'list' },
      entry('e3', { checked: false }),
      entry('e4', { label: 'Four', checked: 'yes' }),
      entry('e5', { label: 'Five' }),
    ])

    expect(preview.entries).toEqual([
      { id: 'e1', label: 'Buy milk', done: true },
      { id: 'e2', label: 'Call Ana', done: false },
      { id: 'e3', label: '', done: false },
      { id: 'e4', label: 'Four', done: false },
    ])
    expect(preview.total).toBe(5)
    expect(await loadEntryChecklistPreview([])).toEqual({ entries: [], total: 0 })
  })

  // FR-SECTION-117
  it('shows the label and tick of the page an entry points at', async () => {
    const pointed = newDocumentId()
    store(pointed, (document) => {
      document.setProperty('title', JSON.stringify('<p>Ship it</p>'))
      document.setProperty('done', JSON.stringify({ type: 'boolean', value: true }))
    })
    access.visibility.set(pointed, { visible: true, request: false, offline: false })

    const preview = await loadEntryChecklistPreview([
      entry('e1', {
        label: 'Its own label',
        checked: false,
        page: { $ref: pointed, label: 'title', done: 'done' },
      }),
      // A page that is not a document id: the entry's own label and tick.
      entry('e2', { label: 'Own', checked: true, page: { $ref: 'nope' } }),
    ])

    expect(preview.entries).toEqual([
      { id: 'e1', label: 'Ship it', done: true },
      { id: 'e2', label: 'Own', done: true },
    ])
  })

  // FR-ACCESS-012, FR-ACCESS-014
  it('says a page unknown offline is not available offline, and leaves out one the viewer cannot read', async () => {
    const [offline, uncached, hidden] = [newDocumentId(), newDocumentId(), newDocumentId()]
    access.visibility.set(offline, { visible: false, request: false, offline: true })
    // Readable, but the device holds no copy of it while offline.
    access.visibility.set(uncached, { visible: true, request: false, offline: false })
    access.visibility.set(hidden, { visible: false, request: false, offline: false })
    const points = (id: string, at: DocumentId) =>
      entry(id, { label: 'Own', page: { $ref: at, label: 'title', done: 'done' } })

    access.connection.networkOnline = false
    const preview = await loadEntryChecklistPreview([
      points('e1', offline),
      points('e2', uncached),
      points('e3', hidden),
      entry('e4', { label: 'Plain', checked: true }),
    ])

    expect(preview.entries).toEqual([
      { id: 'e1', label: OFFLINE_REFERENCE, done: false },
      { id: 'e2', label: OFFLINE_REFERENCE, done: false },
      { id: 'e4', label: 'Plain', done: true },
    ])
    expect(preview.entries.map(({ label }) => label)).not.toContain(
      REDACTED_REFERENCE,
    )
    expect(preview.total).toBe(4)

    // Online, a readable page that could not be read is left out.
    const unread = newDocumentId()
    access.visibility.set(unread, { visible: true, request: false, offline: false })
    access.connection.networkOnline = true
    try {
      const online = await loadEntryChecklistPreview([
        points('e2', unread),
      ])
      expect(online.entries).toEqual([])
      expect(online.total).toBe(1)
    } finally {
      access.connection.networkOnline = false
    }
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

/*
 * DR-0067, FR-SECTION-117, FR-SECTION-120: a view's preview of a page whose
 * blocks, entries, and the pages they name hold any plain value a writer
 * may store reads without throwing.
 */
describe('previews of blocks holding arbitrary values', () => {
  beforeAll(async () => {
    await initWasm()
  })

  /** How many arbitrary property values the core took. */
  let stored = 0

  /** A document whose properties hold arbitrary values. */
  function storeArbitrary(id: DocumentId, next: () => unknown): void {
    store(id, (document) => {
      for (const name of [
        'title',
        'done',
        'x',
        'y',
        'width',
        'height',
        'shape',
        'text',
        'block',
      ]) {
        try {
          document.setProperty(name, JSON.stringify(next()))
          stored += 1
        } catch {
          // The core may refuse a value as a property; this test is of reads.
        }
      }
    })
    access.visibility.set(id, { visible: true, request: false, offline: false })
  }

  // FR-SECTION-117, FR-CHECK-073 (DR-0067)
  it('previews a checklist whose entries and pointed pages hold anything', async () => {
    const random = seededRandom(0x5eed0117)
    const pointed = newDocumentId()
    const next = () => arbitraryJson(random, { texts: [pointed] })
    for (let round = 0; round < 80; round += 1) {
      storeArbitrary(pointed, next)
      access.connection.networkOnline = random() < 0.5
      const entries: CoreBlock[] = Array.from({ length: 6 }, (_, index) => {
        const fields = next()
        return {
          ...(fields !== null &&
          typeof fields === 'object' &&
          !Array.isArray(fields)
            ? fields
            : {}),
          checked: next(),
          label: next(),
          indent: next(),
          page:
            index % 2 === 0
              ? { $ref: pointed, label: next(), done: next() }
              : next(),
          id: `e${index}`,
          type: index === 5 ? next() : 'entry',
          parent: 'list',
        } as CoreBlock
      })

      const preview = await loadEntryChecklistPreview(entries)

      expect(preview.total).toBe(
        entries.filter((entry) => entry.type === 'entry').length,
      )
      for (const entry of preview.entries) {
        expect(typeof entry.label).toBe('string')
        expect(typeof entry.done).toBe('boolean')
      }
    }
    access.connection.networkOnline = false
    // The pointed pages held arbitrary values: the reads were of them.
    expect(stored).toBeGreaterThan(400)
  })

  // FR-SECTION-078, FR-SECTION-120 (DR-0067)
  it('previews a list document, a table, a canvas, and text holding anything', async () => {
    const random = seededRandom(0x5eed0120)
    const [list, entry, object] = [
      newDocumentId(),
      newDocumentId(),
      newDocumentId(),
    ]
    const next = () => arbitraryJson(random, { texts: [list, entry, object] })
    for (let round = 0; round < 40; round += 1) {
      storeArbitrary(entry, next)
      storeArbitrary(object, next)
      store(list, (document) => {
        try {
          document.setSection(
            'checklist',
            JSON.stringify([
              { $ref: entry, properties: next() },
              next(),
              next(),
            ]),
          )
        } catch {
          document.setSection('checklist', JSON.stringify([{ $ref: entry }]))
        }
      })
      const checklist = await loadChecklistPreview(newDocumentId(), list)
      for (const shown of checklist.entries)
        expect(typeof shown.label).toBe('string')

      for (const type of [
        'text',
        'heading',
        'checklist',
        'table',
        'canvas',
        'view',
        'image',
        'link',
        'poll',
      ]) {
        const block = normalizePageBlock({
          id: 'b1',
          type,
          value: next(),
          level: next(),
          table:
            random() < 0.5
              ? next()
              : {
                  columns: [{ id: 'c1', name: next() }, next()],
                  rows: [{ $ref: entry }, next()],
                  cells: {
                    [`${entry}|c1`]: { $ref: entry, path: next() },
                    x: next(),
                  },
                },
          canvas:
            random() < 0.5
              ? next()
              : { objects: [{ $ref: object }, next()], height: next() },
          checklist: next(),
          view: next(),
          image: next(),
          link: next(),
        })
        if (!block) throw new Error('a block with an id is a block')
        expect(typeof blockKindLabel(block)).toBe('string')
        expect(typeof blockCountLabel(block, random() < 0.5 ? null : 3)).toBe(
          'string',
        )
        if (block.type === 'table' && block.table)
          await loadTablePreview(block.table)
        if (block.type === 'canvas' && block.canvas)
          await loadCanvasPreview(block.canvas)
        const value = next()
        expect(
          Array.isArray(
            textPreviewLines(
              typeof value === 'string' ? value : (block.value ?? ''),
            ),
          ),
        ).toBe(true)
      }
    }
  })
})
