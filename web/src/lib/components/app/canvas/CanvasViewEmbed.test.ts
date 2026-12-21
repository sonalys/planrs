import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasEmbedContext } from '@/lib/models/canvas/canvasBlock'
import {
  newCanvasObjectId,
  newDocumentId,
  newSectionId,
} from '@/lib/models/ids'
import type { ViewBlockConfig, ViewTarget } from '@/lib/models/types'
import CanvasViewEmbed from './CanvasViewEmbed.svelte'

const fake = vi.hoisted(() => ({
  targets: {} as Record<string, ViewTarget>,
  held: {} as Record<string, number>,
  opened: [] as Array<{ objectId: string; view: unknown }>,
  closed: [] as Array<string | undefined>,
  pendingFit: false,
  consumedFits: [] as string[],
  fitted: [] as Array<{ objectId: string; width: number; height: number }>,
}))

vi.mock('@/lib/app/canvas/canvas.svelte', () => ({
  fitCanvasBlockSize: (objectId: string, width: number, height: number) => {
    fake.fitted.push({ objectId, width, height })
  },
}))

vi.mock('@/lib/app/page/viewSource.svelte', () => ({
  resolveViewTarget: (view: ViewBlockConfig) =>
    fake.targets[view.block] ?? { status: 'loading' },
}))
vi.mock('@/lib/app/page/viewSources.svelte', () => ({
  retainViewSource: (pageId: string) => {
    fake.held[pageId] = (fake.held[pageId] ?? 0) + 1
    return () => {
      fake.held[pageId] = (fake.held[pageId] ?? 0) - 1
    }
  },
  viewSourceSectionContent: () => null,
  viewSourceBlocksInside: () => [],
}))
vi.mock('@/lib/app/canvas/canvasViewObjects.svelte', () => ({
  openCanvasViewPicker: (objectId: string, view: unknown) => {
    fake.opened.push({ objectId, view })
  },
  closeCanvasViewPicker: (objectId?: string) => {
    fake.closed.push(objectId)
  },
  hasPendingCanvasViewFit: () => fake.pendingFit,
  consumePendingCanvasViewFit: (objectId: string) => {
    fake.pendingFit = false
    fake.consumedFits.push(objectId)
  },
}))
vi.mock('@/lib/app/page/blockChecklists.svelte', () => ({
  blockChecklistForSection: () => null,
  blockChecklistItems: () => [],
}))
vi.mock('@/lib/app/page/tableData.svelte', () => ({
  tableDataState: {
    viewTableConfigs: {},
    viewTableStatuses: {},
    viewTableErrors: {},
    tableDocValues: {},
  },
}))
vi.mock('@/lib/app/page/viewPreviews', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/page/viewPreviews')>()),
  loadCanvasPreview: async () => ({ shapes: [], bounds: null }),
  loadChecklistPreview: async () => ({ entries: [], total: 0 }),
}))

const OBJECT = newCanvasObjectId()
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
  fake.pendingFit = false
  fake.consumedFits = []
  fake.fitted = []
})

describe('view object without a source', () => {
  it('offers a writer the block picker, anchored on its button', async () => {
    const user = userEvent.setup()
    render(CanvasViewEmbed, { props: { ctx: context(null) } })

    const choose = screen.getByRole('button', { name: 'Choose a block' })
    expect(choose).toHaveAttribute('data-canvas-view-link', OBJECT)
    await user.click(choose)
    expect(fake.opened).toEqual([{ objectId: OBJECT, view: null }])
  })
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
  it('shows a viewed heading read only without floating a change button over its content', () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'heading', value: 'Plan', level: 2 },
      content: { kind: 'heading', level: 2, text: 'Plan' },
    }
    render(CanvasViewEmbed, { props: { ctx: context({ $ref: PAGE, block }) } })

    expect(screen.getByRole('heading', { name: 'Plan' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change view source' })).toBeNull()
  })
  it('auto-fits the canvas view card to the rendered content when a new source is chosen', async () => {
    const block = newSectionId()
    fake.pendingFit = true
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'heading', value: 'Plan', level: 2 },
      content: { kind: 'heading', level: 2, text: 'Plan' },
    }
    const { container } = render(CanvasViewEmbed, {
      props: { ctx: context({ $ref: PAGE, block }) },
    })
    const content = container.querySelector<HTMLElement>('.canvas-view-content')
    if (!content) throw new Error('missing view content')
    Object.defineProperty(content, 'scrollHeight', {
      configurable: true,
      get: () => 340,
    })

    await waitFor(() => expect(fake.fitted).toHaveLength(1))
    expect(fake.fitted[0]).toEqual({
      objectId: OBJECT,
      width: 402,
      height: 372,
    })
    expect(fake.consumedFits).toContain(OBJECT)
  })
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
  it('says why there is nothing to show', () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'error',
      message: 'You do not have access to that page.',
    }
    render(CanvasViewEmbed, { props: { ctx: context({ $ref: PAGE, block }) } })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You do not have access to that page.',
    )
  })
  it('draws a viewed canvas as its miniature, not a canvas in a canvas, with a focusable embed surface', async () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'canvas' },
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
    const embed = container.querySelector<HTMLElement>(
      '[data-canvas-embed="view"]',
    )
    expect(embed?.getAttribute('tabindex')).toBe('-1')
  })
  it('shows a viewed checklist small until its entries are read', async () => {
    const block = newSectionId()
    fake.targets[block] = {
      status: 'ready',
      block: { id: block, type: 'checklist' },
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
