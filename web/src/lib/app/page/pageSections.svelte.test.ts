import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  WasmCrdtDocument,
  WasmYrsDoc,
} from '@/lib/api/wasm'
import { onCrdtLocalUpdate } from '@/lib/collab/crdtBus'
import { newDocumentId, type SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { accessState } from '@/lib/app/core/access.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { pageDocumentState } from './pageDocument.svelte'
import {
  addSectionAfter,
  addSectionBefore,
  discardEmptySection,
  insertPageSection,
  movePageSectionsTo,
  pageImageBlobs,
  pageSectionIndex,
  pageSectionsState,
  pruneEmptyPageSections,
  removeSection,
  saveHeadingSection,
  savePageSection,
  saveSection,
} from './pageSections.svelte'
import { redundantEmptySectionIds } from '@/lib/editor/sectionContent'

vi.mock('./pageDocument.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pageDocument.svelte')>()),
  flushCollabUpdates: () => {},
  refreshSnapshot: () => {},
}))

beforeAll(() => initWasm())

afterEach(() => {
  routingState.selectedId = null
  pageDocumentState.crdt?.free()
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
  pageDocumentState.remoteSelections = {}
  pageDocumentState.snapshot = { ...pageDocumentState.snapshot, blocks: null }
})

describe('pageImageBlobs', () => {
  it('lists the blobs of page image blocks, file blocks, and canvas image objects', () => {
    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(
      JSON.stringify([
        { id: 'a', type: 'image', image: { blob: 'b-1' } },
        { id: 'b', type: 'text', value: '<p>b-2</p>' },
        { id: 'c', type: 'image', image: null },
        { id: 'd', type: 'image', image: { blob: 'b-3' } },
        {
          id: 'f',
          type: 'file',
          file: {
            blob: 'b-file',
            name: 'spec.pdf',
            mediaType: 'application/pdf',
            size: 100,
          },
        },
        { id: 'cv1', type: 'canvas' },
      ]),
    )
    doc.addBlocks(
      JSON.stringify([
        {
          parent: 'cv1',
          block: {
            id: 'o1',
            type: 'canvas_object',
            block: { type: 'image', image: { blob: 'b-4' } },
          },
        },
      ]),
    )
    pageDocumentState.crdt = doc
    pageDocumentState.snapshot = parseSnapshot(doc)

    expect([...pageImageBlobs()]).toEqual(['b-1', 'b-3', 'b-file', 'b-4'])
  })

  it('lists none without an open page', () => {
    expect(pageImageBlobs().size).toBe(0)
  })
})

const text = (id: string, value = id): PageSectionEntry => ({
  id: id as SectionId,
  type: 'text',
  value,
})

function openPage(blocks: PageSectionEntry[]): WasmCrdtDocument {
  const doc = new WasmCrdtDocument()
  doc.setPageBlocks(JSON.stringify(blocks))
  routingState.selectedId = newDocumentId()
  pageDocumentState.crdt = doc
  pageDocumentState.socket = {
    sendUpdate: vi.fn(),
  } as never
  pageDocumentState.snapshot = parseSnapshot(doc)
  return doc
}

function remoteInsertAtTop(
  doc: WasmCrdtDocument,
  block: PageSectionEntry,
): void {
  const other = new WasmCrdtDocument()
  other.loadSnapshot(doc.encodeState())
  const update = other.insertPageBlock(0, JSON.stringify(block))
  other.free()
  doc.applyUpdate(update)
}

const stored = (doc: WasmCrdtDocument) =>
  (parseSnapshot(doc).blocks ?? []) as unknown as PageSectionEntry[]

function stateVector(doc: WasmCrdtDocument): Uint8Array {
  const replica = WasmYrsDoc.fromState(doc.encodeState())
  const vector = replica.encodeStateVector()
  replica.free()
  return vector
}

describe('page block writes after a remote change', () => {
  it('saves the block it names, not the one at its old position', async () => {
    const doc = openPage([text('a'), text('b')])
    remoteInsertAtTop(doc, text('r'))
    expect(pageSectionIndex('b')).toBe(1)

    expect(await savePageSection(text('b', 'changed'))).toBe(true)
    expect(stored(doc)).toEqual([text('r'), text('a'), text('b', 'changed')])
  })

  it('removes the block it names, not the one at its old position', async () => {
    const doc = openPage([text('a'), text('b')])
    remoteInsertAtTop(doc, text('r'))

    await removeSection(text('b'))
    expect(stored(doc).map((block) => block.id)).toEqual(['r', 'a'])
  })

  it('inserts next to the block it names, and not at all once it is gone', async () => {
    const doc = openPage([text('a'), text('b')])
    remoteInsertAtTop(doc, text('r'))

    expect(await insertPageSection({ after: 'a' }, text('n'))).toBe(true)
    expect(stored(doc).map((block) => block.id)).toEqual(['r', 'a', 'n', 'b'])

    doc.removeBlock('r')
    const before = stateVector(doc)
    expect(await savePageSection(text('r', 'gone'))).toBe(false)
    expect(await insertPageSection({ before: 'r' }, text('m'))).toBe(false)
    expect(stateVector(doc)).toEqual(before)
  })
})

