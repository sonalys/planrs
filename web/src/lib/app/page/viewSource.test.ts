import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_PROPERTIES } from '@/lib/models/canvas/canvas'
import {
  type DocumentId,
  newCanvasObjectId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import type {
  CoreBlock,
  PageSectionEntry,
  ViewSourceState,
} from '@/lib/models/types'

const fake = vi.hoisted(() => ({
  sections: [] as PageSectionEntry[],
  sources: {} as Record<string, ViewSourceState>,
  inside: {} as Record<string, Record<string, CoreBlock[]>>,
  held: {} as Record<string, number>,
  saved: [] as PageSectionEntry[],
  history: [] as Array<{ undo: () => unknown; redo: () => unknown }>,
  unlinked: [] as string[],
  values: {} as Record<string, Record<string, unknown>>,
  options: [] as Array<{ id: string; title: string }>,
  summaries: {} as Record<
    string,
    { properties: Record<string, unknown>; deleted_at?: string | null }
  >,

  objects: [] as PageSectionEntry[],

  pageCanWrite: true,
  canRead: true,
}))

vi.mock('./viewSources.svelte', () => ({
  retainViewSource: (pageId: string) => {
    fake.held[pageId] = (fake.held[pageId] ?? 0) + 1
    let released = false
    return () => {
      if (released) return
      released = true
      fake.held[pageId] = (fake.held[pageId] ?? 0) - 1
    }
  },
  viewSourceState: (pageId: string) => fake.sources[pageId] ?? null,
  viewSourceBlock: (pageId: string, blockId: string) =>
    fake.sources[pageId]?.blocks.find((block) => block.id === blockId) ?? null,
  viewSourceBlocksInside: (pageId: string, blockId: string) =>
    fake.inside[pageId]?.[blockId] ?? [],
  viewSourceSectionContent: () => null,
}))
vi.mock('./pageSections.svelte', () => ({
  pageSectionsState: {
    get pageSections() {
      return fake.sections
    },
  },
  findPageSection: (id: string) =>
    fake.sections.find((section) => section.id === id) ?? null,
  isPageSectionKey: () => true,
  removeSection: vi.fn(),
  savePageSection: async (section: PageSectionEntry) => {
    fake.saved.push(section)
    fake.sections = fake.sections.map((entry) =>
      entry.id === section.id ? section : entry,
    )
    return true
  },
}))
vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    get pageCanWrite() {
      return fake.pageCanWrite
    },
  },
  canReadReference: () => fake.canRead,
  canWriteReference: () => true,
  ensureReferenceMetadata: () => {},
  requirePageWrite: () => true,
}))
vi.mock('./pageHistory', () => ({
  pushPageHistory: (entry: { undo: () => unknown; redo: () => unknown }) => {
    fake.history.push(entry)
  },
}))
vi.mock('./checklistPaste', () => ({
  unlinkChecklistBlock: async (id: string) => {
    fake.unlinked.push(id)
  },
}))
vi.mock('@/lib/app/core/documents.svelte', () => ({
  pageTitle: () => 'Source',
  documentSummary: (id: string) => fake.summaries[id] ?? null,
  isDocumentTrashed: (id: string) => fake.summaries[id]?.deleted_at != null,
}))
vi.mock('./pageProperties.svelte', () => ({
  pagePropertiesState: {
    get propertyDocumentOptions() {
      return fake.options
    },
  },
}))
vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: { selectedId: null },
}))
vi.mock('@/lib/app/canvas/canvasSections.svelte', () => ({
  canvasVirtualSections: () => fake.objects,
}))
vi.mock('./tableData.svelte', () => ({
  tableDataState: {
    get tableDocValues() {
      return fake.values
    },
  },
}))

const {
  chooseViewSourceBlock,
  chooseViewSourcePage,
  closeViewSourceEditor,
  openViewSourceEditor,
  resolveViewTarget,
  saveViewSource,
  syncPageViews,
  unlinkViewSource,
  viewSourceCandidates,
  viewSourceCanUnlink,
  viewSourceEditorUnpublished,
  viewSourceState,
} = await import('./viewSource.svelte')

const SOURCE = newDocumentId()
const OTHER = newDocumentId()
const firstChecklist = newSectionId()
const secondChecklist = newSectionId()
const table = newSectionId()
const nestedView = newSectionId()
const otherText = newSectionId()

function ready(blocks: PageSectionEntry[]): ViewSourceState {
  return { status: 'ready', error: '', blocks, revision: 1 }
}

