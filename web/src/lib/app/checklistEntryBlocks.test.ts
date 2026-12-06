import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as Y from 'yjs'
import type { DocumentSocket } from '@/lib/api/socket'
import { pageBlockRoots } from '@/lib/collab/pageBlocks'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  setLabelsInRootForTests,
  WasmCrdtDocument,
  writeEntryLabel,
} from '@/lib/api/wasm'
import type { ChecklistItemState } from '@/lib/models/checklist'
import { moveChecklistSubtree } from '@/lib/models/checklistIndent'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import { type DocumentId, newDocumentId, newSectionId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

/*
 * Requirements (DR-0060 stage 2): a checklist's entries are blocks of the
 * page inside the checklist block. Adding, ticking, relabelling, indenting,
 * and reordering entries on two devices at once merge (FR-CHECK-067); an
 * entry one person removed while another changed it stays removed
 * (FR-CHECK-068); every change of an entry is one step of the page's undo
 * (FR-CHECK-069); a new checklist keeps its entries in the page, with no
 * document of their own (FR-CHECK-070). The app's own writers run on the
 * page's WASM copy; only the server is left out.
 */

// No document is made for an entry: these would say so.
const made = vi.hoisted(() => ({ local: 0, batches: 0 }))
vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  createLocalDocument: () => {
    made.local += 1
    return new Promise(() => {})
  },
}))

const { pageDocumentState, refreshSnapshot, writePageBlocks, writePageBlocksOutcome } =
  await import('./pageDocument.svelte')
const { routingState } = await import('./routing.svelte')
const { accessState } = await import('./access.svelte')
const {
  blockChecklistItems,
  checklistListFor,
  setChecklistEntryFields,
  setChecklistList,
} = await import('./blockChecklists.svelte')
const { checklistEntriesState, handleChecklistDraftEnter } = await import(
  './checklistEntries.svelte'
)
const { removeChecklistItem, saveChecklistLabel, toggleChecklist } =
  await import('./checklistItems.svelte')
const { handleChecklistReorderKeydown, indentChecklistItem } = await import(
  './checklistReorder.svelte'
)
const { stepPageHistory } = await import('./pageHistory')
const { workspace } = await import('./connection.svelte')
const { newChecklistBlock, pasteChecklistEntries } = await import('./checklistPaste')
const { noticesState, clearNotices } = await import('./notices.svelte')
const { tableDataState } = await import('./tableData.svelte')
const { documentsState } = await import('./documents.svelte')
const { blockChecklistForSection } = await import('./blockChecklists.svelte')

/** One device's copy of the page, and the updates it sent. */
interface Copy {
  document: WasmCrdtDocument
  sent: Uint8Array[]
  socket: DocumentSocket
}

let page: DocumentId
let checklist: string

function copyOf(document: WasmCrdtDocument): Copy {
  const sent: Uint8Array[] = []
  return {
    document,
    sent,
    socket: {
      sendUpdate: (update: Uint8Array) => sent.push(update),
    } as unknown as DocumentSocket,
  }
}

/** Show `copy` as the open page, as the device that holds it does. */
function open(copy: Copy): void {
  routingState.selectedId = page
  pageDocumentState.crdt = copy.document
  pageDocumentState.socket = copy.socket
  refreshSnapshot()
}

/** A page holding one checklist block with the entries `labels`. */
function checklistPage(labels: string[]): Copy {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
  document.insertPageBlock(0, JSON.stringify({ id: checklist, type: 'checklist' }))
  document.addBlocks(
    JSON.stringify(
      labels.map((label, at) => ({
        block: { id: `e${at + 1}`, type: 'entry', checked: false, label },
        parent: checklist,
      })),
    ),
  )
  const copy = copyOf(document)
  open(copy)
  return copy
}

/** A second device's copy of what `copy` holds now. */
function secondCopy(copy: Copy): Copy {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(copy.document.encodeState())
  return copyOf(document)
}