describe('dragging page blocks', () => {
  it('moves only the dragged blocks, in one transaction', async () => {
    const doc = openPage(['a', 'b', 'c', 'd', 'e'].map((id) => text(id)))
    const updates: Uint8Array[] = []
    const unsub = onCrdtLocalUpdate(doc, (update) => {
      updates.push(update)
    })

    expect(await movePageSectionsTo(['a', 'c'], 'd')).toBe(true)
    unsub()
    expect(updates).toHaveLength(1)
    expect(stored(doc).map((block) => block.id)).toEqual([
      'b',
      'd',
      'a',
      'c',
      'e',
    ])
  })

  it('keeps a canvas block height across reorder', async () => {
    const canvas: PageSectionEntry = {
      id: 'k' as SectionId,
      type: 'canvas',
      height: 560,
    }
    const doc = openPage([text('a'), canvas])

    expect(await movePageSectionsTo(['k'], null)).toBe(true)
    expect(stored(doc)).toEqual([canvas, text('a')])
    expect(readBlock(doc, 'k')).toEqual({
      id: 'k',
      type: 'canvas',
      height: 560,
    })
  })
})

describe('blocks holding values of another type', () => {
  it('shows them as zero values, ignores legacy canvas payloads, keeps an unknown type, and drops no block', () => {
    const blocks = [
      { id: 'h', type: 'heading', level: 'big', value: 7 },
      { id: 'c', type: 'canvas', canvas: { objects: 'none' }, height: -5 },
      { id: 'u', type: 'unknown_widget', question: 'Why?' },
      'no block',
      { id: 'n' },
    ] as unknown as PageSectionEntry[]
    pageDocumentState.snapshot = { ...pageDocumentState.snapshot, blocks }
    expect(pageSectionsState.pageSections).toEqual([
      { id: 'h', type: 'heading', value: '' },
      { id: 'c', type: 'canvas' },
      { id: 'u', type: 'unknown_widget', question: 'Why?' },
      { id: 'n', type: '' },
    ])
  })
  it('writes only the name an edit changes and keeps the stored rest', async () => {
    const raw = {
      id: 'h',
      type: 'heading',
      level: 'big',
      value: 'Old',
      color: 'red',
    } as unknown as PageSectionEntry
    const doc = openPage([raw])
    const shown = pageSectionsState.pageSections[0] as PageSectionEntry
    expect(await savePageSection({ ...shown, value: 'New' })).toBe(true)
    expect(readBlock(doc, 'h')).toEqual({
      id: 'h',
      type: 'heading',
      level: 'big',
      value: 'New',
      color: 'red',
    })
  })
})

describe('blurring an empty trailing block', () => {
  it('keeps an empty trailing text or heading block intact on saveSection / saveHeadingSection', async () => {
    const emptyText = text('empty-text', '')
    const emptyHeading: PageSectionEntry = {
      id: 'empty-heading' as SectionId,
      type: 'heading',
      level: 2,
      value: '',
    }
    accessState.pageCanWrite = true
    const doc = openPage([text('first', '<p>Keep</p>'), emptyText])
    saveSection(emptyText.id, '')
    await Promise.resolve()
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'empty-text',
    ])

    const headingDoc = openPage([text('first', '<p>Keep</p>'), emptyHeading])
    saveHeadingSection(emptyHeading.id, '')
    await Promise.resolve()
    expect(stored(headingDoc).map((block) => block.id)).toEqual([
      'first',
      'empty-heading',
    ])
  })
})