function viewOf(page: DocumentId, block: PageSectionEntry['id']) {
  return { $ref: page, block }
}

const viewId = newSectionId()

beforeEach(() => {
  closeViewSourceEditor(false)
  fake.sections = [
    { id: viewId, type: 'view', view: viewOf(SOURCE, firstChecklist) },
  ]
  fake.sources = {
    [SOURCE]: ready([
      {
        id: firstChecklist,
        type: 'checklist',
        checklist: { $ref: newDocumentId() },
      },
      {
        id: secondChecklist,
        type: 'checklist',
        checklist: { $ref: newDocumentId() },
      },
      { id: table, type: 'table' },
      { id: nestedView, type: 'view', view: viewOf(OTHER, otherText) },
    ]),
    [OTHER]: ready([{ id: otherText, type: 'text', value: '<p>x</p>' }]),
  }
  fake.held = {}
  fake.saved = []
  fake.history = []
  fake.unlinked = []
  fake.pageCanWrite = true
  fake.canRead = true
  fake.summaries = {}
})

describe('view target', () => {
  it('resolves the block the view names, not the first of its kind', () => {
    const second = resolveViewTarget(viewOf(SOURCE, secondChecklist))
    expect(second.status === 'ready' && second.block.id).toBe(secondChecklist)
    const first = resolveViewTarget(viewOf(SOURCE, firstChecklist))
    expect(first.status === 'ready' && first.block.id).toBe(firstChecklist)
  })
  it('says when the block is gone or the page cannot be read', () => {
    expect(resolveViewTarget(viewOf(SOURCE, newSectionId()))).toEqual({
      status: 'error',
      message: 'The block this view shows was removed from Source.',
    })
    fake.sources[OTHER] = {
      status: 'error',
      error: 'You do not have access to that page.',
      blocks: [],
      revision: 2,
    }
    expect(resolveViewTarget(viewOf(OTHER, otherText))).toEqual({
      status: 'error',
      message: 'You do not have access to that page.',
    })
    expect(resolveViewTarget(viewOf(SOURCE, nestedView)).status).toBe('error')
    expect(resolveViewTarget(viewOf(newDocumentId(), table))).toEqual({
      status: 'loading',
    })
    fake.summaries[SOURCE] = {
      properties: {},
      deleted_at: '2026-12-19T00:00:00Z',
    }
    expect(resolveViewTarget(viewOf(SOURCE, firstChecklist))).toEqual({
      status: 'error',
      message: 'Source page is in Trash.',
    })
  })
  it('holds the pages the views show and lets go of the others', async () => {
    const stop = syncPageViews()
    expect(fake.held[SOURCE]).toBe(1)
    fake.sections = [
      { id: viewId, type: 'view', view: viewOf(OTHER, otherText) },
    ]
    stop()
    const next = syncPageViews()
    await Promise.resolve()
    expect(fake.held).toEqual({ [SOURCE]: 0, [OTHER]: 1 })
    next()
    await Promise.resolve()
    expect(fake.held[OTHER]).toBe(0)
  })
  it('holds the pages the view objects of its canvases show', async () => {
    fake.sections = []
    const object = newDocumentId() as unknown as PageSectionEntry['id']
    fake.objects = [
      { id: object, type: 'view', view: viewOf(OTHER, otherText) },
      {
        id: newDocumentId() as unknown as PageSectionEntry['id'],
        type: 'table',
      },
    ]
    const stop = syncPageViews()
    expect(fake.held).toEqual({ [OTHER]: 1 })
    fake.objects = []
    stop()
    const next = syncPageViews()
    await Promise.resolve()
    expect(fake.held[OTHER]).toBe(0)
    next()
    fake.objects = []
  })
})

