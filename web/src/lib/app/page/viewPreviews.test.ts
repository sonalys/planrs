import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import {
  type DocumentId,
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  userId,
} from '@/lib/models/ids'
import { OFFLINE_REFERENCE, REDACTED_REFERENCE } from '@/lib/models/page/references'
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

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: { hydratedDocuments: {} },
  canReadReference: (id: string, parentId?: string) =>
    !parentId || !access.deniedUnderParent.has(id),
  ensureReferenceMetadata: () => {},
  referenceAccess: () => 'unknown',
  referenceVisible: (id: string) =>
    access.visibility.get(id) ?? { visible: false, request: false, offline: false },
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  connectionState: access.connection,
}))

vi.mock('@/lib/api/documentSockets', () => ({
  readPageState: async (id: DocumentId) => {
    const state = access.states.get(id)
    if (!state) throw new Error('This page is not cached for offline use')
    return state
  },
}))

const { documentsState } = await import('@/lib/app/core/documents.svelte')
const { registerCoreLifecycle } = await import('@/lib/app/core/lifecycle')
const { membersState } = await import('@/lib/app/workspace/members.svelte')
const {
  blockCountLabel,
  blockKindLabel,
  loadCanvasPreview,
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

  // FR-ACCESS-012, FR-ACCESS-014, FR-SECTION-133
  it('shows a table reference cell unknown offline as not available offline, and an unreadable one empty', async () => {
    const [offline, unreadable] = [newDocumentId(), newDocumentId()]
    access.visibility.set(offline, { visible: false, request: false, offline: true })
    access.visibility.set(unreadable, { visible: false, request: false, offline: false })
    const column = newColumnId()
    const [row1, row2] = [newRowId(), newRowId()]

    const preview = await loadTablePreview([
      {
        id: column,
        type: 'column',
        parent: 'tb',
        name: 'Owner',
        columnType: 'reference',
      },
      {
        id: row1,
        type: 'row',
        parent: 'tb',
        [column]: { type: 'reference', value: { $ref: offline } },
      },
      {
        id: row2,
        type: 'row',
        parent: 'tb',
        [column]: { type: 'reference', value: { $ref: unreadable } },
      },
    ])

    expect(preview.rows).toEqual([[OFFLINE_REFERENCE], ['']])
    expect(preview.rows.flat()).not.toContain(REDACTED_REFERENCE)
  })
})

/*
 * Requirements: FR-SECTION-133, FR-TABLE-100, FR-TABLE-107, FR-AUTO-098. A
 * table whose columns and rows are blocks of its page (DR-0060) previews
 * synchronously from `inside` with zero per-row reads and ignores foreign
 * child blocks.
 */
