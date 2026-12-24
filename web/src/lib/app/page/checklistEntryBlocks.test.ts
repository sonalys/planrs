import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { moveChecklistSubtree } from '@/lib/models/page/checklistIndent'
import { PAGE_TEMPLATE_SECTIONS } from '@/lib/models/documentShapes'
import {
  type CanvasObjectId,
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'

const made = vi.hoisted(() => ({ local: 0, batches: 0 }))
vi.mock('@/lib/api/replicas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/replicas')>()),
  createLocalDocument: () => {
    made.local += 1
    return new Promise(() => {})
  },
}))

const {
  pageDocumentState,
  refreshSnapshot,
  writePageBlocks,
  writePageBlocksOutcome,
} = await import('./pageDocument.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { accessState } = await import('@/lib/app/core/access.svelte')
const {
  blockChecklistItems,
  checklistListFor,
  setChecklistEntryFields,
  setChecklistList,
} = await import('./blockChecklists.svelte')
const {
  backspaceChecklistEntryStart,
  backspaceEmptyChecklistEntry,
  checklistEntriesState,
  commitChecklistDraft,
  handleChecklistDraftEnter,
  navigateChecklistDraft,
} = await import('./checklistEntries.svelte')
const { cutChecklistSelection, removeChecklistItem, toggleChecklist } =
  await import('./checklistItems.svelte')
const { handleChecklistReorderKeydown, indentChecklistItem } = await import(
  './checklistReorder.svelte'
)
const { pageSectionsState } = await import('./pageSections.svelte')
const { clearPageHistory, stepPageHistory } = await import('./pageHistory')
const { workspace } = await import('@/lib/app/core/connection.svelte')
const { newChecklistBlock, pasteChecklistEntries } = await import(
  './checklistPaste'
)
const { noticesState, clearNotices } = await import(
  '@/lib/app/core/notices.svelte'
)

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

function open(copy: Copy): void {
  routingState.selectedId = page
  pageDocumentState.crdt = copy.document
  pageDocumentState.socket = copy.socket
  refreshSnapshot()
}

function checklistPage(labels: string[]): Copy {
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
  const copy = copyOf(document)
  open(copy)
  return copy
}

function secondCopy(copy: Copy): Copy {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(copy.document.encodeState())
  return copyOf(document)
}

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
  const item = blockChecklistItems(checklist).find(
    (entry) => entry.targetId === id,
  )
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
    expect(labels(copy)).toEqual(['<p>One</p>', 'Two', 'Three'])
    expect(entries(copy).map((entry) => entry.indent ?? 0)).toEqual([0, 1, 1])
    expect(rows().every((item) => item.loaded)).toBe(true)
    expect(copy.sent).toHaveLength(2)
    expect(made.local).toBe(0)
    expect(checklistEntriesState.checklistDraft?.afterTargetId).toBe(
      rows()[2]?.targetId,
    )
  })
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
  it('ticks an entry as its field and relabels it in its label', async () => {
    const copy = checklistPage(['One'])
    await toggleChecklist(row('e1'), checklist)
    expect(row('e1').done).toBe(true)
    expect(readBlock(copy.document, 'e1')?.checked).toBe(true)
    expect(setChecklistEntryFields('e1', { label: 'Uno' })).toBe(true)
    refreshSnapshot()
    expect(row('e1').label).toBe('Uno')
    expect(labels(copy)).toEqual(['Uno'])
    expect(readLabelRichText(copy.document, 'e1')).toBe(
      '<rich-text v="1"><p>Uno</p></rich-text>',
    )
    expect(noticesState.editorError).toBe('')
  })
})

describe('a checklist of a list document stored before', () => {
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

    await vi.waitFor(() => expect(labels(copy)).toEqual(['New']))
    expect(blockChecklistItems(checklist).map((item) => item.label)).toEqual([
      'New',
    ])
    expect(made.local).toBe(0)
    expect(batch).not.toHaveBeenCalled()
    batch.mockRestore()
  })
})

