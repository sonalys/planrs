import { beforeEach, describe, expect, it, vi } from 'vitest'
import { documentId } from '@/lib/models/ids'
import type { ReferenceAnnotation } from '@/lib/models/types'

/*
 * Requirements: Enter in the empty new-entry row at the end of a checklist
 * block leaves the list for a new line of text below it (FR-CHECK-055). The
 * end is the end of that block's own list: the page's other checklists, and
 * the page-level list, do not decide it.
 */

const blocks = vi.hoisted(() => ({
  lists: new Map<string, ReferenceAnnotation[]>(),
}))
const sections = vi.hoisted(() => ({ added: [] as string[] }))

vi.mock('./blockChecklists.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./blockChecklists.svelte')>()),
  checklistListFor: (sectionId?: string) => blocks.lists.get(sectionId ?? '') ?? [],
}))

vi.mock('./pageSections.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pageSections.svelte')>()),
  addSectionAfter: async (id: string) => {
    sections.added.push(id)
  },
}))

const { checklistEntriesState, handleChecklistDraftEnter } = await import(
  './checklistEntries.svelte'
)

const SECTION = '0190a000-0000-7000-8000-000000000e01'
const ALPHA = documentId('0190a000-0000-7000-8000-000000000e11')
const BETA = documentId('0190a000-0000-7000-8000-000000000e12')
const CHILD = documentId('0190a000-0000-7000-8000-000000000e13')

function entry($ref: string, indent = 0): ReferenceAnnotation {
  return { $ref, indent } as ReferenceAnnotation
}

function draftAfter(afterTargetId: ReturnType<typeof documentId> | null): void {
  checklistEntriesState.checklistDraft = {
    key: 'draft',
    label: '',
    creating: false,
    afterTargetId,
    indent: 0,
    sectionId: SECTION,
  }
}

beforeEach(() => {
  blocks.lists.clear()
  sections.added = []
  checklistEntriesState.checklistDraft = null
})

describe('Enter in an empty new-entry row', () => {
  // FR-CHECK-055
  it('adds a text block below the checklist from the row after its last entry', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA)])
    draftAfter(BETA)

    expect(handleChecklistDraftEnter(SECTION, '<p></p>')).toBeUndefined()

    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(sections.added).toEqual([SECTION])
  })

  // FR-CHECK-055: the last entry's indented entries belong to it.
  it('counts the indented entries under the last entry as its own', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA), entry(CHILD, 1)])
    draftAfter(BETA)
    handleChecklistDraftEnter(SECTION, '')
    expect(sections.added).toEqual([SECTION])
  })

  // FR-CHECK-055: a row between entries is not the end of the list.
  it('only closes a row that is not at the end', () => {
    blocks.lists.set(SECTION, [entry(ALPHA), entry(BETA)])
    draftAfter(ALPHA)
    handleChecklistDraftEnter(SECTION, '<p></p>')
    expect(checklistEntriesState.checklistDraft).toBeNull()
    expect(sections.added).toEqual([])
  })

  // FR-CHECK-027: a row with text adds that entry and stays.
  it('keeps the row for the next entry when it has text', () => {
    blocks.lists.set(SECTION, [entry(ALPHA)])
    draftAfter(ALPHA)
    // The entry is created in the background; this test does not await it.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(handleChecklistDraftEnter(SECTION, '<p>beta</p>')).toBe('clear')
    expect(checklistEntriesState.checklistDraft).not.toBeNull()
    expect(sections.added).toEqual([])
  })
})
