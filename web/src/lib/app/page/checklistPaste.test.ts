import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { documentId, newSectionId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { accessState } from '@/lib/app/core/access.svelte'
import { blockChecklistItems } from './blockChecklists.svelte'
import {
  newChecklistBlock,
  pasteChecklistEntries,
  pasteChecklistSection,
  unlinkChecklistBlock,
} from './checklistPaste'
import { workspace } from '@/lib/app/core/connection.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { stepPageHistory } from './pageHistory'
import { routingState } from '@/lib/app/core/routing.svelte'

const viewed = vi.hoisted(() => ({
  blocks: {} as Record<string, PageSectionEntry[]>,
  inside: {} as Record<string, CoreBlock[]>,
  labelRichText: {} as Record<string, string>,
}))
vi.mock('./viewSources.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./viewSources.svelte')>()),
  viewSourceState: (pageId: string) => {
    const blocks = viewed.blocks[pageId]
    return blocks ? { status: 'ready', error: '', blocks, revision: 1 } : null
  },
  viewSourceBlock: (pageId: string, blockId: string) =>
    viewed.blocks[pageId]?.find((block) => block.id === blockId) ?? null,
  viewSourceBlocksInside: (pageId: string, blockId: string) =>
    viewed.inside[`${pageId}|${blockId}`] ?? [],
  viewSourceLabelRichText: (pageId: string, entryId: string) =>
    viewed.labelRichText[`${pageId}|${entryId}`],
}))
const lists = vi.hoisted(() => ({ documents: new Map<string, unknown>() }))
vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  openReplica: (id: string) => ({
    id,
    ready: Promise.resolve(),
    current: () => lists.documents.get(id) ?? null,
    subscribe: () => () => {},
    write: async (change: (document: unknown) => unknown) => {
      change(lists.documents.get(id))
      return { key: null, outcome: Promise.resolve('stored') }
    },
    release: () => {},
  }),
}))
vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    connect(): void {}
    close(): void {}
    waitForInitial(): Promise<Uint8Array> {
      return Promise.reject(new Error('Document not found'))
    }
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})
vi.mock('@/lib/api/documentSockets', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/documentSockets')>()),
  readPageState: () => Promise.reject(new Error('Document not found')),
}))

const PAGE = documentId('0190a000-0000-7000-8000-000000000c01')
const VIEWED = documentId('0190a000-0000-7000-8000-000000000c04')
const LEGACY_ENTRY = documentId('0190a000-0000-7000-8000-000000000c02')
const POINTED = documentId('0190a000-0000-7000-8000-000000000c03')

function spyBatches(): DocumentBatchOperation[][] {
  const batches: DocumentBatchOperation[][] = []
  vi.spyOn(workspace, 'applyDocumentBatch').mockImplementation(
    async (operations) => {
      batches.push([...operations])
      return []
    },
  )
  return batches
}

function openChecklistPage(
  checklist: string,
  labels: string[],
): { document: WasmCrdtDocument; sent: Uint8Array[] } {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(
    0,
    JSON.stringify({ id: checklist, type: 'checklist' }),
  )
  document.addBlocks(
    JSON.stringify(
      labels.map((label, at) => ({
        block: { id: `e${at + 1}`, type: 'entry', checked: false, label },
        parent: checklist,
      })),
    ),
  )
  const sent: Uint8Array[] = []
  routingState.selectedId = PAGE
  pageDocumentState.crdt = document
  pageDocumentState.socket = {
    sendUpdate: (update: Uint8Array) => sent.push(update),
  } as unknown as DocumentSocket
  accessState.pageCanWrite = true
  refreshSnapshot()
  return { document, sent }
}

afterEach(() => {
  vi.restoreAllMocks()
  routingState.selectedId = null
  pageDocumentState.crdt = null
  pageDocumentState.socket = null
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
})

