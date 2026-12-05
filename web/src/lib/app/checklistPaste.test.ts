import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { documentId, newSectionId } from '@/lib/models/ids'
import type { ChecklistItemState } from '@/lib/models/checklist'
import type { CoreBlock, PageSectionEntry, ReferenceAnnotation } from '@/lib/models/types'
import { accessState } from './access.svelte'
import { blockChecklistItems, blockChecklistsState } from './blockChecklists.svelte'
import {
  checklistPasteState,
  newChecklistBlock,
  pasteChecklistEntries,
  pasteChecklistSection,
  unlinkChecklistBlock,
} from './checklistPaste'
import { workspace } from './connection.svelte'
import { pageDocumentState, refreshSnapshot } from './pageDocument.svelte'
import { stepPageHistory } from './pageHistory'
import { routingState } from './routing.svelte'

/*
 * FR-CHECK-054, FR-CHECK-070, DR-0060: every checklist block made from the
 * block menu or a slash command holds entries of its own: as blocks inside
 * it, in the page, so the block alone is the new checklist, also on a page
 * whose own `checklist` section still holds entries (DR-0037: no block shows
 * that section).
 *
 * FR-CHECK-043, FR-CHECK-011: entries pasted into a checklist of entry
 * blocks are new entry blocks of the page, written with it, and one undo
 * takes them away.
 */

// The pages views of this page show, as the device read them.
const viewed = vi.hoisted(() => ({
  blocks: {} as Record<string, PageSectionEntry[]>,
  inside: {} as Record<string, CoreBlock[]>,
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
}))

// The list documents of checklists stored in one, as the device's replica
// of each holds it; entry subscriptions and reads answer nothing.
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

/**
 * Open a page holding one checklist block with the entries `labels` (ids
 * `e1`, `e2`, ...), as the device that holds it does. Returns the page's
 * copy and the updates it sends.
 */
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

  // FR-CHECK-054, FR-CHECK-070
  it('makes each new checklist block alone, holding its entries inside it', async () => {
    routingState.selectedId = PAGE
    const batches = spyBatches()

    const first = newChecklistBlock(newSectionId())
    const second = newChecklistBlock(newSectionId())

    expect(first).toEqual({ id: first.id, type: 'checklist' })
    expect(second).toEqual({ id: second.id, type: 'checklist' })
    expect(first.id).not.toBe(second.id)
    // No list document, and no document for its entries.
    await Promise.resolve()
    expect(batches).toEqual([])
  })

  // FR-CHECK-054, FR-CHECK-070: a page's own `checklist` section is shown by
  // no block (DR-0037), so it changes nothing.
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

  // FR-CHECK-043, FR-CHECK-040, FR-CHECK-011, FR-CHECK-069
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
        { html: '<p>Copied <strong>a</strong></p>', text: 'Copied a', done: true },
        { html: '', text: 'Child', indent: 1 },
        // An entry with no text is left out.
        { html: '<p> </p>', text: ' ' },
      ],
      checklist,
    )

    // Written at once, with the page, and no document made for them.
    expect(shown()).toEqual([
      ['<p>One</p>', false, 0],
      ['<p>Copied <strong>a</strong></p>', true, 0],
      ['Child', false, 1],
      ['<p>Two</p>', false, 0],
    ])
    expect(sent).toHaveLength(1)
    const ids = readBlocksInside(document, checklist).map((entry) => entry.id)
    expect(new Set(ids).size).toBe(4)
    expect(blockChecklistItems(checklist).map((item) => item.label)).toEqual([
      '<p>One</p>',
      '<p>Copied <strong>a</strong></p>',
      'Child',
      '<p>Two</p>',
    ])

    // One step of the page's history takes away the pasted entries alone.
    // The step is recorded once the write's answer is in.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await stepPageHistory('undo')
    expect(shown()).toEqual([
      ['<p>One</p>', false, 0],
      ['<p>Two</p>', false, 0],
    ])
    await stepPageHistory('redo')
    expect(readBlocksInside(document, checklist).map((entry) => entry.id)).toEqual(
      ids,
    )
    expect(batches).toEqual([])
  })

  // FR-CHECK-041, FR-CHECK-054, FR-CHECK-011, FR-SECTION-012
  it('pastes into page text a new checklist block after the caret block, holding new entry blocks', async () => {
    const first = newSectionId()
    const { document, sent } = openChecklistPage(first, ['<p>One</p>'])
    const batches = spyBatches()
    const top = () => parseSnapshot(document).blocks?.map((block) => block.id)

    // FR-CHECK-092: an entry copied while it pointed at a page.
    const copiedPointing = {
      html: 'Plan',
      text: 'Plan',
      page: { $ref: POINTED, label: 'title', done: 'done' },
    }
    pasteChecklistSection(first, [
      { html: '<p>Pack</p>', text: 'Pack', indent: 1, done: true },
      copiedPointing,
    ])

    const [, pasted] = top() ?? []
    expect(top()).toHaveLength(2)
    expect(parseSnapshot(document).blocks?.[1]).toEqual({
      id: pasted,
      type: 'checklist',
    })
    const entries = readBlocksInside(document, pasted ?? '')
    expect(entries.map(({ checked, label, page }) => ({ checked, label, page }))).toEqual([
      { checked: true, label: '<p>Pack</p>', page: undefined },
      // A plain entry with its copied label; the page is not named.
      { checked: false, label: 'Plan', page: undefined },
    ])
    // A checklist of its own: its first entry at the top.
    expect(entries[0]?.indent ?? 0).toBe(0)
    expect(JSON.parse(document.references())).toEqual({})
    expect(sent).toHaveLength(1)
    expect(batches).toEqual([])

    // One step takes the block away with its entries; redo brings both.
    await stepPageHistory('undo')
    expect(top()).toEqual([first])
    await stepPageHistory('redo')
    expect(top()).toEqual([first, pasted])
    expect(readBlocksInside(document, pasted ?? '').map(({ id }) => id)).toEqual(
      entries.map(({ id }) => id),
    )
  })

  // FR-CHECK-092, FR-CHECK-040, FR-CHECK-043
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
    expect(pasted).toMatchObject({ type: 'entry', label: 'Plan', checked: true })
    expect(pasted?.page).toBeUndefined()
    // The page is neither named nor copied.
    expect(JSON.parse(document.references())).toEqual({})
    expect(batches).toEqual([])
  })
})