/** Hand what each copy sent to the other one, as the server would. */
function exchange(first: Copy, second: Copy): void {
  const fromFirst = first.sent.splice(0)
  const fromSecond = second.sent.splice(0)
  for (const update of fromSecond) first.document.applyUpdate(update)
  for (const update of fromFirst) second.document.applyUpdate(update)
}

function entries(copy: Copy): CoreBlock[] {
  return readBlocksInside(copy.document, checklist)
}

function labels(copy: Copy): unknown[] {
  return entries(copy).map((entry) => entry.label)
}

function row(id: string): ChecklistItemState {
  const item = blockChecklistItems(checklist).find((entry) => entry.targetId === id)
  if (!item) throw new Error(`no row for ${id}`)
  return item
}

function altArrow(key: 'ArrowUp' | 'ArrowDown'): KeyboardEvent {
  return new KeyboardEvent('keydown', { key, altKey: true })
}

beforeAll(() => initWasm())

beforeEach(() => {
  page = newDocumentId()
  checklist = newSectionId()
  made.local = 0
  made.batches = 0
  accessState.pageCanWrite = true
  accessState.pageSchemaBlocked = false
  accessState.accessControl = null
  checklistEntriesState.checklistDraft = null
  clearNotices()
})

describe('a checklist whose entries are blocks of the page', () => {
  // FR-CHECK-070, FR-CHECK-056
  it('shows the entries the page holds, and adds typed ones inside the block at once', async () => {
    const copy = checklistPage(['<p>One</p>'])
    const rows = () => blockChecklistItems(checklist)
    expect(rows().map((item) => [item.label, item.loaded])).toEqual([
      ['<p>One</p>', true],
    ])
    checklistEntriesState.checklistDraft = {
      key: 'draft',
      label: '',
      creating: false,
      afterTargetId: 'e1' as DocumentId,
      indent: 1,
      sectionId: checklist,
    }

    handleChecklistDraftEnter(checklist, '<p>Two</p>')
    handleChecklistDraftEnter(checklist, '<p>Three</p>')

    await vi.waitFor(() => expect(rows()).toHaveLength(3))
    expect(labels(copy)).toEqual(['<p>One</p>', '<p>Two</p>', '<p>Three</p>'])
    expect(entries(copy).map((entry) => entry.indent ?? 0)).toEqual([0, 1, 1])
    expect(rows().every((item) => item.loaded)).toBe(true)
    // One update of the page each, and no document of their own.
    expect(copy.sent).toHaveLength(2)
    expect(made.local).toBe(0)
    expect(checklistEntriesState.checklistDraft?.afterTargetId).toBe(
      rows()[2]?.targetId,
    )
  })

  // FR-CHECK-070
  it('makes a new checklist as a block alone, without a list document', () => {
    checklistPage([])
    const batch = vi
      .spyOn(workspace, 'applyDocumentBatch')
      .mockImplementation(async () => {
        made.batches += 1
        return []
      })
    const block = newChecklistBlock(newSectionId())
    expect(block).toEqual({ id: block.id, type: 'checklist' })
    expect(made.batches).toBe(0)
    batch.mockRestore()
  })

  // FR-CHECK-058: a tick is shown at once and stored as the entry's field.
  it('ticks and relabels an entry as its fields', async () => {
    const copy = checklistPage(['<p>One</p>'])
    await toggleChecklist(row('e1'), checklist)
    expect(row('e1').done).toBe(true)
    expect(readBlock(copy.document, 'e1')?.checked).toBe(true)
    await saveChecklistLabel(row('e1'), '<p>Uno</p>', checklist)
    expect(row('e1').label).toBe('<p>Uno</p>')
    expect(labels(copy)).toEqual(['<p>Uno</p>'])
    expect(noticesState.editorError).toBe('')
  })
})

