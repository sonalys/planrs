import { afterEach, describe, expect, it, vi } from 'vitest'
import { newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

const beginChecklistDraft = vi.fn()
const focusChecklistDraftLabel = vi.fn()
const openBlobPicker = vi.fn()

const checklistEntriesState = {
  checklistDraft: null as null | {
    sectionId: string
    key: string
    afterKey: string | null
    label: string
  },
}

vi.mock('@/lib/app/core/access.svelte', () => ({
  requirePageWrite: () => true,
}))

vi.mock('@/lib/app/core/documents.svelte', () => ({
  documentsState: { selectedDocument: null },
  touchSelectedDocument: vi.fn(),
}))

vi.mock('./pageSections.svelte', () => ({
  addSectionAfter: vi.fn(),
  findPageSection: vi.fn(() => undefined),
  forgetSectionState: vi.fn(),
  insertPageSection: vi.fn(async () => true),
  pageSectionIndex: vi.fn(() => 0),
  pageSectionsState: { pageSections: [], flowRevision: 0 },
  removeSection: vi.fn(),
}))

vi.mock('./checklistEntries.svelte', () => ({
  beginChecklistDraft: (afterKey: string | null, sectionId: string) => {
    beginChecklistDraft(afterKey, sectionId)
    checklistEntriesState.checklistDraft = {
      sectionId,
      key: `draft:${sectionId}`,
      afterKey,
      label: '',
    }
  },
  checklistEntriesState,
}))

vi.mock('@/lib/navigation/focusNavigation', () => ({
  focusChecklistDraftLabel: (...args: unknown[]) =>
    focusChecklistDraftLabel(...args),
  focusTableCell: vi.fn(() => true),
}))

vi.mock('./blobPicker.svelte', () => ({
  openBlobPicker: (...args: unknown[]) => openBlobPicker(...args),
}))

const {
  applyTextSectionCommand,
  chooseNewSectionCommand,
  sectionCommandsState,
} = await import('./sectionCommands.svelte')

describe('sectionCommands checklist settle', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    checklistEntriesState.checklistDraft = null
    beginChecklistDraft.mockReset()
    focusChecklistDraftLabel.mockReset()
    openBlobPicker.mockReset()
    sectionCommandsState.newSectionAfterKey = null
    vi.restoreAllMocks()
  })
  it('polls across animation frames until the new checklist mounts and focuses its first draft', async () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb)
      return frames.length
    })
    checklistEntriesState.checklistDraft = {
      sectionId: 'other-section',
      key: 'draft:other',
      afterKey: null,
      label: '',
    }

    let createdBlock: PageSectionEntry | null = null
    const sourceId = newSectionId()
    applyTextSectionCommand(sourceId, 'checklist', '<p></p>', (sections) => {
      createdBlock = sections[0] ?? null
      return { replaced: true }
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(createdBlock).not.toBeNull()
    if (!createdBlock) throw new Error('checklist block not created')
    const createdId = (createdBlock as PageSectionEntry).id
    expect(beginChecklistDraft).not.toHaveBeenCalled()
    expect(frames.length).toBeGreaterThan(0)
    frames.shift()?.(16)
    expect(beginChecklistDraft).not.toHaveBeenCalled()
    expect(frames.length).toBeGreaterThan(0)
    const host = document.createElement('section')
    host.dataset.pageSection = createdId
    const list = document.createElement('div')
    list.className = 'checklist'
    host.appendChild(list)
    document.body.appendChild(host)

    focusChecklistDraftLabel
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
    frames.shift()?.(32)
    expect(beginChecklistDraft).toHaveBeenCalledWith(null, createdId)
    expect(focusChecklistDraftLabel).toHaveBeenCalledTimes(1)
    expect(focusChecklistDraftLabel).toHaveBeenLastCalledWith(
      createdId,
      `draft:${createdId}`,
    )
    expect(frames.length).toBeGreaterThan(0)
    frames.shift()?.(48)
    expect(focusChecklistDraftLabel).toHaveBeenCalledTimes(2)
    expect(frames).toHaveLength(0)
  })
  it('opens the blob picker portal on /image and /file slash commands', () => {
    const sourceId = newSectionId()
    const insert = vi.fn(() => ({ replaced: true }))

    applyTextSectionCommand(sourceId, 'image', '<p></p>', insert)
    expect(openBlobPicker).toHaveBeenCalledWith('image', sourceId, true, insert)

    applyTextSectionCommand(sourceId, 'file', '<p>Keep me</p>', insert)
    expect(openBlobPicker).toHaveBeenCalledWith('file', sourceId, false, insert)

    sectionCommandsState.newSectionAfterKey = sourceId
    chooseNewSectionCommand('image')
    expect(openBlobPicker).toHaveBeenCalledWith('image', sourceId, false, null)

    sectionCommandsState.newSectionAfterKey = sourceId
    chooseNewSectionCommand('file')
    expect(openBlobPicker).toHaveBeenCalledWith('file', sourceId, false, null)
  })
  it('inserts poll (with default options), map, math, embed, and comments blocks via slash commands', () => {
    const sourceId = newSectionId()
    const inserted: Array<{ block: PageSectionEntry; insideCount: number }> = []
    for (const command of [
      'poll',
      'map',
      'math',
      'embed',
      'comments',
    ] as const) {
      applyTextSectionCommand(
        sourceId,
        command,
        '<p></p>',
        (sections, _r, inside) => {
          if (sections[0]) {
            inserted.push({
              block: sections[0],
              insideCount: inside?.length ?? 0,
            })
          }
          return { replaced: true }
        },
      )
    }

    expect(inserted.map((entry) => entry.block.type)).toEqual([
      'poll',
      'map',
      'math',
      'embed',
      'comments',
    ])
    expect(inserted[0]?.insideCount).toBe(2)
    expect(inserted[0]?.block.poll).toEqual({ question: '' })
    expect(inserted[1]?.block).toEqual({
      id: expect.any(String),
      type: 'map',
    })
    expect(inserted[1]?.insideCount).toBe(0)
    expect(inserted[2]?.block.math).toEqual({ latex: '' })
    expect(inserted[3]?.block.embed).toBeUndefined()
    expect(inserted[4]?.block.comments).toEqual({})
  })
  it('opens the new recurring task form and focuses taskTitle when /recurring settles', async () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb)
      return frames.length
    })

    let createdBlock: PageSectionEntry | null = null
    const sourceId = newSectionId()
    applyTextSectionCommand(sourceId, 'recurring', '<p></p>', (sections) => {
      createdBlock = sections[0] ?? null
      return { replaced: true }
    })
    await Promise.resolve()
    await Promise.resolve()

    expect(createdBlock).not.toBeNull()
    if (!createdBlock) throw new Error('recurring block not created')
    const createdId = (createdBlock as PageSectionEntry).id

    const host = document.createElement('section')
    host.dataset.pageSection = createdId
    const addBtn = document.createElement('button')
    addBtn.className = 'recurring-empty-add-btn'
    let titleInput: HTMLInputElement | null = null
    addBtn.addEventListener('click', () => {
      const form = document.createElement('form')
      form.className = 'recurring-form'
      titleInput = document.createElement('input')
      titleInput.name = 'taskTitle'
      form.appendChild(titleInput)
      host.appendChild(form)
    })
    host.appendChild(addBtn)
    document.body.appendChild(host)

    frames.shift()?.(16)
    expect(titleInput).not.toBeNull()
    expect(frames.length).toBeGreaterThan(0)
    frames.shift()?.(32)
    expect(document.activeElement).toBe(titleInput)
    expect(frames).toHaveLength(0)
  })
})
