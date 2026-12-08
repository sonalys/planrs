import { beforeEach, describe, expect, it, vi } from 'vitest'
import { newDocumentId, newSectionId } from '@/lib/models/ids'
import type { LinkPreview } from '@/lib/models/page/link'
import type { PageSectionEntry } from '@/lib/models/types'
import type { PageHistoryEntry } from './pageHistory'

/*
 * Requirements: a link block's preview is asked for with the page as its
 * document and stored only into a block that still holds the same link
 * (FR-LINK-003); failures, offline, and a left page store nothing and show
 * no error (FR-LINK-004); a writer can ask again (FR-LINK-022); each stored
 * preview and each switch is one undoable step (FR-LINK-023); a writer can
 * choose the card layout (FR-LINK-040), which a stored preview keeps
 * (FR-LINK-041).
 */

const PAGE = newDocumentId()

const fake = vi.hoisted(() => ({
  sections: [] as PageSectionEntry[],
  canWrite: true,
  selected: null as string | null,
  saved: [] as PageSectionEntry[],
  history: [] as PageHistoryEntry[],
  forgotten: [] as string[],
  answer: null as LinkPreview | null,
  requests: [] as Array<{ href: string; document: string; key?: string }>,
  release: null as (() => void) | null,
  warnings: [] as string[],
}))

vi.mock('@/lib/app/core/access.svelte', () => ({
  accessState: {
    get pageCanWrite() {
      return fake.canWrite
    },
  },
  requirePageWrite: () => {
    if (!fake.canWrite) fake.warnings.push('read-only')
    return fake.canWrite
  },
}))
vi.mock('@/lib/app/core/documents.svelte', () => ({ touchSelectedDocument: () => {} }))
vi.mock('@/lib/app/core/routing.svelte', () => ({
  routingState: {
    get selectedId() {
      return fake.selected
    },
  },
}))
vi.mock('./pageHistory', () => ({
  pushPageHistory: (entry: PageHistoryEntry) => fake.history.push(entry),
}))
vi.mock('./pageSections.svelte', () => ({
  findPageSection: (id: string) =>
    fake.sections.find((section) => section.id === id) ?? null,
  forgetSectionState: (section: PageSectionEntry) =>
    fake.forgotten.push(section.id),
  savePageSection: async (section: PageSectionEntry) => {
    fake.saved.push(section)
    fake.sections = fake.sections.map((entry) =>
      entry.id === section.id ? section : entry,
    )
    return true
  },
}))
vi.mock('./linkPreviews', () => ({
  fetchLinkPreview: (href: string, document: string, key?: string) => {
    fake.requests.push({ href, document, key })
    return new Promise<LinkPreview | null>((resolve) => {
      fake.release = () => resolve(fake.answer)
    })
  },
}))

const {
  linkBlockAdded,
  requestLinkBlockPreview,
  setLinkBlockAlign,
  setLinkBlockLayout,
  showLinkBlockAsLink,
} = await import('./linkBlocks')
const { clearNotices, noticesState } = await import('@/lib/app/core/notices.svelte')

const preview: LinkPreview = { title: 'Example', site: 'Example site' }
const block = newSectionId()
const HREF = 'https://example.com/a'

function editorFake() {
  const writes: Array<{ id: string; block: PageSectionEntry }> = []
  const switched: Array<{ id: string; href: string }> = []
  return {
    writes,
    switched,
    editor: {
      writePageBlock: (id: string, value: PageSectionEntry) => {
        writes.push({ id, block: value })
        return true
      },
      showBlockAsLink: (id: string, href: string) => {
        switched.push({ id, href })
        return true
      },
    },
  }
}

/** Let the pending request answer and the write that follows it finish. */
async function answer(value: LinkPreview | null): Promise<void> {
  fake.answer = value
  fake.release?.()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  fake.sections = [{ id: block, type: 'link', link: { href: HREF } }]
  fake.canWrite = true
  fake.selected = PAGE
  fake.saved = []
  fake.history = []
  fake.forgotten = []
  fake.answer = null
  fake.requests = []
  fake.release = null
  fake.warnings = []
  clearNotices()
})