describe('a checklist of a list document stored before', () => {
  // FR-CHECK-090, FR-CHECK-089
  it('shows the entry blocks inside it, none at first, adds one inside it, and makes no document', async () => {
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({
        id: checklist,
        type: 'checklist',
        checklist: { $ref: newDocumentId() },
      }),
    )
    const copy = copyOf(document)
    open(copy)
    const batch = vi.spyOn(workspace, 'applyDocumentBatch')
    expect(blockChecklistItems(checklist)).toEqual([])

    checklistEntriesState.checklistDraft = {
      key: 'draft',
      label: '',
      creating: false,
      afterTargetId: null,
      indent: 0,
      sectionId: checklist,
    }
    handleChecklistDraftEnter(checklist, '<p>New</p>')

    await vi.waitFor(() => expect(labels(copy)).toEqual(['<p>New</p>']))
    expect(blockChecklistItems(checklist).map((item) => item.label)).toEqual([
      '<p>New</p>',
    ])
    expect(made.local).toBe(0)
    expect(batch).not.toHaveBeenCalled()
    batch.mockRestore()
  })
})

describe('a canvas checklist object', () => {
  /**
   * A page holding a canvas that lists checklist object `object`, stored as
   * it was before DR-0068 package 6a-1b, naming a list document.
   */
  function canvasPage(object: DocumentId, canvas: string): Copy {
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(
      0,
      JSON.stringify({
        id: canvas,
        type: 'canvas',
        canvas: { objects: [{ $ref: object }] },
      }),
    )
    tableDataState.tableDocValues = {
      [object]: {
        shape: 'block',
        block: { type: 'checklist', checklist: { $ref: newDocumentId() } },
      },
    }
    const copy = copyOf(document)
    open(copy)
    return copy
  }

  function addFirst(object: DocumentId, label: string): void {
    checklistEntriesState.checklistDraft = {
      key: `draft-${label}`,
      label: '',
      creating: false,
      afterTargetId: null,
      indent: 0,
      sectionId: object,
    }
    handleChecklistDraftEnter(object, label)
  }

  // FR-CANVAS-182, FR-CANVAS-205, FR-CHECK-089, FR-CHECK-090
  it('keeps its entries in its checklist block inside the canvas, written with the first entry, and two first entries merge', async () => {
    const object = newDocumentId()
    const canvas = newSectionId()
    const first = canvasPage(object, canvas)
    const second = secondCopy(first)
    // The list it names is not read: no entries yet.
    expect(blockChecklistItems(object)).toEqual([])

    addFirst(object, '<p>Mine</p>')
    await vi.waitFor(() =>
      expect(readBlocksInside(first.document, object)).toHaveLength(1),
    )
    // The checklist block and the entry in one update of the page, inside
    // the canvas, and no page block or document of their own.
    expect(first.sent).toHaveLength(1)
    expect(readBlock(first.document, object)).toMatchObject({
      type: 'checklist',
      parent: canvas,
    })
    expect(
      (parseSnapshot(first.document).blocks ?? []).map((block) => block.id),
    ).toEqual([canvas])
    expect(made.local).toBe(0)
    expect(blockChecklistItems(object).map((item) => item.label)).toEqual([
      '<p>Mine</p>',
    ])

    // The other device adds its own first entry before it has this one.
    open(second)
    addFirst(object, '<p>Theirs</p>')
    await vi.waitFor(() =>
      expect(readBlocksInside(second.document, object)).toHaveLength(1),
    )
    exchange(first, second)
    for (const copy of [first, second]) {
      expect(readBlocksInside(copy.document, canvas).map((block) => block.id)).toEqual([
        object,
      ])
      expect(
        readBlocksInside(copy.document, object)
          .map((entry) => entry.label)
          .toSorted(),
      ).toEqual(['<p>Mine</p>', '<p>Theirs</p>'])
    }
    expect(readBlocksInside(first.document, object)).toEqual(
      readBlocksInside(second.document, object),
    )
  })

  // FR-CANVAS-207
  it('refuses a first entry into a canvas the page no longer holds, and says which entry', async () => {
    const object = newDocumentId()
    const canvas = newSectionId()
    const first = canvasPage(object, canvas)
    // Another person removed the canvas: the device's copy no longer holds
    // it, while the screen still shows it.
    first.document.removeBlockTrees(JSON.stringify([canvas]))

    addFirst(object, '<p>Late</p>')

    await vi.waitFor(() =>
      expect(noticesState.editorError).toContain('Could not add "Late"'),
    )
    expect(first.sent).toHaveLength(0)
    expect(readBlock(first.document, object)).toBeNull()
  })

  // FR-CANVAS-206
  it('reads an object another page owns from that page, read only, and writes nothing', async () => {
    const object = newDocumentId()
    const owner = newDocumentId()
    const first = canvasPage(object, newSectionId())
    documentsState.documents = [
      {
        id: object,
        created_at: '',
        updated_at: '',
        deleted_at: null,
        properties: { parent: owner },
      },
    ]
    try {
      const state = blockChecklistForSection(object)
      expect(state?.sourceId).toBe(owner)
      expect(state?.entries.view).toBe(true)
      expect(
        await setChecklistList(object, [{ $ref: 'e1' as DocumentId }]),
      ).toBe(false)
      expect(first.sent).toHaveLength(0)
    } finally {
      documentsState.documents = []
    }
  })
})

