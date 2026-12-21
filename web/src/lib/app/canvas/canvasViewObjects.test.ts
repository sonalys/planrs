import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasBlockValue } from '@/lib/models/canvas/canvasBlock'
import {
  newCanvasObjectId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

const fake = vi.hoisted(() => ({
  canWrite: true,
  held: {} as Record<string, number>,
  blocks: {} as Record<string, PageSectionEntry[]>,
  saved: [] as Array<{ objectId: string; value: CanvasBlockValue }>,
  sectionPicker: { viewSourceEditor: null as unknown },
  sectionClosed: 0,
  saveResult: true,
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    get pageCanWrite() {
      return fake.canWrite
    },
  },
  requirePageWrite: () => fake.canWrite,
}))
vi.mock('./canvas.svelte', () => ({
  saveCanvasBlock: async (objectId: string, value: CanvasBlockValue) => {
    fake.saved.push({ objectId, value })
    return fake.saveResult
  },
}))
vi.mock('@/lib/app/page/viewSource.svelte', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/app/page/viewSource.svelte')
  >()),
  viewSourceState: fake.sectionPicker,
  closeViewSourceEditor: () => {
    fake.sectionClosed += 1
    fake.sectionPicker.viewSourceEditor = null
  },
}))
vi.mock('@/lib/app/page/viewSources.svelte', () => ({
  retainViewSource: (pageId: string) => {
    fake.held[pageId] = (fake.held[pageId] ?? 0) + 1
    return () => {
      fake.held[pageId] = (fake.held[pageId] ?? 0) - 1
    }
  },
  viewSourceBlock: (pageId: string, blockId: string) =>
    fake.blocks[pageId]?.find((block) => block.id === blockId) ?? null,
}))

const {
  canvasViewPickerState,
  canvasViewPickerUnpublished,
  chooseCanvasViewBlock,
  chooseCanvasViewPage,
  closeCanvasViewPicker,
  consumePendingCanvasViewFit,
  hasPendingCanvasViewFit,
  newCanvasValueText,
  newCanvasViewBlock,
  openCanvasViewPicker,
  saveCanvasViewPicker,
} = await import('./canvasViewObjects.svelte')

const OBJECT = newCanvasObjectId()
const PAGE = newDocumentId()
const OTHER = newDocumentId()
const text = newSectionId()

beforeEach(() => {
  closeCanvasViewPicker()
  consumePendingCanvasViewFit(OBJECT)
  fake.canWrite = true
  fake.held = {}
  fake.saved = []
  fake.sectionClosed = 0
  fake.saveResult = true
  fake.sectionPicker.viewSourceEditor = null
  fake.blocks = {
    [PAGE]: [{ id: text, type: 'text', value: '<p>x</p>' }],
  }
})

describe('new view and value objects', () => {
  it('start without a source, and with an empty value', () => {
    expect(newCanvasViewBlock()).toEqual({ type: 'view', view: null })
    expect(newCanvasValueText('list')).toEqual({
      type: 'list',
      item_type: 'string',
      value: [],
    })
    expect(newCanvasValueText('dict')).toEqual({ type: 'dict', value: {} })
  })
})

