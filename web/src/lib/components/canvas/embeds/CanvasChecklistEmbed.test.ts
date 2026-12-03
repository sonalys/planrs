import { render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checklistEntriesState } from '@/lib/app/checklistEntries.svelte'
import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
import { newDocumentId } from '@/lib/models/ids'
import CanvasChecklistEmbed from './CanvasChecklistEmbed.svelte'

/*
 * Requirements: a checklist object is the page's checklist, to which a
 * writer adds entries in place (FR-CANVAS-182); a viewer who cannot change
 * it adds nothing (FR-CANVAS-188).
 */

vi.mock('@/lib/app/canvas.svelte', () => ({
  canvasBlockObjects: () => [],
  saveCanvasBlock: async () => true,
  canvasDocumentIds: () => [],
  forgetCanvasState: () => {},
}))

const OBJECT = newDocumentId()

function context(
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: { type: 'checklist', checklist: { $ref: newDocumentId() } },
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
  // A page whose shape holds checklists, as every new page's does.
  pageDocumentState.snapshot = {
    shape: { sections: { checklist: 'array' } },
    sections: {},
    properties: {},
    blocks: [],
  } as unknown as typeof pageDocumentState.snapshot
  checklistEntriesState.checklistDraft = null
})

describe('checklist object', () => {
  // FR-CANVAS-182
  it('opens a new entry of this object for a writer', async () => {
    const user = userEvent.setup()
    render(CanvasChecklistEmbed, { props: { ctx: context() } })
    const region = screen.getByRole('region', { name: 'Checklist' })
    // The checklist modules find the list by the object's id (DR-0056).
    expect(region.dataset.pageSection).toBe(OBJECT)

    await user.click(screen.getByRole('button', { name: /Add entry/ }))

    expect(checklistEntriesState.checklistDraft?.sectionId).toBe(OBJECT)
    // The open row takes the place of the button.
    expect(screen.queryByRole('button', { name: /Add entry/ })).toBeNull()
  })

  // FR-CANVAS-188
  it('offers a viewer who cannot change it nothing to add', () => {
    render(CanvasChecklistEmbed, {
      props: { ctx: context({ canWrite: false, inView: true }) },
    })
    expect(screen.getByRole('region', { name: 'Checklist' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Add entry/ })).toBeNull()
  })
})