describe('entries changed on two devices at once', () => {
  // FR-CHECK-067
  it('keeps an entry added, ticked, relabelled, indented, and moved on either device', async () => {
    const first = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    const second = secondCopy(first)

    // This device ticks A, indents B under A, and pastes D after C.
    await toggleChecklist(row('e1'), checklist)
    await indentChecklistItem(row('e2'), 1, checklist)
    pasteChecklistEntries(row('e3'), [{ html: '', text: 'D' }], checklist)
    const pasted = entries(first).at(-1)

    // The other relabels A, moves C to the top, and adds E first.
    open(second)
    await saveChecklistLabel(row('e1'), '<p>Alpha</p>', checklist)
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e3').key, checklist)
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e3').key, checklist)
    await vi.waitFor(() =>
      expect(entries(second).map((entry) => entry.id)).toEqual(['e3', 'e1', 'e2']),
    )

    exchange(first, second)

    const merged = entries(first)
    expect(entries(second)).toEqual(merged)
    expect(merged.map((entry) => entry.id)).toEqual(['e3', 'e1', 'e2', pasted?.id])
    expect(merged[1]).toMatchObject({ label: '<p>Alpha</p>', checked: true })
    expect(merged[2]?.indent).toBe(1)
    expect(pasted).toMatchObject({ label: 'D', checked: false })
    open(first)
    expect(blockChecklistItems(checklist).map((item) => item.targetId)).toEqual(
      merged.map((entry) => entry.id),
    )
  })

  // FR-CHECK-067: two devices adding entries at once both succeed.
  it('keeps the entries two devices add at once', async () => {
    const first = checklistPage(['<p>A</p>'])
    const second = secondCopy(first)
    checklistEntriesState.checklistDraft = {
      key: 'draft',
      label: '',
      creating: false,
      afterTargetId: 'e1' as DocumentId,
      indent: 0,
      sectionId: checklist,
    }
    handleChecklistDraftEnter(checklist, '<p>Mine</p>')
    await vi.waitFor(() => expect(entries(first)).toHaveLength(2))
    open(second)
    checklistEntriesState.checklistDraft = {
      key: 'draft-2',
      label: '',
      creating: false,
      afterTargetId: 'e1' as DocumentId,
      indent: 0,
      sectionId: checklist,
    }
    handleChecklistDraftEnter(checklist, '<p>Theirs</p>')
    await vi.waitFor(() => expect(entries(second)).toHaveLength(2))

    exchange(first, second)

    expect(entries(first)).toEqual(entries(second))
    expect(labels(first).toSorted()).toEqual(['<p>A</p>', '<p>Mine</p>', '<p>Theirs</p>'])
  })

  // FR-CHECK-068
  it('keeps an entry removed while the other device ticks, relabels, and moves it', async () => {
    const first = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    const second = secondCopy(first)
    await removeChecklistItem(row('e2'), checklist)
    expect(entries(first).map((entry) => entry.id)).toEqual(['e1', 'e3'])

    open(second)
    await toggleChecklist(row('e2'), checklist)
    await saveChecklistLabel(row('e2'), '<p>Bee</p>', checklist)
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e2').key, checklist)
    await vi.waitFor(() =>
      expect(entries(second).map((entry) => entry.id)).toEqual(['e2', 'e1', 'e3']),
    )

    exchange(first, second)

    expect(entries(first).map((entry) => entry.id)).toEqual(['e1', 'e3'])
    expect(entries(second)).toEqual(entries(first))
    expect(readBlock(second.document, 'e2')).toBeNull()
  })
})