describe('previews of a table whose columns and rows are blocks of its page', () => {
  // FR-SECTION-133, FR-TABLE-100, FR-TABLE-107, FR-AUTO-098
  it('reads columns, rows, cell text, counts, and ignores foreign blocks without network reads', async () => {
    const [title, owner] = [newColumnId(), newColumnId()]
    const [row1, row2, row3] = [newRowId(), newRowId(), newRowId()]

    const preview = await loadTablePreview(
      [
        {
          id: title,
          type: 'column',
          parent: 'tb',
          name: 'Name',
          columnType: 'string',
        },
        {
          id: owner,
          type: 'column',
          parent: 'tb',
          name: 'Owner',
          columnType: 'string',
        },
        // Foreign child block: ignored per DR-0067.
        { id: 'foreign', type: 'text', parent: 'tb', value: 'skip' },
        {
          id: row1,
          type: 'row',
          parent: 'tb',
          [title]: { type: 'string', value: 'Write spec' },
          [owner]: { type: 'string', value: 'Ana' },
        },
        {
          id: row2,
          type: 'row',
          parent: 'tb',
          [title]: { type: 'string', value: 'Ship code' },
        },
        {
          id: row3,
          type: 'row',
          parent: 'tb',
          [title]: { type: 'string', value: 'Hidden by limit' },
        },
      ],
      { entries: 50, rows: 2, columns: 8 },
    )

    expect(preview.columns).toEqual(['Name', 'Owner'])
    expect(preview.columnIds).toEqual([title, owner])
    expect(preview.rowIds).toEqual([row1, row2])
    expect(preview.totalColumns).toBe(2)
    expect(preview.totalRows).toBe(3)
    expect(preview.rows).toEqual([
      ['Write spec', 'Ana'],
      ['Ship code', ''],
    ])
  })

  // FR-SECTION-133, FR-TABLE-104, FR-ACCESS-012, FR-ACCESS-014
  it('shows readable reference titles and known user display names, never leaking unreadable titles or raw user UUIDs', async () => {
    const [readable, unreadable, offline] = [
      newDocumentId(),
      newDocumentId(),
      newDocumentId(),
    ]
    const [knownUser, usernameOnlyUser, unknownUser] = [
      userId('0190a000-0000-7000-8000-000000000101'),
      userId('0190a000-0000-7000-8000-000000000102'),
      userId('0190a000-0000-7000-8000-000000000103'),
    ]
    access.visibility.set(readable, { visible: true, request: false, offline: false })
    access.visibility.set(unreadable, { visible: false, request: false, offline: false })
    access.visibility.set(offline, { visible: false, request: false, offline: true })
    documentsState.pageTitles = {
      [readable]: 'Release checklist',
      [unreadable]: 'Secret roadmap',
    }
    membersState.userDirectory = [
      {
        id: knownUser,
        username: 'ada',
        first_name: 'Ada',
        last_name: 'Lovelace',
        avatar_url: null,
      },
      {
        id: usernameOnlyUser,
        username: 'grace',
        first_name: null,
        last_name: null,
        avatar_url: null,
      },
    ]

    const restoreLifecycle = registerCoreLifecycle({
      getUserDirectory: () => membersState.userDirectory,
    })

    try {
      const [refCol, userCol] = [newColumnId(), newColumnId()]
      const [r1, r2, r3] = [newRowId(), newRowId(), newRowId()]

      const preview = await loadTablePreview([
        { id: refCol, type: 'column', parent: 'tb', name: 'Page', columnType: 'reference' },
        { id: userCol, type: 'column', parent: 'tb', name: 'Owner', columnType: 'user' },
        {
          id: r1,
          type: 'row',
          parent: 'tb',
          [refCol]: { type: 'reference', value: { $ref: readable } },
          [userCol]: { type: 'user', value: { $user: knownUser } },
        },
        {
          id: r2,
          type: 'row',
          parent: 'tb',
          [refCol]: { type: 'reference', value: { $ref: unreadable } },
          [userCol]: { type: 'user', value: { $user: usernameOnlyUser } },
        },
        {
          id: r3,
          type: 'row',
          parent: 'tb',
          [refCol]: { type: 'reference', value: { $ref: offline } },
          [userCol]: { type: 'user', value: { $user: unknownUser } },
        },
      ])

      expect(preview.rows).toEqual([
        ['Release checklist', 'Ada Lovelace'],
        ['', 'grace'],
        [OFFLINE_REFERENCE, ''],
      ])
      expect(preview.rows.flat().join(' ')).not.toContain('Secret roadmap')
      expect(preview.rows.flat().join(' ')).not.toContain(unknownUser)
    } finally {
      restoreLifecycle()
      documentsState.pageTitles = {}
      membersState.userDirectory = []
    }
  })
})