describe('a canvas checklist object', () => {
  function canvasPage(object: CanvasObjectId, canvas: string): Copy {
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    document.insertPageBlock(0, JSON.stringify({ id: canvas, type: 'canvas' }))
    document.addBlocks(
      JSON.stringify([
        {
          block: {
            id: object,
            type: 'checklist',
            shape: { type: 'string', value: 'block' },
            block: { type: 'checklist', checklist: { $ref: newDocumentId() } },
          },
          parent: canvas,
          before: null,
        },
      ]),
    )
    const copy = copyOf(document)
    open(copy)
    return copy
  }

  function addFirst(object: CanvasObjectId, label: string): void {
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
  it('keeps its entries in its checklist block inside the canvas, and two concurrent first entries merge', async () => {
    const object = newCanvasObjectId()
    const canvas = newSectionId()
    const first = canvasPage(object, canvas)
    const second = secondCopy(first)
    expect(blockChecklistItems(object)).toEqual([])

    addFirst(object, '<p>Mine</p>')
    await vi.waitFor(() =>
      expect(readBlocksInside(first.document, object)).toHaveLength(1),
    )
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
      'Mine',
    ])
    open(second)
    addFirst(object, '<p>Theirs</p>')
    await vi.waitFor(() =>
      expect(readBlocksInside(second.document, object)).toHaveLength(1),
    )
    exchange(first, second)
    for (const copy of [first, second]) {
      expect(
        readBlocksInside(copy.document, canvas).map((block) => block.id),
      ).toEqual([object])
      expect(
        readBlocksInside(copy.document, object)
          .map((entry) => entry.label)
          .toSorted(),
      ).toEqual(['Mine', 'Theirs'])
    }
    expect(readBlocksInside(first.document, object)).toEqual(
      readBlocksInside(second.document, object),
    )
  })
  it('refuses an entry into a removed canvas or removed canvas checklist without recreating a zombie block', async () => {
    const object = newCanvasObjectId()
    const canvas = newSectionId()
    const first = canvasPage(object, canvas)
    first.document.removeBlockTrees(JSON.stringify([canvas]))

    addFirst(object, '<p>Late</p>')

    await vi.waitFor(() =>
      expect(noticesState.editorError).toContain('Could not add "Late"'),
    )
    expect(first.sent).toHaveLength(0)
    expect(readBlock(first.document, object)).toBeNull()
    clearNotices()
    const secondObject = newCanvasObjectId()
    const secondCanvas = newSectionId()
    const second = canvasPage(secondObject, secondCanvas)
    second.document.removeBlockTrees(JSON.stringify([secondObject]))

    addFirst(secondObject, '<p>Orphan</p>')

    await vi.waitFor(() =>
      expect(noticesState.editorError).toContain('Could not add "Orphan"'),
    )
    expect(second.sent).toHaveLength(0)
    expect(readBlock(second.document, secondObject)).toBeNull()
  })
})

describe('entries changed on two devices at once', () => {
  it('keeps an entry added, ticked, relabelled, indented, and moved on either device', async () => {
    const first = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    const second = secondCopy(first)
    await toggleChecklist(row('e1'), checklist)
    await indentChecklistItem(row('e2'), 1, checklist)
    pasteChecklistEntries(row('e3'), [{ html: '', text: 'D' }], checklist)
    const pasted = entries(first).at(-1)
    open(second)
    setChecklistEntryFields('e1', { label: 'Alpha' })
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e3').key, checklist)
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e3').key, checklist)
    await vi.waitFor(() =>
      expect(entries(second).map((entry) => entry.id)).toEqual([
        'e3',
        'e1',
        'e2',
      ]),
    )

    exchange(first, second)

    const merged = entries(first)
    expect(entries(second)).toEqual(merged)
    expect(merged.map((entry) => entry.id)).toEqual([
      'e3',
      'e1',
      'e2',
      pasted?.id,
    ])
    expect(merged[1]).toMatchObject({ label: 'Alpha', checked: true })
    expect(merged[2]?.indent).toBe(1)
    expect(pasted).toMatchObject({ label: 'D', checked: false })
    open(first)
    expect(blockChecklistItems(checklist).map((item) => item.targetId)).toEqual(
      merged.map((entry) => entry.id),
    )
  })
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
    expect(labels(first).toSorted()).toEqual(['<p>A</p>', 'Mine', 'Theirs'])
  })
  it('keeps an entry removed while the other device ticks, relabels, and moves it', async () => {
    const first = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    const second = secondCopy(first)
    await removeChecklistItem(row('e2'), checklist)
    expect(entries(first).map((entry) => entry.id)).toEqual(['e1', 'e3'])

    open(second)
    await toggleChecklist(row('e2'), checklist)
    setChecklistEntryFields('e2', { label: 'Bee' })
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e2').key, checklist)
    await vi.waitFor(() =>
      expect(entries(second).map((entry) => entry.id)).toEqual([
        'e2',
        'e1',
        'e3',
      ]),
    )

    exchange(first, second)

    expect(entries(first).map((entry) => entry.id)).toEqual(['e1', 'e3'])
    expect(entries(second)).toEqual(entries(first))
    expect(readBlock(second.document, 'e2')).toBeNull()
  })
})