describe('view object picker', () => {
  it('opens for a writer on the shown block, floated against the object', () => {
    fake.sectionPicker.viewSourceEditor = { sectionId: 'x' }
    openCanvasViewPicker(OBJECT, { $ref: PAGE, block: text })

    const picker = canvasViewPickerState.picker
    expect(picker?.objectId).toBe(OBJECT)
    expect(picker?.editor).toMatchObject({
      anchor: `[data-canvas-view-link="${OBJECT}"]`,
      docId: PAGE,
      block: text,
    })
    expect(fake.sectionClosed).toBe(1)
    expect(fake.held).toEqual({ [PAGE]: 1 })
    expect(picker && canvasViewPickerUnpublished(picker)).toBe(false)

    chooseCanvasViewPage(OTHER)
    expect(fake.held).toEqual({ [PAGE]: 0, [OTHER]: 1 })
    expect(canvasViewPickerState.picker?.editor.block).toBeNull()
    closeCanvasViewPicker()
    expect(canvasViewPickerState.picker).toBeNull()
    expect(fake.held[OTHER]).toBe(0)
  })
  it('opens nothing for a reader', () => {
    fake.canWrite = false
    openCanvasViewPicker(OBJECT, null)
    expect(canvasViewPickerState.picker).toBeNull()
  })
  it('stores the chosen block in the object once, and closes', async () => {
    openCanvasViewPicker(OBJECT, null)
    chooseCanvasViewPage(PAGE)
    chooseCanvasViewBlock(text)
    const picker = canvasViewPickerState.picker
    expect(picker && canvasViewPickerUnpublished(picker)).toBe(true)

    await saveCanvasViewPicker()

    expect(fake.saved).toEqual([
      {
        objectId: OBJECT,
        value: { type: 'view', view: { $ref: PAGE, block: text } },
      },
    ])
    expect(hasPendingCanvasViewFit(OBJECT, { $ref: PAGE, block: text })).toBe(
      true,
    )
    consumePendingCanvasViewFit(OBJECT)
    expect(hasPendingCanvasViewFit(OBJECT, { $ref: PAGE, block: text })).toBe(
      false,
    )
    expect(canvasViewPickerState.picker).toBeNull()
    expect(fake.held[PAGE]).toBe(0)
  })
  it('returns focus to the owning canvas surface when closed interactively', () => {
    const surface = document.createElement('div')
    surface.className = 'canvas-surface'
    surface.tabIndex = 0
    const objectEl = document.createElement('div')
    objectEl.setAttribute('data-canvas-object', OBJECT)
    surface.append(objectEl)
    document.body.append(surface)
    try {
      openCanvasViewPicker(OBJECT, null)
      closeCanvasViewPicker()
      expect(document.activeElement).toBe(surface)
    } finally {
      surface.remove()
    }
  })
  it('stays open with the reason when the write is refused', async () => {
    fake.saveResult = false
    openCanvasViewPicker(OBJECT, null)
    chooseCanvasViewPage(PAGE)
    chooseCanvasViewBlock(text)

    await saveCanvasViewPicker()

    expect(fake.saved).toHaveLength(1)
    expect(canvasViewPickerState.picker?.editor.error).toBe(
      'The view could not be changed.',
    )
  })
  it('refuses every unviewable block type and a block that is gone', async () => {
    const unviewableCases: Array<{
      type: PageSectionEntry['type']
      expectedError: string
    }> = [
      { type: 'view', expectedError: 'A view cannot show another view.' },
      { type: 'image', expectedError: 'A view cannot show an image.' },
      { type: 'link', expectedError: 'A view cannot show a link.' },
      { type: 'poll', expectedError: 'A view cannot show a poll.' },
      { type: 'map', expectedError: 'A view cannot show a map.' },
      { type: 'file', expectedError: 'A view cannot show a file.' },
      { type: 'math', expectedError: 'A view cannot show a math block.' },
      { type: 'embed', expectedError: 'A view cannot show an embed.' },
      {
        type: 'comments',
        expectedError: 'A view cannot show a comments block.',
      },
    ]
    const extraBlocks = unviewableCases.map(({ type }) => ({
      id: newSectionId(),
      type,
    })) as PageSectionEntry[]
    fake.blocks[PAGE] = [
      { id: text, type: 'text', value: '<p>x</p>' },
      ...extraBlocks,
    ]

    openCanvasViewPicker(OBJECT, null)
    chooseCanvasViewPage(PAGE)
    for (let i = 0; i < unviewableCases.length; i += 1) {
      const entry = extraBlocks[i]
      const expected = unviewableCases[i]
      if (!entry || !expected) throw new Error('missing test case')
      chooseCanvasViewBlock(entry.id)
      await saveCanvasViewPicker()
      expect(
        canvasViewPickerState.picker?.editor.error,
        `expected ${expected.type} to be rejected`,
      ).toBe(expected.expectedError)
    }

    chooseCanvasViewBlock(newSectionId())
    await saveCanvasViewPicker()
    expect(canvasViewPickerState.picker?.editor.error).toBe(
      'That block is no longer on its page.',
    )
    expect(fake.saved).toEqual([])
  })
  it('closes without a write when the shown block is chosen again', async () => {
    openCanvasViewPicker(OBJECT, { $ref: PAGE, block: text })
    await saveCanvasViewPicker()
    expect(fake.saved).toEqual([])
    expect(canvasViewPickerState.picker).toBeNull()
  })
  it('is closed by its own object only', () => {
    openCanvasViewPicker(OBJECT, null)
    closeCanvasViewPicker(newCanvasObjectId())
    expect(canvasViewPickerState.picker?.objectId).toBe(OBJECT)
    closeCanvasViewPicker(OBJECT)
    expect(canvasViewPickerState.picker).toBeNull()
  })
})
