import { afterEach, describe, expect, it, vi } from 'vitest'
import { newSectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'

/*
 * Requirements: FR-SECTION-127. Inserting a checklist via `/check` + Enter
 * waits until the mounted checklist widget is ready across animation frames,
 * opens its first draft entry, and focuses the draft label editor.
 */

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

  // FR-SECTION-127
  it('polls across animation frames until the new checklist mounts and focuses its first draft', async () => {
    const frames: FrameRequestCallback[] = []
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb)
      return frames.length
    })

    // Simulate a stale draft open on a different section before inserting.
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

    // Allow `await tick()` inside settle() to finish.
    await Promise.resolve()
    await Promise.resolve()

    expect(createdBlock).not.toBeNull()
    if (!createdBlock) throw new Error('checklist block not created')
    const createdId = (createdBlock as PageSectionEntry).id
    expect(beginChecklistDraft).not.toHaveBeenCalled()
    expect(frames.length).toBeGreaterThan(0)

    // Frame 1: checklist widget is still not mounted; keeps polling.
    frames.shift()?.(16)
    expect(beginChecklistDraft).not.toHaveBeenCalled()
    expect(frames.length).toBeGreaterThan(0)

    // Mount the checklist widget, but simulate label editor not yet focused on first attempt.
    const host = document.createElement('section')
    host.dataset.pageSection = createdId
    const list = document.createElement('div')
    list.className = 'checklist'
    host.appendChild(list)
    document.body.appendChild(host)

    focusChecklistDraftLabel.mockReturnValueOnce(false).mockReturnValueOnce(true)

    // Frame 2: widget exists -> clears stale draft, opens draft, first focus attempt returns false -> schedules one more frame.
    frames.shift()?.(32)
    expect(beginChecklistDraft).toHaveBeenCalledWith(null, createdId)
    expect(focusChecklistDraftLabel).toHaveBeenCalledTimes(1)
    expect(focusChecklistDraftLabel).toHaveBeenLastCalledWith(
      createdId,
      `draft:${createdId}`,
    )
    expect(frames.length).toBeGreaterThan(0)

    // Frame 3: focus succeeds -> stops polling.
    frames.shift()?.(48)
    expect(focusChecklistDraftLabel).toHaveBeenCalledTimes(2)
    expect(frames).toHaveLength(0)
  })

  // FR-IMAGE-001, FR-FILE-001: `/image` and `/file` open the uploaded-blob
  // picker portal with the insertion site and empty-replacement flag.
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

  // FR-POLL-002, FR-MAP-001, FR-MATH-001, FR-EMBED-001, FR-COMMENT-001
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
      applyTextSectionCommand(sourceId, command, '<p></p>', (sections, _r, inside) => {
        if (sections[0]) {
          inserted.push({
            block: sections[0],
            insideCount: inside?.length ?? 0,
          })
        }
        return { replaced: true }
      })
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
})