describe('labels in text:labels (DR-0068 5d-1, 5d-2)', () => {
  const RICH = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'

  function writeRichLabel(document: WasmCrdtDocument, id: string): void {
    const shown = readBlock(document, id)
    if (!shown) throw new Error(`no entry ${id}`)
    const { parent, ...block } = shown
    document.addBlocks(JSON.stringify([{ block, parent, label: RICH }]))
  }
  it('undoes the removal of an entry with its label as it was', async () => {
    const copy = checklistPage(['A', 'B'])
    writeRichLabel(copy.document, 'e1')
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
})

describe('the page history of entries', () => {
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
    handleChecklistDraftEnter(checklist, '<p>Buy <strong>milk</strong></p>')
    await vi.waitFor(() => expect(entries(copy)).toHaveLength(2))
    checklistEntriesState.checklistDraft = null
    const addedId = entries(copy)[1]?.id ?? ''
    const richLabel = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'
    expect(readLabelRichText(copy.document, addedId)).toBe(richLabel)

    await stepPageHistory('undo')
    expect(labels(copy)).toEqual(['<p>A</p>'])
    expect(readLabelRichText(copy.document, addedId)).toBeUndefined()
    await stepPageHistory('redo')
    expect(labels(copy)).toEqual(['<p>A</p>', 'Buy milk'])
    expect(readLabelRichText(copy.document, addedId)).toBe(richLabel)
  })
  it('undoes and redoes a tick', async () => {
    const copy = checklistPage(['A'])
    await toggleChecklist(row('e1'), checklist)

    await stepPageHistory('undo')
    expect(readBlock(copy.document, 'e1')).toMatchObject({
      label: 'A',
      checked: false,
    })
    await stepPageHistory('redo')
    expect(readBlock(copy.document, 'e1')).toMatchObject({
      label: 'A',
      checked: true,
    })
  })
  it('undoes and redoes the removal of an entry', async () => {
    const copy = checklistPage(['<p>A</p>', '<p>B</p>', '<p>C</p>'])
    await toggleChecklist(row('e2'), checklist)
    await indentChecklistItem(row('e2'), 1, checklist)
    await removeChecklistItem(row('e2'), checklist)
    expect(labels(copy)).toEqual(['<p>A</p>', '<p>C</p>'])
    await Promise.resolve()

    await stepPageHistory('undo')
    expect(
      entries(copy).map(({ id, label, checked, indent }) => ({
        id,
        label,
        checked,
        indent,
      })),
    ).toEqual([
      { id: 'e1', label: '<p>A</p>', checked: false, indent: 0 },
      { id: 'e2', label: '<p>B</p>', checked: true, indent: 1 },
      { id: 'e3', label: '<p>C</p>', checked: false, indent: 0 },
    ])
    await stepPageHistory('redo')
    expect(labels(copy)).toEqual(['<p>A</p>', '<p>C</p>'])
  })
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
  it('is shown and ticked as a plain entry, the page it pointed at untouched', async () => {
    const copy = checklistPage(['<p>One</p>'])
    const page = { $ref: newDocumentId(), label: 'title', done: 'done' }
    copy.document.addBlocks(
      JSON.stringify([
        {
          block: {
            id: 'e2',
            type: 'entry',
            checked: true,
            label: '<p>Own</p>',
            page,
          },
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
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
          },
          runs: { kind: 'property', name: 'Runs', type: 'integer' },
        },
        when: [{ kind: 'changed', handle: 'tasks' }],
        if: [],
        then: [{ kind: 'set', handle: 'runs', value: 'runs + 1' }],
      }),
    )
    document.takeAutomationRuns()
    document.takeLocalChanges()
    refreshSnapshot()
    return () =>
      (
        parseSnapshot(document).properties.Runs as
          | { value?: unknown }
          | undefined
      )?.value
  }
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
    expect(labels(copy)).toEqual(['<p>One</p>', 'A', 'B', 'C', '<p>Two</p>'])
    expect(entries(copy).map((entry) => entry.indent)).toEqual([0, 0, 1, 1, 0])
    expect(copy.sent).toHaveLength(1)
    expect(runs()).toBe(1)
    const list = checklistListFor(checklist)
    const moved = moveChecklistSubtree(list, 1, list.length)
    if (!moved) throw new Error('no move')
    expect(await setChecklistList(checklist, moved)).toBe(true)
    expect(labels(copy)).toEqual(['<p>One</p>', '<p>Two</p>', 'A', 'B', 'C'])
    expect(copy.sent).toHaveLength(2)
    expect(runs()).toBe(2)
  })
})