describe('asking for a link block preview', () => {
  // FR-LINK-003, FR-LINK-005, FR-LINK-023
  it('asks for the page and stores the answer through the page editor', async () => {
    const { editor, writes } = editorFake()
    const stored = requestLinkBlockPreview(block, () => editor)
    expect(fake.requests).toEqual([{ href: HREF, document: PAGE, key: block }])
    await answer(preview)
    await expect(stored).resolves.toBe(true)
    expect(writes).toEqual([
      { id: block, block: { id: block, type: 'link', link: { href: HREF, preview } } },
    ])
    // The editor's history holds the step; the page's own is not used.
    expect(fake.history).toEqual([])
    expect(fake.saved).toEqual([])
  })

  // FR-LINK-003: the answer belongs to the link it was asked for.
  it('stores nothing into a block whose link changed or that is gone', async () => {
    const { editor, writes } = editorFake()
    const changed = requestLinkBlockPreview(block, () => editor)
    fake.sections = [
      { id: block, type: 'link', link: { href: 'https://example.com/b' } },
    ]
    await answer(preview)
    await expect(changed).resolves.toBe(false)

    fake.sections = [{ id: block, type: 'link', link: { href: HREF } }]
    const removed = requestLinkBlockPreview(block, () => editor)
    fake.sections = []
    await answer(preview)
    await expect(removed).resolves.toBe(false)
    expect(writes).toEqual([])
  })

  // FR-LINK-004
  it('keeps the block without a preview when there is no answer or the page was left', async () => {
    const { editor, writes } = editorFake()
    const failed = requestLinkBlockPreview(block, () => editor)
    await answer(null)
    await expect(failed).resolves.toBe(false)

    const left = requestLinkBlockPreview(block, () => editor)
    fake.selected = newDocumentId()
    await answer(preview)
    await expect(left).resolves.toBe(false)
    expect(writes).toEqual([])
    expect(fake.sections).toEqual([
      { id: block, type: 'link', link: { href: HREF } },
    ])
    expect(noticesState.editorError).toBe('')
  })

  // FR-LINK-014: a reader never asks.
  it('asks nothing for a reader of the page', async () => {
    fake.canWrite = false
    await expect(requestLinkBlockPreview(block, () => null)).resolves.toBe(false)
    expect(fake.requests).toEqual([])
  })

  // FR-LINK-022, FR-LINK-023: without the page editor, the page's own
  // history takes the step.
  it('stores the preview as one step of the page history without an editor', async () => {
    const stored = requestLinkBlockPreview(block, () => null)
    await answer(preview)
    await expect(stored).resolves.toBe(true)
    expect(fake.sections[0]?.link).toEqual({ href: HREF, preview })
    expect(fake.history).toHaveLength(1)
    await fake.history[0]?.undo()
    expect(fake.sections[0]?.link).toEqual({ href: HREF })
    await fake.history[0]?.redo()
    expect(fake.sections[0]?.link).toEqual({ href: HREF, preview })
  })

  // FR-LINK-001, FR-LINK-021
  it('forgets the section a new block replaced and asks for its preview', async () => {
    const { editor, writes } = editorFake()
    const replaced = newSectionId()
    linkBlockAdded(block, replaced, () => editor)
    expect(fake.forgotten).toEqual([replaced])
    expect(fake.requests).toEqual([{ href: HREF, document: PAGE, key: block }])
    await answer(preview)
    expect(writes).toHaveLength(1)
  })
})

describe('choosing a link block layout', () => {
  const blob = newDocumentId()
  const withImage: LinkPreview = { title: 'Example', image: { blob } }

  beforeEach(() => {
    fake.sections = [
      { id: block, type: 'link', link: { href: HREF, preview: withImage } },
    ]
  })

  // FR-LINK-040, FR-LINK-023
  it('stores the layout through the page editor, side by leaving it out', async () => {
    const { editor, writes } = editorFake()
    await expect(setLinkBlockLayout(block, 'stacked', () => editor)).resolves.toBe(
      true,
    )
    expect(writes).toEqual([
      {
        id: block,
        block: {
          id: block,
          type: 'link',
          link: { href: HREF, preview: withImage, layout: 'stacked' },
        },
      },
    ])
    fake.sections = writes.map((write) => write.block)
    await expect(setLinkBlockLayout(block, 'side', () => editor)).resolves.toBe(
      true,
    )
    expect(writes[1]?.block.link).toEqual({ href: HREF, preview: withImage })
    // The editor's history holds each step.
    expect(fake.history).toEqual([])
  })

  // FR-LINK-040: choosing the layout in use writes nothing.
  it('writes nothing when the block already has that layout', async () => {
    const { editor, writes } = editorFake()
    await expect(setLinkBlockLayout(block, 'side', () => editor)).resolves.toBe(
      false,
    )
    expect(writes).toEqual([])
  })

  // FR-LINK-040, FR-LINK-023: without the page editor, the page's own
  // history takes the step.
  it('is one step of the page history without an editor', async () => {
    await expect(setLinkBlockLayout(block, 'stacked', () => null)).resolves.toBe(
      true,
    )
    expect(fake.sections[0]?.link?.layout).toBe('stacked')
    expect(fake.history).toHaveLength(1)
    await fake.history[0]?.undo()
    expect(fake.sections[0]?.link).toEqual({ href: HREF, preview: withImage })
    await fake.history[0]?.redo()
    expect(fake.sections[0]?.link?.layout).toBe('stacked')
  })

  // FR-LINK-014, FR-LINK-040
  it('changes nothing for a reader', async () => {
    fake.canWrite = false
    const { editor, writes } = editorFake()
    await expect(setLinkBlockLayout(block, 'stacked', () => editor)).resolves.toBe(
      false,
    )
    expect(writes).toEqual([])
    expect(fake.warnings).toEqual(['read-only'])
  })

  // FR-LINK-041
  it('keeps the layout when the preview is stored', async () => {
    fake.sections = [
      { id: block, type: 'link', link: { href: HREF, layout: 'stacked' } },
    ]
    const { editor, writes } = editorFake()
    const stored = requestLinkBlockPreview(block, () => editor)
    await answer(withImage)
    await expect(stored).resolves.toBe(true)
    expect(writes[0]?.block.link).toEqual({
      href: HREF,
      preview: withImage,
      layout: 'stacked',
    })
  })
})