describe('labels in text:labels (DR-0068 5d-1, the switch on)', () => {
  const RICH = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'

  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  // FR-CHECK-080: one step takes the entry and its label, and its undo puts
  // both back, the label with its formatting.
  it('undoes the removal of an entry with its label as it was', async () => {
    setLabelsInRootForTests(true)
    const copy = checklistPage(['A', 'B'])
    writeEntryLabel(copy.document, 'e1', RICH, true)
    refreshSnapshot()
    await removeChecklistItem(row('e1'), checklist)
    expect(readLabelRichText(copy.document, 'e1')).toBeUndefined()
    await Promise.resolve()

    await stepPageHistory('undo')
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e1', 'e2'])
    expect(readLabelRichText(copy.document, 'e1')).toBe(RICH)
    expect(readBlock(copy.document, 'e1')?.label).toBe('Buy milk')
    await stepPageHistory('redo')
    expect(readLabelRichText(copy.document, 'e1')).toBeUndefined()
    expect(labels(copy)).toEqual(['B'])
  })

  // FR-CHECK-081, FR-CHECK-087: a label still in its field moves to the root
  // on its first edit, in one update and one step whose undo writes back the
  // text it showed; a blur, or anything not the label's XML text form,
  // writes nothing.
  it('moves a label still in its field on its first edit, and writes nothing on blur', async () => {
    const copy = checklistPage(['<b>Old</b>', 'B'])
    setLabelsInRootForTests(true)
    expect(readLabelRichText(copy.document, 'e1')).toBeUndefined()
    copy.sent.splice(0)

    await saveChecklistLabel(row('e1'), '<p>Typed on blur</p>', checklist)
    expect(copy.sent).toEqual([])

    await saveChecklistLabel(row('e1'), RICH, checklist)
    expect(copy.sent).toHaveLength(1)
    expect(readLabelRichText(copy.document, 'e1')).toBe(RICH)
    expect(readBlock(copy.document, 'e1')?.label).toBe('Buy milk')

    await stepPageHistory('undo')
    expect(readBlock(copy.document, 'e1')?.label).toBe('<b>Old</b>')
    await stepPageHistory('redo')
    expect(readBlock(copy.document, 'e1')?.label).toBe('Buy milk')
  })
})

