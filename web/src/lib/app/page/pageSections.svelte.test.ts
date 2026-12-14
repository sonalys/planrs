import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import {
  addPageBlocks,
  insertPageBlock,
  pageBlockRoots,
  REMOTE_ORIGIN,
  removePageBlock,
  setPageBlocks,
  shownPageBlocks,
} from '@/lib/collab/pageBlocks'
import { newDocumentId, type SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { pageDocumentState } from './pageDocument.svelte'
import {
  insertPageSection,
  movePageSectionsTo,
  pageImageBlobs,
  pageSectionIndex,
  pageSectionsState,
  removeSection,
  savePageSection,
} from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'

vi.mock('./pageDocument.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pageDocument.svelte')>()),
  flushCollabUpdates: () => {},
  refreshSnapshot: () => {},
}))

afterEach(() => {
  routingState.selectedId = null
  pageDocumentState.collabDoc = null
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
  pageDocumentState.snapshot = { ...pageDocumentState.snapshot, blocks: null }
})

describe('pageImageBlobs', () => {
  it('lists the blobs of page image blocks, file blocks, and canvas image objects', () => {
    const doc = new Y.Doc()
    const roots = pageBlockRoots(doc)
    setPageBlocks(roots, [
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
    ])
    addPageBlocks(roots, [
      {
        parent: 'cv1',
        block: {
          id: 'o1',
          type: 'canvas_object',
          block: { type: 'image', image: { blob: 'b-4' } },
        },
      },
    ])
    pageDocumentState.collabDoc = doc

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

function openPage(blocks: PageSectionEntry[]): Y.Doc {
  const doc = new Y.Doc()
  setPageBlocks(pageBlockRoots(doc), blocks)
  routingState.selectedId = newDocumentId()
  pageDocumentState.collabDoc = doc
  pageDocumentState.crdt = {} as never
  pageDocumentState.socket = {} as never
  pageDocumentState.snapshot = { ...pageDocumentState.snapshot, blocks }
  return doc
}

function remoteInsertAtTop(doc: Y.Doc, block: PageSectionEntry): void {
  const other = new Y.Doc()
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc))
  const before = Y.encodeStateVector(other)
  insertPageBlock(pageBlockRoots(other), block, 0)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, before), REMOTE_ORIGIN)
}

const stored = (doc: Y.Doc) =>
  shownPageBlocks(doc) as unknown as PageSectionEntry[]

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

    removePageBlock(pageBlockRoots(doc), 'r')
    const before = Y.encodeStateVector(doc)
    expect(await savePageSection(text('r', 'gone'))).toBe(false)
    expect(await insertPageSection({ before: 'r' }, text('m'))).toBe(false)
    expect(Y.encodeStateVector(doc)).toEqual(before)
  })
})

describe('dragging page blocks', () => {
  it('moves only the dragged blocks, in one transaction', async () => {
    const doc = openPage(['a', 'b', 'c', 'd', 'e'].map((id) => text(id)))
    let transactions = 0
    doc.on('afterTransaction', () => {
      transactions += 1
    })
    const changes: { insert: number; delete: number }[] = []
    pageBlockRoots(doc).order.observe((event) => {
      let insert = 0
      let removed = 0
      for (const step of event.changes.delta) {
        if (Array.isArray(step.insert)) insert += step.insert.length
        if (step.delete) removed += step.delete
      }
      changes.push({ insert, delete: removed })
    })

    expect(await movePageSectionsTo(['a', 'c'], 'd')).toBe(true)
    expect(transactions).toBe(1)
    expect(changes).toEqual([{ insert: 2, delete: 2 }])
    expect(stored(doc).map((block) => block.id)).toEqual([
      'b',
      'd',
      'a',
      'c',
      'e',
    ])
  })

  it('keeps a canvas block height in map:fields without writing it into map:blocks on reorder', async () => {
    const canvas: PageSectionEntry = {
      id: 'k' as SectionId,
      type: 'canvas',
      height: 560,
    }
    const doc = openPage([text('a'), canvas])

    expect(await movePageSectionsTo(['k'], null)).toBe(true)
    expect(stored(doc)).toEqual([canvas, text('a')])
    expect(pageBlockRoots(doc).blocks.get('k')).toEqual({
      id: 'k',
      type: 'canvas',
    })
    expect(pageBlockRoots(doc).fields.get('k|height')).toBe(560)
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
    expect(pageBlockRoots(doc).blocks.get('h')).toEqual({
      id: 'h',
      type: 'heading',
      level: 'big',
      value: 'New',
      color: 'red',
    })
  })
})