describe('unlinking a view of a checklist of entry blocks', () => {
  beforeAll(() => initWasm())

  // FR-CHECK-045, FR-SECTION-014, FR-CHECK-054, FR-CHECK-092
  it('makes the view a checklist of this page holding copies of the entries, in one update, and undo makes it the view again', async () => {
    const view = newSectionId()
    const source = newSectionId()
    const viewBlock: PageSectionEntry = {
      id: view,
      type: 'view',
      view: { $ref: VIEWED, block: source },
    }
    viewed.blocks[VIEWED] = [{ id: source, type: 'checklist' }]
    viewed.inside[`${VIEWED}|${source}`] = [
      {
        id: 's1',
        type: 'entry',
        checked: true,
        label: '<p>One</p>',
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
      readBlocksInside(document, view).map(({ checked, label, indent, page }) => ({
        checked,
        label,
        indent: indent ?? 0,
        page,
      }))

    await unlinkChecklistBlock(view)

    expect(parseSnapshot(document).blocks).toEqual([{ id: view, type: 'checklist' }])
    expect(copied()).toEqual([
      { checked: true, label: '<p>One</p>', indent: 0, page: undefined },
      // FR-CHECK-092: one stored pointing at a page is copied as a plain entry.
      { checked: false, label: '', indent: 1, page: undefined },
    ])
    // Copies under ids of their own: the viewed entries stay the viewed
    // page's, and nothing of that page is written or cloned.
    const ids = readBlocksInside(document, view).map(({ id }) => id)
    expect(ids).not.toContain('s1')
    expect(ids).not.toContain('s2')
    expect(JSON.parse(document.references())).toEqual({})
    expect(sent).toHaveLength(1)
    expect(batches).toEqual([])

    await stepPageHistory('undo')
    expect(parseSnapshot(document).blocks).toEqual([viewBlock])
    expect(readBlocksInside(document, view)).toEqual([])
    await stepPageHistory('redo')
    expect(parseSnapshot(document).blocks).toEqual([{ id: view, type: 'checklist' }])
    expect(readBlocksInside(document, view).map(({ id }) => id)).toEqual(ids)
  })
})

describe('pasting entries into a checklist stored in a list document', () => {
  beforeAll(() => initWasm())

  // FR-CHECK-092, FR-CHECK-040, FR-CHECK-043
  it('makes a new entry from the label of each one copied while it pointed at a page', async () => {
    const section = newSectionId()
    const list = documentId('0190a000-0000-7000-8000-000000000c05')
    const other = documentId('0190a000-0000-7000-8000-000000000c06')
    const entry = documentId('0190a000-0000-7000-8000-000000000c07')
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    const named: ReferenceAnnotation[] = [
      { $ref: entry, properties: { label: 'checklist_label', done: 'done' } },
      { $ref: POINTED, properties: { label: 'title', done: 'done' } },
    ]
    document.setSection('checklist', JSON.stringify(named))
    lists.documents.set(list, document)
    const refs = () =>
      (JSON.parse(document.getSection('checklist')) as ReferenceAnnotation[]).map(
        ({ $ref }) => $ref,
      )
    routingState.selectedId = PAGE
    accessState.pageCanWrite = true
    pageDocumentState.snapshot = {
      shape: { name: 'page', sections: PAGE_TEMPLATE_SECTIONS } as never,
      sections: {},
      properties: {},
      blocks: [{ id: section, type: 'checklist', checklist: { $ref: list } }] as never,
    }
    blockChecklistsState.blockChecklists = {
      [`${list}|checklist`]: {
        sourceId: list,
        section: 'checklist',
        sectionId: section,
        annotations: named,
        items: [],
      },
    }
    const batches = spyBatches()
    const pointing = (text: string, $ref: string) => ({
      html: '',
      text,
      page: { $ref, label: 'title', done: 'done' },
    })

    pasteChecklistEntries(
      { targetId: entry } as ChecklistItemState,
      [pointing('Pointed', POINTED), pointing('Other', other), pointing('Other again', other)],
      section,
    )

    // Each is a new entry of the list made from its label, after the
    // receiving entry; no page an entry named is named or cloned.
    await vi.waitFor(() => expect(refs()).toHaveLength(5))
    expect(refs()[0]).toBe(entry)
    expect(refs()[4]).toBe(POINTED)
    expect(refs()).not.toContain(other)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.map((operation) => operation.sourceId)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    // The paste's undo takes away what it put in, and only that.
    checklistPasteState.pendingChecklistPasteUndo?.()
    await vi.waitFor(() => expect(refs()).toEqual([entry, POINTED]))
    blockChecklistsState.blockChecklists = {}
    lists.documents.clear()
  })
})