describe('the page history of entries', () => {
  // FR-CHECK-069, FR-CHECK-039
  it('undoes and redoes an added entry', async () => {
    const copy = checklistPage(['<p>A</p>'])
    checklistEntriesState.checklistDraft = {
      key: 'draft',
      label: '',
      creating: false,
      afterTargetId: 'e1' as DocumentId,
      indent: 0,
      sectionId: checklist,
    }
    handleChecklistDraftEnter(checklist, '<p>B</p>')
    await vi.waitFor(() => expect(entries(copy)).toHaveLength(2))
    checklistEntriesState.checklistDraft = null

    await stepPageHistory('undo')
    expect(labels(copy)).toEqual(['<p>A</p>'])
    await stepPageHistory('redo')
    expect(labels(copy)).toEqual(['<p>A</p>', '<p>B</p>'])
  })

  // FR-CHECK-069
  it('undoes and redoes a tick and a label', async () => {
    const copy = checklistPage(['<p>A</p>'])
    await toggleChecklist(row('e1'), checklist)
    await saveChecklistLabel(row('e1'), '<p>Ay</p>', checklist)

    await stepPageHistory('undo')
    expect(readBlock(copy.document, 'e1')).toMatchObject({ label: '<p>A</p>', checked: true })
    await stepPageHistory('undo')
    expect(readBlock(copy.document, 'e1')?.checked).toBe(false)
    await stepPageHistory('redo')
    await stepPageHistory('redo')
    expect(readBlock(copy.document, 'e1')).toMatchObject({ label: '<p>Ay</p>', checked: true })
  })

  // FR-CHECK-069: a removed entry comes back whole, where it was.
  it('undoes and redoes the removal of an entry', async () => {
    const copy = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    await toggleChecklist(row('e2'), checklist)
    await indentChecklistItem(row('e2'), 1, checklist)
    await removeChecklistItem(row('e2'), checklist)
    expect(labels(copy)).toEqual(['<p>A</p>', '<p>C</p>'])
    // The removal's step lands once its batch is gathered.
    await Promise.resolve()

    await stepPageHistory('undo')
    expect(entries(copy).map(({ id, label, checked, indent }) => ({ id, label, checked, indent }))).toEqual([
      { id: 'e1', label: '<p>A</p>', checked: false, indent: 0 },
      { id: 'e2', label: '<p>B</p>', checked: true, indent: 1 },
      { id: 'e3', label: '<p>C</p>', checked: false, indent: 0 },
    ])
    await stepPageHistory('redo')
    expect(labels(copy)).toEqual(['<p>A</p>', '<p>C</p>'])
  })

  // FR-CHECK-069, FR-CHECK-034: a reorder moves the entry and back.
  it('undoes and redoes a reorder and an indent', async () => {
    const copy = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    const ids = () => entries(copy).map((entry) => entry.id)
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e3').key, checklist)
    await vi.waitFor(() => expect(ids()).toEqual(['e1', 'e3', 'e2']))
    await indentChecklistItem(row('e3'), 1, checklist)
    expect(readBlock(copy.document, 'e3')?.indent).toBe(1)

    await stepPageHistory('undo')
    expect(readBlock(copy.document, 'e3')?.indent).toBe(0)
    await stepPageHistory('undo')
    expect(ids()).toEqual(['e1', 'e2', 'e3'])
    await stepPageHistory('redo')
    expect(ids()).toEqual(['e1', 'e3', 'e2'])
  })
})

describe('an entry stored pointing at a page', () => {
  // FR-CHECK-092: an entry block stored before FR-CHECK-091 that points at
  // a page reads as a plain entry of the page, with its own tick and label
  // or empty; ticking it writes a field of its block, and the page it
  // pointed at is neither registered nor written, and no document is made.
  it('is shown and ticked as a plain entry, the page it pointed at untouched', async () => {
    const copy = checklistPage(['<p>One</p>'])
    const page = { $ref: newDocumentId(), label: 'title', done: 'done' }
    copy.document.addBlocks(
      JSON.stringify([
        {
          block: { id: 'e2', type: 'entry', checked: true, label: '<p>Own</p>', page },
          parent: checklist,
        },
        { block: { id: 'e3', type: 'entry', page }, parent: checklist },
      ]),
    )
    refreshSnapshot()
    expect(
      blockChecklistItems(checklist).map((item) => [
        item.targetId,
        item.label,
        item.done,
        item.loaded,
      ]),
    ).toEqual([
      ['e1', '<p>One</p>', false, true],
      ['e2', '<p>Own</p>', true, true],
      ['e3', '', false, true],
    ])

    await toggleChecklist(row('e3'), checklist)
    expect(readBlock(copy.document, 'e3')).toMatchObject({ checked: true })
    expect(readBlock(copy.document, 'e3')?.page).toBeUndefined()
    expect(copy.sent).toHaveLength(1)
    expect(JSON.parse(copy.document.references())).toEqual({})
    expect(made).toEqual({ local: 0, batches: 0 })
  })
})