describe('a write of the page that changes nothing, or is refused in part', () => {
  it('is no failure and no step when it changes nothing', async () => {
    const copy = checklistPage(['<p>One</p>', '<p>Two</p>'])
    clearNotices()
    expect(writePageBlocksOutcome(() => {})).toEqual({
      sent: false,
      refused: null,
    })
    expect(writePageBlocks(() => {})).toBe(false)
    expect(setChecklistEntryFields('e1', { checked: false })).toBe(true)
    expect(setChecklistEntryFields('e2', { checked: true })).toBe(true)
    expect(setChecklistEntryFields('e2', { checked: true })).toBe(true)
    expect(copy.sent).toHaveLength(1)
    expect(noticesState.editorError).toBe('')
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
    accessState.pageCanWrite = false
    expect(writePageBlocksOutcome(() => {}).refused).not.toBeNull()
    expect(setChecklistEntryFields('e1', { checked: false })).toBe(false)
    accessState.pageCanWrite = true
  })
})

describe('entries the app does not wholly read', () => {
  function storedFields(copy: Copy, id: string): Record<string, unknown> {
    const raw = readBlock(copy.document, id) as Record<string, unknown> | null
    if (!raw) return {}
    const { id: _id, type: _type, parent: _parent, label: _label, ...rest } = raw
    return rest
  }
  it('an entry whose fields hold another type', async () => {
    const copy = checklistPage(['One'])
    copy.document.setBlockFields(
      'e1',
      JSON.stringify({ checked: 'yes', label: 7, indent: 1.5, color: 'red' }),
    )
    refreshSnapshot()
    expect([row('e1').done, row('e1').label, row('e1').indent]).toEqual([
      false,
      'One',
      0,
    ])
    await toggleChecklist(row('e1'), checklist)
    expect(storedFields(copy, 'e1')).toEqual({
      checked: true,
      indent: 0,
      color: 'red',
    })
    expect(row('e1').done).toBe(true)
    expect(setChecklistEntryFields('e1', { label: 'Named' })).toBe(true)
    refreshSnapshot()
    expect(storedFields(copy, 'e1')).toEqual({
      checked: true,
      indent: 0,
      color: 'red',
    })
    expect(row('e1').label).toBe('Named')
    expect(noticesState.editorError).toBe('')
  })
  it('keeps a block that is no entry in its place, removes it when asked, and undo puts it back', async () => {
    const copy = checklistPage(['<p>One</p>', '<p>Two</p>'])
    copy.document.addBlocks(
      JSON.stringify([
        {
          block: { id: 'v1', type: 'view', note: 'kept' },
          parent: checklist,
          before: 'e2',
        },
      ]),
    )
    refreshSnapshot()
    const ids = () => entries(copy).map(({ id }) => id)
    expect(ids()).toEqual(['e1', 'v1', 'e2'])
    expect(row('v1').foreign).toEqual({ type: 'view' })
    handleChecklistReorderKeydown(altArrow('ArrowUp'), row('e2').key, checklist)
    await vi.waitFor(() => expect(ids()).toEqual(['e1', 'e2', 'v1']))
    await toggleChecklist(row('v1'), checklist)
    expect(readBlock(copy.document, 'v1')).toMatchObject({
      id: 'v1',
      type: 'view',
      note: 'kept',
    })

    await removeChecklistItem(row('v1'), checklist)
    expect(ids()).toEqual(['e1', 'e2'])
    await stepPageHistory('undo')
    expect(ids()).toEqual(['e1', 'e2', 'v1'])
    expect(readBlock(copy.document, 'v1')).toMatchObject({
      id: 'v1',
      type: 'view',
      note: 'kept',
    })
    expect(row('v1').foreign).toEqual({ type: 'view' })
  })
})

