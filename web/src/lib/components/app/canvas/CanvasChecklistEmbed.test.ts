import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checklistEntriesState } from '@/lib/app/page/checklistEntries.svelte'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import { newCanvasObjectId } from '@/lib/models/ids'
import CanvasChecklistEmbed from './CanvasChecklistEmbed.svelte'

vi.mock('@/lib/app/canvas/canvas.svelte', () => ({
  canvasBlockObjects: () => [],
  saveCanvasBlock: async () => true,
  canvasDocumentIds: () => [],
  forgetCanvasState: () => {},
}))

const OBJECT = newCanvasObjectId()

function context(
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: { type: 'checklist' },
    text: '',
    canWrite: true,
    inView: false,
    width: 300,
    height: 192,
    zoom: 1,
    selected: false,
    ...overrides,
  }
}

beforeEach(() => {
  pageDocumentState.snapshot = {
    shape: { sections: { checklist: 'array' } },
    sections: {},
    properties: {},
    blocks: [],
  } as unknown as typeof pageDocumentState.snapshot
  checklistEntriesState.checklistDraft = null
})

describe('checklist object', () => {
  it('opens a new entry of this object for a writer', async () => {
    const user = userEvent.setup()
    render(CanvasChecklistEmbed, { props: { ctx: context() } })
    const region = screen.getByRole('region', { name: 'Checklist' })
    expect(region.dataset.pageSection).toBe(OBJECT)

    await user.click(screen.getByRole('button', { name: /Add entry/ }))

    expect(checklistEntriesState.checklistDraft?.sectionId).toBe(OBJECT)
    expect(screen.queryByRole('button', { name: /Add entry/ })).toBeNull()
  })
  it('offers a viewer who cannot change it nothing to add', () => {
    render(CanvasChecklistEmbed, {
      props: { ctx: context({ canWrite: false, inView: true }) },
    })
    expect(screen.getByRole('region', { name: 'Checklist' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Add entry/ })).toBeNull()
  })
})