describe('one action is one update of the page', () => {
  /**
   * An automation of the page that counts its runs in `Runs` whenever the
   * checklist's members change: they are got, lost, or moved.
   */
  function countRuns(copy: Copy): () => unknown {
    const document = copy.document
    document.setProperty('Runs', JSON.stringify({ type: 'integer', value: 0 }))
    document.setAutomation(
      'count',
      JSON.stringify({
        name: 'Count',
        enabled: true,
        context: {
          tasks: {
            kind: 'list',
            block: checklist,
            in_page: true,
            fields: { checked: { name: 'checked', type: 'boolean' }, label: { name: 'label', type: 'string' } },
          },
          runs: { kind: 'property', name: 'Runs', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'tasks' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062); an array is no thenable.
        then: [{ kind: 'set', handle: 'runs', value: 'runs + 1' }],
      }),
    )
    document.takeAutomationRuns()
    document.takeLocalChanges()
    refreshSnapshot()
    return () => (parseSnapshot(document).properties.Runs as { value?: unknown } | undefined)?.value
  }

  // FR-CHECK-076
  it('pastes several entries and moves an entry with the ones under it, each as one update that runs a watching automation once', async () => {
    const copy = checklistPage(['<p>One</p>', '<p>Two</p>'])
    const runs = countRuns(copy)

    pasteChecklistEntries(
      row('e1'),
      [
        { html: '<p>A</p>', text: 'A' },
        { html: '<p>B</p>', text: 'B', indent: 1 },
        { html: '<p>C</p>', text: 'C', indent: 1 },
      ],
      checklist,
    )
    expect(labels(copy)).toEqual(['<p>One</p>', '<p>A</p>', '<p>B</p>', '<p>C</p>', '<p>Two</p>'])
    expect(entries(copy).map((entry) => entry.indent)).toEqual([0, 0, 1, 1, 0])
    expect(copy.sent).toHaveLength(1)
    expect(runs()).toBe(1)

    // A with B and C under it goes after Two.
    const list = checklistListFor(checklist)
    const moved = moveChecklistSubtree(list, 1, list.length)
    if (!moved) throw new Error('no move')
    expect(await setChecklistList(checklist, moved)).toBe(true)
    expect(labels(copy)).toEqual(['<p>One</p>', '<p>Two</p>', '<p>A</p>', '<p>B</p>', '<p>C</p>'])
    expect(copy.sent).toHaveLength(2)
    expect(runs()).toBe(2)
  })
})

describe('a write of the page that changes nothing, or is refused in part', () => {
  it('is no failure and no step when it changes nothing', async () => {
    const copy = checklistPage(['<p>One</p>', '<p>Two</p>'])
    clearNotices()
    expect(writePageBlocksOutcome(() => {})).toEqual({ sent: false, refused: null })
    expect(writePageBlocks(() => {})).toBe(false)
    // Fields that hold these values already: success, nothing sent.
    expect(setChecklistEntryFields('e1', { checked: false })).toBe(true)
    // Writing what a field holds after a change sends nothing more.
    expect(setChecklistEntryFields('e2', { checked: true })).toBe(true)
    expect(setChecklistEntryFields('e2', { checked: true })).toBe(true)
    expect(copy.sent).toHaveLength(1)
    expect(noticesState.editorError).toBe('')
    // A forced undo of a tick the entry holds already reports success.
    await toggleChecklist(row('e1'), checklist)
    expect(row('e1').done).toBe(true)
    expect(setChecklistEntryFields('e1', { checked: true })).toBe(true)
  })

  it('sends what was made before a refusal, says why, and reports both', () => {
    const copy = checklistPage(['<p>One</p>'])
    clearNotices()
    const written = writePageBlocksOutcome((document, made) => {
      made(document.setBlockFields('e1', JSON.stringify({ checked: true })))
      throw new Error('the core refused the rest')
    })
    expect(written.sent).toBe(true)
    expect(String(written.refused)).toContain('the core refused the rest')
    expect(copy.sent).toHaveLength(1)
    expect(readBlock(copy.document, 'e1')?.checked).toBe(true)
    expect(noticesState.editorError).toContain('the core refused the rest')
    // A page this device may not write is refused, not a write that changed
    // nothing.
    accessState.pageCanWrite = false
    expect(writePageBlocksOutcome(() => {}).refused).not.toBeNull()
    expect(setChecklistEntryFields('e1', { checked: false })).toBe(false)
    accessState.pageCanWrite = true
  })
})

describe('entries the app does not wholly read', () => {
  /** The fields of block `id` as the page stores them, read from a copy of it. */
  function storedFields(copy: Copy, id: string): Record<string, unknown> {
    const doc = new Y.Doc()
    Y.applyUpdate(doc, copy.document.encodeState())
    const fields: Record<string, unknown> = {}
    for (const [key, value] of pageBlockRoots(doc).fields.entries()) {
      if (key.startsWith(`${id}|`)) fields[key.slice(id.length + 1)] = value
    }
    return fields
  }

  // FR-CHECK-073
  it('an entry whose fields hold another type', async () => {
    const copy = checklistPage(['<p>One</p>'])
    copy.document.setBlockFields(
      'e1',
      JSON.stringify({ checked: 'yes', label: 7, indent: 1.5, color: 'red' }),
    )
    refreshSnapshot()
    expect([row('e1').done, row('e1').label, row('e1').indent]).toEqual([false, '', 0])

    // A tick stores the tick, as a boolean, and nothing else.
    await toggleChecklist(row('e1'), checklist)
    expect(storedFields(copy, 'e1')).toEqual({ checked: true, label: 7, indent: 1.5, color: 'red' })
    expect(row('e1').done).toBe(true)

    // A new label stores the label, as text, and nothing else.
    await saveChecklistLabel(row('e1'), '<p>Named</p>', checklist)
    expect(storedFields(copy, 'e1')).toEqual({
      checked: true,
      label: '<p>Named</p>',
      indent: 1.5,
      color: 'red',
    })
    expect(row('e1').label).toBe('<p>Named</p>')
    expect(noticesState.editorError).toBe('')
  })

  // FR-CHECK-074
  it('keeps a block that is no entry in its place, removes it when asked, and undo puts it back', async () => {
    const copy = checklistPage(['<p>One</p>', '<p>Two</p>'])
    copy.document.addBlocks(
      JSON.stringify([{ block: { id: 'v1', type: 'view', note: 'kept' }, parent: checklist, before: 'e2' }]),
    )
    refreshSnapshot()
    const ids = () => entries(copy).map(({ id }) => id)
    expect(ids()).toEqual(['e1', 'v1', 'e2'])
    expect(row('v1').foreign).toEqual({ type: 'view' })

    // Moving the entries around it keeps it, in its place among them.
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e2').key, checklist)
    await vi.waitFor(() => expect(ids()).toEqual(['e1', 'e2', 'v1']))
    // It has no tick to write.
    await toggleChecklist(row('v1'), checklist)
    expect(readBlock(copy.document, 'v1')).toMatchObject({ id: 'v1', type: 'view', note: 'kept' })

    await removeChecklistItem(row('v1'), checklist)
    expect(ids()).toEqual(['e1', 'e2'])
    await stepPageHistory('undo')
    expect(ids()).toEqual(['e1', 'e2', 'v1'])
    expect(readBlock(copy.document, 'v1')).toMatchObject({ id: 'v1', type: 'view', note: 'kept' })
    expect(row('v1').foreign).toEqual({ type: 'view' })
  })
})