describe('destroying empty checklist blocks', () => {
  function emptyChecklistPage(): Copy {
    const copy = checklistPage([])
    return copy
  }

  function openEmptyDraft(): void {
    checklistEntriesState.checklistDraft = {
      key: 'draft:empty',
      label: '',
      creating: false,
      afterTargetId: null,
      indent: 0,
      sectionId: checklist,
    }
  }

  it('destroys the block when removing the last item and restores block + item on single undo', async () => {
    clearPageHistory()
    const copy = checklistPage(['<p>Only item</p>'])
    await removeChecklistItem(row('e1'), checklist)
    expect(readBlock(copy.document, checklist)).toBeNull()

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(labels(copy)).toEqual(['<p>Only item</p>'])

    await stepPageHistory('redo')
    expect(readBlock(copy.document, checklist)).toBeNull()
  })

  it('destroys the block when cutting all items and restores block + all items on single undo', async () => {
    clearPageHistory()
    const copy = checklistPage(['<p>First</p>', '<p>Second</p>'])
    cutChecklistSelection([row('e1'), row('e2')], checklist)
    await vi.waitFor(() => expect(readBlock(copy.document, checklist)).toBeNull())

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(labels(copy)).toEqual(['<p>First</p>', '<p>Second</p>'])
  })

  it('destroys an empty checklist on Enter, blur, Backspace, and arrow navigation of an empty draft', async () => {
    for (const leave of [
      () => handleChecklistDraftEnter(checklist, '<p></p>'),
      async () => {
        await commitChecklistDraft('<p></p>', 'draft:empty')
        await Promise.resolve()
      },
      () => backspaceEmptyChecklistEntry(checklist, null),
      () => navigateChecklistDraft(1, checklist),
    ]) {
      clearPageHistory()
      const copy = emptyChecklistPage()
      openEmptyDraft()
      await leave()
      await vi.waitFor(() =>
        expect(readBlock(copy.document, checklist)).toBeNull(),
      )
      expect(checklistEntriesState.checklistDraft).toBeNull()
    }
  })

  it('destroys an empty checklist on undo of adding its first item and restores both on redo', async () => {
    clearPageHistory()
    const copy = emptyChecklistPage()
    openEmptyDraft()
    handleChecklistDraftEnter(checklist, '<p>First item</p>')
    await vi.waitFor(() => expect(entries(copy)).toHaveLength(1))
    checklistEntriesState.checklistDraft = null

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).toBeNull()

    await stepPageHistory('redo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(labels(copy)).toEqual(['First item'])
  })

  it('keeps the page non-empty by replacing a sole empty checklist with a text block', async () => {
    clearPageHistory()
    const copy = emptyChecklistPage()
    openEmptyDraft()
    await backspaceEmptyChecklistEntry(checklist, null)
    await vi.waitFor(() =>
      expect(readBlock(copy.document, checklist)).toBeNull(),
    )
    const remaining = pageSectionsState.pageSections
    expect(remaining.length).toBeGreaterThanOrEqual(1)
    expect(remaining[0]?.type).toBe('text')
  })
})