describe('automatic empty block pruning', () => {
  it('allows a single empty block anywhere while collapsing consecutive runs of multiple empty blocks', () => {
    const empty = (id: string) => text(id, '')
    const filled = (id: string) => text(id, `<p>${id}</p>`)
    const canvas: PageSectionEntry = { id: 'cv' as SectionId, type: 'canvas' }
    const isEmpty = (section: PageSectionEntry) =>
      section.type === 'text' && (section.value ?? '') === ''

    expect(redundantEmptySectionIds([empty('e1')], isEmpty)).toEqual([])
    expect(
      redundantEmptySectionIds([filled('a'), empty('e1')], isEmpty),
    ).toEqual([])
    expect(
      redundantEmptySectionIds([filled('a'), empty('e1'), canvas], isEmpty),
    ).toEqual([])
    expect(
      redundantEmptySectionIds(
        [empty('e0'), filled('a'), empty('e1'), canvas, empty('e2')],
        isEmpty,
      ),
    ).toEqual([])
    expect(
      redundantEmptySectionIds(
        [filled('a'), empty('e1'), empty('e2'), empty('e3')],
        isEmpty,
      ),
    ).toEqual(['e1', 'e2'])
    expect(
      redundantEmptySectionIds(
        [
          empty('e0'),
          empty('e1'),
          filled('a'),
          empty('e2'),
          empty('e3'),
          canvas,
          empty('e4'),
          empty('e5'),
        ],
        isEmpty,
      ),
    ).toEqual(['e0', 'e2', 'e4'])
    expect(
      redundantEmptySectionIds(
        [filled('a'), empty('e1'), empty('e2'), canvas],
        isEmpty,
        new Set(['e1']),
      ),
    ).toEqual(['e2'])
  })

  it('prevents accumulating duplicate empty text sections on addSectionAfter and addSectionBefore', async () => {
    accessState.pageCanWrite = true
    const doc = openPage([text('first', '<p>Keep</p>'), text('last-empty', '')])
    await addSectionAfter('last-empty')
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'last-empty',
    ])

    const canvas: PageSectionEntry = { id: 'cv' as SectionId, type: 'canvas' }
    const docBefore = openPage([text('empty-before', ''), canvas])
    await addSectionBefore('cv')
    await addSectionBefore('empty-before')
    expect(stored(docBefore).map((block) => block.id)).toEqual([
      'empty-before',
      'cv',
    ])
  })

  it('keeps a single middle or trailing empty section while discarding duplicate consecutive empty sections', async () => {
    accessState.pageCanWrite = true
    const doc = openPage([
      text('first', '<p>Keep</p>'),
      text('mid-1', ''),
      text('mid-2', ''),
      text('second', '<p>Also keep</p>'),
      text('tail-1', ''),
      text('tail-2', ''),
    ])

    discardEmptySection('mid-1')
    await Promise.resolve()
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'mid-2',
      'second',
      'tail-2',
    ])

    pageDocumentState.snapshot = parseSnapshot(doc)
    discardEmptySection('mid-2')
    await Promise.resolve()
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'mid-2',
      'second',
      'tail-2',
    ])

    discardEmptySection('tail-2')
    await Promise.resolve()
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'mid-2',
      'second',
      'tail-2',
    ])
  })

  it('protects an empty section being edited by a remote collaborator while discarding its duplicate sibling', async () => {
    accessState.pageCanWrite = true
    const doc = openPage([
      text('first', '<p>Keep</p>'),
      text('remote-empty', ''),
      text('dup-empty', ''),
      text('second', '<p>Below</p>'),
    ])
    pageDocumentState.remoteSelections = {
      'remote-empty': [
        {
          clientId: 42,
          name: 'Bob',
          color: '#00f',
          ranges: [],
          references: [],
        },
      ],
    }

    expect(await pruneEmptyPageSections()).toBe(true)
    expect(stored(doc).map((block) => block.id)).toEqual([
      'first',
      'remote-empty',
      'second',
    ])
  })

  it('keeps a single middle block saved empty and collapses consecutive empty blocks when a neighbor is also empty', async () => {
    accessState.pageCanWrite = true
    const singleDoc = openPage([
      text('first', '<p>Keep</p>'),
      text('middle', '<p>Clear me</p>'),
      text('last', '<p>End</p>'),
    ])

    saveSection('middle', '')
    await Promise.resolve()
    await Promise.resolve()
    expect(stored(singleDoc).map((block) => block.id)).toEqual([
      'first',
      'middle',
      'last',
    ])

    const dupDoc = openPage([
      text('first', '<p>Keep</p>'),
      text('middle-1', '<p>Clear me</p>'),
      text('middle-2', ''),
      text('last', '<p>End</p>'),
    ])

    saveSection('middle-1', '')
    await Promise.resolve()
    await Promise.resolve()
    expect(stored(dupDoc).map((block) => block.id)).toEqual([
      'first',
      'middle-2',
      'last',
    ])
  })

  it('collapses newly-adjacent trailing empty sections after removing a middle block', async () => {
    accessState.pageCanWrite = true
    const canvas: PageSectionEntry = { id: 'cv' as SectionId, type: 'canvas' }
    const doc = openPage([
      text('first', '<p>Keep</p>'),
      text('empty-1', ''),
      canvas,
      text('empty-2', ''),
    ])

    await removeSection(canvas)
    pageDocumentState.snapshot = parseSnapshot(doc)
    await pruneEmptyPageSections()
    expect(stored(doc).map((block) => block.id)).toEqual(['first', 'empty-2'])
  })
})