describe('newChecklistBlock', () => {
  beforeAll(() => initWasm())
  it('makes each new checklist block alone, holding its entries inside it', async () => {
    routingState.selectedId = PAGE
    const batches = spyBatches()

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    expect(first).toEqual({ id: first.id, type: 'checklist' })
    expect(second).toEqual({ id: second.id, type: 'checklist' })
    expect(first.id).not.toBe(second.id)
    await Promise.resolve()
    expect(batches).toEqual([])
  })
  it('makes each new checklist block alone on a page whose own checklist section holds entries', async () => {
    routingState.selectedId = PAGE
    pageDocumentState.snapshot = {
      shape: null,
      sections: {
        checklist: [
          { $ref: LEGACY_ENTRY, properties: { label: 'title', done: 'done' } },
        ],
      },
      properties: {},
      blocks: null,
    }
    const batches = spyBatches()

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    expect(first).toEqual({ id: first.id, type: 'checklist' })
    expect(second).toEqual({ id: second.id, type: 'checklist' })
    await Promise.resolve()
    expect(batches).toEqual([])
  })
})

describe('pasting entries into a checklist of entry blocks', () => {
  beforeAll(() => initWasm())
  it('adds new entry blocks after the receiving entry in one page update, and undo takes only them away', async () => {
    const checklist = newSectionId()
    const { document, sent } = openChecklistPage(checklist, [
      '<p>One</p>',
      '<p>Two</p>',
    ])
    const batches = spyBatches()
    const receiving = blockChecklistItems(checklist).find(
      (item) => item.targetId === 'e1',
    )
    if (!receiving) throw new Error('no row for e1')
    const shown = () =>
      readBlocksInside(document, checklist).map((entry) => [
        entry.label,
        entry.checked,
        entry.indent ?? 0,
      ])

    pasteChecklistEntries(
      receiving,
      [
        {
          html: '<p>Copied <strong>a</strong></p>',
          text: 'Copied a',
          done: true,
        },
        { html: '', text: 'Child', indent: 1 },
        { html: '<p> </p>', text: ' ' },
      ],
      checklist,
    )
    expect(shown()).toEqual([
      ['<p>One</p>', false, 0],
      ['Copied a', true, 0],
      ['Child', false, 1],
      ['<p>Two</p>', false, 0],
    ])
    expect(sent).toHaveLength(1)
    const ids = readBlocksInside(document, checklist).map((entry) => entry.id)
    expect(new Set(ids).size).toBe(4)
    const richCopied = '<rich-text v="1"><p>Copied <b>a</b></p></rich-text>'
    expect(readLabelRichText(document, ids[1] ?? '')).toBe(richCopied)
    expect(blockChecklistItems(checklist).map((item) => item.label)).toEqual([
      '<p>One</p>',
      'Copied a',
      'Child',
      '<p>Two</p>',
    ])
    await new Promise((resolve) => setTimeout(resolve, 0))
    await stepPageHistory('undo')
    expect(shown()).toEqual([
      ['<p>One</p>', false, 0],
      ['<p>Two</p>', false, 0],
    ])
    expect(readLabelRichText(document, ids[1] ?? '')).toBeUndefined()
    await stepPageHistory('redo')
    expect(
      readBlocksInside(document, checklist).map((entry) => entry.id),
    ).toEqual(ids)
    expect(readLabelRichText(document, ids[1] ?? '')).toBe(richCopied)
    expect(batches).toEqual([])
  })
  it('pastes into page text a new checklist block after the caret block, holding new entry blocks', async () => {
    const first = newSectionId()
    const { document, sent } = openChecklistPage(first, ['<p>One</p>'])
    const batches = spyBatches()
    const top = () => parseSnapshot(document).blocks?.map((block) => block.id)
    const copiedPointing = {
      html: 'Plan',
      text: 'Plan',
      page: { $ref: POINTED, label: 'title', done: 'done' },
    }
    pasteChecklistSection(first, [
      {
        html: '<p><strong>Pack</strong></p>',
        text: 'Pack',
        indent: 1,
        done: true,
      },
      copiedPointing,
    ])

    const [, pasted] = top() ?? []
    expect(top()).toHaveLength(2)
    expect(parseSnapshot(document).blocks?.[1]).toEqual({
      id: pasted,
      type: 'checklist',
    })
    const entries = readBlocksInside(document, pasted ?? '')
    expect(
      entries.map(({ checked, label, page }) => ({ checked, label, page })),
    ).toEqual([
      { checked: true, label: 'Pack', page: undefined },
      { checked: false, label: 'Plan', page: undefined },
    ])
    const richPack = '<rich-text v="1"><p><b>Pack</b></p></rich-text>'
    expect(readLabelRichText(document, entries[0]?.id ?? '')).toBe(richPack)
    expect(entries[0]?.indent ?? 0).toBe(0)
    expect(JSON.parse(document.references())).toEqual({})
    expect(sent).toHaveLength(1)
    expect(batches).toEqual([])
    await stepPageHistory('undo')
    expect(top()).toEqual([first])
    expect(readLabelRichText(document, entries[0]?.id ?? '')).toBeUndefined()
    await stepPageHistory('redo')
    expect(top()).toEqual([first, pasted])
    expect(
      readBlocksInside(document, pasted ?? '').map(({ id }) => id),
    ).toEqual(entries.map(({ id }) => id))
    expect(readLabelRichText(document, entries[0]?.id ?? '')).toBe(richPack)
  })
  it('pastes an entry copied while it pointed at a page as a plain entry', () => {
    const checklist = newSectionId()
    const { document } = openChecklistPage(checklist, ['<p>One</p>'])
    const batches = spyBatches()
    const receiving = blockChecklistItems(checklist)[0]
    if (!receiving) throw new Error('no row')
    const copiedPointing = {
      html: 'Plan',
      text: 'Plan',
      done: true,
      page: { $ref: POINTED, label: 'title', done: 'done' },
    }

    pasteChecklistEntries(receiving, [copiedPointing], checklist)

    const [, pasted] = readBlocksInside(document, checklist)
    expect(pasted).toMatchObject({
      type: 'entry',
      label: 'Plan',
      checked: true,
    })
    expect(pasted?.page).toBeUndefined()
    expect(JSON.parse(document.references())).toEqual({})
    expect(batches).toEqual([])
  })
})