describe('choosing a link block alignment', () => {
  beforeEach(() => {
    fake.sections = [{ id: block, type: 'link', link: { href: HREF, preview } }]
  })

  // FR-LINK-058, FR-LINK-023
  it('stores the alignment through the page editor, left by leaving it out', async () => {
    const { editor, writes } = editorFake()
    await expect(setLinkBlockAlign(block, 'center', () => editor)).resolves.toBe(true)
    expect(writes).toEqual([
      {
        id: block,
        block: { id: block, type: 'link', link: { href: HREF, preview, align: 'center' } },
      },
    ])
    fake.sections = writes.map((write) => write.block)
    await expect(setLinkBlockAlign(block, 'right', () => editor)).resolves.toBe(true)
    expect(writes[1]?.block.link).toEqual({ href: HREF, preview, align: 'right' })
    fake.sections = [writes[1]?.block as PageSectionEntry]
    await expect(setLinkBlockAlign(block, 'left', () => editor)).resolves.toBe(true)
    expect(writes[2]?.block.link).toEqual({ href: HREF, preview })
    // The editor's history holds each step.
    expect(fake.history).toEqual([])
  })

  // FR-LINK-058: choosing the alignment in force writes nothing.
  it('writes nothing when the block already has that alignment', async () => {
    const { editor, writes } = editorFake()
    await expect(setLinkBlockAlign(block, 'left', () => editor)).resolves.toBe(false)
    fake.sections = [
      { id: block, type: 'link', link: { href: HREF, align: 'right' } },
    ]
    await expect(setLinkBlockAlign(block, 'right', () => editor)).resolves.toBe(false)
    expect(writes).toEqual([])
  })

  // FR-LINK-058, FR-LINK-023: without the page editor, the page's own
  // history takes the step.
  it('is one step of the page history without an editor', async () => {
    await expect(setLinkBlockAlign(block, 'right', () => null)).resolves.toBe(true)
    expect(fake.sections[0]?.link?.align).toBe('right')
    expect(fake.history).toHaveLength(1)
    await fake.history[0]?.undo()
    expect(fake.sections[0]?.link).toEqual({ href: HREF, preview })
    await fake.history[0]?.redo()
    expect(fake.sections[0]?.link?.align).toBe('right')
  })

  // FR-LINK-014, FR-LINK-058
  it('changes nothing for a reader', async () => {
    fake.canWrite = false
    const { editor, writes } = editorFake()
    await expect(setLinkBlockAlign(block, 'center', () => editor)).resolves.toBe(false)
    expect(writes).toEqual([])
    expect(fake.warnings).toEqual(['read-only'])
  })

  // FR-LINK-059: storing a preview or changing the layout keeps the
  // alignment.
  it('keeps the alignment when the preview is stored and the layout changes', async () => {
    fake.sections = [
      { id: block, type: 'link', link: { href: HREF, align: 'center' } },
    ]
    const { editor, writes } = editorFake()
    const stored = requestLinkBlockPreview(block, () => editor)
    await answer(preview)
    await expect(stored).resolves.toBe(true)
    expect(writes[0]?.block.link).toEqual({ href: HREF, preview, align: 'center' })
    fake.sections = [writes[0]?.block as PageSectionEntry]
    await expect(setLinkBlockLayout(block, 'stacked', () => editor)).resolves.toBe(true)
    expect(writes[1]?.block.link).toEqual({
      href: HREF,
      preview,
      layout: 'stacked',
      align: 'center',
    })
  })
})

describe('showing a link block as a link', () => {
  // FR-LINK-020
  it('asks the page editor to put the link in the text', () => {
    const { editor, switched } = editorFake()
    expect(showLinkBlockAsLink(block, () => editor)).toBe(true)
    expect(switched).toEqual([{ id: block, href: HREF }])
    expect(fake.forgotten).toEqual([block])
  })

  // FR-LINK-014, FR-LINK-020
  it('changes nothing for a reader or without the page editor', () => {
    expect(showLinkBlockAsLink(block, () => null)).toBe(false)
    expect(noticesState.editorError).not.toBe('')
    fake.canWrite = false
    const { editor, switched } = editorFake()
    expect(showLinkBlockAsLink(block, () => editor)).toBe(false)
    expect(switched).toEqual([])
    expect(fake.warnings).toEqual(['read-only'])
  })
})