describe('view source picker', () => {
  it('opens on the current block, anchors to the inline remap control, and lists the blocks of a chosen page', () => {
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(editor.anchor).toBe(
      `[data-view-remap="${viewId}"], [data-view-draft="${viewId}"]`,
    )
    const host = document.createElement('section')
    host.setAttribute('data-view-link', viewId)
    const remapButton = document.createElement('button')
    remapButton.setAttribute('data-view-remap', viewId)
    host.append(remapButton)
    document.body.append(host)
    try {
      expect(document.querySelector(editor.anchor)).toBe(remapButton)
      remapButton.remove()
      const draftButton = document.createElement('button')
      draftButton.setAttribute('data-view-draft', viewId)
      host.append(draftButton)
      expect(document.querySelector(editor.anchor)).toBe(draftButton)
    } finally {
      host.remove()
    }
    expect(editor.docId).toBe(SOURCE)
    expect(editor.block).toBe(firstChecklist)
    expect(fake.held[SOURCE]).toBe(1)
    expect(viewSourceCandidates(editor).map((block) => block.id)).toEqual([
      firstChecklist,
      secondChecklist,
      table,
    ])
    expect(viewSourceEditorUnpublished(editor)).toBe(false)

    chooseViewSourcePage(OTHER)
    expect(editor.block).toBeNull()
    expect(fake.held).toEqual({ [SOURCE]: 0, [OTHER]: 1 })
    expect(viewSourceEditorUnpublished(editor)).toBe(true)

    chooseViewSourcePage(null)
    expect(editor.docId).toBeNull()
    expect(fake.held[OTHER]).toBe(0)
    chooseViewSourcePage(OTHER)
    expect(fake.held[OTHER]).toBe(1)

    closeViewSourceEditor(false)
    expect(fake.held[OTHER]).toBe(0)
  })
  it('points the view at the chosen block, with undo and redo', async () => {
    openViewSourceEditor(viewId)
    chooseViewSourceBlock(table)
    await saveViewSource()

    expect(fake.saved).toEqual([
      { id: viewId, type: 'view', view: { $ref: SOURCE, block: table } },
    ])
    expect(viewSourceState.viewSourceEditor).toBeNull()
    expect(fake.held[SOURCE]).toBe(0)

    await fake.history[0]?.undo()
    expect(fake.sections[0]?.view).toEqual(viewOf(SOURCE, firstChecklist))
    await fake.history[0]?.redo()
    expect(fake.sections[0]?.view).toEqual(viewOf(SOURCE, table))
  })
  it('never offers or shows an image block', async () => {
    const image = newSectionId()
    const blob = newDocumentId()
    fake.sources[SOURCE] = ready([
      { id: table, type: 'table' },
      { id: image, type: 'image', image: { blob, alt: 'Diagram' } },
    ])
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(viewSourceCandidates(editor).map((block) => block.id)).toEqual([
      table,
    ])
    chooseViewSourceBlock(image)
    await saveViewSource()
    expect(viewSourceState.viewSourceEditor?.error).toBe(
      'A view cannot show an image.',
    )
    expect(fake.saved).toEqual([])
    expect(resolveViewTarget(viewOf(SOURCE, image))).toEqual({
      status: 'error',
      message: 'A view cannot show an image.',
    })
  })
  it('never offers or shows a link block', async () => {
    const link = newSectionId()
    fake.sources[SOURCE] = ready([
      { id: table, type: 'table' },
      { id: link, type: 'link', link: { href: 'https://example.com/' } },
    ])
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(viewSourceCandidates(editor).map((block) => block.id)).toEqual([
      table,
    ])
    chooseViewSourceBlock(link)
    await saveViewSource()
    expect(viewSourceState.viewSourceEditor?.error).toBe(
      'A view cannot show a link.',
    )
    expect(fake.saved).toEqual([])
    expect(resolveViewTarget(viewOf(SOURCE, link))).toEqual({
      status: 'error',
      message: 'A view cannot show a link.',
    })
  })
  it('offers map blocks and never offers or shows poll, file, math, embed, or comments blocks', async () => {
    const poll = newSectionId()
    const map = newSectionId()
    const file = newSectionId()
    const math = newSectionId()
    const embed = newSectionId()
    const comments = newSectionId()
    const blob = newDocumentId()
    fake.sources[SOURCE] = ready([
      { id: table, type: 'table' },
      { id: poll, type: 'poll', poll: { question: 'Q?' } },
      { id: map, type: 'map' },
      {
        id: file,
        type: 'file',
        file: {
          blob,
          name: 'doc.pdf',
          mediaType: 'application/pdf',
          size: 100,
        },
      },
      { id: math, type: 'math', math: { latex: 'x^2' } },
      {
        id: embed,
        type: 'embed',
        embed: {
          url: 'https://example.com',
          embedUrl: 'https://example.com',
        },
      },
      { id: comments, type: 'comments', comments: {} },
    ])
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(viewSourceCandidates(editor).map((block) => block.id)).toEqual([
      table,
      map,
    ])
    expect(resolveViewTarget(viewOf(SOURCE, map)).status).toBe('ready')
    for (const id of [poll, file, math, embed, comments]) {
      chooseViewSourceBlock(id)
      await saveViewSource()
      expect(viewSourceState.viewSourceEditor?.error).toContain(
        'A view cannot show',
      )
      expect(resolveViewTarget(viewOf(SOURCE, id)).status).toBe('error')
    }
    expect(fake.saved).toEqual([])
  })
  it('refuses a block that is gone or is a view', async () => {
    openViewSourceEditor(viewId)
    chooseViewSourceBlock(nestedView)
    await saveViewSource()
    expect(viewSourceState.viewSourceEditor?.error).toBe(
      'A view cannot show another view.',
    )
    chooseViewSourceBlock(newSectionId())
    await saveViewSource()
    expect(viewSourceState.viewSourceEditor?.error).toBe(
      'That block is no longer on its page.',
    )
    expect(fake.saved).toEqual([])
  })
  it('offers unlink only while the view shows a checklist', async () => {
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(viewSourceCanUnlink(editor)).toBe(true)
    await unlinkViewSource()
    expect(fake.unlinked).toEqual([viewId])

    fake.sections = [{ id: viewId, type: 'view', view: viewOf(SOURCE, table) }]
    openViewSourceEditor(viewId)
    const tableEditor = viewSourceState.viewSourceEditor
    if (!tableEditor) throw new Error('picker missing')
    expect(viewSourceCanUnlink(tableEditor)).toBe(false)
  })
  it('offers unlink of a checklist of entry blocks to a writer of this page who reads the source', async () => {
    const entries = newSectionId()
    fake.sources[SOURCE] = ready([{ id: entries, type: 'checklist' }])
    fake.sections = [
      { id: viewId, type: 'view', view: viewOf(SOURCE, entries) },
    ]
    openViewSourceEditor(viewId)
    const editor = viewSourceState.viewSourceEditor
    if (!editor) throw new Error('picker missing')
    expect(viewSourceCanUnlink(editor)).toBe(true)

    fake.canRead = false
    expect(viewSourceCanUnlink(editor)).toBe(false)
    fake.canRead = true
    fake.pageCanWrite = false
    expect(viewSourceCanUnlink(editor)).toBe(false)
    fake.pageCanWrite = true
    const object = newSectionId()
    fake.objects = [{ id: object, type: 'view', view: viewOf(SOURCE, entries) }]
    fake.sections = []
    expect(viewSourceCanUnlink({ ...editor, sectionId: object })).toBe(false)
    fake.objects = []
  })
})