describe('unlinking a view of a checklist of entry blocks', () => {
  beforeAll(() => initWasm())
  it('makes the view a checklist of this page holding copies of the entries, in one update, and undo makes it the view again', async () => {
    const view = newSectionId()
    const source = newSectionId()
    const viewBlock: PageSectionEntry = {
      id: view,
      type: 'view',
      view: { $ref: VIEWED, block: source },
    }
    const richOne = '<rich-text v="1"><p><b>One</b></p></rich-text>'
    viewed.blocks[VIEWED] = [{ id: source, type: 'checklist' }]
    viewed.labelRichText[`${VIEWED}|s1`] = richOne
    viewed.inside[`${VIEWED}|${source}`] = [
      {
        id: 's1',
        type: 'entry',
        checked: true,
        label: 'One',
        indent: 0,
        parent: source,
      },
      {
        id: 's2',
        type: 'entry',
        page: { $ref: POINTED, label: 'title', done: 'done' },
        indent: 1,
        parent: source,
      },
    ]
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(0, JSON.stringify(viewBlock))
    const sent: Uint8Array[] = []
    routingState.selectedId = PAGE
    pageDocumentState.crdt = document
    pageDocumentState.socket = {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket
    accessState.pageCanWrite = true
    refreshSnapshot()
    const batches = spyBatches()
    const copied = () =>
      readBlocksInside(document, view).map(
        ({ checked, label, indent, page }) => ({
          checked,
          label,
          indent: indent ?? 0,
          page,
        }),
      )

    await unlinkChecklistBlock(view)

    expect(parseSnapshot(document).blocks).toEqual([
      { id: view, type: 'checklist' },
    ])
    expect(copied()).toEqual([
      { checked: true, label: 'One', indent: 0, page: undefined },
      { checked: false, label: '', indent: 1, page: undefined },
    ])
    const ids = readBlocksInside(document, view).map(({ id }) => id)
    expect(ids).not.toContain('s1')
    expect(ids).not.toContain('s2')
    expect(readLabelRichText(document, ids[0] ?? '')).toBe(richOne)
    expect(JSON.parse(document.references())).toEqual({})
    expect(sent).toHaveLength(1)
    expect(batches).toEqual([])

    await stepPageHistory('undo')
    expect(parseSnapshot(document).blocks).toEqual([viewBlock])
    expect(readBlocksInside(document, view)).toEqual([])
    expect(readLabelRichText(document, ids[0] ?? '')).toBeUndefined()
    await stepPageHistory('redo')
    expect(parseSnapshot(document).blocks).toEqual([
      { id: view, type: 'checklist' },
    ])
    expect(readBlocksInside(document, view).map(({ id }) => id)).toEqual(ids)
    expect(readLabelRichText(document, ids[0] ?? '')).toBe(richOne)
  })
})
