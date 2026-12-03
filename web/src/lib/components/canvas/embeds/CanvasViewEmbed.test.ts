import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewTarget } from '@/lib/app/viewSource.svelte'
import type { CanvasEmbedContext } from '@/lib/models/canvasBlock'
import { newDocumentId, newSectionId } from '@/lib/models/ids'
import type { ViewBlockConfig } from '@/lib/models/types'
import CanvasViewEmbed from './CanvasViewEmbed.svelte'

/*
 * Requirements: a view object shows one block of another page, read only and
 * live, as a view block does; until its block is chosen it offers a writer
 * the view's block picker (FR-CANVAS-183); a reader changes nothing
 * (FR-CANVAS-188).
 */

const fake = vi.hoisted(() => ({
  targets: {} as Record<string, ViewTarget>,
  held: {} as Record<string, number>,
  opened: [] as Array<{ objectId: string; view: unknown }>,
  closed: [] as Array<string | undefined>,
}))

vi.mock('@/lib/app/viewSource.svelte', () => ({
  resolveViewTarget: (view: ViewBlockConfig) =>
    fake.targets[view.block] ?? { status: 'loading' },
}))
vi.mock('@/lib/app/viewSources.svelte', () => ({
  retainViewSource: (pageId: string) => {
    fake.held[pageId] = (fake.held[pageId] ?? 0) + 1
    return () => {
      fake.held[pageId] = (fake.held[pageId] ?? 0) - 1
    }
  },
  viewSourceSectionContent: () => null,
}))
vi.mock('@/lib/app/canvasViewObjects.svelte', () => ({
  openCanvasViewPicker: (objectId: string, view: unknown) => {
    fake.opened.push({ objectId, view })
  },
  closeCanvasViewPicker: (objectId?: string) => {
    fake.closed.push(objectId)
  },
}))
vi.mock('@/lib/app/blockChecklists.svelte', () => ({
  blockChecklistForSection: () => null,
  blockChecklistItems: () => [],
}))
vi.mock('@/lib/app/tableData.svelte', () => ({
  tableDataState: {
    viewTableConfigs: {},
    viewTableStatuses: {},
    viewTableErrors: {},
    tableDocValues: {},
  },
}))
vi.mock('@/lib/components/view/viewPreviews', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/lib/components/view/viewPreviews')
  >()),
  loadCanvasPreview: async () => ({ shapes: [], bounds: null }),
  loadChecklistPreview: async () => ({ entries: [], total: 0 }),
}))

const OBJECT = newDocumentId()
const PAGE = newDocumentId()

function context(
  view: ViewBlockConfig | null,
  overrides: Partial<CanvasEmbedContext> = {},
): CanvasEmbedContext {
  return {
    sectionId: 'canvas',
    objectId: OBJECT,
    block: { type: 'view', view },
    text: '',
    canWrite: true,
    inView: false,
    width: 400,
    height: 232,
    zoom: 1,
    selected: false,
    ...overrides,
  }
}

beforeEach(() => {
  fake.targets = {}
  fake.held = {}
  fake.opened = []
  fake.closed = []
})

describe('view object without a source', () => {
  // FR-CANVAS-183
  it('offers a writer the block picker, anchored on its button', async () => {
    const user = userEvent.setup()
    render(CanvasViewEmbed, { props: { ctx: context(null) } })

    const choose = screen.getByRole('button', { name: 'Choose a block' })
    expect(choose).toHaveAttribute('data-canvas-view-link', OBJECT)
    await user.click(choose)
    expect(fake.opened).toEqual([{ objectId: OBJECT, view: null }])
  })

  // FR-CANVAS-188
  it('says so to a reader, and in a view on another page', () => {
    const reader = render(CanvasViewEmbed, {
      props: { ctx: context(null, { canWrite: false }) },
    })
    expect(screen.getByText('No block chosen')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    reader.unmount()

    render(CanvasViewEmbed, { props: { ctx: context(null, { inView: true }) } })
    expect(screen.getByText('No block chosen')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('view object with a source', () => {
  // FR-CANVAS-183, FR-SECTION-079
  it('holds its page live while it is shown, and closes its picker when it goes', () => {
    const block = newSectionId()
    const { unmount } = render(CanvasViewEmbed, {
      props: { ctx: context({ $ref: PAGE, block }) },
    })
    expect(fake.held).toEqual({ [PAGE]: 1 })
    unmount()
    expect(fake.held).toEqual({ [PAGE]: 0 })
    expect(fake.closed).toEqual([OBJECT])
  })

  // FR-CANVAS-183, FR-SECTION-080
  it('shows a viewed heading read only, and lets a writer change the source', async () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'heading', value: 'Plan', level: 2 },
      content: { kind: 'heading', level: 2, text: 'Plan' },
    }
    const user = userEvent.setup()
    render(CanvasViewEmbed, { props: { ctx: context({ $ref: PAGE, block }) } })

    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    const change = screen.getByRole('button', { name: 'Change view source' })
    expect(change).toHaveAttribute('data-canvas-view-link', OBJECT)
    await user.click(change)
    expect(fake.opened).toEqual([
      { objectId: OBJECT, view: { $ref: PAGE, block } },
    ])
  })

  // FR-CANVAS-188
  it('offers a reader no change of source', () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'heading', value: 'Plan', level: 2 },
      content: { kind: 'heading', level: 2, text: 'Plan' },
    }
    render(CanvasViewEmbed, {
      props: { ctx: context({ $ref: PAGE, block }, { canWrite: false }) },
    })
    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  // FR-SECTION-081
  it('says why there is nothing to show', () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'error',
      message: 'You do not have access to that page.',
    }
    render(CanvasViewEmbed, { props: { ctx: context({ $ref: PAGE, block }) } })
    expect(screen.getByRole('status')).toHaveTextContent(
      'You do not have access to that page.',
    )
  })

  // FR-CANVAS-183
  it('draws a viewed canvas as its miniature, not a canvas in a canvas', async () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'canvas', canvas: { objects: [] } },
      content: null,
    }
    const { container } = render(CanvasViewEmbed, {
      props: { ctx: context({ $ref: PAGE, block }) },
    })
    await waitFor(() =>
      expect(container.querySelector('.view-block-kind')).toHaveTextContent(
        'Canvas',
      ),
    )
    expect(container.querySelector('.canvas-block')).toBeNull()
  })

  // FR-CANVAS-183
  it('shows a viewed checklist small until its entries are read', async () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: {
        id: block,
        type: 'checklist',
        checklist: { $ref: newDocumentId() },
      },
      content: null,
    }
    const { container } = render(CanvasViewEmbed, {
      props: { ctx: context({ $ref: PAGE, block }) },
    })
    await waitFor(() =>
      expect(container.querySelector('.view-block-kind')).toHaveTextContent(
        'Checklist',
      ),
    )
  })
})