/*
 * Requirements: FR-SECTION-117, FR-ACCESS-012, FR-ACCESS-014. A checklist
 * whose entries are blocks of its page (DR-0060) previews them as the page
 * holds them; an entry stored pointing at a page shows its own label and
 * tick, and the page is not read (FR-CHECK-092).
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
      entry('e1', { checked: true, label: '  Buy milk  ' }),
      entry('e2', { label: 'Call Ana', indent: 1 }),
      // Not an entry: neither shown nor counted.
      { id: 'x', type: 'text', parent: 'list' },
      entry('e3', { checked: false }),
      entry('e4', { label: '<b>Four</b>', checked: 'yes' }),
      entry('e5', { label: 'Five' }),
    ])

    expect(preview.entries).toEqual([
      { id: 'e1', label: 'Buy milk', done: true },
      { id: 'e2', label: 'Call Ana', done: false },
      { id: 'e3', label: '', done: false },
      { id: 'e4', label: '<b>Four</b>', done: false },
    ])
    expect(preview.total).toBe(5)
    expect(await loadEntryChecklistPreview([])).toEqual({ entries: [], total: 0 })
  })

  // FR-SECTION-117, FR-CHECK-092
  it('shows an entry stored pointing at a page with its own label and tick', async () => {
    const pointed = newDocumentId()
    store(pointed, (document) => {
      document.setProperty('title', JSON.stringify('<p>Ship it</p>'))
    })
    access.visibility.set(pointed, { visible: true, request: false, offline: false })
    const page = { $ref: pointed, label: 'title', done: 'done' }

    const preview = await loadEntryChecklistPreview([
      entry('e1', { label: 'Its own label', checked: false, page }),
      entry('e2', { checked: true, page }),
    ])

    expect(preview.entries).toEqual([
      { id: 'e1', label: 'Its own label', done: false },
      { id: 'e2', label: '', done: true },
    ])
  })
})

describe('canvas previews', () => {
  beforeAll(async () => {
    await initWasm()
  })

  // FR-CANVAS-190, FR-CANVAS-234
  it('marks a block object by its block value and reads directly from child blocks without per-object document fetches', async () => {
    const [block, plain, broken] = [
      newCanvasObjectId(),
      newCanvasObjectId(),
      newCanvasObjectId(),
    ]
    const linkedPage = newDocumentId()
    store(linkedPage, (document) => {
      document.setProperty('title', JSON.stringify('Linked target'))
    })
    access.visibility.set(linkedPage, {
      visible: true,
      request: false,
      offline: false,
    })
    const box = (x: number) => ({
      x: { type: 'float', value: x },
      y: { type: 'float', value: 0 },
      width: { type: 'float', value: 120 },
      height: { type: 'float', value: 80 },
    })

    const preview = await loadCanvasPreview([
      {
        id: block,
        type: 'canvas_object',
        parent: 'cv1',
        ...box(0),
        shape: { type: 'string', value: 'block' },
        block: { type: 'view', view: null },
      },
      {
        id: plain,
        type: 'canvas_object',
        parent: 'cv1',
        ...box(200),
        text: {
          type: 'reference',
          value: { $ref: linkedPage, property: 'title' },
        },
      },
      {
        id: broken,
        type: 'canvas_object',
        parent: 'cv1',
        ...box(400),
        block: { type: 'image' },
      },
      // Foreign non-canvas child is ignored.
      { id: 'foreign', type: 'text', parent: 'cv1', value: 'ignore' },
    ])

    expect(preview.total).toBe(3)
    expect(preview.shapes.map((shape) => [shape.id, shape.block])).toEqual([
      [block, 'view'],
      [plain, null],
      [broken, null],
    ])
    expect(preview.shapes[1]?.text).toBe('Linked target')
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
  it('previews a table, a canvas, and text holding anything', async () => {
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
        'map',
        'file',
        'math',
        'embed',
        'comments',
        'unknown_widget',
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
        if (block.type === 'table') {
          await loadTablePreview([
            {
              id: 'c1',
              type: 'column',
              parent: block.id,
              name: next(),
              columnType: next(),
            } as CoreBlock,
            {
              id: 'r1',
              type: 'row',
              parent: block.id,
              c1: next(),
            } as CoreBlock,
            {
              id: 'x1',
              type: next(),
              parent: block.id,
              value: next(),
            } as CoreBlock,
          ])
        }
        if (block.type === 'canvas') {
          await loadCanvasPreview([
            {
              id: object,
              type: 'canvas_object',
              parent: block.id,
              shape: next(),
              x: next(),
              y: next(),
              width: next(),
              height: next(),
              text: next(),
              block: next(),
            } as CoreBlock,
          ])
        }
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

  // DR-0099: blockKindLabel names all six rich opaque block types.
  it('returns labels for poll, map, file, math, embed, and comments blocks', () => {
    const expected: Array<[string, string]> = [
      ['poll', 'Poll'],
      ['map', 'Map'],
      ['file', 'File'],
      ['math', 'Math'],
      ['embed', 'Embed'],
      ['comments', 'Comments'],
    ]
    for (const [type, label] of expected) {
      expect(
        blockKindLabel({
          id: '0190a000-0000-7000-8000-000000000001' as never,
          type: type as never,
        }),
      ).toBe(label)
    }
  })
})