describe('canvas view', () => {
  it('draws the canvas of another page for a reader', async () => {
    const { canvasObjects } = await import('@/lib/app/canvas/canvas.svelte')
    const { pageDocumentState } = await import('./pageDocument.svelte')
    const sourcePage = newDocumentId()
    const canvasId = newSectionId()
    const object = newCanvasObjectId()
    const objectBlock: CoreBlock = {
      id: object,
      type: 'canvas_object',
      parent: canvasId,
      shape: { type: 'string', value: 'rectangle' },
      x: { type: 'float', value: 10 },
      y: { type: 'float', value: 20 },
    }
    pageDocumentState.snapshot = {
      ...pageDocumentState.snapshot,
      inside: { [canvasId]: [objectBlock] },
    }
    fake.inside = { [sourcePage]: { [canvasId]: [objectBlock] } }
    const canvas: PageSectionEntry = {
      id: canvasId,
      type: 'canvas',
    }
    const [writable] = canvasObjects(canvas, true)
    expect(writable?.locked).toEqual([])
    const [viewed] = canvasObjects(canvas, false, sourcePage)
    expect(viewed?.locked).toEqual([...CANVAS_PROPERTIES])
  }, 30_000)
  it('offers pages as sources, not the parts of a page', () => {
    const page = newDocumentId()
    const childPage = newDocumentId()
    const list = newDocumentId()
    const object = newDocumentId()
    fake.options = [page, childPage, list, object].map((id) => ({
      id,
      title: id,
    }))
    fake.summaries = {
      [page]: { properties: { folder: 'projects' } },
      [childPage]: { properties: {} },
      [list]: { properties: { parent: page } },
      [object]: { properties: { parent: page, source: 'canvas' } },
    }

    expect(viewSourceState.viewSourcePageOptions.map(({ id }) => id)).toEqual([
      page,
      childPage,
    ])
  })
})