describe('converting the first checklist entry to a text block on Backspace at pos 0', () => {
  function richChecklistPage(
    items: Array<{
      id: string
      label: string
      richText?: string
      checked?: boolean
      indent?: number
    }>,
    beforeBlocks: Array<Record<string, unknown>> = [],
  ): Copy {
    const document = new WasmCrdtDocument()
    document.defineShape('page', JSON.stringify(PAGE_TEMPLATE_SECTIONS))
    let index = 0
    for (const block of beforeBlocks) {
      document.insertPageBlock(index, JSON.stringify(block))
      index += 1
    }
    document.insertPageBlock(
      index,
      JSON.stringify({ id: checklist, type: 'checklist' }),
    )
    document.addBlocks(
      JSON.stringify(
        items.map(({ id, label, richText, checked = false, indent }) => ({
          block: {
            id,
            type: 'entry',
            checked,
            label,
            ...(indent ? { indent } : {}),
          },
          parent: checklist,
          ...(richText !== undefined ? { label: richText } : {}),
        })),
      ),
    )
    const copy = copyOf(document)
    open(copy)
    return copy
  }

  it('removes the first entry from a multi-entry checklist, creates a text block before it with rich text, normalizes child indents, and undoes/redoes cleanly', async () => {
    clearPageHistory()
    const richXml = '<rich-text v="1"><p><b>Buy</b> <i>milk</i></p></rich-text>'
    const copy = richChecklistPage([
      { id: 'e1', label: 'Buy milk', richText: richXml, checked: true },
      { id: 'e2', label: 'Oat', indent: 1 },
      { id: 'e3', label: 'Unsweetened', indent: 2 },
      { id: 'e4', label: 'Bread', indent: 0 },
    ])
    const peer = secondCopy(copy)

    const handled = backspaceChecklistEntryStart(checklist, row('e1'))
    expect(handled).toBe(true)

    const sectionsAfter = pageSectionsState.pageSections
    expect(sectionsAfter).toHaveLength(2)
    expect(sectionsAfter[0]?.type).toBe('text')
    expect(sectionsAfter[0]?.value).toBe('<p><strong>Buy</strong> <em>milk</em></p>')
    expect(sectionsAfter[1]?.id).toBe(checklist)
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e2', 'e3', 'e4'])
    expect(entries(copy).map((entry) => entry.indent ?? 0)).toEqual([0, 1, 0])
    expect(readLabelRichText(copy.document, 'e1')).toBeUndefined()

    exchange(copy, peer)
    expect(parseSnapshot(peer.document).blocks?.map((b) => b.type)).toEqual([
      'text',
      'checklist',
    ])
    expect(readBlocksInside(peer.document, checklist).map((e) => e.id)).toEqual(
      ['e2', 'e3', 'e4'],
    )

    await stepPageHistory('undo')
    expect(pageSectionsState.pageSections.map((section) => section.id)).toEqual([
      checklist,
    ])
    expect(entries(copy).map((entry) => entry.id)).toEqual([
      'e1',
      'e2',
      'e3',
      'e4',
    ])
    expect(entries(copy).map((entry) => entry.indent ?? 0)).toEqual([
      0, 1, 2, 0,
    ])
    expect(entries(copy)[0]?.checked).toBe(true)
    expect(readLabelRichText(copy.document, 'e1')).toBe(richXml)

    exchange(copy, peer)
    expect(parseSnapshot(peer.document).blocks?.map((b) => b.id)).toEqual([
      checklist,
    ])
    expect(readLabelRichText(peer.document, 'e1')).toBe(richXml)

    await stepPageHistory('redo')
    expect(pageSectionsState.pageSections.map((s) => s.type)).toEqual([
      'text',
      'checklist',
    ])
    expect(pageSectionsState.pageSections[0]?.value).toBe(
      '<p><strong>Buy</strong> <em>milk</em></p>',
    )
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e2', 'e3', 'e4'])
    expect(entries(copy).map((entry) => entry.indent ?? 0)).toEqual([0, 1, 0])
  })

  it('removes the checklist block when the first entry is the only entry, converts it to its own text block, and undoes/redoes cleanly', async () => {
    clearPageHistory()
    const introId = newSectionId()
    const richXml = '<rich-text v="1"><p><b>Only</b> task</p></rich-text>'
    const copy = richChecklistPage(
      [{ id: 'e1', label: 'Only task', richText: richXml, checked: true }],
      [{ id: introId, type: 'text', value: '<p>Intro</p>' }],
    )

    expect(backspaceChecklistEntryStart(checklist, row('e1'))).toBe(true)
    expect(readBlock(copy.document, checklist)).toBeNull()
    expect(pageSectionsState.pageSections.map((s) => s.type)).toEqual([
      'text',
      'text',
    ])
    expect(pageSectionsState.pageSections[0]?.id).toBe(introId)
    expect(pageSectionsState.pageSections[1]?.value).toBe(
      '<p><strong>Only</strong> task</p>',
    )

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(pageSectionsState.pageSections.map((s) => s.id)).toEqual([
      introId,
      checklist,
    ])
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e1'])
    expect(entries(copy)[0]?.checked).toBe(true)
    expect(readLabelRichText(copy.document, 'e1')).toBe(richXml)

    await stepPageHistory('redo')
    expect(readBlock(copy.document, checklist)).toBeNull()
    expect(pageSectionsState.pageSections.map((s) => s.type)).toEqual([
      'text',
      'text',
    ])
    expect(pageSectionsState.pageSections[1]?.value).toBe(
      '<p><strong>Only</strong> task</p>',
    )
  })

  it('converts an empty first entry to an empty text block and restores it on undo', async () => {
    clearPageHistory()
    const copy = richChecklistPage([
      { id: 'e1', label: '', richText: '<rich-text v="1"><p></p></rich-text>' },
    ])

    expect(backspaceChecklistEntryStart(checklist, row('e1'))).toBe(true)
    expect(readBlock(copy.document, checklist)).toBeNull()
    expect(pageSectionsState.pageSections).toHaveLength(1)
    expect(pageSectionsState.pageSections[0]?.type).toBe('text')
    expect(pageSectionsState.pageSections[0]?.value).toBe('')

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e1'])
  })

  it('converts a draft on an empty checklist to a text block and restores the checklist + draft on undo', async () => {
    clearPageHistory()
    const copy = checklistPage([])
    checklistEntriesState.checklistDraft = {
      key: 'draft:first',
      label: '<p>Draft text</p>',
      creating: false,
      afterTargetId: null,
      indent: 0,
      sectionId: checklist,
    }

    expect(
      backspaceChecklistEntryStart(checklist, null, '<p>Draft text</p>'),
    ).toBe(true)
    expect(readBlock(copy.document, checklist)).toBeNull()
    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(pageSectionsState.pageSections).toHaveLength(1)
    expect(pageSectionsState.pageSections[0]?.type).toBe('text')
    expect(pageSectionsState.pageSections[0]?.value).toBe('<p>Draft text</p>')

    await stepPageHistory('undo')
    expect(readBlock(copy.document, checklist)).not.toBeNull()
    expect(checklistEntriesState.checklistDraft?.sectionId).toBe(checklist)
    expect(checklistEntriesState.checklistDraft?.label).toBe('<p>Draft text</p>')

    await stepPageHistory('redo')
    expect(readBlock(copy.document, checklist)).toBeNull()
    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(pageSectionsState.pageSections[0]?.value).toBe('<p>Draft text</p>')
  })

  it('ignores non-first entries and read-only pages', () => {
    clearPageHistory()
    const copy = checklistPage(['First', 'Second'])

    expect(backspaceChecklistEntryStart(checklist, row('e2'))).toBe(false)
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e1', 'e2'])

    accessState.pageCanWrite = false
    expect(backspaceChecklistEntryStart(checklist, row('e1'))).toBe(false)
    expect(entries(copy).map((entry) => entry.id)).toEqual(['e1', 'e2'])
  })
})
